import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { configBoolean, runAllowFailure } from "../lib/common";
import { lxcCommand, readInstance, record, type LxdRunner } from "../lib/lxd-instance";
import { parseProxyLabel } from "../terrarium-traefik-sync";
import { requireConfig } from "./context";
import { launchCmd, type LaunchOptions } from "./launch";
import { assertLease, LEASE, PREVIEW, workloadLabels, workloadName } from "./workload";

type PreviewOptions = { file?: string; owner?: string; revision?: string; id?: string; yes?: boolean; resume?: string; timeout?: string; vars?: string };
type WorkloadFile = {
  version: 1;
  image: string;
  repository: string;
  revision: string;
  compose: string;
  profile: "terrarium" | "vm";
  cpu: string;
  memory: string;
  disk: string;
  ttl: string;
  route: string;
  health: string;
  backup: "inherit" | "require-offsite";
};

const fields = ["image", "repository", "revision", "compose", "profile", "cpu", "memory", "disk", "ttl", "route", "health", "backup"];

export function parseWorkloadFile(text: string): WorkloadFile {
  const data = record(parse(text, { maxAliasCount: 0 }), "workload");
  if (data.version !== 1 || Object.keys(data).some(key => key !== "version" && !fields.includes(key))) {
    throw new Error("Expected a version 1 workload file with no unknown fields.");
  }
  for (const field of fields) {
    if (typeof data[field] !== "string" || !(data[field] as string).trim()) throw new Error(`Expected a non-empty string for ${field}.`);
  }
  const spec = data as WorkloadFile;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]+$/.test(spec.image) || !["terrarium", "vm"].includes(spec.profile)) {
    throw new Error("Provide a valid LXD image and the terrarium or vm profile.");
  }
  if (!/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9_./-]+$/.test(spec.repository) || spec.repository.slice(8).includes("//") ||
      !/^[a-f0-9]{40}$/.test(spec.revision)) throw new Error("Use a credential-free HTTPS repository and a full lowercase Git commit ID.");
  if (!/^[\w./-]+\.ya?ml$/.test(spec.compose) || spec.compose.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("Compose must be a relative YAML file in the repository.");
  }
  if (!/^[1-9]\d*$/.test(spec.cpu) || ![spec.memory, spec.disk].every(size => /^[1-9]\d*[MGT](?:i?B)?$/.test(size))) {
    throw new Error("Set explicit positive CPU, memory and disk budgets.");
  }
  const routes = parseProxyLabel(spec.route);
  const route = routes[0];
  if (routes.length !== 1 || route.kind !== "http" || route.scheme !== "https" || route.wildcardBaseHost ||
      !/^\/[a-zA-Z0-9_.\/-]*$/.test(spec.health) || spec.health.includes("..") ||
      !spec.health.startsWith(route.path) || new URL(spec.route.split("@auth")[0]).username) {
    throw new Error("A preview requires one concrete HTTPS route and a health path served by it.");
  }
  if (!["inherit", "require-offsite"].includes(spec.backup)) throw new Error("Use backup policy inherit or require-offsite.");
  return spec;
}

export function previewOptions(spec: WorkloadFile, options: PreviewOptions): LaunchOptions {
  if (!options.owner) throw new Error("Specify --owner for the preview.");
  if (options.revision && options.revision !== spec.revision) throw new Error("Reviewed revision does not match workload file.");
  workloadLabels({ owner: options.owner, ttl: spec.ttl });
  return {
    owner: options.owner, ttl: spec.ttl, purpose: "preview", preview: { revision: spec.revision, backup: spec.backup },
    vm: spec.profile === "vm", profiles: [spec.profile], cpu: spec.cpu, disk: spec.disk, memory: spec.memory,
    dockerCompose: [`git+${spec.repository}//${spec.compose}?ref=${spec.revision}`],
    varsFiles: options.vars ? [options.vars] : [], proxies: [spec.route], healthPath: spec.health, wait: true,
    resume: options.resume, timeout: options.timeout
  };
}

async function checkRemoval(name: string, options: PreviewOptions, run: LxdRunner) {
  const guest = await readInstance(name, run);
  assertLease(guest, options.owner);
  const config = guest.config;
  if (!config["volatile.uuid"] || !options.id || !options.revision || config[PREVIEW] !== options.id || config[LEASE] !== options.id ||
      config["user.terrarium.revision"] !== options.revision) throw new Error("Preview ID or revision differs. Refusing stale cleanup.");
  const roots = Object.values(guest.expanded_devices).filter(device => device.type === "disk" && device.path === "/");
  if (roots.length !== 1 || roots[0].source) throw new Error("Cannot verify the preview root disk.");
  for (const [key, device] of Object.entries(guest.expanded_devices)) {
    if (["nic", "none"].includes(device.type) || (device.type === "disk" && device.path === "/") ||
        (device.type === "proxy" && key.startsWith("terrarium-proxy-"))) continue;
    throw new Error(`Inspect and detach persistent device ${key} before removing this preview.`);
  }
  const snapshots = JSON.parse(await lxcCommand(["query", `/1.0/instances/${encodeURIComponent(name)}/snapshots?project=default`], { timeoutMs: 15_000 }, run));
  if (!Array.isArray(snapshots) || snapshots.length) throw new Error("Inspect the preview's snapshots before removing it.");
  return guest;
}

export async function removePreview(name: string, options: PreviewOptions, run = runAllowFailure): Promise<void> {
  workloadName(name);
  if (!options.yes) throw new Error("Preview removal deletes its local root disk. Confirm with --yes after reviewing the workload.");
  const before = await checkRemoval(name, options, run);
  if (before.status.toLowerCase() !== "stopped") {
    await lxcCommand(["stop", name, "--timeout", "30"], { timeoutMs: 45_000 }, run);
  }
  const after = await checkRemoval(name, options, run);
  if (after.status.toLowerCase() !== "stopped" || !before.config["volatile.uuid"] || before.config["volatile.uuid"] !== after.config["volatile.uuid"]) {
    throw new Error("Preview identity or state changed. Refusing deletion.");
  }
  await lxcCommand(["delete", name], { timeoutMs: 120_000 }, run);
  console.log(`Removed preview ${name}. Public route cleanup runs on the next proxy sync.`);
}

export async function previewCmd(action: string, name: string, options: PreviewOptions): Promise<void> {
  if (action === "remove") return removePreview(name, options);
  if (!["create", "plan"].includes(action) || !options.file) throw new Error("Use preview plan or create NAME --file PATH, or preview remove NAME.");
  workloadName(name);
  const spec = parseWorkloadFile(readFileSync(options.file, "utf8"));
  const launch = previewOptions(spec, options);
  if (action === "plan") {
    console.log(JSON.stringify({ name, owner: options.owner, ...spec, expiryAction: "stop", credentials: options.vars ? "file" : "none" }, null, 2));
    return;
  }
  if (spec.backup === "require-offsite") {
    const config = requireConfig();
    if (!configBoolean(config, "terrarium_enable_s3") && !configBoolean(config, "terrarium_enable_syncoid")) {
      throw new Error("Enable S3 or replication on this host before launching an offsite-required preview.");
    }
  }
  await launchCmd(spec.image, name, launch);
}
