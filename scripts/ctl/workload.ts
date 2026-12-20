import { randomUUID } from "node:crypto";
import { runAllowFailure } from "../lib/common";
import { sanitizeInstanceHostState } from "../lib/guest-identity";
import { isInfrastructureInstance, listInstances, lxcCommand, readInstance, vmCapability, type LxdInstance, type LxdRunner } from "../lib/lxd-instance";

export const OWNER = "user.terrarium.owner";
export const EXPIRY = "user.terrarium.expires_at";
export const LEASE = "user.terrarium.lease_id";
export const PREVIEW = "user.terrarium.preview";
export const EGRESS = "user.terrarium.egress";

export type WorkloadOptions = { owner?: string; ttl?: string; egress?: string; purpose?: string };

export function workloadName(name: string): string {
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,60}[a-zA-Z0-9])?$/.test(name)) throw new Error("Expected a local LXD instance name.");
  return name;
}

export function expiration(ttl: string | undefined, now = Date.now()): string {
  const match = /^(\d+)(m|h|d)$/.exec(ttl ?? "");
  if (!match) throw new Error("Specify --ttl as a duration, for example 30m, 4h or 2d.");
  const minutes = Number(match[1]) * (match[2] === "d" ? 1440 : match[2] === "h" ? 60 : 1);
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 365 * 1440) throw new Error("--ttl must be between 1m and 365d.");
  return new Date(now + minutes * 60_000).toISOString();
}

export function workloadLabels(options: WorkloadOptions, now = Date.now(), lease: string = randomUUID()): string[] {
  const labels: string[] = [];
  if (options.owner !== undefined) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9@_.+-]{0,127}$/.test(options.owner)) throw new Error("Invalid --owner identifier.");
    labels.push(OWNER + "=" + options.owner);
  }
  if (options.purpose !== undefined) {
    if (!options.purpose.trim() || /[\x00-\x1f\x7f]/.test(options.purpose) || options.purpose.length > 200) throw new Error("Use a short single line for --purpose.");
    labels.push("user.terrarium.purpose=" + options.purpose);
  }
  if (options.ttl !== undefined) {
    if (!options.owner) throw new Error("--ttl requires --owner.");
    labels.push(LEASE + "=" + lease, EXPIRY + "=" + expiration(options.ttl, now), "boot.autostart=false");
  }
  if (options.egress !== undefined) {
    if (!["none", "inherit"].includes(options.egress)) throw new Error("Use --egress none or inherit.");
    labels.push(EGRESS + "=" + options.egress);
  }
  return labels;
}

export function assertWorkload(instance: LxdInstance): void {
  if (isInfrastructureInstance(instance) || instance.config["user.terrarium.system"] || instance.config["user.terrarium.role"] || instance.name === "terrarium-idp") {
    throw new Error(`${instance.name} is a system instance.`);
  }
}

export function assertRetainedDisk(instance: Pick<LxdInstance, "name" | "ephemeral">): void {
  // In LXD a stop deletes an ephemeral instance, including its root volume.
  if (instance.ephemeral) throw new Error(`${instance.name}: an ephemeral instance cannot retain its disks on stop. Inspect it manually.`);
}

export function assertLease(instance: LxdInstance, owner: string | undefined): void {
  assertWorkload(instance);
  assertRetainedDisk(instance);
  if (!instance.config["volatile.uuid"]) throw new Error(`${instance.name}: missing LXD guest identity. Inspect it manually.`);
  if (!owner || instance.config[OWNER] !== owner || !instance.config[LEASE] || !Number.isFinite(Date.parse(instance.config[EXPIRY]))) {
    throw new Error(`${instance.name}: provide the exact --owner of a leased workload.`);
  }
}

export async function renewWorkload(name: string, options: WorkloadOptions, run = runAllowFailure, now = Date.now()): Promise<void> {
  if (!options.owner) throw new Error("Renewal requires --owner.");
  const expires = expiration(options.ttl, now);
  const guest = await readInstance(workloadName(name), run);
  assertLease(guest, options.owner);
  if (Date.parse(expires) <= Date.parse(guest.config[EXPIRY])) throw new Error("Renewal must extend the existing expiry.");
  await lxcCommand(["config", "set", name, EXPIRY + "=" + expires], { timeoutMs: 15_000 }, run);
  console.log(`${name} renewed until ${expires}. Power state unchanged.`);
}

/** Every cluster member handles only its own leases, including after restart. */
export async function expireWorkloads(run = runAllowFailure, now = Date.now()): Promise<void> {
  const host = await vmCapability(undefined, run);
  if (host.clustered && !host.member) throw new Error("Cannot resolve the local cluster member.");
  const failures: string[] = [];
  for (const guest of await listInstances(run)) {
    if (!guest.config[LEASE] || guest.status.toLowerCase() === "stopped" || (host.clustered && guest.location !== host.member)) continue;
    try {
      assertLease(guest, guest.config[OWNER]);
      if (Date.parse(guest.config[EXPIRY]) > now) continue;
      // A renewal, move or name reuse after enumeration cancels this stop.
      const current = await readInstance(workloadName(guest.name), run);
      if (current.config["volatile.uuid"] !== guest.config["volatile.uuid"] ||
          current.config[LEASE] !== guest.config[LEASE] || current.location !== guest.location ||
          current.config[EXPIRY] !== guest.config[EXPIRY] || current.status.toLowerCase() === "stopped") continue;
      assertLease(current, guest.config[OWNER]);
      await lxcCommand(["stop", guest.name, "--timeout", "30"], { timeoutMs: 45_000 }, run);
      console.log(`Stopped expired workload ${guest.name}. Disks and snapshots retained.`);
    } catch (error) {
      failures.push(`${guest.name}: ${error instanceof Error ? error.message : error}`);
    }
  }
  if (failures.length) throw new Error(failures.join("\n"));
}

export function assertPrivateDevices(instance: LxdInstance): void {
  if (!Object.values(instance.expanded_devices).some(device => device.type === "disk" && device.path === "/") ||
      ["user.proxy", "raw.lxc", "raw.qemu"].some(key => instance.expanded_config[key]) ||
      instance.expanded_config["security.privileged"] === "true" || Object.values(instance.expanded_devices)
    .some(device => !(device.type === "none" || device.type === "disk" && device.path === "/"))) {
    throw new Error(`${instance.name} has a route or attached device. Refusing to start an isolated workload.`);
  }
}

/** Mask inherited NICs before first boot. A failed check leaves the instance stopped. */
export async function disconnectWorkload(name: string, run: LxdRunner = runAllowFailure): Promise<void> {
  const guest = await readInstance(name, run);
  assertWorkload(guest);
  if (guest.status.toLowerCase() !== "stopped") throw new Error("Isolation requires a stopped guest.");
  for (const [key, device] of Object.entries(guest.expanded_devices)) {
    if (device.type !== "nic") continue;
    if (guest.devices[key]) await lxcCommand(["config", "device", "remove", name, key], { timeoutMs: 15_000 }, run);
    await lxcCommand(["config", "device", "add", name, key, "none"], { timeoutMs: 15_000 }, run);
  }
  assertPrivateDevices(await readInstance(name, run));
}

export async function forkWorkload(
  source: string, destination: string, options: WorkloadOptions, run = runAllowFailure, sanitize = sanitizeInstanceHostState
): Promise<void> {
  const [parent, snapshot, extra] = source.split("/");
  if (!snapshot || extra !== undefined) throw new Error("Specify an exact INSTANCE/SNAPSHOT.");
  workloadName(parent);
  workloadName(snapshot);
  workloadName(destination);
  if (!options.ttl || !options.owner) throw new Error("Private forks require --owner and --ttl.");
  const guest = await readInstance(parent, run);
  assertWorkload(guest);
  if (guest.config[OWNER] && guest.config[OWNER] !== options.owner) throw new Error("The parent owner does not match --owner.");
  const labels = workloadLabels({ ...options, egress: "none" });
  labels.push("user.terrarium.parent=" + source, "cluster.evacuate=stop");
  await lxcCommand(["copy", source, destination, ...labels.flatMap(label => ["--config", label])], { timeoutMs: 30 * 60_000 }, run);
  try {
    await sanitize(destination);
    const fork = await readInstance(destination, run);
    for (const key of [PREVIEW, "user.terrarium.launch_id", "user.terrarium.launch_plan", "user.terrarium.revision"]) {
      if (fork.config[key]) await lxcCommand(["config", "unset", destination, key], { timeoutMs: 15_000 }, run);
    }
    await disconnectWorkload(destination, run);
  } catch {
    throw new Error(`Isolation failed for ${destination}. Leave it stopped and inspect lxc config show ${destination} --expanded.`);
  }
  console.log(`Private fork ${destination} created from ${source}. It is stopped with no network. Review guest data before starting it.`);
}
