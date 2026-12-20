import { describe, expect, test } from "bun:test";
import { applyStorage, planStorage, type StorageHost } from "./storage-plan";
import { localPool, verifyLxdPool, verifyStorage, type PoolIdentity } from "./local-pool";
import { preflightJoinStorage, prepareJoinStorage } from "../ctl/join-storage";

const disk = { mode: "disk", source: "auto", size: "" };
const identity = { pool: "terrarium", guid: "12125210977523224727", source: "/dev/sdb3", partuuid: "caab-3" };
const GiB = 1024 ** 3;
function device(name: string, id: number) {
  return { name, type: "disk", "maj:min": "8:" + id, size: 32 * GiB, "log-sec": "512", ro: false, mountpoints: [null] as (string | null)[],
    fstype: null as string | null, pttype: null as string | null, partuuid: null as string | null, wwn: "wwn" + id, serial: null, children: [] as object[] };
}
function fixture() {
  const root = { ...device("/dev/sda", 0), children: [{ type: "mpath", children: [{ type: "lvm", mountpoints: ["/"] }] }] };
  const secondary = device("/dev/sdb", 16);
  const state = {
    devices: [root, secondary], seq: "185", recorded: null as PoolIdentity | null, pool: "", exported: "",
    vdev: "/dev/sdb1", sig: [] as string[], fail: "", history: [] as string[], writes: [] as string[],
    partitions: [] as { node: string; start: number; size: number; uuid: string }[],
    datasets: "terrarium\tfilesystem\nterrarium/custom\tfilesystem", instances: [] as object[], volumes: [] as object[], lxdSource: "terrarium"
  };
  function partition(index: number, start: number, size: number, fstype: string | null = null) {
    secondary.pttype = "gpt";
    const node = secondary.name + index;
    const uuid = "caab-" + index;
    state.partitions.push({ node, start, size, uuid });
    secondary.children.push({ ...device(node, 16 + index), type: "part", size: size * 512, partuuid: uuid, fstype });
  }
  function installed() {
    state.pool = identity.pool;
    state.vdev = identity.source;
    state.recorded = identity;
  }
  const host: StorageHost = {
    sequence: () => state.seq, saved: () => state.recorded, canonical: path => path,
    fileExists: () => false, createFile: (path, bytes) => state.writes.push(`file ${path} ${bytes}`),
    remember: data => { state.recorded = data; },
    async run(args) {
      const request = args.join(" ");
      const path = args.at(-1)!;
      state.history.push(request);
      if (state.fail && request.startsWith(state.fail)) throw new Error("command timed out");
      switch (args[0]) {
        case "zpool":
          if (args[1] === "list") return state.pool ? `${state.pool}\t${identity.guid}\tONLINE` : "";
          if (args[1] === "import") return state.exported;
          if (args[1] === "status") return `pool: ${state.pool}\n  ${state.vdev} ONLINE 0 0 0`;
          if (args[1] === "create") {
            state.writes.push(request);
            state.pool = identity.pool;
            state.vdev = path === "/dev/sdb" ? "/dev/sdb1" : path;
            return "";
          }
          break;
        case "zfs": if (args[1] === "list") return state.datasets; break;
        case "lsblk":
          if (args.includes("PARTUUID")) return "caab-" + path.slice(-1);
          if (args.includes("PKNAME")) return secondary.name;
          return JSON.stringify({ blockdevices: state.devices });
        case "wipefs":
          if (!args.includes("--no-act")) break;
          return JSON.stringify({ signatures: (secondary.pttype && path === secondary.name ? ["gpt", "PMBR"] : state.sig).map(type => ({ type })) });
        case "sfdisk":
          if (args[1] !== "--json") break;
          return JSON.stringify({ partitiontable: { device: secondary.name, label: "gpt", unit: "sectors", sectorsize: 512,
            firstlba: 2048, lastlba: secondary.size / 512 - 34, partitions: state.partitions } });
        case "parted":
          state.writes.push(request);
          const start = parseInt(args.at(-2)!);
          partition(3, start, parseInt(path) - start + 1);
          return "";
        case "udevadm": return "";
      }
      if (args[1] === "query") {
        if (path === "/1.0") return JSON.stringify({ environment: { server_clustered: false } });
        if (path === "/1.0/storage-pools") return '["/1.0/storage-pools/terrarium"]';
        if (path === "/1.0/storage-pools/terrarium") return JSON.stringify({ name: identity.pool, driver: "zfs", config: { source: state.lxdSource, "zfs.pool_name": identity.pool } });
        if (path === "/1.0/instances?recursion=1&all-projects=true") return JSON.stringify(state.instances);
        if (path === "/1.0/storage-pools/terrarium/volumes?recursion=1&all-projects=true") return JSON.stringify(state.volumes);
      }
      state.writes.push(request);
      throw new Error("Unexpected command " + request);
    }
  };
  return { state, host, installed, secondary, partition };
}

describe("allocation requires fresh, unambiguous proof", () => {
  test.each(["zpool list", "zpool import", "lsblk", "wipefs"])("failed %s blocks installation", async failure => {
    const { host, state } = fixture();
    state.fail = failure;
    await expect(planStorage(disk, host)).rejects.toThrow("timed out");
    expect(state.writes).toEqual([]);
  });

  test.each(["root", "mounted", "holders", "LVM", "RAID", "ZFS", "active", "ambiguous"])("rejects %s", async risk => {
    const { host, state, secondary } = fixture();
    if (risk === "mounted") secondary.mountpoints = ["/mnt/backup"];
    if (risk === "holders") secondary.children.push({ type: "crypt" });
    if (risk === "LVM") secondary.fstype = "LVM2_member";
    if (risk === "RAID") secondary.fstype = "linux_raid_member";
    if (risk === "ZFS") state.sig = ["zfs_member"];
    if (risk === "active") { state.pool = "other"; state.vdev = secondary.name; }
    if (risk === "ambiguous") state.devices.push(device("/dev/sdc", 32));
    const source = risk === "root" ? "/dev/sda" : risk === "ambiguous" ? "auto" : secondary.name;
    await expect(planStorage({ ...disk, source }, host)).rejects.toThrow("Expected one eligible");
    if (risk !== "root") await expect(planStorage(disk, host)).rejects.toThrow("Expected one eligible");
    expect(state.writes).toEqual([]);
  });

  test("exported pool is discovered on both install and reconfigure without importing it", async () => {
    const { host, state } = fixture();
    state.exported = "   pool: terrarium\n  state: ONLINE";
    await expect(planStorage(disk, host)).rejects.toThrow("Existing storage");
    await expect(verifyStorage(identity.pool, true, host.run, identity)).rejects.toThrow("Discovery found terrarium");
    expect(state.writes).toEqual([]);
  });

  test("device replacement at the reviewed path blocks creation even with identical lsblk metadata", async () => {
    const { host, state } = fixture();
    const plan = await planStorage(disk, host);
    state.seq = "186";
    await expect(applyStorage(disk, plan, host)).rejects.toThrow("Storage changed");
    expect(state.writes).toEqual([]);
  });

  test("one eligible disk is checked twice, created without force, recorded and reused", async () => {
    const { host, state } = fixture();
    const plan = await planStorage(disk, host);
    expect(state.writes).toEqual([]);
    const actual = await applyStorage(disk, plan, host);
    expect(actual.source).toBe("/dev/sdb1");
    expect(state.recorded).toEqual(actual);
    expect(state.history.filter(cmd => cmd.startsWith("wipefs"))).toHaveLength(2);
    expect(await planStorage(disk, host)).toEqual({ action: "reuse", identity: actual });
    await expect(applyStorage(disk, plan, host)).rejects.toThrow("Storage changed");
    expect(state.writes).toHaveLength(1);
    expect(state.writes[0]).toMatch(/^zpool create .* terrarium \/dev\/sdb$/);
    expect(state.writes[0]).not.toInclude(" -f ");
  });

  test("existing backing file is never opened or truncated", async () => {
    const { host, state } = fixture();
    const file = { mode: "file", source: "", size: "32G" };
    const plan = await planStorage(file, host);
    host.fileExists = () => true;
    await expect(applyStorage(file, plan, host)).rejects.toThrow("Existing storage image");
    expect(state.writes).toEqual([]);
  });

  test("free GPT extent yields partition 3, and join keeps it without touching partition 1", async () => {
    const { host, state, partition } = fixture();
    partition(1, 2048, 4096, "ext4");
    partition(2, 6144, 4096, "ext4");
    const request = { mode: "partition", source: "/dev/sdb", size: "8G" };
    await expect(planStorage({ ...request, source: "auto" }, host)).rejects.toThrow("Expected one eligible");
    const plan = await planStorage(request, host);
    expect(await applyStorage(request, plan, host)).toEqual(identity);
    expect(state.writes).toHaveLength(2);
    expect(state.writes[0]).toMatch(/^parted -s \/dev\/sdb mkpart terrarium-zfs 10240s /);
    expect(state.writes[1]).toEndWith(" terrarium /dev/sdb3");
    expect(await preflightJoinStorage(identity.pool, host.run, state.recorded)).toEqual(identity);
    expect(state.writes).toHaveLength(2);
    expect(state.history.join("\n")).not.toInclude("/dev/sdb1");
  });
});

describe("member-local storage ownership", () => {
  test("a new path with the same PARTUUID is accepted but a replaced GUID is rejected", async () => {
    const { host, state, installed } = fixture();
    installed();
    state.vdev = "/dev/sdc3";
    expect((await verifyStorage(identity.pool, false, host.run, identity)).source).toBe("/dev/sdc3");
    await expect(prepareJoinStorage(identity, false, host.run)).rejects.toThrow("path changed after review");
    await expect(verifyStorage(identity.pool, true, host.run, { ...identity, guid: "42" })).rejects.toThrow("identity changed");
    state.fail = "zpool list";
    await expect(localPool(identity.pool, host.run)).rejects.toThrow("timed out");
    expect(state.writes).toEqual([]);
  });

  test("a prepared member registers the verified pool outside LXD join rollback and tolerates retry", async () => {
    const { host, state, installed } = fixture();
    installed();
    const run = async (args: string[]) => {
      if (args.at(-1) === "/1.0/storage-pools" && !state.writes.length) return "[]";
      if (args.includes("create")) {
        state.writes.push(args.slice(1).join(" "));
        state.datasets += "\nterrarium/custom\tfilesystem";
        return "";
      }
      return host.run(args);
    };
    await expect(preflightJoinStorage(identity.pool, run, identity, true)).rejects.toThrow("only its empty root");
    state.datasets = "terrarium\tfilesystem";
    expect(await preflightJoinStorage(identity.pool, run, identity, true)).toEqual(identity);
    expect(state.writes).toEqual([]);
    await prepareJoinStorage(identity, true, run);
    await prepareJoinStorage(identity, true, run);
    expect(state.writes).toEqual(["--project default storage create terrarium zfs source=terrarium"]);
    state.volumes.push({ name: "db" });
    await expect(prepareJoinStorage(identity, true, run)).rejects.toThrow("volumes");
  });

  test("clustered storage must use the local member's live registration", async () => {
    const { host, state } = fixture();
    const env = { server_clustered: true, server_name: "member-2" };
    const run = (args: string[]) => {
      expect(args.at(-1)).toBe("/1.0/storage-pools/terrarium?target=member-2");
      return host.run([...args.slice(0, -1), "/1.0/storage-pools/terrarium"]);
    };
    await expect(verifyLxdPool(identity.pool, run, { server_clustered: true })).rejects.toThrow("identify");
    expect(await verifyLxdPool(identity.pool, run, env)).toEqual(env);
    state.lxdSource = "wrong";
    await expect(verifyLxdPool(identity.pool, run, env)).rejects.toThrow("does not own");
  });

  test.each(["IdP", "volume", "snapshot", "dataset", "ownership", "PARTUUID", "missing"])("blocks join before mutations for %s", async risk => {
    const { host, state, installed } = fixture();
    installed();
    if (risk === "IdP") state.instances.push({ name: "terrarium-idp" });
    if (risk === "volume") state.volumes.push({ name: "database", project: "another" });
    if (risk === "snapshot") state.datasets += "\nterrarium/custom@saved\tsnapshot";
    if (risk === "dataset") state.datasets += "\nterrarium/misc\tfilesystem";
    if (risk === "ownership") state.lxdSource = "another";
    if (risk === "PARTUUID") state.vdev = "/dev/sdb1";
    if (risk === "missing") state.recorded = null;
    await expect(preflightJoinStorage(identity.pool, host.run, state.recorded)).rejects.toThrow();
    expect(state.writes).toEqual([]);
  });
});
