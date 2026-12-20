// Linux integration with the real util-linux, GNU Parted, udev and OpenZFS.
// Create the backing device here so callers cannot supply a host disk.
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { prepareJoinStorage } from "../../../scripts/ctl/join-storage";
import { applyStorage, planStorage, type StorageHost } from "../../../scripts/lib/storage-plan";
import { activePools, DEFAULT_POOL, localPool, storageCommand } from "../../../scripts/lib/local-pool";

assert.equal(process.env.TRM_RECOVERY_RUNNER, "github-hosted");
assert.equal(process.platform, "linux");
const work = mkdtempSync("/tmp/trm-partition-");
const image = join(work, "test.img");
const alias = join(work, "by-id");
const run = storageCommand;
assert.equal((await activePools(run)).size, 0);
await run(["truncate", "-s", "40G", image]);
const loop = await run(["losetup", "--find", "--show", "--partscan", image]);
assert.match(loop, /^\/dev\/loop\d+$/);
const backing = () => assert.equal(readFileSync("/sys/class/block/" + loop.slice(5) + "/loop/backing_file", "utf8").trim(), image);
backing();
symlinkSync(loop, alias);
try {
  await run(["parted", "-s", loop, "mklabel", "gpt"]);
  await run(["parted", "-s", loop, "unit", "MiB", "mkpart", "primary", "ext4", "1", "2048"]);
  await run(["udevadm", "settle", "--timeout=30"]);
  const first = () => run(["lsblk", "-dnro", "PARTUUID,SIZE", loop + "p1"]);
  const before = await first();
  const host: StorageHost = {
    run: async args => {
      if (args[0] === "lsblk" && args[1] === "-bJp") {
        const { blockdevices } = JSON.parse(await run([...args, loop]));
        assert.equal(blockdevices.length, 1);
        const [disk] = blockdevices;
        assert.equal(disk.type, "loop");
        assert.equal(disk.name, loop);
        // Production ignores loop devices. Expose this one as a disk in
        // isolation with a synthetic, mounted root and no other real devices.
        disk.type = "disk";
        return JSON.stringify({ blockdevices: [disk, { type: "disk", mountpoints: ["/"] }] });
      }
      if (args[0] === "parted") {
        backing();
        assert.equal(args[2], loop);
        assert.equal(args[3], "mkpart");
      }
      if (args[0] === "zpool" && args[1] === "create") {
        backing();
        assert.equal(args.at(-1), loop + "p2");
      }
      return run(args);
    },
    saved: () => null,
    remember: identity => assert.equal(identity.source, loop + "p2"),
    sequence: disk => readFileSync("/sys/dev/block/" + disk["maj:min"] + "/diskseq", "utf8").trim(),
    canonical: realpathSync,
    fileExists: () => false,
    createFile: () => assert.fail("unexpected file allocation")
  };
  const request = { mode: "partition", source: alias, size: "32G" };
  const plan = await planStorage(request, host);
  assert.equal(plan.action, "create-pool");
  assert.ok(plan.target.extent);
  const identity = await applyStorage(request, plan, host);
  assert.equal(identity.source, loop + "p2");
  assert.equal(await first(), before);
  assert.equal(await run(["lsblk", "-bdnro", "SIZE", identity.source]), String(32 * 2 ** 30));
  assert.deepEqual(await localPool(DEFAULT_POOL, run), identity);
  // The first call registers the pool. A retry must accept that exact
  // registration without provisioning a second pool or changing its GUID.
  backing();
  await prepareJoinStorage(identity, true, run);
  await prepareJoinStorage(identity, true, run);
  assert.deepEqual(await localPool(DEFAULT_POOL, run), identity);
  backing();
  await run(["zpool", "destroy", DEFAULT_POOL]);
} finally {
  backing();
  await run(["losetup", "--detach", loop]);
}
