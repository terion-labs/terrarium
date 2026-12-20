import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertNewRestoreTargetIsUnused,
  mountRootfsDatasetForLxdRecover,
  prepareRootfsDirectoryForLxdRecover,
  rewriteRecoveredBackupMetadata
} from "./backup";

describe("backup restore metadata", () => {
  test("preserves VM firmware and provisioning state without rewriting application or profile data", () => {
    const source = { version: 2, instance: { name: "source", config: { "volatile.uuid": "old", "volatile.cloud-init.instance-id": "provisioned-id", "volatile.eth0.bus": "0000:06:00.0", "user.application": "source" }, devices: {} }, profiles: [{ name: "source", config: { "user.proxy": "keep-profile-value" } }], volumes: [{ name: "source", created_at: "2026-10-02T02:04:06.123456789Z" }] };
    const restored = rewriteRecoveredBackupMetadata(source, "source", "clone");
    expect(restored.instance).toEqual({ name: "clone", config: { "volatile.cloud-init.instance-id": "provisioned-id", "volatile.eth0.bus": "0000:06:00.0", "user.application": "source" }, devices: {} });
    expect(restored.profiles).toEqual(source.profiles);
    expect(restored.volumes).toEqual([{ name: "clone", created_at: "2026-10-02T02:04:06.123456789Z" }]);
    expect(source.instance.name).toBe("source");
  });

  test("renames restored LXD metadata and removes generated identity", () => {
    const rewritten = rewriteRecoveredBackupMetadata(
      {
        container: {
          name: "source",
          config: {
            "security.nesting": "true",
            "user.proxy": "https://source.example.com:8080",
            "volatile.eth0.hwaddr": "00:16:3e:53:6a:a5",
            "volatile.uuid": "original-uuid"
          },
          devices: {
            eth0: {
              type: "nic",
              name: "eth0",
              network: "lxdbr0",
              hwaddr: "00:16:3e:53:6a:a5"
            },
            root: {
              type: "disk",
              path: "/",
              pool: "terrarium"
            },
            "terrarium-proxy-http-8080-abcd1234": {
              type: "proxy",
              listen: "tcp:127.0.0.1:18081",
              connect: "tcp:127.0.0.1:8080"
            },
            "manual-host-proxy": {
              type: "proxy",
              listen: "tcp:0.0.0.0:9443",
              connect: "tcp:127.0.0.1:443"
            }
          }
        },
        snapshots: [
          {
            name: "source/snap0",
            config: {
              "user.proxy": "https://source.example.com:8080",
              "volatile.eth0.hwaddr": "00:16:3e:53:6a:a5"
            },
            devices: {
              "terrarium-proxy-http-8080-abcd1234": {
                type: "proxy",
                listen: "tcp:127.0.0.1:18081",
                connect: "tcp:127.0.0.1:8080"
              }
            }
          }
        ]
      },
      "source",
      "restored"
    );

    expect(rewritten.container).toEqual({
      name: "restored",
      config: {
        "security.nesting": "true"
      },
      devices: {
        eth0: {
          type: "nic",
          name: "eth0",
          network: "lxdbr0"
        },
        root: {
          type: "disk",
          path: "/",
          pool: "terrarium"
        }
      }
    });
    expect(rewritten.snapshots).toEqual([
      {
        name: "restored/snap0",
        config: {},
        devices: {}
      }
    ]);
  });
});

describe("backup restore rootfs datasets", () => {
  test("mounts an existing recovered child rootfs dataset instead of materializing it", async () => {
    const commands: string[] = [];

    await mountRootfsDatasetForLxdRecover(
      "terrarium/containers/restored/rootfs",
      "/var/snap/lxd/common/lxd/storage-pools/terrarium/containers/restored/rootfs",
      {
        run: async (cmd) => {
          commands.push(cmd.join(" "));
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        runRequired: async (cmd) => {
          commands.push(cmd.join(" "));
          return "";
        },
        directoryHasEntries: () => true
      }
    );

    expect(commands).toEqual([
      "mkdir -p /var/snap/lxd/common/lxd/storage-pools/terrarium/containers/restored/rootfs",
      "zfs unmount terrarium/containers/restored/rootfs",
      "zfs set mountpoint=/var/snap/lxd/common/lxd/storage-pools/terrarium/containers/restored/rootfs terrarium/containers/restored/rootfs",
      "zfs mount terrarium/containers/restored/rootfs"
    ]);
    expect(commands.some((cmd) => cmd.includes("rsync"))).toBe(false);
    expect(commands).not.toContain("zfs destroy -r terrarium/containers/restored/rootfs");
  });

  test("moves legacy flattened rootfs contents only when rootfs is not already populated", () => {
    const mountPath = mkdtempSync(join(tmpdir(), "terrarium-legacy-rootfs-"));
    try {
      writeFileSync(join(mountPath, "backup.yaml"), "container: {}\n");
      mkdirSync(join(mountPath, "etc"));
      writeFileSync(join(mountPath, "etc", "os-release"), "NAME=test\n");

      prepareRootfsDirectoryForLxdRecover(mountPath);

      expect(existsSync(join(mountPath, "backup.yaml"))).toBe(true);
      expect(existsSync(join(mountPath, "rootfs", "etc", "os-release"))).toBe(true);
      expect(readdirSync(join(mountPath, "rootfs"))).toEqual(["etc"]);
    } finally {
      rmSync(mountPath, { recursive: true, force: true });
    }
  });

  test("does not move parent dataset files when rootfs is already populated", () => {
    const mountPath = mkdtempSync(join(tmpdir(), "terrarium-child-rootfs-"));
    try {
      writeFileSync(join(mountPath, "backup.yaml"), "container: {}\n");
      mkdirSync(join(mountPath, "etc"));
      writeFileSync(join(mountPath, "etc", "parent-owned"), "kept in parent\n");
      mkdirSync(join(mountPath, "rootfs"));
      writeFileSync(join(mountPath, "rootfs", "child-owned"), "kept in child\n");

      prepareRootfsDirectoryForLxdRecover(mountPath);

      expect(existsSync(join(mountPath, "etc", "parent-owned"))).toBe(true);
      expect(existsSync(join(mountPath, "rootfs", "child-owned"))).toBe(true);
    } finally {
      rmSync(mountPath, { recursive: true, force: true });
    }
  });
});

describe("backup restore target safety", () => {
  test("rejects restore-as-new when the target LXD instance already exists", async () => {
    await expect(
      assertNewRestoreTargetIsUnused("victim", "terrarium/containers/victim", async (cmd) => {
        if (cmd.includes("/1.0/instances/victim?project=default")) {
          return { exitCode: 0, stdout: "Name: victim\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "not found" };
      })
    ).rejects.toThrow("target instance 'victim' already exists");
  });

  test("rejects restore-as-new when the target ZFS dataset already exists", async () => {
    const commands: string[] = [];

    await expect(
      assertNewRestoreTargetIsUnused("victim", "terrarium/containers/victim", async (cmd) => {
        commands.push(cmd.join(" "));
        if (cmd.join(" ") === "zfs list -H terrarium/containers/victim") {
          return { exitCode: 0, stdout: "terrarium/containers/victim\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "not found" };
      })
    ).rejects.toThrow("target dataset 'terrarium/containers/victim' already exists");

    expect(commands).toEqual([expect.stringContaining("/1.0/instances/victim?project=default"), "zfs list -H terrarium/containers/victim"]);
  });
});
