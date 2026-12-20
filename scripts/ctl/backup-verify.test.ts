import { expect, test } from "bun:test";
import { validateDrill } from "./backup-verify";
import { withSnapshotHooks } from "./snapshot";
import { assertDrillGuest, isolateDrillMetadata } from "../lib/drill";
import { parseInstance } from "../lib/lxd-instance";
import { withStagedRestore } from "../lib/restore-target";
import { compressionThreads, requireSpoolSpace } from "../lib/backup-space";

test("catalog is the safe default and application checks must be absolute guest paths", () => {
  expect(validateDrill({})).toEqual({ source: "local", level: "catalog", boot: false });
  expect(validateDrill({ level: "stream" }).boot).toBeFalse();
  expect(validateDrill({ level: "application", check: "/opt/app/ready" }).boot).toBeTrue();
  expect(() => validateDrill({ level: "application", check: "curl x" })).toThrow("absolute");
  expect(() => validateDrill({ check: "/check" })).toThrow("application");
  expect(() => validateDrill({ maxAge: "-1" })).toThrow("positive");
});

test("drill metadata has no profiles, host disks, routes or NICs. Recheck isolation after import", () => {
  const instance = {
    name: "copy",
    type: "virtual-machine",
    status: "Stopped",
    profiles: ["dev"],
    config: { "user.proxy": "app", "boot.autostart": "true", "raw.qemu": "bad" },
    devices: { root: { type: "disk", path: "/", pool: "p" }, host: { type: "disk", source: "/etc" }, nic: { type: "nic" } }
  };
  const metadata = isolateDrillMetadata({ instance }, "token");
  const guest = parseInstance(metadata.instance);
  expect(guest.profiles).toEqual([]);
  expect(guest.config["raw.qemu"]).toBeUndefined();
  expect(Object.keys(guest.expanded_devices)).toEqual(["root"]);
  assertDrillGuest(guest, "token");
  expect(() => assertDrillGuest({ ...guest, profiles: ["dev"] }, "token")).toThrow("isolation");
  expect(() =>
    assertDrillGuest({ ...guest, expanded_config: { ...guest.expanded_config, "security.privileged": "true" } }, "token")
  ).toThrow("isolation");
  expect(() => assertDrillGuest(guest, "other")).toThrow("ownership");
});

test("successful verification removes temporary staging without activating a disk", async () => {
  const calls: string[][] = [];
  await withStagedRestore(
    "test-pool/drill",
    async () => {},
    async (args) => {
      calls.push(args);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
  );
  expect(calls).toEqual([["zfs", "destroy", "-r", "test-pool/drill"]]);
});

test("paired snapshot hooks always resume the application on pre-hook or snapshot failure", async () => {
  for (const fail of ["pause", "snapshot", "resume", "none"]) {
    const events: string[] = [];
    const action = (event: string) => async () => {
      events.push(event);
      if (event === fail) throw new Error(event);
    };
    const operation = withSnapshotHooks(action("snapshot"), action("pause"), action("resume"));
    if (fail === "none") await operation;
    else await expect(operation).rejects.toThrow(fail);
    expect(events).toEqual(fail === "pause" ? ["pause", "resume"] : ["pause", "snapshot", "resume"]);
  }
  await expect(
    withSnapshotHooks(
      async () => {},
      async () => {}
    )
  ).rejects.toThrow("both");
});

test("reconstruction rejects an undersized spool before download and constrains compression worker counts", () => {
  expect(() => requireSpoolSpace(".", Number.MAX_SAFE_INTEGER)).toThrow("spool needs");
  expect(compressionThreads("1")).toBe("-T1");
  expect(() => compressionThreads("0")).toThrow("between");
  expect(() => compressionThreads("2x")).toThrow("between");
});
