import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { parse } from "yaml";

export const DEFAULT_CONFIG_PATH = "/etc/terrarium/config.yaml";
export const TERRARIUM_CONFIG_PROJECT = process.env.TERRARIUM_CONFIG_PROJECT ?? "terrarium-system";
export const TERRARIUM_CONFIG_KEY = process.env.TERRARIUM_CONFIG_KEY ?? "user.terrarium.config_b64";
const DEFAULT_LXD_SOCKET_PATHS = ["/var/snap/lxd/common/lxd/unix.socket", "/var/lib/lxd/unix.socket"];

type ConfigBackend = "auto" | "file" | "lxd-dqlite";

type LxcResult = {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: number | null;
};

type WriteConfigOptions = {
  requireClusterStore?: boolean;
  expectedRevision?: string;
  localExport?: boolean;
};

function configuredBackend(): ConfigBackend {
  const raw = (process.env.TERRARIUM_CONFIG_BACKEND ?? "auto").trim();
  if (raw === "auto" || raw === "file" || raw === "lxd-dqlite") {
    return raw;
  }
  throw new Error(`TERRARIUM_CONFIG_BACKEND must be auto, file, or lxd-dqlite`);
}

function canonicalConfigPath(): string {
  return process.env.TERRARIUM_CONFIG_PATH ?? DEFAULT_CONFIG_PATH;
}

function shouldUseClusterStore(path: string): boolean {
  return resolve(path) === resolve(canonicalConfigPath());
}

function lxcBinary(): string {
  const configured = process.env.TERRARIUM_LXC_BIN;
  if (configured) {
    return configured;
  }
  const fromPath = Bun.which("lxc");
  if (fromPath) {
    return fromPath;
  }
  return "/snap/bin/lxc";
}

function curlBinary(): string {
  const configured = process.env.TERRARIUM_CURL_BIN;
  if (configured) {
    return configured;
  }
  const fromPath = Bun.which("curl");
  if (fromPath) {
    return fromPath;
  }
  return "/usr/bin/curl";
}

function lxdSocketPath(): string {
  const configured = process.env.TERRARIUM_LXD_SOCKET;
  if (configured) {
    return configured;
  }
  const existing = DEFAULT_LXD_SOCKET_PATHS.find((path) => existsSync(path));
  if (existing) {
    return existing;
  }
  return DEFAULT_LXD_SOCKET_PATHS[0];
}

function runLxc(args: string[]): LxcResult {
  const binary = lxcBinary();
  if (!existsSync(binary) && binary.includes("/")) {
    return {
      ok: false,
      stdout: "",
      stderr: `missing lxc binary: ${binary}`,
      status: null
    };
  }

  const result = spawnSync(binary, args, {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 4,
    timeout: 15_000
  });

  return {
    ok: result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? result.error?.message ?? "",
    status: result.status
  };
}

type Project = { etag: string; description: string; config: Record<string, string> };

function requestProject(update?: Project): Project | null {
  const args = [
    "--disable",
    "--noproxy",
    "*",
    "-sS",
    "--unix-socket",
    lxdSocketPath(),
    "--connect-timeout",
    "5",
    "--max-time",
    "12",
    "-D",
    "-",
    ...(update
      ? ["-X", "PUT", "-H", "Expect:", "-H", "Content-Type: application/json", "-H", "If-Match: " + update.etag, "--data-binary", "@-"]
      : []),
    "http://lxd/1.0/projects/" + encodeURIComponent(TERRARIUM_CONFIG_PROJECT)
  ];
  const result = spawnSync(curlBinary(), args, {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout: 15000,
    input: update ? JSON.stringify({ description: update.description, config: update.config }) : undefined
  });
  if (result.status !== 0) throw new Error("LXD configuration unavailable. Check the daemon and local socket.");
  // Ignore interim status lines from large PUTs before checking the final outcome.
  const sections = result.stdout.split(/\r?\n\r?\n/);
  while (/^HTTP\/\S+ 1\d\d\b/.test(sections[0] ?? "")) sections.shift();
  const [headers = "", ...body] = sections;
  const status = Number(headers.split(" ")[1]);
  if (status === 404 && !update) return null;
  if (status === 412) throw new Error("Configuration changed concurrently. Reload and retry.");
  if (status !== 200) throw new Error("LXD configuration request failed (HTTP " + status + ")");
  if (update) return null;

  const etag = /^etag:[ \t]*(.+)$/im.exec(headers)?.[1].trim();
  let project;
  try {
    project = JSON.parse(body.join("\n")).metadata;
  } catch {
    throw new Error("Invalid LXD configuration response");
  }
  if (
    !etag ||
    !project ||
    typeof project.config !== "object" ||
    !project.config ||
    Array.isArray(project.config) ||
    Object.values(project.config).some((value) => typeof value !== "string") ||
    (project.description !== undefined && typeof project.description !== "string")
  ) {
    throw new Error("Invalid LXD configuration response");
  }
  return { etag, description: project.description ?? "", config: project.config };
}

function contents(project: Project | null): string | null {
  const encoded = project?.config[TERRARIUM_CONFIG_KEY];
  if (encoded === undefined) return null;
  if (typeof encoded !== "string" || !encoded || Buffer.from(encoded, "base64").toString("base64") !== encoded) {
    throw new Error("Invalid encoded Terrarium configuration in LXD");
  }
  const yaml = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(encoded, "base64"));
  decodeConfig(yaml);
  return yaml;
}

export function decodeConfig(content: string): Record<string, unknown> {
  let value;
  try {
    value = parse(content, { logLevel: "error" });
  } catch {
    throw new Error("Invalid Terrarium YAML configuration");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a Terrarium configuration mapping");
  if ((value.terrarium_config_version ?? 1) !== 1) throw new Error("Unsupported Terrarium configuration version");
  return value;
}

export function configRevision(document: string | null) {
  return document === null ? "missing" : createHash("sha256").update(document).digest("hex");
}

function writeClusterConfigDocument(content: string, expectedRevision?: string) {
  decodeConfig(content);
  let project = requestProject();
  if (!project && (!expectedRevision || expectedRevision === "missing")) {
    const creation = runLxc(["project", "create", TERRARIUM_CONFIG_PROJECT]);
    if (!creation.ok) throw new Error("Unable to initialize the Terrarium config project");
    project = requestProject();
  }
  if (!project) throw new Error("Missing Terrarium configuration project");
  const current = contents(project);
  if (expectedRevision && configRevision(current) !== expectedRevision) {
    throw new Error("Configuration changed concurrently. Reload and retry.");
  }
  if (current === content) return;
  project.config[TERRARIUM_CONFIG_KEY] = Buffer.from(content).toString("base64");
  requestProject(project);
}

export function readConfigSnapshot(path: string, options: { requireClusterStore?: boolean } = {}) {
  const backend = configuredBackend();
  if (options.requireClusterStore && (backend === "file" || !shouldUseClusterStore(path))) {
    throw new Error("Cluster reconciliation requires the LXD dqlite store.");
  }
  if (backend !== "file" && shouldUseClusterStore(path)) {
    const document = contents(requestProject());
    if (document !== null)
      return { document, store: "LXD dqlite project " + TERRARIUM_CONFIG_PROJECT, revision: configRevision(document) };
    if (options.requireClusterStore || backend === "lxd-dqlite") throw new Error("Terrarium config was not found in the LXD dqlite store");
    if (existsSync(path)) return { document: readFileSync(path, "utf8"), store: "file fallback", revision: "missing" };
  }
  if (!existsSync(path)) throw new Error("missing file: " + path);
  const document = readFileSync(path, "utf8");
  return { document, store: "file", revision: configRevision(document) };
}

export function readConfigDocument(path: string, _prefix: string): string {
  return readConfigSnapshot(path).document;
}

export function readConfigYaml<T>(path: string, prefix: string): T {
  return decodeConfig(readConfigDocument(path, prefix)) as T;
}

export function hasConfigDocument(path: string, _prefix: string): boolean {
  if (configuredBackend() === "file" || !shouldUseClusterStore(path)) return existsSync(path);
  // A pristine host does not yet have an LXD socket or installation.
  if (
    !process.env.TERRARIUM_LXD_SOCKET &&
    !existsSync(lxdSocketPath()) &&
    !existsSync(join(process.env.TERRARIUM_REPO_DIR ?? "/opt/terrarium", "dist/terrariumctl"))
  ) {
    return existsSync(path);
  }
  return contents(requestProject()) !== null || (configuredBackend() === "auto" && existsSync(path));
}

export function removeConfigExport(path: string): void {
  rmSync(path, { force: true });
}

export function writePrivateConfig(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = mkdtempSync(join(dirname(path), ".config-"));
  try {
    const next = join(temp, "next");
    writeFileSync(next, content, { mode: 0o600, flag: "wx" });
    renameSync(next, path);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function writeConfigDocument(path: string, content: string, options: WriteConfigOptions = {}): void {
  const backend = configuredBackend();
  if (backend !== "file" && shouldUseClusterStore(path)) {
    writeClusterConfigDocument(content, options.expectedRevision);
    if (!options.localExport && (backend === "lxd-dqlite" || options.requireClusterStore)) {
      removeConfigExport(path);
      return;
    }
    writePrivateConfig(path, content);
    return;
  }
  // Keep the revision check and rename in one critical section for local writers.
  decodeConfig(content);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = join(directory, "." + basename(path) + ".write-lock");
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error("Configuration write already in progress or interrupted. Inspect " + lock + " before retrying");
  }
  try {
    if (
      options.expectedRevision &&
      configRevision(existsSync(path) ? readFileSync(path, "utf8") : null) !== options.expectedRevision
    ) {
      throw new Error("Configuration changed concurrently. Reload and retry.");
    }
    writePrivateConfig(path, content);
  } finally {
    rmdirSync(lock);
  }
}

export function importConfigFileToClusterStore(path: string, _prefix: string): void {
  writeClusterConfigDocument(readFileSync(path, "utf8"), process.env.TERRARIUM_EXPECTED_REVISION);
}

export function exportClusterStoreToConfigFile(path: string, _prefix: string, expectedRevision?: string): boolean {
  const document = contents(requestProject());
  if (document === null) return false;
  // A joining member may record only the exact shared configuration it applied.
  if (expectedRevision && configRevision(document) !== expectedRevision) {
    throw new Error("Configuration changed concurrently. Reload and retry.");
  }
  writePrivateConfig(path, document);
  return true;
}

export function configStoreSummary(path: string): string {
  return readConfigSnapshot(path).store;
}
