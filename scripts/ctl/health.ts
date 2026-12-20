import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configRevision, decodeConfig, readConfigSnapshot } from "../lib/config-store";
import { isInfrastructureInstance, lxcArgs, parseInstance, parseVmCapability, type LxdInstance } from "../lib/lxd-instance";
import { configBoolean, configString, runAllowFailure } from "../lib/common";
import { parseProxyLabel } from "../terrarium-traefik-sync";
import { readBackupCoverage } from "../lib/backup-coverage";
import { CONFIG_PATH, defaultServiceDomain, idpEnabled } from "./context";
import { localIdpRuntimeDescriptor, localIdpServiceStatusCommand } from "./idp-runtime";

type Config = Record<string, unknown>;
type Runner = typeof runAllowFailure;
const systemUnits = ["traefik.service", "cockpit.socket", "snap.lxd.daemon.service", "terrarium-oauth2-proxy.service",
  "terrarium-s3-backup.timer", "terrarium-syncoid.timer", "terrarium-traefik-sync.timer",
  "terrarium-s3-backup.service", "terrarium-syncoid.service", "terrarium-traefik-sync.service"];

function parseUnits(output: string): Record<string, Record<string, string>> {
  const units: Record<string, Record<string, string>> = {};
  for (const block of output.trim().split(/\n\s*\n/)) {
    const fields = Object.fromEntries(block.split("\n").filter(row => row.includes("=")).map(line => {
      const i = line.indexOf("=");
      return [line.slice(0, i), line.slice(i + 1)];
    }));
    if (systemUnits.includes(fields.Id)) units[fields.Id] = fields;
  }
  return units;
}

export function activeConfiguration() {
  const snapshot = readConfigSnapshot(CONFIG_PATH);
  return { config: decodeConfig(snapshot.document), store: snapshot.store, revision: snapshot.revision };
}

export function endpoints(config: Config) {
  const ip = configString(config, "terrarium_public_ip");
  const root = configString(config, "terrarium_root_domain");
  const domain = (name: string) => configString(config, "terrarium_" + name + "_domain", defaultServiceDomain(root, ip, name));
  return { manage: domain("manage"), proxy: domain("proxy"), lxd: domain("lxd") };
}

function publicRoutes(label: string) {
  try {
    return parseProxyLabel(label).map(item => item.kind === "http"
      ? item.scheme + "://" + item.host + item.path
      : item.kind + "/" + item.hostPort);
  } catch { return null; }
}

export async function collectHealth(config: Config, run: Runner, store: string) {
  const runtime = localIdpRuntimeDescriptor(config);
  const probe = (cmd: string[]) => run(cmd, { timeoutMs: 10000 }).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
  const [services, host, list, identity] = await Promise.all([
    probe(["systemctl", "show", ...systemUnits, "--property=Id,LoadState,ActiveState,Result,ExecMainStartTimestamp,ExecMainStartTimestampMonotonic", "--no-pager"]),
    probe(lxcArgs("query", "/1.0")),
    probe(lxcArgs("query", "/1.0/instances?recursion=1&project=default")),
    runtime ? probe(localIdpServiceStatusCommand(runtime)) : null
  ]);
  let server;
  if (host.exitCode === 0) {
    try { server = parseVmCapability(JSON.parse(host.stdout)); } catch { /* unknown capability */ }
  }
  let inventory: LxdInstance[] | undefined;
  if (list.exitCode === 0 && server && (!server.clustered || server.member)) {
    try {
      const rows: unknown = JSON.parse(list.stdout);
      if (Array.isArray(rows)) inventory = rows.map(parseInstance).filter(i => !server.clustered || i.location === server.member);
    } catch { /* partial output is useful during an outage */ }
  }
  const units = parseUnits(services.stdout);
  const state = (id: string) => units[id]?.LoadState === "not-found" ? "missing" : units[id]?.ActiveState || "unknown";
  const guests = inventory?.filter(i => !isInfrastructureInstance(i) && i.config["user.terrarium.role"] !== "image-staging");
  const coverage = readBackupCoverage(config, guests ?? []);
  const helper = inventory?.find(isInfrastructureInstance);
  return {
    version: 1, store, pool: configString(config, "terrarium_lxd_pool_name", "terrarium"),
    endpoints: endpoints(config), member: server?.member, clustered: server?.clustered,
    vm: server ? (server.available ? "available (" + server.architectures.join(", ") + ")" : server.reason) : "unknown",
    ingress: helper ? helper.name + ": " + helper.status.toLowerCase() : inventory ? "not needed yet" : "unknown",
    services: Object.fromEntries(systemUnits.filter(id => id.endsWith(".timer") || !id.startsWith("terrarium-") || id.includes("oauth2"))
      .map(id => [id, state(id)])),
    idp: runtime ? { label: runtime.label, state: identity?.stdout.trim() || "unknown" } : null,
    backups: ["terrarium-s3-backup.service", "terrarium-syncoid.service"].flatMap(id =>
      units[id] ? [{ id, result: units[id].ExecMainStartTimestamp ? units[id].Result || "unknown" : "not run" }] : []),
    sync: { result: units["terrarium-traefik-sync.service"]?.Result, start: units["terrarium-traefik-sync.service"]?.ExecMainStartTimestampMonotonic },
    workloads: guests?.map(i => ({
      name: i.name, type: i.type, status: i.status, location: i.location, owner: i.config["user.terrarium.owner"],
      expiresAt: i.config["user.terrarium.expires_at"], cpu: i.expanded_config["limits.cpu"], memory: i.expanded_config["limits.memory"],
      disk: Object.values(i.expanded_devices).find(d => d.type === "disk" && d.path === "/")?.size,
      published: Boolean(i.config["user.proxy"]?.trim()),
      routes: i.config["user.proxy"] ? publicRoutes(i.config["user.proxy"]) : [],
      backups: coverage.filter(row => row.instance === i.name)
    })) ?? null
  };
}

type Check = { name: string; status: "ok" | "failed" | "unknown"; next?: string };
export async function diagnose(config: Config, health: Awaited<ReturnType<typeof collectHealth>>, revision: string, run: Runner) {
  const checks: Check[] = [];
  const check = (name: string, ok: boolean | undefined, next: string) =>
    checks.push(ok ? { name, status: "ok" } : { name, status: ok === false ? "failed" : "unknown", next });
  const probe = (cmd: string[]) => run(cmd, { timeoutMs: 10000 }).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
  const domains = [...new Set(Object.values(health.endpoints))];
  const [space, members, tls] = await Promise.all([
    probe(["zpool", "list", "-Hp", "-o", "size,free,health", health.pool]),
    health.clustered ? probe(lxcArgs("query", "/1.0/cluster/members?recursion=1")) : null,
    Promise.all(domains.map(domain => /^[a-zA-Z0-9.-]+$/.test(domain)
      ? probe(["curl", "--silent", "--noproxy", "*", "--max-time", "8", "--output", "/dev/null", "--head", "https://" + domain + "/"])
      : null))
  ]);
  const [total, free, state] = space.stdout.trim().split(/\s+/);
  check("ZFS online with 10% free", space.exitCode || !(Number(total) > 0) ? undefined : state === "ONLINE" && Number(free) / Number(total) >= 0.1, "zpool list");
  let reachable = health.clustered === false ? true : undefined;
  if (members?.exitCode === 0) {
    try {
      const rows = JSON.parse(members.stdout);
      if (Array.isArray(rows)) reachable = rows.length > 0 && rows.every(m => m.status === "Online");
    } catch { /* report unknown */ }
  }
  check("LXD members", reachable, "trm cluster status");
  check("Local workload inventory", health.workloads ? true : undefined, "lxc list");
  for (const [unit, status] of Object.entries(health.services)) {
    if (unit.includes("s3-") && !configBoolean(config, "terrarium_enable_s3")) continue;
    if (unit.includes("syncoid") && !configBoolean(config, "terrarium_enable_syncoid")) continue;
    if (unit.includes("oauth2") && !idpEnabled(config)) continue;
    check(unit, status === "unknown" ? undefined : status === "active", "systemctl status " + unit);
  }
  if (health.idp) check(health.idp.label, health.idp.state === "unknown" ? undefined : health.idp.state === "active", "trm idp status");
  for (const [i, host] of domains.entries()) check("TLS " + host, tls[i]?.exitCode === 0, "trm proxy sync");
  for (const guest of health.workloads ?? []) {
    for (const row of guest.backups) check(guest.name + " " + row.destination, row.status === "ok", "trm backup list");
  }
  let fresh;
  if (health.sync.start && existsSync("/proc/uptime")) {
    const elapsed = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) - Number(health.sync.start) / 1e6;
    fresh = Number(health.sync.start) > 0 && elapsed >= 0 && elapsed < 600 && health.sync.result === "success";
  }
  check("Route sync within ten minutes", fresh, "systemctl status terrarium-traefik-sync");
  const applied = join(process.env.TERRARIUM_STATE_DIR ?? "/var/lib/terrarium", "last-applied.yaml");
  check("Configuration matches last application", existsSync(applied) ? configRevision(readFileSync(applied, "utf8")) === revision : undefined, "trm reconfigure");
  return checks;
}

type Health = Awaited<ReturnType<typeof collectHealth>>;
type Guest = NonNullable<Health["workloads"]>[number];

export async function inspectWorkload(guest: Guest, health: Health, run: Runner) {
  const next: string[] = [];
  let usage;
  const running = guest.status.toLowerCase() === "running";
  if (running) {
    try {
      const response = await run(lxcArgs("query", "/1.0/instances/" + encodeURIComponent(guest.name) + "/state?project=default"), { timeoutMs: 10000 });
      if (response.exitCode === 0) {
        const state = JSON.parse(response.stdout);
        const metric = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
        usage = {
          memoryBytes: metric(state?.memory?.usage), peakMemoryBytes: metric(state?.memory?.usage_peak),
          diskBytes: metric(state?.disk?.root?.usage), cpuNanoseconds: metric(state?.cpu?.usage)
        };
      }
    } catch { /* Degrade gracefully when a guest stops during inspection. */ }
    if (!usage) next.push("lxc info " + guest.name);
  }
  let routing;
  if (guest.published) {
    routing = !guest.routes ? "invalid label" : !running ? "stopped"
      : health.services["traefik.service"] !== "active" ? "proxy unavailable"
      : health.sync.result !== "success" || !Number(health.sync.start) ? "sync unconfirmed" : "last sync succeeded";
    if (running && routing !== "last sync succeeded") next.push("trm proxy sync");
  }
  if (guest.backups.some(row => row.status !== "ok")) next.push("trm backup list --instance " + guest.name);
  return { version: 1, ...guest, usage: usage ?? null, routing, sync: guest.published ? health.sync : undefined, next };
}

export function formatInspection(result: Awaited<ReturnType<typeof inspectWorkload>>) {
  const bytes = (value?: number | null) => value == null ? "unknown" : (value / 1048576).toFixed(1) + " MiB";
  return [
    [result.name, result.type, result.status, result.location || "local"].join("  "),
    "Owner  " + (result.owner || "unassigned") + "    Expires  " + (result.expiresAt || "never"),
    "CPU limit  " + (result.cpu || "inherited") + "    CPU time  " + (result.usage?.cpuNanoseconds == null ? "unknown" : (result.usage.cpuNanoseconds / 1e9).toFixed(2) + " s"),
    "Memory  " + bytes(result.usage?.memoryBytes) + "    Limit  " + (result.memory || "inherited"),
    "Root disk  " + bytes(result.usage?.diskBytes) + "    Limit  " + (result.disk || "inherited"),
    "Routes  " + (result.routing ?? "private"),
    ...(result.routes ?? []).map(item => "  " + item),
    ...result.backups.map(row => [row.destination, row.status, "last verified", row.lastVerified || "never"].join("  ")),
    ...result.next.map(command => "Check  " + command)
  ].join("\n");
}

export async function diagnosticsCmd(mode: "inspect" | "doctor", json: boolean, name?: string) {
  const { config, store, revision } = activeConfiguration();
  const health = await collectHealth(config, runAllowFailure, store);
  if (mode === "inspect") {
    if (!health.workloads) throw new Error("LXD inventory unavailable");
    const guest = health.workloads.find(i => i.name === name);
    if (!guest) throw new Error("Workload not found on this member");
    const result = await inspectWorkload(guest, health, runAllowFailure);
    console.log(json ? JSON.stringify(result) : formatInspection(result));
    return;
  }
  const checks = await diagnose(config, health, revision, runAllowFailure);
  if (json) console.log(JSON.stringify({ version: 1, checks }));
  else for (const row of checks) console.log([row.status, row.name, row.next].filter(Boolean).join("  "));
  if (checks.some(row => row.status !== "ok")) process.exitCode = 2;
}
