import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withBackupLock } from "./backup-job";
import { freshBackup, readBackupCoverage, recordBackup } from "./backup-coverage";
import { parseInstance } from "./lxd-instance";
import { markReplica } from "../ctl/replicate";
import { instanceComponents } from "./lxd-storage";

test("a timer waits for the current job and retries, interactive work remains exclusive", async () => {
  const events: string[] = [];
  let locked = false;
  const lock = async (wait: number) => {
    events.push(String(wait));
    if (locked) return;
    locked = true;
    return async () => {
      locked = false;
    };
  };
  await withBackupLock(
    async () => {
      await expect(withBackupLock(async () => events.push("restore"), false, lock)).rejects.toThrow("running");
      const retry = async (wait: number) => {
        const acquired = await lock(wait);
        if (!acquired) locked = false;
        return acquired;
      };
      await withBackupLock(async () => events.push("replication"), true, retry);
    },
    true,
    lock
  );
  expect(events).toEqual(["600", "0", "600", "600", "replication"]);
  const attempts: number[] = [];
  await expect(
    withBackupLock(
      async () => {},
      true,
      async (seconds) => {
        attempts.push(seconds);
      }
    )
  ).rejects.toThrow("running");
  expect(attempts).toEqual([600, 600, 600]);
});

test("per-guest history preserves verified time across errors, reports old points and separates changed targets", async () => {
  const root = mkdtempSync(join(tmpdir(), "coverage-"));
  const guest = parseInstance({ name: "app", type: "container", config: { "volatile.uuid": "same" } });
  const config = { terrarium_enable_s3: true, terrarium_s3_bucket: "one", terrarium_enable_syncoid: true };
  const now = Date.now();
  const rows = (time = now) => readBackupCoverage(config, [guest], time, root);
  try {
    expect(rows().map((r) => r.status)).toEqual(["missing", "missing"]);
    await recordBackup(
      config,
      guest,
      "s3",
      async () => {
        expect(rows()[0]!.status).toBe("pending");
        return { point: "app@s", created: new Date(now).toISOString() };
      },
      root
    );
    const verified = rows()[0]!.lastVerified;
    expect(rows(now + 3 * 3600_000)[0]!.status).toBe("stale");
    await expect(
      recordBackup(
        config,
        guest,
        "s3",
        async () => {
          throw new Error("offline");
        },
        root
      )
    ).rejects.toThrow("offline");
    expect(rows()[0]).toMatchObject({ lastVerified: verified, point: "app@s", status: "failed" });
    await recordBackup(config, guest, "s3", async () => ({ point: "app@undated" }), root);
    expect(rows()[0]!.status).toBe("stale");
    config.terrarium_s3_bucket = "two";
    expect(rows()[0]!.status).toBe("missing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("45 VM pairs need one unchanged inspection or three remote calls including marker updates", async () => {
  const parts = instanceComponents("tank", "virtual-machine", "vm");
  const sets = Array.from({ length: 45 }, (_, i) =>
    parts.map((part, index) => ({
      ...part,
      snapshot: part.dataset + "@" + i,
      guid: String(i * 2 + index),
      txg: String(i)
    }))
  );
  const rows = (changed: boolean) =>
    sets
      .flat()
      .map((part) => `${part.snapshot} ${part.guid} ${changed ? "-" : part.txg}`)
      .join("\n");
  const calls: string[][] = [];
  const target = parts[0]!.dataset;
  await markReplica(sets, target, async (args) => {
    calls.push(args);
    return rows(calls.length === 1);
  });
  expect(calls).toHaveLength(3);
  expect(calls[1]![2]!.split("\n")).toHaveLength(90);
  await markReplica(sets, target, async (args) => {
    calls.push(args);
    return rows(false);
  });
  expect(calls).toHaveLength(4);
  await expect(
    markReplica(sets, target, async (args) => {
      calls.push(args);
      return rows(true).split("\n").slice(0, -1).join("\n");
    })
  ).rejects.toThrow("identity mismatch");
  expect(calls).toHaveLength(5);
});

test("coverage alerts for missing local destinations and refuses an ambiguous cluster inventory", async () => {
  const { checkBackupCoverage, localBackupGuests } = await import("./backup-job");
  const guests = ["one", "two"].map(location => parseInstance({
    name: "guest-" + location, type: "container", location, config: { "volatile.uuid": "fixture-" + location }
  }));
  const host = async () => ({ clustered: true, member: "one", architectures: [], available: true, reason: "" });
  const local = () => localBackupGuests(host, async () => guests);
  expect((await local()).map(i => i.name)).toEqual(["guest-one"]);
  await expect(checkBackupCoverage({ terrarium_enable_s3: true }, local)).rejects.toThrow(/^guest-one s3 missing$/);
  expect(await checkBackupCoverage({}, local)).toEqual([]);
  guests[1]!.location = "";
  await expect(local()).rejects.toThrow("ownership");
});

test("invalid coverage alerts once and a verified transfer can repair it", async () => {
  const root = mkdtempSync(join(tmpdir(), "damaged-coverage-"));
  const guest = parseInstance({ name: "app", type: "container", config: { "volatile.uuid": "one" } });
  const config = { terrarium_enable_s3: true };
  const now = Date.now();
  const rows = () => readBackupCoverage(config, [guest], now, root);
  const verify = () => recordBackup(config, guest, "s3", async () => ({ point: "app@a", created: new Date(now).toISOString() }), root);
  try {
    await verify();
    const directory = join(root, "backup-coverage", "s3");
    const file = join(directory, readdirSync(directory)[0]!);
    for (const bad of ["{", JSON.stringify({ ...rows()[0], instance: "different" })]) {
      writeFileSync(file, bad);
      expect(rows()[0]!.status).toBe("failed");
      await verify();
      expect(rows()[0]!.status).toBe("ok");
    }
    const hours = 3600_000;
    expect(freshBackup(new Date(now - 3 * hours).toISOString(), 3 * hours, now)).toBeTrue();
    expect(freshBackup(new Date(now + hours).toISOString(), 3 * hours, now)).toBeFalse();
    expect(freshBackup("unknown", 3 * hours, now)).toBeFalse();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
