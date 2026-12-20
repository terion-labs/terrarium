import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MountTable, atomicMountFile, mountId, parseManagedMounts, withMountLock } from "./managed-mount";
import { attachDisk, cifsOptions, normalizeShareAddress } from "./mount";
import { parseInstance } from "../lib/lxd-instance";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const address = "//server/share";
const first = "/srv/team-a";
const second = "/srv/team_a";
const change = { address, options: ["rw", "seal"], credentials: "username=temp\npassword=dummy\n" };
const other = "# unmanaged\nUUID=local / ext4 defaults 0 1\n\n";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "test-mount-"));
  roots.push(root);
  const fstab = join(root, "fstab");
  const directory = join(root, "secrets");
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(fstab, other, { mode: 0o640 });
  const read = () => readFileSync(fstab, "utf8");
  const mounted = new Set<string>();
  const sources = new Map<string, string>();
  const failures: string[] = [];
  const events: string[] = [];
  const legacy = (hostPath: string) => {
    const marker = "TERRARIUM MOUNT srv-team-a-server-share";
    const secret = join(directory, "srv-team-a-server-share.credentials");
    writeFileSync(
      fstab,
      read() +
        "# BEGIN " +
        marker +
        "\n" +
        address +
        " " +
        hostPath +
        " cifs rw,credentials=" +
        secret +
        " 0 0\n# END " +
        marker +
        "\n"
    );
    writeFileSync(secret, "old", { mode: 0o600 });
    mounted.add(hostPath);
    return secret;
  };
  const fail = (action: string) => {
    events.push(action);
    if (failures[0] !== action) return false;
    failures.shift();
    return true;
  };
  const run = async (args: string[]) => {
    const command = args[0]!,
      path = args.at(-1)!;
    const failed = fail(command);
    if (!failed) {
      if (command === "findmnt") {
        const row = { source: sources.get(path) ?? address, fstype: "cifs", target: path };
        return { exitCode: 0, stdout: JSON.stringify({ filesystems: [row] }), stderr: "" };
      }
      if (command === "mount") {
        mounted.add(path);
        sources.set(path, parseManagedMounts(read()).find((mount) => mount.hostPath === path)!.address);
      } else if (command === "umount") {
        sources.delete(path);
        mounted.delete(path);
      } else if (command !== "mountpoint") throw new Error("Unexpected command " + command);
    }
    return {
      exitCode: failed ? 1 : command === "mountpoint" && !mounted.has(path) ? 32 : 0,
      stderr: failed ? "simulated " + command : "",
      stdout: ""
    };
  };
  const table = () =>
    new MountTable(fstab, directory, run, (path, content, secret) => {
      if (fail(secret ? "credentials" : "fstab")) throw new Error("simulated write failure");
      atomicMountFile(path, content, secret);
    });
  return { table, read, events, failures, mounted, sources, fstab, directory, legacy };
}

test("same share with formerly colliding paths gets independent markers, private credentials and precise removal", async () => {
  const { table, read, fstab, mounted } = fixture();
  const before = statSync(fstab);
  const left = await table().change(first, change);
  // The filesystem can reuse the original inode after another replacement.
  expect(statSync(fstab).ino).not.toBe(before.ino);
  const right = await table().change(second, { ...change, credentials: "other" });
  expect(left.marker).not.toBe(right.marker);
  expect(statSync(fstab).mode & 0o777).toBe(before.mode & 0o777);
  expect(statSync(left.credentialsPath).mode & 0o777).toBe(0o600);
  expect(readFileSync(left.credentialsPath, "utf8")).toBe(change.credentials);
  expect(table().mounts.map((item) => item.hostPath)).toEqual([first, second]);
  await table().change(first);
  expect([...mounted]).toEqual([second]);
  expect(existsSync(left.credentialsPath)).toBeFalse();
  expect(readFileSync(right.credentialsPath, "utf8")).toBe("other");
  expect(read().startsWith(other)).toBeTrue();
  expect(mountId("/srv/Team")).not.toBe(mountId("/srv/team"));
  expect(mountId(first + "/")).toBe(mountId(first));
  expect(mountId(first.repeat(12) + "x")).not.toBe(mountId(first.repeat(12) + "y"));
});

test("legacy migration by exact host preserves credentials shared by another block until its own migration", async () => {
  const { table, legacy } = fixture();
  const original = legacy(first);
  legacy(second);
  const moved = await table().change(first, { address, options: ["rw", "uid=42"] });
  expect(table().mounts).toHaveLength(2);
  expect(readFileSync(moved.credentialsPath, "utf8")).toBe("old");
  expect(existsSync(original)).toBeTrue();
  await table().change(second, change);
  expect(existsSync(original)).toBeFalse();
  expect(table().mounts[0]?.options).toContain("uid=42");
});

for (const step of ["umount", "credentials", "fstab", "mount", "attach"]) {
  test("failed " + step + " leaves original mounted with prior fstab and credentials", async () => {
    const { table, failures, mounted, read, directory } = fixture();
    const original = await table().change(first, change);
    const before = read();
    failures.push(step);
    await expect(
      table().change(first, {
        ...change,
        address: "//server/new",
        credentials: "changed",
        attach: async () => {
          throw new Error("simulated attach");
        }
      })
    ).rejects.toThrow("simulated");
    expect(read()).toBe(before);
    expect(mounted.has(first)).toBeTrue();
    expect(readFileSync(original.credentialsPath, "utf8")).toBe(change.credentials);
    expect(readdirSync(directory)).toHaveLength(1);
  });
}

test("failed ownership remap attach restores original legacy file and reports failed remount", async () => {
  const { table, failures, mounted, read, directory, legacy } = fixture();
  const path = legacy(first);
  const before = read();
  await expect(
    table().change(first, {
      address,
      options: ["uid=3"],
      attach: async () => {
        failures.push("mount");
        throw new Error("attachment failed");
      }
    })
  ).rejects.toThrow(/attachment failed.*Rollback needs attention.*mount failed/);
  expect(read()).toBe(before);
  expect(mounted.size).toBe(0);
  expect(readFileSync(path, "utf8")).toBe("old");
  expect(readdirSync(directory)).toHaveLength(1);
});

test("failed attach on a new path removes new credentials and mount. Failed removal restores old state", async () => {
  const { table, read, mounted, directory, failures } = fixture();
  await expect(
    table().change(first, {
      ...change,
      attach: async () => {
        throw new Error("failed to attach");
      }
    })
  ).rejects.toThrow("attach");
  expect(read()).toBe(other);
  expect(mounted.size).toBe(0);
  expect(readdirSync(directory)).toBeEmpty();
  await table().change(first, change);
  const before = read();
  failures.push("fstab");
  await expect(table().change(first)).rejects.toThrow("write failure");
  expect(read()).toBe(before);
  expect(mounted.has(first)).toBeTrue();
});

test("rejects a competing fstab edit, unmanaged mount, malformed block and control characters", async () => {
  const { table, fstab, read, mounted, directory } = fixture();
  const stale = table();
  const otherMount = other + "//old/share " + first + " cifs rw 0 0\n";
  writeFileSync(fstab, otherMount);
  await expect(stale.change(first, change)).rejects.toThrow("outside");
  await expect(table().change(first, change)).rejects.toThrow("already owns");
  expect(read()).toBe(otherMount);
  mounted.add(second);
  await expect(table().change(second, change)).rejects.toThrow("already mounted");
  expect(readdirSync(directory)).toBeEmpty();
  expect(() => parseManagedMounts("# BEGIN TERRARIUM MOUNT broken\n")).toThrow("Invalid");
  await expect(table().change("/srv/test", { ...change, address: "//server/share\ninvalid" })).rejects.toThrow("Invalid");
  await table().change("/srv/test space", { ...change, address: "//server/Share Name" });
  expect(table().mounts[0]).toMatchObject({ hostPath: "/srv/test space", address: "//server/Share Name" });
});

test("concurrent editors cannot enter and failed command releases its lock", async () => {
  let locked = false;
  const lock = async () => {
    if (locked) return;
    locked = true;
    return async () => {
      locked = false;
    };
  };
  await expect(
    withMountLock(async () => {
      await expect(withMountLock(async () => {}, lock)).rejects.toThrow("running");
      throw new Error("failed");
    }, lock)
  ).rejects.toThrow("failed");
  expect(locked).toBeFalse();
});

test("failed VM write probe removes its own new disk only while instance and device still match", async () => {
  const disk = { type: "disk", source: first, path: "/mnt/data" };
  for (const state of ["ours", "changed", "existing"]) {
    const instance = parseInstance({
      name: "app",
      type: "virtual-machine",
      config: { "volatile.uuid": "A" },
      devices: state === "existing" ? { share: disk } : {}
    });
    const commands: string[][] = [];
    await expect(
      attachDisk(instance, "share", first, disk.path, async (args) => {
        commands.push(args);
        if (args.includes("query"))
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ...instance,
              config: { "volatile.uuid": state === "changed" ? "B" : "A" },
              devices: { share: disk }
            }),
            stderr: ""
          };
        return { exitCode: args.includes("exec") ? 1 : 0, stdout: "", stderr: "" };
      })
    ).rejects.toThrow("read and write");
    expect(commands.some((args) => args.includes("remove"))).toBe(state === "ours");
    expect(commands.some((args) => args.includes("add"))).toBe(state !== "existing");
  }
});

test("accepts server/share or //server/share and rejects malformed addresses", () => {
  expect(normalizeShareAddress("server/share")).toBe(address);
  expect(normalizeShareAddress(address)).toBe(address);
  for (const invalid of ["", "//", "//server/", "//server", "///share"]) {
    expect(() => normalizeShareAddress(invalid)).toThrow("share");
  }
});

test("CIFS defaults enforce host permission checks and root ownership unless mapped", () => {
  const defaults = cifsOptions({});
  expect(defaults).toEqual(
    expect.arrayContaining([
      "nosuid",
      "nodev",
      "noexec",
      "seal",
      "forceuid",
      "forcegid",
      "uid=0",
      "gid=0",
      "file_mode=0660",
      "dir_mode=0770"
    ])
  );
  expect(defaults).not.toContain("noperm");
  expect(cifsOptions({ uid: "42" }, { uid: "100", gid: "101" })).toEqual(expect.arrayContaining(["uid=42", "gid=101"]));
  expect(() => cifsOptions({ uid: "100,noperm" })).toThrow("numeric");
});

test("refuses submounts, foreign filesystems and a replacement mounted during a failed attachment", async () => {
  const { table, read, sources, events } = fixture();
  await table().change(first, change);
  const original = read();
  const managed = table().mounts[0]!;
  await table().assertShare(managed);
  await expect(table().assertShare(managed, first + "/submount")).rejects.toThrow("does not match");
  sources.set(first, "//other/private");
  await expect(table().assertShare(managed)).rejects.toThrow("does not match");
  await expect(table().change(first)).rejects.toThrow("does not match");
  expect(events).not.toContain("umount");
  sources.set(first, address);
  await expect(
    table().change(first, {
      ...change,
      attach: async () => {
        sources.set(first, "//other/private");
        throw new Error("attachment failed");
      }
    })
  ).rejects.toThrow(/Rollback needs attention.*does not match/);
  expect(events.filter((event) => event === "umount")).toHaveLength(1);
  expect(sources.get(first)).toBe("//other/private");
  expect(read()).toBe(original);
});
