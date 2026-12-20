import { password } from "@inquirer/prompts";
import { existsSync, statSync, realpathSync, mkdirSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { heading, label, success, value } from "./context";
import { runAllowFailure } from "../lib/common";
import {
  lxcArgs,
  lxcCommand,
  readInstance,
  listInstances,
  vmCapability,
  waitForInstanceReady,
  type LxdInstance
} from "../lib/lxd-instance";
import { MountTable, mountId, withMountLock } from "./managed-mount";

/** Options that control how a host SMB/CIFS mount is presented on the Terrarium host. */
export type MountAddOptions = {
  passwordFile?: string;
  uid?: string;
  gid?: string;
  fileMode?: string;
  dirMode?: string;
  seal?: boolean;
  instance?: string;
  instancePath?: string;
  device?: string;
};

export const DEFAULT_CIFS_UID = "0";
export const DEFAULT_CIFS_GID = "0";
export const DEFAULT_CIFS_FILE_MODE = "0660";
export const DEFAULT_CIFS_DIR_MODE = "0770";
export const DEFAULT_INSTANCE_MOUNT_ROOT = "/mnt";

type MountAttachOptions = {
  instancePath?: string;
  device?: string;
};

type LxdIdmapEntry = Record<string, unknown>;

type InstanceRootIdmap = {
  uid: string;
  gid: string;
};

/** Normalizes supported mount protocol aliases down to the real Linux fstype. */
function normalizeMountProtocol(protocol: string): "cifs" {
  const normalized = protocol.trim().toLowerCase();
  if (normalized === "cifs" || normalized === "smb") {
    return "cifs";
  }
  throw new Error("mount protocol must be smb or cifs");
}

/** Ensures SMB share addresses always use the canonical `//server/share` format. */
export function normalizeShareAddress(address: string): string {
  const trimmed = address.trim();
  if (!trimmed) {
    throw new Error("share address is required");
  }
  const normalized = trimmed.startsWith("//") ? trimmed : `//${trimmed.replace(/^\/+/, "")}`;
  const [, server = "", share = ""] = normalized.match(/^\/\/([^/]+)\/([^/]+)/) ?? [];
  if (!server || !share) {
    throw new Error("share address must include a server and share name, for example //server/share");
  }
  return normalized;
}

/** Prevents users from accidentally creating relative mount points on the host. */
function requireAbsoluteHostPath(hostPath: string): string {
  const trimmed = hostPath.trim();
  if (!trimmed.startsWith("/")) {
    throw new Error("host path must be absolute");
  }
  const path = resolve(trimmed);
  if (path === "/" || /[\x00-\x1f]/.test(trimmed)) throw new Error("Choose a non-root mount directory without control characters");
  if (existsSync(path) && realpathSync(path) !== path) throw new Error("Use the canonical mount directory " + realpathSync(path));
  return path;
}

function normalizeInstanceName(instance: string): string {
  const trimmed = instance.trim();
  if (!trimmed) {
    throw new Error("LXD instance name is required");
  }
  return trimmed;
}

function requireAbsoluteInstancePath(instancePath: string): string {
  const trimmed = instancePath.trim();
  if (!trimmed.startsWith("/")) {
    throw new Error("instance mount path must be absolute");
  }
  return trimmed;
}

function normalizeNumericMountOption(value: string | undefined, fallback: string, label: string): string {
  const normalized = (value || fallback).trim();
  if (!/^\d+$/.test(normalized)) {
    throw new Error(`${label} must be numeric`);
  }
  return normalized;
}

function normalizeModeOption(value: string | undefined, fallback: string, label: string): string {
  const normalized = (value || fallback).trim();
  if (!/^[0-7]{3,4}$/.test(normalized)) {
    throw new Error(`${label} must be an octal mode such as ${fallback}`);
  }
  return normalized;
}

/** Human-readable LXD device labels only. File identity uses the complete host path. */
function slugifyMountName(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "mount"
  );
}

function defaultInstancePath(hostPath: string): string {
  const name = basename(hostPath);
  return `${DEFAULT_INSTANCE_MOUNT_ROOT}/${name}`;
}

function defaultDeviceName(hostPath: string): string {
  return `terrarium-${slugifyMountName(hostPath).slice(0, 35)}-${mountId(hostPath).slice(3, 19)}`;
}

function normalizeDeviceName(device: string | undefined, hostPath: string): string {
  const normalized = slugifyMountName(device || defaultDeviceName(hostPath)).slice(0, 63);
  if (!normalized) {
    throw new Error("LXD disk device name is required");
  }
  return normalized;
}

function idmapBool(entry: LxdIdmapEntry, key: "Isuid" | "Isgid"): boolean {
  const lowerKey = key.toLowerCase();
  return Boolean(entry[key] ?? entry[lowerKey]);
}

function idmapNumber(entry: LxdIdmapEntry, key: "Hostid" | "Nsid" | "Maprange"): number | undefined {
  const lowerKey = key.toLowerCase();
  const value = entry[key] ?? entry[lowerKey];
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return Number(value);
  }
  return undefined;
}

function rootHostIdFromIdmap(entries: LxdIdmapEntry[], kind: "uid" | "gid"): string | undefined {
  for (const entry of entries) {
    if (!idmapBool(entry, kind === "uid" ? "Isuid" : "Isgid")) {
      continue;
    }
    const hostId = idmapNumber(entry, "Hostid");
    const nsId = idmapNumber(entry, "Nsid");
    const mapRange = idmapNumber(entry, "Maprange");
    if (hostId === undefined || nsId === undefined || mapRange === undefined) {
      continue;
    }
    if (nsId <= 0 && nsId + mapRange > 0) {
      return String(hostId - nsId);
    }
  }
  return undefined;
}

async function lookupInstanceRootIdmap(instance: string): Promise<InstanceRootIdmap> {
  const info = await readInstance(instance);
  await assertLocalMountTarget(info);
  if (info.type === "virtual-machine") {
    await waitForInstanceReady(instance, { timeoutMs: 60_000 });
    const uid = (await lxcCommand(["exec", instance, "--", "id", "-u", "terrarium"], { timeoutMs: 15_000 })).trim();
    const gid = (await lxcCommand(["exec", instance, "--", "id", "-g", "terrarium"], { timeoutMs: 15_000 })).trim();
    if (!/^\d+$/.test(uid) || !/^\d+$/.test(gid)) throw new Error(`${instance}: could not resolve the terrarium guest user's UID/GID`);
    return { uid, gid };
  }
  const rawValues = [
    await lxcCommand(["config", "get", instance, "volatile.idmap.current"]),
    await lxcCommand(["config", "get", instance, "volatile.idmap.next"])
  ];

  for (const raw of rawValues) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) {
      continue;
    }

    const entries = parsed.filter(
      (entry): entry is LxdIdmapEntry => typeof entry === "object" && entry !== null && !Array.isArray(entry)
    );
    const uid = rootHostIdFromIdmap(entries, "uid");
    const gid = rootHostIdFromIdmap(entries, "gid");
    if (uid && gid) {
      return { uid, gid };
    }
  }

  throw new Error(`failed to resolve unprivileged uid/gid mapping for LXD container ${instance}`);
}

async function assertLocalMountTarget(instance: LxdInstance): Promise<void> {
  const host = await vmCapability();
  if (host.clustered && instance.location !== host.member)
    throw new Error(`${instance.name} is on ${instance.location}; run mount commands on that member`);
}

export function mountConsumers(instances: LxdInstance[], hostPath: string, except?: string): string[] {
  const canonical = (path: string) => (existsSync(path) ? realpathSync(path) : path).replace(/\/+$/, "");
  const path = canonical(hostPath);
  return instances
    .filter(
      (instance) =>
        instance.name !== except &&
        Object.values(instance.expanded_devices).some((device) => {
          const source = device.source?.startsWith("/") ? canonical(device.source) : undefined;
          return (
            device.type === "disk" && source && (source === path || source.startsWith(`${path}/`) || path.startsWith(`${source}/`))
          );
        })
    )
    .map((instance) => instance.name);
}

async function assertMountUnused(hostPath: string, except?: string): Promise<void> {
  const host = await vmCapability();
  const guests = await listInstances();
  if (host.clustered && (!host.member || guests.some((instance) => !instance.location))) {
    throw new Error("Cannot determine local mount consumers. Check LXD cluster membership.");
  }
  const instances = guests.filter((instance) => !host.clustered || instance.location === host.member);
  const consumers = mountConsumers(instances, hostPath, except);
  if (consumers.length)
    throw new Error(
      `${hostPath} is used by ${consumers.join(", ")}; detach those disks before changing mount ownership or unmounting it`
    );
}

function upsertMountOption(optionsList: string[], key: string, value: string): string[] {
  let replaced = false;
  const updated = optionsList.map((option) => {
    if (!option.startsWith(`${key}=`)) {
      return option;
    }
    replaced = true;
    return `${key}=${value}`;
  });
  return replaced ? updated : [...updated, `${key}=${value}`];
}

function ensureFlagOption(optionsList: string[], flag: string): string[] {
  return optionsList.includes(flag) ? optionsList : [...optionsList, flag];
}

async function attachWithRemap(hostPath: string, instance: string, attach: () => Promise<void>) {
  const table = new MountTable();
  const mount = table.mounts
    .filter((item) => hostPath === item.hostPath || hostPath.startsWith(item.hostPath + "/"))
    .sort((left, right) => right.hostPath.length - left.hostPath.length)[0];
  if (!mount) return attach();
  if (!(await table.mounted(mount.hostPath)))
    throw new Error(mount.hostPath + " is configured but not mounted. Mount the share before attaching it");
  const attachShare = async () => {
    await table.assertShare(mount, hostPath);
    await attach();
  };
  const idmap = await lookupInstanceRootIdmap(instance);
  const options = upsertMountOption(
    upsertMountOption(ensureFlagOption(ensureFlagOption(mount.options, "forceuid"), "forcegid"), "uid", idmap.uid),
    "gid",
    idmap.gid
  );
  if (options.join(",") === mount.options.join(",")) return attachShare();
  await assertMountUnused(mount.hostPath, instance);
  await table.change(mount.hostPath, { address: mount.address, options, attach: attachShare });
}

export function cifsOptions(options: MountAddOptions, instanceRoot?: InstanceRootIdmap) {
  const uid = options.uid ?? instanceRoot?.uid;
  const gid = options.gid ?? instanceRoot?.gid;

  return [
    "iocharset=utf8",
    "rw",
    "nosuid",
    "nodev",
    "noexec",
    "forceuid",
    "forcegid",
    ...(options.seal === false ? [] : ["seal"]),
    `uid=${normalizeNumericMountOption(uid, DEFAULT_CIFS_UID, "--uid")}`,
    `gid=${normalizeNumericMountOption(gid, DEFAULT_CIFS_GID, "--gid")}`,
    `file_mode=${normalizeModeOption(options.fileMode, DEFAULT_CIFS_FILE_MODE, "--file-mode")}`,
    `dir_mode=${normalizeModeOption(options.dirMode, DEFAULT_CIFS_DIR_MODE, "--dir-mode")}`
  ];
}

/**
 * Creates or updates a Terrarium-managed host SMB/CIFS mount.
 *
 * The command writes a root-only credentials file, persists the mount in
 * `/etc/fstab`, and mounts the target immediately so it is ready for use by
 * containers or the host without a reboot.
 */
export async function mountAddCmd(
  protocolArg: string,
  hostPathArg: string,
  addressArg: string,
  usernameArg: string,
  passwordArg?: string,
  options: MountAddOptions = {}
): Promise<void> {
  const protocol = normalizeMountProtocol(protocolArg);
  const hostPath = requireAbsoluteHostPath(hostPathArg);
  const address = normalizeShareAddress(addressArg);
  const username = usernameArg.trim();
  if (!username) {
    throw new Error("username is required");
  }
  if (passwordArg && options.passwordFile) {
    throw new Error("use either --password or --password-file, not both");
  }

  const instance = options.instance ? normalizeInstanceName(options.instance) : undefined;
  if (instance) await assertLocalMountTarget(await readInstance(instance));
  const instanceRoot = instance && (!options.uid || !options.gid) ? await lookupInstanceRootIdmap(instance) : undefined;

  const secret =
    passwordArg ||
    (options.passwordFile ? readFileSync(options.passwordFile, "utf8").replace(/\n+$/g, "") : undefined) ||
    (await password({
      message: `Password for ${username} (${address})`,
      mask: true,
      validate: (value) => (value.trim().length > 0 ? true : "Password is required")
    }));

  if (/[\0\r\n]/.test(username + secret)) throw new Error("SMB credentials must each fit on a single line");

  const optionsList = cifsOptions(options, instanceRoot);
  const { marker, credentialsPath } = await withMountLock(async () => {
    await assertMountUnused(hostPath);
    mkdirSync(hostPath, { recursive: true, mode: 0o755 });
    if (realpathSync(hostPath) !== hostPath) throw new Error("Use the canonical mount directory " + realpathSync(hostPath));
    return new MountTable().change(hostPath, {
      address,
      options: optionsList,
      credentials: `username=${username}\npassword=${secret}\n`,
      attach: instance ? () => attachDirectory(hostPath, instance, options) : undefined
    });
  });

  console.log(success(`Mounted ${address} at ${hostPath}`));
  console.log(`  ${label("Protocol:")} ${value(protocol)}`);
  console.log(`  ${label("Credentials:")} ${value(credentialsPath)}`);
  console.log(`  ${label("fstab:")} ${value(`managed block ${marker}`)}`);
}

/**
 * Attaches a host mount to an unprivileged LXD container. For Terrarium-managed
 * CIFS mounts, the host mount is remapped to the container root uid/gid first.
 */
export async function mountAttachCmd(hostPathArg: string, instanceArg: string, options: MountAttachOptions = {}): Promise<void> {
  const hostPath = requireAbsoluteHostPath(hostPathArg);
  const instance = normalizeInstanceName(instanceArg);
  await withMountLock(() => attachWithRemap(hostPath, instance, () => attachDirectory(hostPath, instance, options)));
}

async function attachDirectory(hostPath: string, instance: string, options: MountAttachOptions) {
  if (!existsSync(hostPath) || !statSync(hostPath).isDirectory())
    throw new Error(hostPath + " must be an existing directory or mounted share");
  const info = await readInstance(instance);
  await assertLocalMountTarget(info);
  // Preserve the previous default device when reattaching an existing share after upgrade.
  const legacy = "terrarium-" + slugifyMountName(hostPath).slice(0, 54);
  const oldDevice = info.expanded_devices[legacy];
  const reuse = !options.device && oldDevice?.source === hostPath && oldDevice.type === "disk";
  const instancePath = requireAbsoluteInstancePath(options.instancePath || (reuse && oldDevice.path) || defaultInstancePath(hostPath));
  const device = reuse ? legacy : normalizeDeviceName(options.device, hostPath);
  const existing = info.expanded_devices[device];
  if (
    existing &&
    (existing.type !== "disk" || existing.source !== hostPath || existing.path !== instancePath || existing.shift === "true")
  ) {
    throw new Error("Device " + device + " already has different settings. Choose a new --device name");
  }
  if (info.type === "virtual-machine") await waitForInstanceReady(instance, { timeoutMs: 60_000 });
  await attachDisk(info, device, hostPath, instancePath);
  console.log(success(`Attached ${hostPath} to ${instance}:${instancePath}`));
  console.log(`  ${label("Device:")} ${value(device)}`);
}

/** Only remove an attachment created by this call, and only while ownership still matches. */
export async function attachDisk(info: LxdInstance, device: string, hostPath: string, instancePath: string, run = runAllowFailure) {
  const instance = info.name;
  const existing = info.expanded_devices[device];
  const uuid = info.config["volatile.uuid"];
  if (!uuid) throw new Error("Missing LXD instance identity for " + instance);
  if (!existing)
    await lxcCommand(
      ["config", "device", "add", instance, device, "disk", "source=" + hostPath, "path=" + instancePath],
      { timeoutMs: 60_000 },
      run
    );
  if (info.type !== "virtual-machine") return;
  try {
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    const access = await run(
      lxcArgs(
        "exec",
        instance,
        "--",
        "su",
        "-l",
        "terrarium",
        "-c",
        `test -r ${quote(instancePath)} && test -w ${quote(instancePath)}`
      ),
      { timeoutMs: 15_000 }
    );
    if (access.exitCode)
      throw new Error(
        instance + ": terrarium cannot read and write " + instancePath + ". Check host permissions for the guest UID/GID"
      );
  } catch (error) {
    if (!existing) {
      try {
        const current = await readInstance(instance, run);
        const disk = current.devices[device];
        if (
          current.config["volatile.uuid"] !== uuid ||
          current.location !== info.location ||
          disk?.type !== "disk" ||
          disk.source !== hostPath ||
          disk.path !== instancePath
        ) {
          throw new Error("Instance or disk ownership changed");
        }
        await lxcCommand(["config", "device", "remove", instance, device], { timeoutMs: 60_000 }, run);
      } catch (cleanup) {
        throw new Error(String(error) + ". Inspect " + instance + " device " + device + ". " + String(cleanup));
      }
    }
    throw error;
  }
}

/** Lists every Terrarium-managed host mount currently registered in `/etc/fstab`. */
export async function mountListCmd(): Promise<void> {
  const { mounts } = new MountTable();

  if (mounts.length === 0) {
    console.log("No Terrarium-managed mounts found.");
    return;
  }

  console.log(heading("Terrarium-managed mounts"));
  for (const mount of mounts) {
    const mounted = await runAllowFailure(["mountpoint", "-q", mount.hostPath]);
    console.log(`\n${label("Path:")} ${value(mount.hostPath)}`);
    console.log(`  ${label("Address:")} ${value(mount.address)}`);
    console.log(`  ${label("Protocol:")} ${value(mount.protocol)}`);
    console.log(`  ${label("Mounted:")} ${value(mounted.exitCode === 0 ? "yes" : "no")}`);
    console.log(`  ${label("Credentials:")} ${value(mount.credentialsPath || "n/a")}`);
  }
}

/**
 * Removes a Terrarium-managed host mount by mount point path.
 *
 * The removal process unmounts the share, removes the managed fstab block, and
 * deletes the corresponding managed credentials file.
 */
export async function mountRemoveCmd(hostPathArg: string, confirmDestructive: (message: string) => Promise<void>): Promise<void> {
  const hostPath = requireAbsoluteHostPath(hostPathArg);
  await withMountLock(async () => {
    const table = new MountTable();
    const mount = table.mounts.find((item) => item.hostPath === hostPath);
    if (!mount) throw new Error("No Terrarium-managed mount found for " + hostPath);
    await confirmDestructive(`Remove managed mount ${mount.address} at ${hostPath}?`);
    await assertMountUnused(hostPath);
    await table.change(hostPath);
  });
  console.log(success(`Removed managed mount at ${hostPath}`));
}
