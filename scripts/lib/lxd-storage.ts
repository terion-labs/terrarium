import { matchingPoints } from "./restore-point";
import { runAllowFailure, shellEscape, type CommandOptions } from "./common";
import { randomUUID } from "node:crypto";
import { lxcCommand, record, vmCapability, type InstanceType, type LxdInstance } from "./lxd-instance";

export type StorageComponent = { role: "filesystem" | "block"; dataset: string };
export type InstanceStorage = { pool: string; root: string; type: InstanceType; components: StorageComponent[] };
export type SnapshotComponent = StorageComponent & { snapshot: string; guid: string; txg: string; created?: string };

export async function checkedCommand(args: string[], options: CommandOptions = {}): Promise<string> {
  const result = await runAllowFailure(args, options);
  if (result.exitCode && args[0] === "aws") throw new Error(`S3 command failed (AWS CLI exit ${result.exitCode})`);
  if (result.exitCode !== 0) throw new Error(`${args[0]} failed (${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`);
  return result.stdout;
}

export function instanceComponents(root: string, type: InstanceType, name: string): StorageComponent[] {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(name)) throw new Error(`Invalid LXD instance name: ${name}`);
  const dataset = `${root}/${type === "virtual-machine" ? "virtual-machines" : "containers"}/${name}`;
  return [{ role: "filesystem", dataset }, ...(type === "virtual-machine" ? [{ role: "block" as const, dataset: `${dataset}.block` }] : [])];
}

export async function physicalZfsRoot(pool: string): Promise<string> {
  const host = await vmCapability();
  const info = record(JSON.parse(await lxcCommand(["query", `/1.0/storage-pools/${encodeURIComponent(pool)}${host.clustered ? `?target=${encodeURIComponent(host.member)}` : ""}`], { timeoutMs: 15_000 })), "LXD storage pool");
  if (info.driver !== "zfs") throw new Error(`Pool ${pool} uses ${info.driver}; Terrarium snapshots and replication require ZFS`);
  const config = record(info.config, "LXD storage config");
  const root = String(config["zfs.pool_name"] || config.source || pool);
  if (!/^[a-zA-Z][a-zA-Z0-9_.:/-]*$/.test(root) || root.includes("@")) throw new Error(`Pool ${pool} did not advertise a valid physical ZFS dataset`);
  await checkedCommand(["zfs", "list", "-H", "-o", "name", root]);
  return root;
}

export async function instanceStorage(instance: LxdInstance, pools = new Map<string, string>()): Promise<InstanceStorage> {
  const disk = Object.values(instance.expanded_devices).find((device) => device.type === "disk" && device.path === "/");
  if (!disk?.pool) throw new Error(`${instance.name}: no root storage pool found`);
  const root = pools.get(disk.pool) ?? await physicalZfsRoot(disk.pool);
  pools.set(disk.pool, root);
  const components = instanceComponents(root, instance.type, instance.name);
  for (const component of components) {
    const type = (await checkedCommand(["zfs", "get", "-H", "-o", "value", "type", component.dataset])).trim();
    if (type !== (component.role === "block" ? "volume" : "filesystem")) throw new Error(`${component.dataset}: unexpected ZFS type ${type}`);
    if (instance.type === "virtual-machine") {
      const datasets = (await checkedCommand(["zfs", "list", "-H", "-r", "-t", "filesystem,volume", "-o", "name", component.dataset])).trim().split("\n");
      if (datasets.length !== 1) throw new Error(`${component.dataset}: unexpected child datasets in the LXD VM storage layout; refusing an incomplete backup`);
    }
  }
  return { pool: disk.pool, root, type: instance.type, components };
}

/** ZFS scripting mode separates columns with tabs. A dataset name can contain spaces. */
export function zfsColumns(line: string) {
  return line.includes("\t") ? line.split("\t") : line.trim().split(/\s+/);
}

type IndexedSnapshot = Omit<SnapshotComponent, "role"> & { received: boolean };
export type SnapshotIndex = Map<string, Map<string, IndexedSnapshot>>;

export function indexSnapshots(rows: string): SnapshotIndex {
  const index: SnapshotIndex = new Map();
  for (const line of rows.trim().split("\n")) {
    if (!line.trim()) continue;
    const [snapshot, guid, localTxg, sourceTxg, seconds] = zfsColumns(line);
    const received = !!sourceTxg && sourceTxg !== "-";
    const txg = received ? sourceTxg : localTxg;
    const [dataset,suffix] = (snapshot ?? "").split("@");
    if (!dataset || !suffix || !guid || !txg || !/^\d+$/.test(guid) || !/^\d+$/.test(txg)) throw new Error("Invalid ZFS snapshot inventory");
    const points = index.get(dataset) ?? new Map<string, IndexedSnapshot>();
    points.set(suffix, {dataset, snapshot:snapshot!, guid, txg, received, ...(seconds ? {created:new Date(Number(seconds)*1000).toISOString()} : {})});
    index.set(dataset, points);
  }
  return index;
}

export async function snapshotInventory() {
  return indexSnapshots(await checkedCommand(["zfs", "list", "-H", "-p", "-t", "snapshot", "-o", "name,guid,createtxg,org.terrarium:source-txg,creation", "-s", "creation", "-s", "createtxg"]));
}

export function snapshotSets(components: StorageComponent[], index: SnapshotIndex) {
  const suffixes = new Set(components.flatMap(part => [...(index.get(part.dataset)?.keys() ?? [])]));
  return [...suffixes].map(suffix => {
    const parts: SnapshotComponent[] = [];
    const transactions = new Set<string>();
    for (const {dataset,role} of components) {
      const item = index.get(dataset)?.get(suffix);
      if (!item) continue;
      // A partially marked replica can have a local TXG equal to its sibling's original TXG.
      const { received, ...part } = item;
      transactions.add((received ? "source:" : "local:") + part.txg);
      parts.push({ ...part, role });
    }
    const issue = parts.length !== components.length ? "missing sibling" :
      transactions.size !== 1 ? "transaction mismatch" : undefined;
    return {suffix,parts,issue,created:parts[0]!.created};
  });
}

export function selectCompleteSnapshot(components: StorageComponent[], rows:string | SnapshotIndex, match = "", skipFrequent = false): SnapshotComponent[] {
  const index = typeof rows === "string" ? indexSnapshots(rows) : rows;
  const sets = snapshotSets(components,index).filter(set => !skipFrequent || !/(^|_)frequently$/.test(set.suffix));
  const candidates = matchingPoints(sets,match,set => ({id:components[0]!.dataset+"@"+set.suffix,suffix:set.suffix,timestamp:set.created}));
  return candidates.filter(set => !set.issue).at(-1)?.parts ?? [];
}

export async function completeSnapshot(storage: InstanceStorage, match = "", skipFrequent = false): Promise<SnapshotComponent[]> {
  return selectCompleteSnapshot(storage.components,await snapshotInventory(),match,skipFrequent);
}

/** Names can be removed and reused between inventory and acquiring holds. */
export async function verifyHeldSnapshots(parts: Pick<SnapshotComponent,"snapshot"|"guid">[], run = checkedCommand) {
  for (let i=0; i<parts.length; i+=128) {
    const batch = parts.slice(i,i+128);
    const rows = await run(["zfs","get","-H","-p","-o","name,value","guid", ...batch.map(part => part.snapshot)]);
    const guids = new Map(rows.trim().split("\n").map(line => zfsColumns(line) as [string,string]));
    for (const part of batch) if (guids.get(part.snapshot) !== part.guid) throw new Error(`${part.snapshot} changed before the hold was acquired`);
  }
}

/** Flatten external image origins while retaining native LXD snapshots and child filesystems. */
export async function withIndependentFullStream<T>(snapshot: SnapshotComponent, root: string, work: (send: string[]) => Promise<T>): Promise<T> {
  const suffix = snapshot.snapshot.split("@")[1]!;
  const stagingRoot = `${root}/terrarium-send-${randomUUID()}`;
  await checkedCommand(["zfs", "create", "-o", "mountpoint=none", stagingRoot]);
  try {
    const rows = (await checkedCommand(["zfs", "list", "-H", "-r", "-t", "filesystem,volume", "-o", "name,type", snapshot.dataset])).trim().split("\n");
    for (const row of rows) {
      const [dataset, type] = zfsColumns(row) as [string, string];
      const snapshots = (await checkedCommand(["zfs", "list", "-H", "-p", "-r", "-t", "snapshot", "-o", "name", "-s", "createtxg", dataset])).trim().split("\n").filter((name) => name.startsWith(`${dataset}@`));
      const selected = snapshots.indexOf(`${dataset}@${suffix}`);
      if (selected < 0) throw new Error(`${dataset}: full recursive backup is missing snapshot ${suffix}`);
      const first = snapshots[0]!;
      const destination = `${stagingRoot}/data${dataset.slice(snapshot.dataset.length)}`;
      const receive = ["zfs", "receive", "-u", "-o", type === "volume" ? "volmode=none" : "mountpoint=none", destination];
      const transfer = async (send: string[]) => checkedCommand(["bash", "-c", `set -o pipefail; ${send.map(shellEscape).join(" ")} | ${receive.map(shellEscape).join(" ")}`]);
      await withSnapshotHolds(snapshots.slice(0, selected + 1), async () => {
        await transfer(["zfs", "send", "-p", first]);
        if (selected > 0) await transfer(["zfs", "send", "-p", "-I", first, `${dataset}@${suffix}`]);
      });
    }
    return await work(["zfs", "send", "-R", `${stagingRoot}/data@${suffix}`]);
  } finally {
    const cleanup = await runAllowFailure(["zfs", "destroy", "-r", stagingRoot]);
    if (cleanup.exitCode !== 0) console.warn(`Could not remove full-backup staging ${stagingRoot}: ${cleanup.stderr.trim()}`);
  }
}

/** Recursive holds protect descendants and both sibling VM datasets from pruning during a transfer. */
export async function withSnapshotHolds<T>(snapshots: string[], work: () => Promise<T>): Promise<T> {
  const tag = `terrarium-${process.pid}-${crypto.randomUUID()}`;
  const held: string[] = [];
  try {
    for (const snapshot of [...new Set(snapshots)]) {
      await checkedCommand(["zfs", "hold", "-r", tag, snapshot]);
      held.push(snapshot);
    }
    return await work();
  } finally {
    for (const snapshot of held.reverse()) {
      const result = await runAllowFailure(["zfs", "release", "-r", tag, snapshot]);
      if (result.exitCode !== 0) console.warn(`Could not release ${tag} on ${snapshot}: ${result.stderr.trim()}`);
    }
  }
}
