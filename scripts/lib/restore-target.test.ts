import { expect, test } from "bun:test";
import { assertNewRestoreTargetIsUnused, checkImportedCopy, checkRestoreTarget, withStagedRestore } from "./restore-target";
import { rewriteRecoveredBackupMetadata } from "./recovery-metadata";
import { parseInstance } from "./lxd-instance";
import { indexSnapshots, instanceComponents, selectCompleteSnapshot, snapshotSets, verifyHeldSnapshots } from "./lxd-storage";
import { promoteBackupSet } from "./s3-backup-sets";
import { selectLegacyChain } from "../terrarium-zfs-reconstruct";

test("matches the suffix only, preferring exact IDs and rejecting ambiguous fragments", () => {
  const parts = instanceComponents("tank", "container", "app2025");
  const rows = indexSnapshots("tank/containers/app2025@snap2025 1 10 - 100\ntank/containers/app2025@snap2026 2 20 - 101");
  expect(selectCompleteSnapshot(parts, rows, "2025")[0]?.guid).toBe("1");
  expect(selectCompleteSnapshot(parts, rows, "tank/containers/app2025@snap2026")[0]?.guid).toBe("2");
  expect(() => selectCompleteSnapshot(parts, rows, "snap202")).toThrow("Ambiguous");
  expect(() => selectCompleteSnapshot(parts, rows, "1970-01-01")).toThrow("Ambiguous");
  expect(selectCompleteSnapshot(parts, rows, "app2025")).toEqual([]);
  const older = { snapshot: "tank/containers/app2025@old", created_at: "2024-01-01T00:00:00Z", object_key: "a" };
  const newer = { ...older, snapshot: older.snapshot + "-copy", created_at: "2025-01-01T00:00:00Z" };
  expect(selectLegacyChain([older, newer], "old")).toEqual([older]);
  expect(selectLegacyChain([older, newer], older.created_at)).toEqual([older]);
});

test("incomplete pairs are visible and a reused snapshot name fails after hold", async () => {
  const parts = instanceComponents("tank", "virtual-machine", "vm");
  const rows = indexSnapshots(
    "tank/virtual-machines/vm@a 1 10\ntank/virtual-machines/vm.block@a 2 11\ntank/virtual-machines/vm.block@b 3 12"
  );
  const sets = snapshotSets(parts, rows);
  expect(sets.map((s) => s.issue)).toEqual(["transaction mismatch", "missing sibling"]);
  await expect(verifyHeldSnapshots(sets[0]!.parts, async () => "tank/virtual-machines/vm@a 999")).rejects.toThrow("changed");
});

test("unknown target state cannot authorize promotion", async () => {
  await expect(
    assertNewRestoreTargetIsUnused("app", "tank/containers/app", async () => ({ exitCode: 1, stdout: "", stderr: "I/O error" }))
  ).rejects.toThrow("Cannot inspect");
  const original = parseInstance({
    name: "app",
    type: "container",
    location: "first",
    status: "Stopped",
    config: { "volatile.uuid": "A" },
    devices: { root: { type: "disk", path: "/", pool: "p" } }
  });
  expect(() => checkRestoreTarget(original, { ...original, config: { "volatile.uuid": "B" } })).toThrow("changed");
  expect(() => checkRestoreTarget(original, { ...original, location: "second" })).toThrow("changed");
  expect(() => checkRestoreTarget(original, { ...original, status: "Running" })).toThrow("changed");
  expect(() => checkRestoreTarget(original, { ...original, status: "Running" }, true)).toThrow("Refusing");
});

test("cancelled and invalid restores clean unpromoted staging only", async () => {
  const commands: string[][] = [];
  const run = async (cmd: string[]) => {
    commands.push(cmd);
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  await expect(
    withStagedRestore(
      "staged",
      async () => {
        throw new Error("operation cancelled");
      },
      run
    )
  ).rejects.toThrow("cancelled");
  await expect(
    withStagedRestore(
      "old",
      async (begin) => {
        begin();
        throw new Error("failed");
      },
      run
    )
  ).rejects.toThrow("old");
  expect(commands).toEqual([["zfs", "destroy", "-r", "staged"]]);
});

for (const failRollback of [false, true]) {
  test(`partial VM promotion reverses completed renames and reports recovery paths (rollback failure ${failRollback})`, async () => {
    const targets = instanceComponents("tank", "virtual-machine", "vm");
    const stagingRoot = "tank/staged";
    const staged = { stagingRoot, components: targets.map((part) => ({ ...part, dataset: stagingRoot + "/" + part.role })) };
    const renames: string[][] = [];
    const command = async (args: string[]) => {
      if (args[1] === "rename") {
        renames.push(args.slice(-2));
        if (renames.length === 4 || (failRollback && renames.length === 5))
          return { exitCode: 1, stdout: "", stderr: "failed rename" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    await expect(promoteBackupSet(staged, targets, true, command)).rejects.toThrow(
      failRollback ? "rollback needs attention" : "staging retained at tank/staged"
    );
    expect(renames.slice(4)).toEqual(
      renames
        .slice(0, 3)
        .reverse()
        .map(([a, b]) => [b, a])
    );
  });
}

test("a recovered copy cannot inherit the source lease or authorize changes to a same-name guest", () => {
  const config = {
    "volatile.uuid": "original",
    "user.terrarium.lease_id": "lease",
    "user.terrarium.expires_at": "2026-01-01T00:00:00Z",
    "user.terrarium.preview": "pull-request",
    "user.terrarium.backup-origin": "source",
    "boot.autostart": "true"
  };
  const source = {
    name: "preview",
    type: "container",
    config,
    expanded_config: config,
    devices: { root: { type: "disk", path: "/", pool: "tank" } }
  };
  const metadata = rewriteRecoveredBackupMetadata({ instance: source }, "preview", "copy", "operation");
  const copy = parseInstance(metadata.instance);
  expect(copy.config).toEqual({ "boot.autostart": "false", "user.terrarium.restore-id": "operation" });
  expect(copy.expanded_config).toEqual(copy.config);
  expect(config["boot.autostart"]).toBe("true");
  const imported = {
    ...copy, location: "here", status: "Stopped", config: { ...copy.config, "volatile.uuid": "fresh" }
  };
  const expected = { name: "copy", type: copy.type, pool: "tank", member: "here", restoreId: "operation" };
  checkImportedCopy(imported, expected);
  for (const change of [{ location: "elsewhere" }, { status: "Running" }, { config: { "volatile.uuid": "other" } }]) {
    expect(() => checkImportedCopy({ ...imported, ...change }, expected)).toThrow("ownership");
  }
  expect(() => checkImportedCopy(imported, { ...expected, pool: "other" })).toThrow("ownership");
});
