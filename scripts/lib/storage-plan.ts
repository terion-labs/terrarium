import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  activePools, assertPoolIdentity, DEFAULT_POOL, importedCandidates, localPool, POOL_DIR, rememberPool,
  savedPool, storageCommand, type PoolIdentity, type StorageCommand
} from "./local-pool";

export type Allocation = { mode: string; source: string; size: string };
type Device = {
  name: string;
  type: string;
  "maj:min": string;
  size: number;
  "log-sec": number;
  mountpoints: (string | null)[];
  ro: boolean;
  fstype: string | null;
  pttype: string | null;
  partuuid: string | null;
  wwn: string | null;
  serial: string | null;
  children?: Device[];
};
type Extent = { start: number; end: number; newTable: boolean };
type Target = {
  mode: "disk" | "partition";
  device: Device;
  disk: Device;
  sequence: string;
  extent?: Extent;
};
export type StoragePlan =
  | { action: "reuse"; identity: PoolIdentity }
  | { action: "create-file"; source: string; bytes: number }
  | { action: "create-pool"; target: Target };

export type StorageHost = {
  run: StorageCommand;
  saved: () => PoolIdentity | null;
  remember: (identity: PoolIdentity) => void;
  sequence: (disk: Device) => string;
  canonical: (path: string) => string;
  fileExists: (path: string) => boolean;
  createFile: (path: string, bytes: number) => void;
};

const system: StorageHost = {
  run: storageCommand,
  saved: savedPool,
  remember: rememberPool,
  sequence: disk => readFileSync(`/sys/dev/block/${disk["maj:min"]}/diskseq`, "utf8").trim(),
  canonical: realpathSync,
  fileExists: existsSync,
  createFile(path, bytes) {
    mkdirSync(POOL_DIR, { recursive: true, mode: 0o700 });
    // O_EXCL keeps an exported or concurrently created image intact, even if
    // the plan was prepared before it appeared.
    const fd = openSync(path, "wx", 0o600);
    try { ftruncateSync(fd, bytes); } finally { closeSync(fd); }
  }
};

const MiB = 1024 ** 2;
const MIN_SIZE = 256 * MiB;

export function storageBytes(value: string): number {
  const match = /^(\d+(?:\.\d+)?)([mgt])(?:i?b)?$/i.exec(value.trim());
  if (!match) throw new Error("Invalid --storage-size. Specify a size such as 32G or 512MiB.");
  const bytes = Math.ceil(Number(match[1]) * 1024 ** ("mgt".indexOf(match[2].toLowerCase()) + 2));
  if (!Number.isSafeInteger(bytes) || bytes < MIN_SIZE) throw new Error("Invalid --storage-size. Minimum is 256MiB.");
  return bytes;
}

function validDevice(device: Device): boolean {
  return /^\/dev\/[\w.-]+$/.test(device.name) && /^\d+:\d+$/.test(device["maj:min"]) &&
    Number.isSafeInteger(device.size) && device.size > 0 && device.ro === false &&
    ["fstype", "pttype", "partuuid"].every(key => Object.hasOwn(device, key)) &&
    Array.isArray(device.mountpoints) && device.mountpoints.every(point => point === null || point === "") &&
    !device.children?.length && !/raid|LVM|crypto|swap|zfs|mpath/i.test(device.fstype ?? "");
}

async function signatures(run: StorageCommand, path: string): Promise<string[]> {
  const { signatures } = JSON.parse(await run(["wipefs", "--no-act", "--json", "--output", "TYPE", path]));
  if (!Array.isArray(signatures) || !signatures.every(sig => typeof sig?.type === "string")) {
    throw new Error(`Cannot verify signatures on ${path}`);
  }
  return signatures.map(sig => sig.type);
}

type Partition = { node: string; start: number; size: number; uuid: string };
async function gpt(run: StorageCommand, disk: Device) {
  const { partitiontable: table } = JSON.parse(await run(["sfdisk", "--json", disk.name]));
  if (table?.device !== disk.name || table.label !== "gpt" || table.unit !== "sectors" ||
      table.sectorsize !== disk["log-sec"] || !Number.isSafeInteger(table.firstlba) || !Number.isSafeInteger(table.lastlba) ||
      table.firstlba < 1 || table.lastlba >= disk.size / table.sectorsize || !Array.isArray(table.partitions ?? [])) {
    throw new Error(`Cannot safely inspect GPT on ${disk.name}`);
  }
  const partitions: Partition[] = table.partitions ?? [];
  if (partitions.length !== (disk.children ?? []).length || partitions.some(part =>
    !part.uuid || !disk.children?.some(child => child.name === part.node && child.partuuid?.toLowerCase() === part.uuid.toLowerCase() &&
      part.size * table.sectorsize === child.size))) throw new Error(`Partition inventory changed on ${disk.name}`);
  let cursor = table.firstlba;
  const free: Extent[] = [];
  const alignment = MiB / table.sectorsize;
  const add = (last: number) => {
    const start = Math.ceil(cursor / alignment) * alignment;
    const end = Math.floor((last + 1) / alignment) * alignment - 1;
    if ((end - start + 1) * table.sectorsize >= MIN_SIZE) free.push({ start, end, newTable: false });
  };
  for (const part of partitions.sort((a, b) => a.start - b.start)) {
    if (!Number.isSafeInteger(part.start) || !Number.isSafeInteger(part.size) || part.size < 1 ||
        part.start < cursor || part.start + part.size - 1 > table.lastlba) {
      throw new Error(`Invalid or overlapping partition on ${disk.name}`);
    }
    add(part.start - 1);
    cursor = part.start + part.size;
  }
  add(table.lastlba);
  return { free, partitions };
}

async function inventory(run: StorageCommand): Promise<Device[]> {
  const columns = "NAME,TYPE,MAJ:MIN,SIZE,LOG-SEC,RO,MOUNTPOINTS,FSTYPE,PTTYPE,PARTUUID,WWN,SERIAL";
  const { blockdevices } = JSON.parse(await run(["lsblk", "-bJp", "-o", columns]));
  if (!Array.isArray(blockdevices) || !blockdevices.length) throw new Error("Empty block device inventory");
  const hasRoot = (device: Device): boolean => device.mountpoints?.includes("/") || !!device.children?.some(hasRoot);
  if (!blockdevices.some(hasRoot)) throw new Error("Cannot identify the root filesystem in the block device graph.");
  return blockdevices.map((disk: Device) => ({ ...disk, "log-sec": Number(disk["log-sec"]) })).filter((disk: Device) =>
    disk.type === "disk" && [512, 4096].includes(disk["log-sec"]) && !disk.fstype && !hasRoot(disk) &&
    validDevice({ ...disk, children: [] }) && (disk.children ?? []).every(child => child.type === "part" && validDevice(child))
  );
}

export async function blockTargets(host = system, active?: Map<string, string>): Promise<Target[]> {
  const result: Target[] = [];
  const members = new Set<string>();
  for (const pool of (active ?? await activePools(host.run)).keys()) {
    const status = await host.run(["zpool", "status", "-LP", pool]);
    const paths = Array.from(status.matchAll(/^\s*(\/\S+)\s+ONLINE\s/gm), match => match[1]);
    if (!paths.length) throw new Error(`Cannot verify vdevs of active pool ${pool}`);
    for (const path of paths) members.add(path);
  }
  for (const disk of await inventory(host.run)) {
    if (members.has(disk.name) || disk.children?.some(child => members.has(child.name))) continue;
    const sequence = host.sequence(disk);
    if (!/^\d+$/.test(sequence)) throw new Error(`Cannot identify ${disk.name} by disk sequence`);
    const types = await signatures(host.run, disk.name);
    const common = { disk, sequence, device: disk };
    if (!types.length && !disk.pttype && !disk.children?.length && disk.size >= MIN_SIZE) {
      result.push({ ...common, mode: "disk" });
      // Leave space for both GPT headers and the backup partition table.
      const start = MiB / disk["log-sec"];
      const end = Math.floor(disk.size / MiB - 1) * start - 1;
      if ((end - start + 1) * disk["log-sec"] >= MIN_SIZE) {
        result.push({ ...common, mode: "partition", extent: { start, end, newTable: true } });
      }
    } else if (disk.pttype === "gpt" && types.includes("gpt") && types.every(type => ["gpt", "PMBR"].includes(type))) {
      const { free } = await gpt(host.run, disk);
      for (const extent of free) result.push({ ...common, mode: "partition", extent });
      for (const device of disk.children ?? []) {
        if (!device.fstype && device.partuuid && device.size >= MIN_SIZE && !(await signatures(host.run, device.name)).length) {
          result.push({ ...common, mode: "partition", device });
        }
      }
    }
  }
  return result;
}

export function describeTarget(target: Target): string {
  const { disk, device, extent } = target;
  const size = extent ? (extent.end - extent.start + 1) * disk["log-sec"] : device.size;
  const intent = extent ? `new partition at sectors ${extent.start}–${extent.end}` : target.mode === "partition" ? "existing partition" : "whole disk";
  return `${device.name} (${intent}, ${(size / 1024 ** 3).toFixed(2)} GiB, ${disk.wwn || disk.serial || "diskseq " + target.sequence})`;
}

export async function planStorage(request: Allocation, host = system): Promise<StoragePlan> {
  const active = await activePools(host.run);
  const saved = host.saved();
  if (active.has(DEFAULT_POOL)) {
    if (!saved) throw new Error("Terrarium pool already exists. Use trm reconfigure to verify an existing installation.");
    const identity = await localPool(DEFAULT_POOL, host.run);
    assertPoolIdentity(identity, saved);
    if ((request.mode === "file") !== !identity.partuuid) throw new Error("Storage mode does not match the existing pool.");
    if (identity.partuuid && request.source !== "auto") {
      const path = host.canonical(request.source);
      if (path !== identity.source && path !== await host.run(["lsblk", "-npro", "PKNAME", identity.source])) {
        throw new Error("Requested device does not match the existing pool.");
      }
    }
    return { action: "reuse", identity };
  }
  const exported = await importedCandidates(host.run);
  if (saved || exported.length) {
    throw new Error(`Existing storage found (${exported.join(", ") || "recorded pool is missing"}). Check zpool import before installation.`);
  }
  const source = POOL_DIR + "/" + DEFAULT_POOL + ".img";
  if (host.fileExists(source)) throw new Error(`Existing storage image at ${source}. Recover the original pool before continuing.`);
  if (request.mode === "file") return { action: "create-file", source, bytes: storageBytes(request.size || "64G") };
  if (!["disk", "partition"].includes(request.mode) || !request.source) throw new Error("Provide --storage-mode and --storage-source.");
  const auto = request.source === "auto";
  const path = auto ? "" : host.canonical(request.source);
  const targets = (await blockTargets(host, active)).filter(target => target.mode === request.mode &&
    (auto ? !target.disk.pttype : target.device.name === path));
  if (targets.length !== 1) {
    throw new Error(`Expected one eligible ${request.mode} for ${request.source}, found ${targets.length}. Use a unique blank device ID or file mode.`);
  }
  const [target] = targets;
  if (target.extent && request.size) {
    const sectors = Math.ceil(storageBytes(request.size) / target.disk["log-sec"]);
    if (target.extent.start + sectors - 1 > target.extent.end) throw new Error("--storage-size exceeds available free space");
    target.extent.end = target.extent.start + sectors - 1;
  }
  return { action: "create-pool", target };
}

async function createPartition(target: Target, host: StorageHost): Promise<string> {
  const { disk, extent, sequence } = target;
  if (!extent) throw new Error("Missing reviewed free extent");
  await host.run(["parted", "-s", disk.name, ...(extent.newTable ? ["mklabel", "gpt"] : []),
    "mkpart", "terrarium-zfs", extent.start + "s", extent.end + "s"]);
  await host.run(["udevadm", "settle", "--timeout=30"]);
  const current = (await inventory(host.run)).find(item => item.name === disk.name);
  if (!current || host.sequence(current) !== sequence) throw new Error("Storage identity changed during partitioning.");
  const { partitions } = await gpt(host.run, current);
  const created = partitions.filter(part => part.start === extent.start && part.size === extent.end - extent.start + 1);
  if (created.length !== 1 || (disk.children ?? []).some(child => child.name === created[0].node) ||
      (await signatures(host.run, created[0].node)).length) {
    throw new Error("Cannot verify the newly allocated partition. Inspect the GPT before retrying.");
  }
  return created[0].node;
}

// No command for applying a saved plan. The only caller is the installer after
// authorization. Rebuild the entire plan, including kernel disk sequence, first.
export async function applyStorage(request: Allocation, reviewed: StoragePlan, host = system): Promise<PoolIdentity> {
  const plan = await planStorage(request, host);
  if (!isDeepStrictEqual(plan, reviewed)) throw new Error("Storage changed after review. No storage changes made. Review the new plan.");
  if (plan.action === "reuse") return plan.identity;
  let source: string;
  if (plan.action === "create-file") {
    source = plan.source;
    host.createFile(source, plan.bytes);
  } else {
    const target = plan.target;
    if (host.sequence(target.disk) !== target.sequence) throw new Error("Device changed before allocation");
    source = target.extent ? await createPartition(target, host) : target.device.name;
  }
  // Never force creation or clear labels, even on an approved target.
  await host.run(["zpool", "create", "-o", "ashift=12", "-O", "compression=zstd", "-O", "atime=off",
    "-O", "xattr=sa", "-O", "normalization=formD", "-m", "none", DEFAULT_POOL, source]);
  await host.run(["udevadm", "settle", "--timeout=30"]);
  const identity = await localPool(DEFAULT_POOL, host.run);
  if (plan.action === "create-pool" && plan.target.mode === "disk") {
    const parent = await host.run(["lsblk", "-npro", "PKNAME", identity.source]);
    if (parent !== source) throw new Error("New pool is on an unexpected device");
  } else if (identity.source !== source) throw new Error("Unexpected vdev after creating pool");
  host.remember(identity);
  return identity;
}
