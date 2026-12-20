import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkedCommand, instanceComponents, snapshotInventory, snapshotSets } from "../../../scripts/lib/lxd-storage";
import { exportBackupSets, selectS3Chain, stageBackupSet, loadBackupManifests } from "../../../scripts/lib/s3-backup-sets";
import { withStagedRestore } from "../../../scripts/lib/restore-target";

const pool = process.env.TRM_RECOVERY_POOL!;
const work = process.env.TRM_RECOVERY_WORK!;
assert.equal(process.platform, "linux");
assert.equal(process.env.TRM_RECOVERY_RUNNER, "github-hosted");
assert.match(pool, /^trmci[0-9a-f]{32}$/);
assert.match(work, /\/terrarium-recovery\.[a-zA-Z0-9]+$/);
assert.equal(Bun.which("aws"), join(work, "bin", "aws"));
assert.equal(process.env.TERRARIUM_LXC_BIN, join(work, "bin", "lxc"));
assert.equal(process.env.TERRARIUM_STATE_DIR, join(work, "state"));
assert.equal((await checkedCommand(["zpool", "get", "-H", "-o", "value", "guid", pool])).trim(), process.env.TRM_RECOVERY_GUID);

const zfs = (...args: string[]) => checkedCommand(["zfs", ...args]);
const config = { terrarium_enable_s3: true, terrarium_s3_bucket: "recovery-fixture" };
const guest = "demo";
const parts = instanceComponents(pool, "virtual-machine", guest);
const metadata = parts[0]!.dataset;
const volume = parts[1]!.dataset;
const source = join(work, "source");
const restore = join(work, "restore");
mkdirSync(source);
await zfs("create", pool + "/virtual-machines");
await zfs("create", "-o", "mountpoint=" + source, metadata);
// The sibling is a native ZVOL, never exposed as a host block device.
await zfs("create", "-o", "volmode=none", "-V", "16M", volume);

async function snapshot(name: string) {
  writeFileSync(join(source, "payload"), "version-" + name);
  await zfs("snapshot", ...parts.map((part) => part.dataset + "@" + name));
  const points = snapshotSets(parts, await snapshotInventory());
  const point = points.find((item) => item.suffix === name)!;
  assert.equal(point.issue, undefined);
  assert.equal(point.parts.length, 2);
  await exportBackupSets(config);
  const chain = await selectS3Chain(config, guest, "@" + name);
  assert.deepEqual(
    chain.at(-1)!.components.map((part) => part.guid),
    point.parts.map((part) => part.guid)
  );
  return chain;
}

async function recover(name: string) {
  const chain = await selectS3Chain(config, guest, "@" + name);
  assert.equal(chain.at(-1)!.snapshot, name);
  const staged = await stageBackupSet(config, chain, chain.at(-1)!, pool);
  await withStagedRestore(staged.stagingRoot, async () => {
    const filesystem = staged.components.find((item) => item.role === "filesystem")!.dataset;
    await zfs("set", "mountpoint=legacy", filesystem);
    await checkedCommand(["mount", "-t", "zfs", "-o", "ro", filesystem, restore]);
    try {
      assert.equal(readFileSync(join(restore, "payload"), "utf8"), "version-" + name);
    } finally {
      await checkedCommand(["umount", restore]);
    }
  });
}

const a = await snapshot("A");
assert.equal(a.length, 1);
// Separate creation seconds even on coarse clocks.
await Bun.sleep(1100);
const b = await snapshot("B");
assert.deepEqual(
  b.map((item) => item.snapshot),
  ["A", "B"]
);
await Bun.sleep(1100);
const c = await snapshot("C");
assert.deepEqual(
  c.map((item) => item.snapshot),
  ["A", "B", "C"]
);
for (const part of parts) await zfs("destroy", part.dataset + "@C");
await zfs("snapshot", metadata + "@partial");
const incomplete = snapshotSets(parts, await snapshotInventory()).find((item) => item.suffix === "partial");
assert.equal(incomplete?.issue, "missing sibling");
// Export must return to B after pruning C locally. Neither published B nor C may change.
await exportBackupSets(config);
assert.equal((await loadBackupManifests(config, guest)).length, 3);
assert.deepEqual(await selectS3Chain(config, guest, "@B"), b);
assert.deepEqual(await selectS3Chain(config, guest, "@C"), c);
await recover("B");
await recover("C");
assert.equal(readFileSync(join(source, "payload"), "utf8"), "version-C");

// Same-length corruption bypasses size checks but must fail the actual streaming checksum.
const last = c.at(-1)!;
const key = last.components[1]!.object_key;
const bytes = readFileSync(join(work, "store", key));
bytes[0] ^= 1;
writeFileSync(join(work, "store", key), bytes);
await assert.rejects(stageBackupSet(config, c, last, pool), /checksum or size mismatch/);
assert.doesNotMatch(await zfs("list", "-H", "-r", "-o", "name", pool), /terrarium-(send|restore)-/);
const holds = await zfs("list", "-H", "-r", "-t", "snapshot", "-o", "userrefs", pool);
assert.ok(
  holds
    .trim()
    .split("\n")
    .every((value) => value === "0")
);
console.log("Verified native ZFS pairing, full and incremental recovery, retry, checksums and staging cleanup");
