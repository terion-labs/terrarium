import { applyFirewall, planFirewall, publishProxyFiles } from "./lib/proxy-publish";
import { createHash } from "node:crypto";
import { URL } from "node:url";
import { dirname, join } from "node:path";
import { chownSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { configString, loadConfig, readJsonFile, runAllowFailure, writeIfChanged, writeJsonFile, yamlStringify } from "./lib/common";

import { lxcArgs, lxcCommand, parseInstance, vmCapability, type LxdRunner, type VmCapability } from "./lib/lxd-instance";
import { ensureIngressInstance, ingressInstanceName, managedInstanceAddress } from "./lib/lxd-ingress";

const PREFIX = "terrariumctl proxy sync";
const DEFAULT_CONFIG_PATH = "/etc/terrarium/config.yaml";
const STATIC_CONFIG_PATH = "/etc/traefik/traefik.yml";
const DYNAMIC_CONFIG_PATH = "/etc/traefik/dynamic/terrarium-lxc.yml";
const UFW_STATE_PATH = "/var/lib/terrarium/traefik-ufw-state.json";
const OAUTH2_PROXY_COOKIE_SECRET_PATH = "/etc/terrarium/secrets/oauth2_proxy_cookie_secret";
const ROUTE_AUTH_DIR = "/var/lib/terrarium/oauth2-proxy-routes";
const ROUTE_AUTH_COMPOSE_PATH = `${ROUTE_AUTH_DIR}/docker-compose.yml`;
const ROUTE_AUTH_BASE_PORT = 4181;
const DEFAULT_OAUTH2_PROXY_IMAGE =
  "ghcr.io/terion-labs/terrarium-dhi-oauth2-proxy:7.15.2-debian13@sha256:e9e04c1aec93e395897ad62625f088bbb8230c440244a4561c76df1305f9b461";
const DEFAULT_OAUTH2_PROXY_UID = "65532";
const DEFAULT_OAUTH2_PROXY_GROUP = "terrarium-oauth2-proxy";
const ROUTE_AUTH_READY_ATTEMPTS = 12;
const ROUTE_AUTH_READY_INTERVAL_MS = 1000;
const DEFAULT_ZITADEL_INSTANCE_NAME = "terrarium-idp";
const ZITADEL_OUTPUTS_PATH = "/etc/terrarium/zitadel-apps.json";
const ZITADEL_BOOTSTRAP_DIR = "/var/lib/terrarium/zitadel/bootstrap";
const SYSTEM_CA_BUNDLE_PATH = "/etc/ssl/certs/ca-certificates.crt";
const CONTAINER_CA_BUNDLE_PATH = "/etc/ssl/certs/terrarium-ca-certificates.crt";
const ZITADEL_ROUTES_APP_NAME = "terrarium-routes";
const ZITADEL_WAIT_ATTEMPTS = 12;
const ZITADEL_WAIT_INTERVAL_MS = 3000;
const ZITADEL_HTTP_STATUS_MARKER = "__terrarium_http_status__:";
const PROXY_BACKEND_STATE_PATH = "/var/lib/terrarium/proxy-backends.json";
const PROXY_BACKEND_DEVICE_PREFIX = "terrarium-proxy";
const PROXY_BACKEND_BASE_PORT = 18081;
const PROXY_BACKEND_MAX_PORT = 18999;
const PROXY_SYNC_LOCK_DIR = "/run/terrarium/proxy-sync.lock";
const PROXY_SYNC_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
const PROXY_SYNC_LOCK_STALE_MS = 60 * 60 * 1000;
const PROXY_SYNC_LOCK_POLL_MS = 500;

type LxcAddress = {
  family?: string;
  scope?: string;
  address?: string;
};

type LxcNetwork = {
  hwaddr?: string;
  addresses?: LxcAddress[];
};

type LxdDevice = {
  [key: string]: string | undefined;
  type?: string;
  listen?: string;
  connect?: string;
};

export type LxcInstance = {
  name?: string;
  type?: "container" | "virtual-machine";
  status?: string;
  location?: string;
  expanded_config?: Record<string, string>;
  config?: Record<string, string>;
  devices?: Record<string, LxdDevice>;
  expanded_devices?: Record<string, LxdDevice>;
  state?: {
    network?: Record<string, LxcNetwork>;
  };
};

type LxcState = {
  network?: Record<string, LxcNetwork>;
};

type DesiredPort = {
  proto: "tcp" | "udp";
  port: number;
};

type AuthSpec = {
  enabled: boolean;
  groups: string[];
  callbackHost?: string;
};

type HttpProxyItem = {
  kind: "http";
  scheme: "http" | "https";
  host: string;
  wildcardBaseHost?: string;
  path: string;
  targetPort: number;
  auth: AuthSpec;
};

type TransportProxyItem = { kind: "tcp" | "udp"; hostPort: number; containerPort: number };

type ProxyBackendProtocol = "tcp" | "udp";

export type ProxyBackendSpec = {
  key: string;
  containerName: string;
  proto: ProxyBackendProtocol;
  targetPort: number;
  deviceName: string;
  deviceInstance?: string;
  targetAddress?: string;
};

export type ProxyBackendStateEntry = ProxyBackendSpec & {
  hostPort: number;
};

export type ExistingProxyBackendDevice = {
  containerName: string;
  deviceName: string;
  listen?: string;
  connect?: string;
  bind?: string;
  hostPort?: number;
};

export type ProxyBackendTarget = {
  address: string;
  port: number;
};

type RouteAuthProfile = {
  key: string;
  host: string;
  path: string;
  callbackHost: string;
  wildcardBaseHost?: string;
  groups: string[];
  port: number;
  proxyPrefix: string;
  callbackPath: string;
  middlewareName: string;
  serviceName: string;
  containerName: string;
};

type RouteAuthComposeArtifacts = {
  composeYaml: string;
  profileConfigs: Record<string, string>;
};

type RouteAuthComposeRender = {
  composeYaml: string;
  changed: boolean;
};

type CommandResult = Awaited<ReturnType<typeof runAllowFailure>>;

type ProxySyncErrorGroups = {
  dynamicErrors?: string[];
  ufwErrors?: string[];
  backendErrors?: string[];
  localRouteClientErrors?: string[];
  routeAuthErrors?: string[];
};

type ZitadelProject = { id?: string; name?: string };
type ZitadelApp = { id?: string; name?: string };
type ProxySyncLockOwner = {
  token?: string;
  pid?: number;
  acquiredAt?: number;
};


function resolveEffectiveIdpProvider(idpMode: string, provider: string): string {
  const normalized = provider.trim().toLowerCase();
  if (normalized) {
    return normalized;
  }
  return idpMode === "local" ? "zitadel" : "generic";
}

function resolveLocalIdpOutputsPath(config: Record<string, unknown>): string {
  return (
    configString(config, "terrarium_local_idp_outputs_path") ||
    configString(config, "terrarium_zitadel_outputs_path") ||
    ZITADEL_OUTPUTS_PATH
  );
}

function resolveOidcGroupsClaim(config: Record<string, unknown>, idpProvider: string): string {
  return configString(config, "terrarium_oidc_groups_claim") || (idpProvider === "logto" ? "roles" : "groups");
}

function resolveOidcScopes(config: Record<string, unknown>, idpProvider: string): string {
  return configString(config, "terrarium_oidc_scopes") || (idpProvider === "logto" ? "openid profile email roles" : "openid profile email");
}

function compactCommandOutput(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "<empty>";
  }
  return trimmed.length > 1200 ? `${trimmed.slice(0, 1200)}...` : trimmed;
}

function formatCommandResult(result: Pick<CommandResult, "stdout" | "stderr">): string {
  return `last stderr/stdout: stderr=${JSON.stringify(compactCommandOutput(result.stderr))} stdout=${JSON.stringify(compactCommandOutput(result.stdout))}`;
}

function formatRouteAuthProfile(profile: Pick<RouteAuthProfile, "host" | "groups" | "port">): string {
  const groups = profile.groups.length > 0 ? profile.groups.join(",") : "<none>";
  return `host=${profile.host} groups=${groups} port=${profile.port}`;
}

export function formatRouteAuthReadinessError(
  profile: Pick<RouteAuthProfile, "host" | "groups" | "port">,
  endpoint: string,
  result: Pick<CommandResult, "stdout" | "stderr">
): string {
  return `route auth listener failed readiness probe for ${formatRouteAuthProfile(profile)} at ${endpoint}: ${formatCommandResult(result)}`;
}

function formatRouteAuthCommandFailure(message: string, result: Pick<CommandResult, "stdout" | "stderr">): string {
  return `${message}: ${formatCommandResult(result)}`;
}

function appendLabeledErrors(output: string[], label: string, errors: string[] | undefined): void {
  for (const error of errors ?? []) {
    output.push(`${label}: ${error}`);
  }
}

export function buildProxySyncFailureMessage(errorGroups: ProxySyncErrorGroups): string | null {
  const errors: string[] = [];
  appendLabeledErrors(errors, "dynamic config", errorGroups.dynamicErrors);
  appendLabeledErrors(errors, "ufw", errorGroups.ufwErrors);
  appendLabeledErrors(errors, "backend", errorGroups.backendErrors);
  appendLabeledErrors(errors, "local route client", errorGroups.localRouteClientErrors);
  appendLabeledErrors(errors, "route auth", errorGroups.routeAuthErrors);

  if (errors.length === 0) {
    return null;
  }

  return `proxy sync failed:\n${errors.map((error) => `- ${error}`).join("\n")}`;
}

export function assertProxySyncSucceeded(errorGroups: ProxySyncErrorGroups): void {
  const message = buildProxySyncFailureMessage(errorGroups);
  if (message) {
    throw new Error(message);
  }
}

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : "";
}

function readProxySyncLockOwner(): ProxySyncLockOwner {
  try {
    return JSON.parse(readFileSync(join(PROXY_SYNC_LOCK_DIR, "owner.json"), "utf8")) as ProxySyncLockOwner;
  } catch {
    return {};
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

function proxySyncLockIsStale(owner: ProxySyncLockOwner, now = Date.now()): boolean {
  if (typeof owner.pid === "number" && owner.pid > 0 && !processIsAlive(owner.pid)) {
    return true;
  }
  if (typeof owner.acquiredAt === "number" && now - owner.acquiredAt > PROXY_SYNC_LOCK_STALE_MS) {
    return true;
  }
  return false;
}

async function acquireProxySyncLock(): Promise<() => void> {
  mkdirSync(dirname(PROXY_SYNC_LOCK_DIR), { recursive: true, mode: 0o755 });
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const deadline = Date.now() + PROXY_SYNC_LOCK_TIMEOUT_MS;

  while (Date.now() < deadline) {
    try {
      mkdirSync(PROXY_SYNC_LOCK_DIR, { mode: 0o700 });
      writeFileSync(
        join(PROXY_SYNC_LOCK_DIR, "owner.json"),
        `${JSON.stringify({ token, pid: process.pid, acquiredAt: Date.now() }, null, 2)}\n`,
        { mode: 0o600 }
      );
      return () => {
        const owner = readProxySyncLockOwner();
        if (owner.token === token) {
          rmSync(PROXY_SYNC_LOCK_DIR, { recursive: true, force: true });
        }
      };
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw error;
      }
    }

    const owner = readProxySyncLockOwner();
    if (proxySyncLockIsStale(owner)) {
      rmSync(PROXY_SYNC_LOCK_DIR, { recursive: true, force: true });
      continue;
    }
    await Bun.sleep(PROXY_SYNC_LOCK_POLL_MS);
  }

  const owner = readProxySyncLockOwner();
  throw new Error(`timed out waiting for proxy sync lock at ${PROXY_SYNC_LOCK_DIR}; current owner: ${JSON.stringify(owner)}`);
}

async function withProxySyncLock<T>(run: () => Promise<T>): Promise<T> {
  const release = await acquireProxySyncLock();
  try {
    return await run();
  } finally {
    release();
  }
}

function isRetriableZitadelApiError(message: string): boolean {
  const lowered = message.toLowerCase();
  return [
    "failed to connect",
    "connection refused",
    "empty reply from server",
    "timed out",
    "timeout was reached",
    "bad gateway",
    "service unavailable",
    "gateway timeout",
    "404 page not found",
    "http 400",
    "http 404",
    "http 502",
    "http 503",
    "http 504"
  ].some((needle) => lowered.includes(needle));
}

export function parseZitadelHttpOutput(raw: string): { status: number; body: string } {
  const markerIndex = raw.lastIndexOf(ZITADEL_HTTP_STATUS_MARKER);
  if (markerIndex === -1) {
    throw new Error("ZITADEL API response did not include an HTTP status marker");
  }

  const body = raw.slice(0, markerIndex).replace(/\n$/, "");
  const statusRaw = raw.slice(markerIndex + ZITADEL_HTTP_STATUS_MARKER.length).trim();
  const status = Number(statusRaw);
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new Error(`ZITADEL API response included invalid HTTP status: ${statusRaw || "<empty>"}`);
  }
  return { status, body };
}

function formatZitadelHttpFailure(method: string, path: string, status: number, body: string): string {
  return `ZITADEL API ${method} ${path} returned HTTP ${status}: ${compactCommandOutput(body)}`;
}

export function isZitadelNoChangesResponse(status: number, body: string): boolean {
  if (status !== 400) {
    return false;
  }
  try {
    const parsed = JSON.parse(body) as { code?: unknown; message?: unknown };
    return parsed.code === 9 && typeof parsed.message === "string" && parsed.message.toLowerCase().includes("no changes");
  } catch {
    return body.toLowerCase().includes("no changes");
  }
}

/**
 * Extracts a JSON document from command output that may contain leading chatter.
 *
 * Fresh Ubuntu hosts can emit bootstrap messages such as `Installing LXD...`
 * before the actual JSON payload appears. Traefik sync should tolerate that
 * during first install instead of aborting the whole converge.
 */
function parseJsonFromOutput<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  for (const marker of ["[", "{"]) {
    const index = trimmed.indexOf(marker);
    if (index === -1) {
      continue;
    }
    try {
      return JSON.parse(trimmed.slice(index)) as T;
    } catch {
      continue;
    }
  }

  return null;
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "route";
}

function splitProxyItems(rawValue: string): string[] {
  const normalized = rawValue.replaceAll("\n", ",");
  const items: string[] = [];
  let current = "";

  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char !== ",") {
      current += char;
      continue;
    }

    const remainder = normalized.slice(index + 1).trimStart();
    if (/^(https?:\/\/|tcp:\/\/|udp:\/\/)/.test(remainder)) {
      if (current.trim()) {
        items.push(current.trim());
      }
      current = "";
      continue;
    }

    current += char;
  }

  if (current.trim()) {
    items.push(current.trim());
  }

  return items;
}

function findIpv4(instance: LxcInstance): string | null {
  for (const iface of Object.values(instance.state?.network ?? {})) {
    for (const address of iface.addresses ?? []) {
      if (address.family === "inet" && address.scope === "global" && address.address) {
        return address.address;
      }
    }
  }
  return null;
}

function parseAuthSuffix(item: string): { route: string; auth: AuthSpec } {
  const authIndex = item.lastIndexOf("@auth");
  if (authIndex === -1) {
    return { route: item, auth: { enabled: false, groups: [] } };
  }

  const suffix = item.slice(authIndex);
  if (!/^@auth(?::[A-Za-z0-9._,-]+)?(?:~[A-Za-z0-9.-]+)?$/.test(suffix)) {
    throw new Error(`unsupported auth suffix: ${suffix}`);
  }

  const callbackIndex = suffix.indexOf("~");
  const policySuffix = callbackIndex === -1 ? suffix : suffix.slice(0, callbackIndex);
  const callbackHost = callbackIndex === -1 ? "" : suffix.slice(callbackIndex + 1).toLowerCase();
  if (callbackHost && (callbackHost.length > 253 || callbackHost.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))) {
    throw new Error(`auth callback host must be a concrete HTTPS hostname: ${callbackHost}`);
  }

  const groups = policySuffix.includes(":")
    ? policySuffix
        .slice(policySuffix.indexOf(":") + 1)
        .split(",")
        .map((group) => group.trim())
        .filter(Boolean)
    : [];

  return {
    route: item.slice(0, authIndex),
    auth: {
      enabled: true,
      groups: [...new Set(groups)].sort(),
      ...(callbackHost ? { callbackHost } : {})
    }
  };
}

function wildcardBaseHost(host: string): string | undefined {
  if (!host.includes("*")) {
    return undefined;
  }
  if (!host.startsWith("*.") || host.indexOf("*", 1) !== -1) {
    throw new Error(`wildcard host must use a single leading '*.' label: ${host}`);
  }
  const baseHost = host.slice(2);
  if (!baseHost || !baseHost.includes(".") || baseHost.includes("*")) {
    throw new Error(`wildcard host must include a concrete base domain: ${host}`);
  }
  return baseHost;
}

function proxyPort(value: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("proxy ports must be in 1–65535");
  }
  return port;
}

function parseProxyItem(item: string): HttpProxyItem | TransportProxyItem {
  const { route, auth } = parseAuthSuffix(item);

  if (route.startsWith("http://") || route.startsWith("https://")) {
    // URL.port drops an explicitly written :443 on HTTPS. Here the port
    // selects the guest service and only an omitted port means port 80.
    const authority = route.slice(route.indexOf("://") + 3).split(/[/?#]/, 1)[0];
    if (!authority || authority.includes("@") || authority.includes("\\") || authority.endsWith(":")) {
      throw new Error("expected a public hostname and optional backend port");
    }
    const explicitPort = /:(\d+)$/.exec(authority);
    const parsed = new URL(route);
    if (parsed.search || parsed.hash) {
      throw new Error(`query strings and fragments are not supported: ${item}`);
    }
    const wildcardBase = wildcardBaseHost(parsed.hostname);
    return {
      kind: "http",
      scheme: parsed.protocol.replace(":", "") as "http" | "https",
      host: parsed.hostname,
      ...(wildcardBase ? { wildcardBaseHost: wildcardBase } : {}),
      path: parsed.pathname || "/",
      targetPort: explicitPort ? proxyPort(explicitPort[1]) : 80,
      auth
    };
  }

  if (auth.enabled) {
    throw new Error("auth protection is supported only for http:// and https:// routes");
  }

  const match = /^(tcp|udp):\/\/([0-9]{1,5}):([0-9]{1,5})$/.exec(route);
  if (!match) {
    throw new Error(`unsupported proxy value: ${item}`);
  }

  const hostPort = proxyPort(match[2]);
  if (match[1] === "tcp" && [80, 443, 4180, 18080].includes(hostPort)) {
    throw new Error(`TCP host port ${hostPort} is reserved by Terrarium`);
  }
  return {
    kind: match[1] as "tcp" | "udp",
    hostPort,
    containerPort: proxyPort(match[3])
  };
}

/** Parses the public `user.proxy` label grammar shared by launch and sync. */
export function parseProxyLabel(label: string): Array<HttpProxyItem | TransportProxyItem> {
  return splitProxyItems(label).map(parseProxyItem);
}

export function validateProxyLabel(label: string): void {
  parseProxyLabel(label);
}

function zitadelCurlBase(authDomain: string, pat: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string): string[] {
  const cmd = [
    "curl",
    "-sS",
    "--noproxy",
    "*",
    "--resolve",
    `${authDomain}:443:127.0.0.1`,
    "--connect-timeout",
    "10",
    "--max-time",
    "20",
    "--write-out",
    `\n${ZITADEL_HTTP_STATUS_MARKER}%{http_code}`
  ];
  if (existsSync(SYSTEM_CA_BUNDLE_PATH)) {
    cmd.push("--cacert", SYSTEM_CA_BUNDLE_PATH);
  }
  cmd.push("-X", method, "-H", `Authorization: Bearer ${pat}`, "-H", "Content-Type: application/json", url);
  return cmd;
}

async function lxcInstanceExists(instanceName: string): Promise<boolean> {
  if (!instanceName) {
    return false;
  }
  const result = await runAllowFailure(["lxc", "info", instanceName]);
  return result.exitCode === 0;
}

async function readLocalZitadelPat(config: Record<string, unknown>): Promise<{ pat?: string; error?: string }> {
  const instanceName = configString(config, "terrarium_zitadel_instance_name", DEFAULT_ZITADEL_INSTANCE_NAME);
  const bootstrapDir = configString(config, "terrarium_zitadel_bootstrap_dir") || ZITADEL_BOOTSTRAP_DIR;
  const patPath = `${bootstrapDir}/admin-sa.pat`;

  if (await lxcInstanceExists(instanceName)) {
    const result = await runAllowFailure(["lxc", "exec", instanceName, "--", "cat", patPath]);
    if (result.exitCode !== 0) {
      return { error: `route auth local IDP sync requires ${patPath} inside ${instanceName}` };
    }
    return { pat: result.stdout.trim() };
  }

  if (!existsSync(patPath)) {
    return { error: `route auth local IDP sync requires ${patPath}` };
  }
  return { pat: readFileSync(patPath, "utf8").trim() };
}

async function zitadelApi<T>(
  authDomain: string,
  pat: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown
): Promise<T> {
  const cmd = zitadelCurlBase(authDomain, pat, method, `https://${authDomain}${path}`);
  if (body !== undefined && method !== "GET") {
    cmd.push("-d", JSON.stringify(body));
  }

  let lastError = "";
  for (let attempt = 0; attempt < ZITADEL_WAIT_ATTEMPTS; attempt += 1) {
    const result = await runAllowFailure(cmd);
    if (result.exitCode === 0) {
      try {
        const response = parseZitadelHttpOutput(result.stdout);
        if (response.status >= 200 && response.status < 300) {
          return JSON.parse(response.body || "null") as T;
        }
        if (isZitadelNoChangesResponse(response.status, response.body)) {
          return JSON.parse(response.body || "null") as T;
        }
        lastError = formatZitadelHttpFailure(method, path, response.status, response.body);
      } catch (error) {
        lastError = String(error).replace(/^Error: /, "");
      }
    } else {
      lastError = result.stderr.trim() || result.stdout.trim() || `ZITADEL API ${method} ${path} failed`;
    }
    if (!isRetriableZitadelApiError(lastError)) {
      throw new Error(lastError);
    }
    await Bun.sleep(ZITADEL_WAIT_INTERVAL_MS);
  }

  throw new Error(`timed out waiting for ZITADEL API ${method} ${path}: ${lastError}`);
}

async function lookupZitadelProjectId(authDomain: string, pat: string, outputs: Record<string, { value?: string }>): Promise<string> {
  const outputValue = outputs.project_id?.value?.trim();
  if (outputValue) {
    return outputValue;
  }

  const projects = await zitadelApi<{ result?: ZitadelProject[] }>(authDomain, pat, "POST", "/management/v1/projects/_search", {});
  const project = (projects.result ?? []).find((entry) => entry.name === "Terrarium");
  if (!project?.id) {
    throw new Error("failed to find Terrarium project in ZITADEL");
  }
  return project.id;
}

async function lookupRoutesAppId(authDomain: string, pat: string, projectId: string): Promise<string> {
  const apps = await zitadelApi<{ result?: ZitadelApp[] }>(
    authDomain,
    pat,
    "POST",
    `/management/v1/projects/${projectId}/apps/_search`,
    {}
  );
  const app = (apps.result ?? []).find((entry) => entry.name === ZITADEL_ROUTES_APP_NAME);
  if (!app?.id) {
    throw new Error("failed to find terrarium-routes app in ZITADEL");
  }
  return app.id;
}

async function syncLocalRoutesClient(config: Record<string, unknown>, profiles: RouteAuthProfile[]): Promise<string[]> {
  const idpMode = configString(config, "terrarium_idp_mode");
  if (idpMode !== "local") {
    return [];
  }
  const idpProvider = resolveEffectiveIdpProvider(idpMode, configString(config, "terrarium_idp_provider"));
  if (idpProvider !== "zitadel") {
    return [];
  }

  const authDomain = configString(config, "terrarium_auth_domain");
  const manageDomain = configString(config, "terrarium_manage_domain");
  if (!authDomain || !manageDomain) {
    return ["route auth local IDP sync requires terrarium_auth_domain and terrarium_manage_domain"];
  }

  const { pat: adminPat = "", error } = await readLocalZitadelPat(config);
  if (error) {
    return [error];
  }
  if (!adminPat) {
    return ["route auth local IDP sync requires a non-empty bootstrap PAT"];
  }

  const outputs = readJsonFile<Record<string, { value?: string }>>(resolveLocalIdpOutputsPath(config), {});

  try {
    const projectId = await lookupZitadelProjectId(authDomain, adminPat, outputs);
    const appId = await lookupRoutesAppId(authDomain, adminPat, projectId);
    const redirectUris =
      profiles.length > 0
        ? profiles.map((profile) => `https://${profile.callbackHost}${profile.callbackPath}`)
        : [`https://${manageDomain}/oauth2/app/callback`];
    const postLogoutRedirectUris = [...new Set([`https://${manageDomain}/`, ...profiles.map((profile) => `https://${profile.callbackHost}/`)])];

    await zitadelApi(
      authDomain,
      adminPat,
      "PUT",
      `/management/v1/projects/${projectId}/apps/${appId}/oidc_config`,
      {
        redirectUris,
        responseTypes: ["OIDC_RESPONSE_TYPE_CODE"],
        grantTypes: ["OIDC_GRANT_TYPE_AUTHORIZATION_CODE", "OIDC_GRANT_TYPE_REFRESH_TOKEN"],
        appType: "OIDC_APP_TYPE_WEB",
        authMethodType: "OIDC_AUTH_METHOD_TYPE_BASIC",
        postLogoutRedirectUris,
        version: "OIDC_VERSION_1_0",
        devMode: false,
        accessTokenType: "OIDC_TOKEN_TYPE_BEARER",
        accessTokenRoleAssertion: true,
        idTokenRoleAssertion: true,
        idTokenUserinfoAssertion: true,
        clockSkew: "0s",
        additionalOrigins: [],
        skipNativeAppSuccessPage: false,
        loginVersion: {
          loginV2: {
            baseUri: `https://${authDomain}/ui/v2/login/`
          }
        }
      }
    );
  } catch (error) {
    return [String(error).replace(/^Error: /, "")];
  }

  return [];
}

function loadUfwState(): DesiredPort[] {
  return readJsonFile<DesiredPort[]>(UFW_STATE_PATH, []);
}

// Bound requests on hosts where LXD omits parts of the list response.
async function readMissing<T>(items: T[], read: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (next < items.length) await read(items[next++]);
  }));
}

async function loadInstancesForProxySync(): Promise<LxcInstance[]> {
  const result = await runAllowFailure(lxcArgs("list", "-f", "json"), { timeoutMs: 15_000 });
  if (result.exitCode !== 0) {
    throw new Error(`LXD is not ready; refusing to overwrite proxy configuration: ${compactCommandOutput(result.stderr || result.stdout)}`);
  }

  const parsed = parseJsonFromOutput<LxcInstance[]>(result.stdout);
  if (!parsed) {
    throw new Error(`LXD output was not valid JSON; refusing to overwrite proxy configuration: ${compactCommandOutput(result.stdout)}`);
  }

  if (!Array.isArray(parsed)) throw new Error("Invalid LXD instance list");
  return parsed.map(item => {
    const normalized = parseInstance(item);
    if (!item.config && !item.expanded_config) throw new Error(`${item.name}: incomplete LXD config inventory`);
    return {
      ...normalized, state: item.state, devices: item.devices, expanded_devices: item.expanded_devices,
      config: { ...normalized.config, ...normalized.expanded_config }
    };
  });
}

function containersWithProxyLabels(containers: LxcInstance[]): LxcInstance[] {
  return containers.filter((container) => !["ingress", "image-staging"].includes(container.config?.["user.terrarium.role"] ?? "") && !container.config?.["user.terrarium.quarantined-nics"] && (container.config?.["user.proxy"]?.trim() ?? "").length > 0);
}

function proxyBackendKey(containerName: string, proto: ProxyBackendProtocol, targetPort: number): string {
  return `${containerName}:${proto}:${targetPort}`;
}

function proxyBackendDeviceName(key: string, proto: ProxyBackendProtocol, targetPort: number): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 10);
  return `${PROXY_BACKEND_DEVICE_PREFIX}-${proto}-${targetPort}-${hash}`;
}

function parseRouteInventory(containers: LxcInstance[]) {
  const routes = new Map<LxcInstance, { rawItem: string; index: number; item: ReturnType<typeof parseProxyItem> }[]>();
  const errors: string[] = [];
  for (const container of containers) {
    const items = [];
    for (const [index, rawItem] of splitProxyItems(container.config?.["user.proxy"] ?? "").entries()) {
      try {
        items.push({ rawItem, index, item: parseProxyItem(rawItem) });
      } catch (error) {
        errors.push(`${container.name ?? "unknown"}: ${String(error).replace(/^Error: /, "")}`);
      }
    }
    routes.set(container, items);
  }
  return { routes, errors };
}

export function collectDesiredProxyBackendSpecs(containers: LxcInstance[], inventory = parseRouteInventory(containers)): ProxyBackendSpec[] {
  const specs = new Map<string, ProxyBackendSpec>();
  for (const container of containersWithProxyLabels(containers)) {
    if (!container.name) continue;
    for (const { item } of inventory.routes.get(container) ?? []) {
      const proto = item.kind === "http" ? "tcp" : item.kind;
      const targetPort = item.kind === "http" ? item.targetPort : item.containerPort;
      const key = proxyBackendKey(container.name, proto, targetPort);
      specs.set(key, {
        key,
        containerName: container.name,
        proto,
        targetPort,
        deviceName: proxyBackendDeviceName(key, proto, targetPort)
      });
    }
  }

  return [...specs.values()].sort((left, right) => left.key.localeCompare(right.key));
}

function validProxyBackendHostPort(port: number | undefined): port is number {
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= PROXY_BACKEND_BASE_PORT &&
    port <= PROXY_BACKEND_MAX_PORT
  );
}

export function parseProxyListenPort(listen: unknown): number | null {
  if (typeof listen !== "string") {
    return null;
  }

  const match = listen.match(/^(?:tcp|udp):.+:(\d+)$/);
  if (!match) {
    return null;
  }

  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export function collectExistingProxyBackendDevices(containers: LxcInstance[]): ExistingProxyBackendDevice[] {
  const devices = new Map<string, ExistingProxyBackendDevice>();

  for (const container of containers) {
    if (!container.name) {
      continue;
    }

    for (const deviceMap of [container.devices, container.expanded_devices]) {
      if (!deviceMap) {
        continue;
      }

      for (const [deviceName, device] of Object.entries(deviceMap)) {
        if (!deviceName.startsWith(`${PROXY_BACKEND_DEVICE_PREFIX}-`) || device?.type !== "proxy") {
          continue;
        }

        const listenPort = parseProxyListenPort(device.listen);
        devices.set(`${container.name}\0${deviceName}`, {
          containerName: container.name,
          deviceName,
          listen: device.listen,
          connect: device.connect,
          bind: device.bind,
          ...(listenPort === null ? {} : { hostPort: listenPort })
        });
      }
    }
  }

  return [...devices.values()].sort(
    (left, right) => left.containerName.localeCompare(right.containerName) || left.deviceName.localeCompare(right.deviceName)
  );
}

function proxyBackendDeviceNamesByContainer(specs: ProxyBackendSpec[]): Map<string, Set<string>> {
  const names = new Map<string, Set<string>>();

  for (const spec of specs) {
    let containerNames = names.get(spec.deviceInstance ?? spec.containerName);
    if (!containerNames) {
      containerNames = new Set<string>();
      names.set(spec.deviceInstance ?? spec.containerName, containerNames);
    }
    containerNames.add(spec.deviceName);
  }

  return names;
}

export function findStaleExistingProxyBackendDevices(
  existingDevices: ExistingProxyBackendDevice[],
  specs: ProxyBackendSpec[]
): ExistingProxyBackendDevice[] {
  const desiredNamesByContainer = proxyBackendDeviceNamesByContainer(specs);
  return existingDevices.filter((device) => {
    const desiredNames = desiredNamesByContainer.get(device.containerName);
    return !desiredNames?.has(device.deviceName);
  });
}

function proxyBackendDeviceIdentity(device: { containerName: string; deviceName: string; deviceInstance?: string }): string {
  return `${device.deviceInstance ?? device.containerName}\0${device.deviceName}`;
}

export function planProxyBackendEntries(
  specs: ProxyBackendSpec[],
  previous: ProxyBackendStateEntry[],
  keptExistingDevices: ExistingProxyBackendDevice[],
  reserved = new Set<number>()
): { entries: ProxyBackendStateEntry[]; errors: string[] } {
  const previousByKey = new Map<string, ProxyBackendStateEntry>();
  const existingByDesiredKey = new Map<string, ExistingProxyBackendDevice>();
  const desiredKeyByDevice = new Map(specs.map((spec) => [proxyBackendDeviceIdentity(spec), spec.key]));
  const keptDevicesByPort = new Map<number, ExistingProxyBackendDevice[]>();
  const usedPorts = new Set(reserved);
  const assigned = new Set<number>();

  for (const entry of previous) {
    if (!previousByKey.has(entry.key)) {
      previousByKey.set(entry.key, entry);
    }
    if (validProxyBackendHostPort(entry.hostPort)) {
      usedPorts.add(entry.hostPort);
    }
  }

  for (const device of keptExistingDevices) {
    if (validProxyBackendHostPort(device.hostPort)) {
      usedPorts.add(device.hostPort);
      const devices = keptDevicesByPort.get(device.hostPort) ?? [];
      devices.push(device);
      keptDevicesByPort.set(device.hostPort, devices);
    }

    const desiredKey = desiredKeyByDevice.get(proxyBackendDeviceIdentity(device));
    if (desiredKey && !existingByDesiredKey.has(desiredKey)) {
      existingByDesiredKey.set(desiredKey, device);
    }
  }

  const entries: ProxyBackendStateEntry[] = [];
  const errors: string[] = [];

  const portAvailableForSpec = (port: number, spec: ProxyBackendSpec): boolean => {
    if (reserved.has(port) || assigned.has(port)) return false;
    const devices = keptDevicesByPort.get(port) ?? [];
    return devices.every((device) => proxyBackendDeviceIdentity(device) === proxyBackendDeviceIdentity(spec));
  };

  for (const spec of specs) {
    const previousEntry = previousByKey.get(spec.key);
    const existingDevice = existingByDesiredKey.get(spec.key);
    let hostPort =
      previousEntry?.hostPort &&
      validProxyBackendHostPort(previousEntry.hostPort) &&
      portAvailableForSpec(previousEntry.hostPort, spec)
        ? previousEntry.hostPort
        : undefined;

    if (!hostPort && validProxyBackendHostPort(existingDevice?.hostPort) && portAvailableForSpec(existingDevice.hostPort, spec)) {
      hostPort = existingDevice.hostPort;
    }

    if (!hostPort) {
      try {
        hostPort = allocateProxyBackendPort(usedPorts);
      } catch (error) {
        errors.push(`${spec.containerName}: ${String(error).replace(/^Error: /, "")}`);
        continue;
      }
    }

    usedPorts.add(hostPort);
    assigned.add(hostPort);
    entries.push({ ...spec, hostPort });
  }

  return { entries, errors };
}

function isProxyBackendStateEntry(value: unknown): value is ProxyBackendStateEntry {
  if (!value || typeof value !== "object") {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.key === "string" &&
    typeof entry.containerName === "string" &&
    (entry.proto === "tcp" || entry.proto === "udp") &&
    Number.isInteger(entry.targetPort) &&
    Number.isInteger(entry.hostPort) &&
    typeof entry.deviceName === "string"
  );
}

function loadProxyBackendState(): ProxyBackendStateEntry[] {
  const raw = readJsonFile<unknown>(PROXY_BACKEND_STATE_PATH, []);
  if (!Array.isArray(raw) || !raw.every(isProxyBackendStateEntry)) throw new Error("Invalid saved proxy backend state");
  return raw;
}

function allocateProxyBackendPort(usedPorts: Set<number>): number {
  for (let port = PROXY_BACKEND_BASE_PORT; port <= PROXY_BACKEND_MAX_PORT; port += 1) {
    if (!usedPorts.has(port)) {
      return port;
    }
  }
  throw new Error(`no free Terrarium proxy backend ports in ${PROXY_BACKEND_BASE_PORT}-${PROXY_BACKEND_MAX_PORT}`);
}

function backendListenAddress(entry: ProxyBackendStateEntry): string {
  return `${entry.proto}:127.0.0.1:${entry.hostPort}`;
}

function backendConnectAddress(entry: ProxyBackendStateEntry): string {
  return `${entry.proto}:${entry.targetAddress ?? "127.0.0.1"}:${entry.targetPort}`;
}

function deviceMissing(output: string): boolean {
  const lowered = output.toLowerCase();
  return lowered.includes("not found") || lowered.includes("does not exist") || lowered.includes("doesn't exist");
}

type ProxyMember = Pick<VmCapability, "member" | "clustered">;
type DeviceChange = { entry: ProxyBackendStateEntry; operation: "add" | "set" };

/** Inventory and validation only. Never start a helper or change a device while planning. */
export async function planProxySync(
  instances: LxcInstance[],
  host: ProxyMember,
  config: Record<string, unknown>,
  previous: ProxyBackendStateEntry[],
  firewall: DesiredPort[],
  run: LxdRunner = runAllowFailure,
  authPorts = new Map<string, number>()
) {
  if (host.clustered && !host.member) throw new Error("Missing local cluster member name");
  for (const instance of instances) {
    if (!instance.name || !instance.status || (host.clustered && !instance.location)) {
      throw new Error("Incomplete LXD instance inventory");
    }
  }
  const network = configString(config, "terrarium_lxd_network_name", "terrarium-ovn");
  const local = (instance: LxcInstance) => !host.clustered || instance.location === host.member;
  const needsIngress = (instance: LxcInstance) => instance.type === "virtual-machine" || !local(instance);
  const localInstances = instances.filter(local);
  const eligible = containersWithProxyLabels(instances)
    .filter(instance => instance.status?.toLowerCase() === "running")
    .sort((a, b) => a.name!.localeCompare(b.name!));
  const inventory = parseRouteInventory(eligible);
  assertProxySyncSucceeded({ dynamicErrors: inventory.errors });

  const missingState = eligible.filter(instance => needsIngress(instance) && !instance.state?.network);
  await readMissing(missingState, async instance => {
    const path = `/1.0/instances/${encodeURIComponent(instance.name!)}/state?project=default`;
    const state = JSON.parse(await lxcCommand(["query", path], { timeoutMs: 15_000 }, run)) as LxcState;
    if (!state?.network || typeof state.network !== "object" || Array.isArray(state.network)) {
      throw new Error(`${instance.name}: incomplete LXD network inventory`);
    }
    instance.state = state;
  });

  const specs: ProxyBackendSpec[] = [];
  const routable: LxcInstance[] = [];
  const reserved = new Set<number>();
  let ingress: { member: string; network: string } | undefined;
  for (const instance of eligible) {
    const desired = collectDesiredProxyBackendSpecs([instance], inventory);
    if (needsIngress(instance)) {
      const address = managedInstanceAddress(parseInstance(instance), network, instance.state?.network ?? {});
      if (!address) {
        console.warn(`${PREFIX}: ${instance.name}: waiting for an IPv4 address on ${network}; routes withdrawn`);
        continue;
      }
      ingress = { member: host.member, network };
      const deviceInstance = ingressInstanceName(host.member);
      specs.push(...desired.map(spec => ({ ...spec, deviceInstance, targetAddress: address })));
    } else {
      specs.push(...desired);
    }
    for (const { item: route } of inventory.routes.get(instance)!) {
      if (route.kind !== "http") reserved.add(route.hostPort);
    }
    routable.push(instance);
  }

  // LXD normally supplies complete maps. A partial map gets one instance
  // query instead of two reads per backend, and a failed query aborts sync.
  const deviceOwners = new Set([...previous, ...specs].map(spec => spec.deviceInstance ?? spec.containerName));
  const partial = localInstances.filter(instance => {
    if (!instance.devices && !instance.expanded_devices) return deviceOwners.has(instance.name!);
    return collectExistingProxyBackendDevices([instance]).some(device => !device.connect || !device.listen);
  });
  await readMissing(partial, async instance => {
    const path = `/1.0/instances/${encodeURIComponent(instance.name!)}?project=default`;
    const raw = JSON.parse(await lxcCommand(["query", path], { timeoutMs: 15_000 }, run));
    const full = parseInstance(raw);
    if ((!raw.devices && !raw.expanded_devices) || full.name !== instance.name ||
        collectExistingProxyBackendDevices([full]).some(device => !device.listen || !device.connect)) {
      throw new Error(`${instance.name}: incomplete LXD device inventory`);
    }
    instance.devices = full.devices;
    instance.expanded_devices = full.expanded_devices;
  });
  const devices = collectExistingProxyBackendDevices(localInstances);
  const byIdentity = new Map(devices.map(device => [proxyBackendDeviceIdentity(device), device]));
  const stale = findStaleExistingProxyBackendDevices(devices, specs);
  // Reserve stale ports until publication succeeds, so no new listener
  // can route traffic through a backend which is still serving old routes.
  const { entries, errors } = planProxyBackendEntries(specs, previous, devices, reserved);
  const targets = Object.fromEntries(entries.map(entry => [entry.key, { address: "127.0.0.1", port: entry.hostPort }]));
  const routes = buildDynamicConfig(routable, config, targets, authPorts, inventory);
  const activeAuth = new Set(routes.authProfiles.map(profile => profile.containerName));
  const retiredAuth = [...authPorts.keys()].filter(name => !activeAuth.has(name));
  const changes: DeviceChange[] = [];
  const owners = new Map(localInstances.map(instance => [instance.name, instance]));
  for (const entry of entries) {
    const existing = byIdentity.get(proxyBackendDeviceIdentity(entry));
    const owner = owners.get(entry.deviceInstance ?? entry.containerName);
    if (!existing && (owner?.devices?.[entry.deviceName] || owner?.expanded_devices?.[entry.deviceName])) {
      errors.push(`${entry.deviceName} is already used by a different device`);
    }
    if (existing?.listen === backendListenAddress(entry) && existing.connect === backendConnectAddress(entry)
      && (existing.bind ?? "host") === "host") continue;
    changes.push({ entry, operation: existing ? "set" : "add" });
  }
  assertProxySyncSucceeded({ dynamicErrors: routes.errors, backendErrors: errors });
  return {
    ingress, entries, changes, stale,
    staticYaml: buildStaticConfig(config, routes.extraEntrypoints),
    dynamicYaml: routes.dynamicYaml,
    probeHost: routes.probeHost,
    authProfiles: routes.authProfiles, retiredAuth,
    firewall: planFirewall(firewall, routes.ufwPorts)
  };
}

type ProxyPlan = Awaited<ReturnType<typeof planProxySync>>;

async function changeBackend({ entry, operation }: DeviceChange, run: LxdRunner): Promise<void> {
  await lxcCommand(["config", "device", operation, entry.deviceInstance ?? entry.containerName, entry.deviceName,
    ...(operation === "add" ? ["proxy"] : []), `listen=${backendListenAddress(entry)}`, `connect=${backendConnectAddress(entry)}`,
    "bind=host"], { timeoutMs: 30_000 }, run);
}

function routeHostAllowedForManagedAuth(host: string, rootDomain: string, manageDomain: string): boolean {
  const baseHost = host.startsWith("*.") ? host.slice(2) : host;
  const effectiveRootDomain = rootDomain || parentDomain(manageDomain);
  if (!effectiveRootDomain) {
    return Boolean(manageDomain && baseHost === manageDomain);
  }
  return baseHost === effectiveRootDomain || baseHost.endsWith(`.${effectiveRootDomain}`);
}

function routeAuthRootDomain(config: Record<string, unknown>): string {
  return configString(config, "terrarium_root_domain") || parentDomain(configString(config, "terrarium_manage_domain"));
}

function routeAuthAllowedHostDescription(rootDomain: string, manageDomain: string): string {
  const effectiveRootDomain = rootDomain || parentDomain(manageDomain);
  if (effectiveRootDomain) {
    return `${effectiveRootDomain} or a subdomain of it`;
  }
  return manageDomain || "<configured management domain>";
}

function parentDomain(host: string): string {
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) {
    return "";
  }
  return parts.slice(1).join(".");
}

function normalizedRouteAuthGroups(groups: string[]): string[] {
  return [...new Set(groups)].sort();
}

function normalizedRouteAuthPath(path: string): string {
  const segments = path.split("/").filter(Boolean);
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

function routeAuthProfileKey(host: string, callbackHost = host, path = "/"): string {
  return `${host}\n${callbackHost}\n${normalizedRouteAuthPath(path)}`;
}

function routeAuthProxyPrefix(path: string): string {
  const normalizedPath = normalizedRouteAuthPath(path);
  return normalizedPath === "/" ? "/oauth2" : `/oauth2${normalizedPath}`;
}

function routeAuthProfileSuffix(host: string, callbackHost = host, path = "/"): string {
  const normalizedPath = normalizedRouteAuthPath(path);
  const pathSuffix = normalizedPath === "/" ? "" : `-${normalizedPath.split("/").filter(Boolean).join("-")}`;
  const base = slugify(`${callbackHost || host}${pathSuffix}`);
  const trimmed = base.length > 56 ? base.slice(0, 56).replace(/-+$/g, "") : base;
  const readable = trimmed || "route";
  const hash = createHash("sha256").update(routeAuthProfileKey(host, callbackHost, path)).digest("hex").slice(0, 10);
  return `${readable}-${hash}`;
}

function sameRouteAuthGroups(left: string[], right: string[]): boolean {
  const normalizedLeft = normalizedRouteAuthGroups(left);
  const normalizedRight = normalizedRouteAuthGroups(right);
  return normalizedLeft.length === normalizedRight.length && normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

function describeRouteAuthGroups(groups: string[]): string {
  return groups.length > 0 ? groups.join(",") : "authenticated";
}

function routeAuthList(values: string[]): string {
  return `[ ${values.map((value) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(", ")} ]`;
}

function escapeHostRegexp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function hostRule(host: string): string {
  const baseHost = wildcardBaseHost(host);
  if (!baseHost) {
    return `Host(\`${host}\`)`;
  }
  return `HostRegexp(\`^[^.]+\\.${escapeHostRegexp(baseHost)}$\`)`;
}

function tlsConfigForRoute(item: HttpProxyItem): Record<string, unknown> {
  if (!item.wildcardBaseHost) {
    return { certResolver: "letsencrypt" };
  }
  return {
    certResolver: "letsencrypt",
    domains: [
      {
        main: item.wildcardBaseHost,
        sans: [`*.${item.wildcardBaseHost}`]
      }
    ]
  };
}

function validateWildcardRoute(item: HttpProxyItem, rawItem: string, dnsProvider: string): string | null {
  if (!item.wildcardBaseHost && item.auth.callbackHost) {
    return `auth callback host suffix is supported only on wildcard routes: ${rawItem}`;
  }
  if (!item.wildcardBaseHost) {
    return null;
  }
  if (item.scheme === "https" && !dnsProvider) {
    return `wildcard HTTPS route ${rawItem} requires DNS-01 ACME; run terrariumctl set dns provider <provider> KEY:VALUE`;
  }
  if (item.auth.enabled && !item.auth.callbackHost) {
    return `wildcard auth route ${rawItem} requires a concrete callback host suffix such as @auth~auth.${item.wildcardBaseHost}`;
  }
  if (item.auth.callbackHost && !(item.auth.callbackHost === item.wildcardBaseHost || item.auth.callbackHost.endsWith(`.${item.wildcardBaseHost}`))) {
    return `wildcard auth callback host ${item.auth.callbackHost} must be ${item.wildcardBaseHost} or a subdomain of it`;
  }
  return null;
}

/** Reserve published and staged listeners until Traefik accepts their replacement. */
function loadRouteAuthPorts(): Map<string, number> {
  const ports = new Map<string, number>();
  if (!existsSync(ROUTE_AUTH_DIR)) return ports;
  for (const name of readdirSync(ROUTE_AUTH_DIR)) {
    if (!/^route-[a-z0-9-]+-[a-f0-9]{10}\.cfg$/.test(name)) continue;
    const config = readFileSync(join(ROUTE_AUTH_DIR, name), "utf8");
    const address = /^http_address = "127\.0\.0\.1:(\d+)"$/m.exec(config);
    if (!address) throw new Error(`Invalid route listener: ${name}`);
    ports.set(name.slice(0, -4), proxyPort(address[1]));
  }
  return ports;
}

export function buildRouteAuthProfiles(
  containers: LxcInstance[], config: Record<string, unknown>,
  authPorts = new Map<string, number>(), inventory = parseRouteInventory(containers)
): { profiles: RouteAuthProfile[]; errors: string[] } {
  const rootDomain = routeAuthRootDomain(config);
  const manageDomain = configString(config, "terrarium_manage_domain");
  const dnsProvider = configString(config, "terrarium_acme_dns_provider");
  const profilePolicies = new Map<string, { host: string; path: string; callbackHost: string; wildcardBaseHost?: string; groups: string[] }>();
  const errors = [...inventory.errors];

  for (const container of containers) {
    const name = container.name ?? "unknown";
    for (const { rawItem, item: parsed } of inventory.routes.get(container) ?? []) {
      if (parsed.kind !== "http" || !parsed.auth.enabled) {
        continue;
      }
      const wildcardError = validateWildcardRoute(parsed, rawItem, dnsProvider);
      if (wildcardError) {
        errors.push(`${name}: ${wildcardError}`);
        continue;
      }

      if (!routeHostAllowedForManagedAuth(parsed.host, rootDomain, manageDomain)) {
        errors.push(`${name}: auth-protected route host ${parsed.host} must be ${routeAuthAllowedHostDescription(rootDomain, manageDomain)}`);
        continue;
      }

      const groups = normalizedRouteAuthGroups(parsed.auth.groups);
      const callbackHost = parsed.auth.callbackHost ?? parsed.host;
      const path = normalizedRouteAuthPath(parsed.path);
      const profileKey = routeAuthProfileKey(parsed.host, callbackHost, path);
      const existingPolicy = profilePolicies.get(profileKey);
      if (existingPolicy && !sameRouteAuthGroups(existingPolicy.groups, groups)) {
        errors.push(
          `${name}: auth-protected routes for ${callbackHost}${path} must use one group policy; found ${describeRouteAuthGroups(existingPolicy.groups)} and ${describeRouteAuthGroups(groups)}`
        );
        continue;
      }
      profilePolicies.set(profileKey, {
        host: parsed.host,
        path,
        callbackHost,
        ...(parsed.wildcardBaseHost ? { wildcardBaseHost: parsed.wildcardBaseHost } : {}),
        groups
      });
    }
  }

  const profiles: RouteAuthProfile[] = [];
  const sortedPolicies = [...profilePolicies.values()].sort(
    (left, right) =>
      left.host.localeCompare(right.host) ||
      left.callbackHost.localeCompare(right.callbackHost) ||
      left.path.localeCompare(right.path) ||
      left.groups.join(",").localeCompare(right.groups.join(","))
  );
  const reserved = new Set(authPorts.values());
  const assigned = new Set<number>();
  let nextPort = ROUTE_AUTH_BASE_PORT;
  for (const policy of sortedPolicies) {
    const suffix = routeAuthProfileSuffix(policy.host, policy.callbackHost, policy.path);
    const proxyPrefix = routeAuthProxyPrefix(policy.path);
    const containerName = `route-${suffix}`;
    let port = authPorts.get(containerName);
    if (!port || assigned.has(port)) {
      while (reserved.has(nextPort) || assigned.has(nextPort)) nextPort++;
      if (nextPort >= 18080) throw new Error("No free route authentication listener ports");
      port = nextPort++;
    }
    assigned.add(port);
    profiles.push({
      key: routeAuthProfileKey(policy.host, policy.callbackHost, policy.path),
      host: policy.host,
      path: policy.path,
      callbackHost: policy.callbackHost,
      ...(policy.wildcardBaseHost ? { wildcardBaseHost: policy.wildcardBaseHost } : {}),
      groups: policy.groups,
      port,
      proxyPrefix,
      callbackPath: `${proxyPrefix}/callback`,
      middlewareName: `lxc-auth-${suffix}`,
      serviceName: `oauth2-proxy-route-${suffix}`,
      containerName
    });
  }

  return { profiles, errors };
}

export function buildRouteAuthRedirectUris(routeLabels: string[], config: Record<string, unknown>): { redirectUris: string[]; errors: string[] } {
  const containers = routeLabels.map((label, index) => ({
    name: `route-auth-${index}`,
    config: {
      "user.proxy": label
    }
  }));
  const { profiles, errors } = buildRouteAuthProfiles(containers, config);
  return {
    redirectUris: profiles.map((profile) => `https://${profile.callbackHost}${profile.callbackPath}`),
    errors
  };
}

export function buildRouteAuthComposeArtifacts(
  config: Record<string, unknown>,
  profiles: RouteAuthProfile[],
  clientId: string,
  clientSecret: string,
  cookieSecret: string
): RouteAuthComposeArtifacts {
  const idpMode = configString(config, "terrarium_idp_mode");
  const localIdp = idpMode === "local";
  const localAuthDomain = configString(config, "terrarium_auth_domain");
  const idpProvider = resolveEffectiveIdpProvider(idpMode, configString(config, "terrarium_idp_provider"));
  const localIssuer = idpProvider === "logto" ? `https://${localAuthDomain}/oidc` : `https://${localAuthDomain}`;
  const issuer = localIdp && localAuthDomain ? localIssuer : configString(config, "terrarium_oidc_issuer");
  const oauth2ProxyImage = configString(config, "terrarium_oauth2_proxy_image", DEFAULT_OAUTH2_PROXY_IMAGE);
  const oauth2ProxyUid = configString(config, "terrarium_oauth2_proxy_uid", DEFAULT_OAUTH2_PROXY_UID);
  const oauth2ProxyGid = requireRouteAuthOauth2ProxyGid(config);
  const oidcGroupsClaim = resolveOidcGroupsClaim(config, idpProvider);
  const oidcScopes = resolveOidcScopes(config, idpProvider);
  const profileConfigs: Record<string, string> = {};

  const services = Object.fromEntries(
    profiles.map((profile) => {
      const wildcardCookieDomain = profile.wildcardBaseHost ? `.${profile.wildcardBaseHost}` : "";
      const cfgLines = [
        'provider = "oidc"',
        'provider_display_name = "Terrarium"',
        `http_address = "127.0.0.1:${profile.port}"`,
        `proxy_prefix = "${profile.proxyPrefix}"`,
        `redirect_url = "${profile.wildcardBaseHost ? `https://${profile.callbackHost}${profile.callbackPath}` : profile.callbackPath}"`,
        `oidc_issuer_url = "${issuer}"`,
        `oidc_groups_claim = "${oidcGroupsClaim}"`,
        `client_id = "${clientId}"`,
        `client_secret = "${clientSecret}"`,
        `cookie_secret = "${cookieSecret}"`,
        `cookie_name = "${profile.wildcardBaseHost ? "terrarium_route" : "__Host-terrarium_route"}_${profile.containerName.replace(/^route-/, "")}"`,
        "cookie_secure = true",
        'cookie_path = "/"',
        ...(wildcardCookieDomain ? [`cookie_domains = [ "${wildcardCookieDomain}" ]`] : []),
        `whitelist_domains = [ "${wildcardCookieDomain || profile.host}" ]`,
        'email_domains = [ "*" ]',
        'upstreams = [ "static://202" ]',
        `scope = "${oidcScopes}"`,
        "reverse_proxy = true",
        'trusted_proxy_ips = [ "127.0.0.1/32", "::1/128" ]',
        'code_challenge_method = "S256"',
        "skip_provider_button = true",
        "set_xauthrequest = true",
        "pass_authorization_header = true",
        "pass_user_headers = true",
        "pass_access_token = false",
        "skip_jwt_bearer_tokens = true",
        "ssl_insecure_skip_verify = false"
      ];
      if (profile.groups.length > 0) {
        cfgLines.push(`allowed_groups = ${routeAuthList(profile.groups)}`);
      }
      profileConfigs[profile.containerName] = `${cfgLines.join("\n")}\n`;

      return [
        profile.containerName,
        {
          image: oauth2ProxyImage,
          user: `${oauth2ProxyUid}:${oauth2ProxyGid}`,
          network_mode: "host",
          restart: "unless-stopped",
          command: ["--config=/etc/oauth2-proxy/oauth2-proxy.cfg"],
          volumes: [
            `${ROUTE_AUTH_DIR}/${profile.containerName}.cfg:/etc/oauth2-proxy/oauth2-proxy.cfg:ro`,
            ...(localIdp ? [`${SYSTEM_CA_BUNDLE_PATH}:${CONTAINER_CA_BUNDLE_PATH}:ro`] : [])
          ],
          ...(localIdp ? { environment: { SSL_CERT_FILE: CONTAINER_CA_BUNDLE_PATH } } : {})
        }
      ];
    })
  );

  return { composeYaml: yamlStringify({ services }), profileConfigs };
}

function buildRouteAuthCompose(
  config: Record<string, unknown>,
  profiles: RouteAuthProfile[],
  clientId: string,
  clientSecret: string,
  cookieSecret: string
): RouteAuthComposeRender {
  const { composeYaml, profileConfigs } = buildRouteAuthComposeArtifacts(config, profiles, clientId, clientSecret, cookieSecret);
  const oauth2ProxyGid = parseNumericId(requireRouteAuthOauth2ProxyGid(config), "terrarium_oauth2_proxy_gid");
  let changed = false;
  for (const [containerName, content] of Object.entries(profileConfigs)) {
    const configPath = `${ROUTE_AUTH_DIR}/${containerName}.cfg`;
    changed = writeIfChanged(configPath, content, { mode: 0o640, directoryMode: 0o700 }) || changed;
    chownSync(configPath, 0, oauth2ProxyGid);
  }
  return { composeYaml, changed };
}

function requireRouteAuthOauth2ProxyGid(config: Record<string, unknown>): string {
  const gid = configString(config, "terrarium_oauth2_proxy_gid");
  if (!gid) {
    throw new Error("route auth requires terrarium_oauth2_proxy_gid; rerun Terrarium provisioning to create the oauth2-proxy host group");
  }
  return gid;
}

function parseNumericId(value: string, label: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`${label} must be a numeric id`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${label} is outside the safe numeric id range`);
  }
  return parsed;
}

async function resolveRouteAuthOauth2ProxyGid(config: Record<string, unknown>): Promise<string | null> {
  const configured = configString(config, "terrarium_oauth2_proxy_gid");
  if (configured) {
    parseNumericId(configured, "terrarium_oauth2_proxy_gid");
    return configured;
  }

  const groupName = configString(config, "terrarium_oauth2_proxy_group", DEFAULT_OAUTH2_PROXY_GROUP);
  const result = await runAllowFailure(["getent", "group", groupName]);
  if (result.exitCode !== 0) {
    return null;
  }

  const gid = result.stdout.trim().split(":")[2] ?? "";
  if (!gid) {
    return null;
  }
  parseNumericId(gid, `GID for group ${groupName}`);
  return gid;
}

async function probeRouteAuthListener(profile: RouteAuthProfile): Promise<string | null> {
  const endpoint = `http://127.0.0.1:${profile.port}/ping`;
  let lastResult: Pick<CommandResult, "stdout" | "stderr"> = {
    stdout: "",
    stderr: "probe was not attempted"
  };

  for (let attempt = 0; attempt < ROUTE_AUTH_READY_ATTEMPTS; attempt += 1) {
    const result = await runAllowFailure([
      "curl",
      "-fsS",
      "--noproxy",
      "*",
      "--connect-timeout",
      "2",
      "--max-time",
      "3",
      endpoint
    ]);
    if (result.exitCode === 0) {
      return null;
    }

    lastResult = result;
    if (attempt < ROUTE_AUTH_READY_ATTEMPTS - 1) {
      await Bun.sleep(ROUTE_AUTH_READY_INTERVAL_MS);
    }
  }

  return formatRouteAuthReadinessError(profile, endpoint, lastResult);
}

async function probeRouteAuthListeners(profiles: RouteAuthProfile[]): Promise<string[]> {
  const errors: string[] = [];
  await readMissing(profiles, async profile => {
    const error = await probeRouteAuthListener(profile);
    if (error) errors.push(error);
  });
  return errors;
}

async function syncRouteAuthStack(config: Record<string, unknown>, profiles: RouteAuthProfile[]): Promise<string[]> {
  const errors: string[] = [];
  if (profiles.length === 0) {
    const empty = yamlStringify({ services: {} });
    if (!existsSync(ROUTE_AUTH_COMPOSE_PATH) || readFileSync(ROUTE_AUTH_COMPOSE_PATH, "utf8") === empty) return [];
    const down = await runAllowFailure(["docker", "compose", "-f", ROUTE_AUTH_COMPOSE_PATH, "down", "--remove-orphans"], { timeoutMs: 120_000 });
    if (down.exitCode !== 0) return [formatRouteAuthCommandFailure("failed to stop route auth stack", down)];
    writeIfChanged(ROUTE_AUTH_COMPOSE_PATH, empty, { mode: 0o600, directoryMode: 0o700 });
    return [];
  }

  if (!existsSync(OAUTH2_PROXY_COOKIE_SECRET_PATH)) {
    errors.push(`route auth cookie secret is missing: ${OAUTH2_PROXY_COOKIE_SECRET_PATH}`);
    return errors;
  }
  const cookieSecret = readFileSync(OAUTH2_PROXY_COOKIE_SECRET_PATH, "utf8").trim();
  const idpMode = configString(config, "terrarium_idp_mode");
  const idpProvider = resolveEffectiveIdpProvider(idpMode, configString(config, "terrarium_idp_provider"));
  const outputs = idpMode === "local" ? readJsonFile<Record<string, { value?: string }>>(resolveLocalIdpOutputsPath(config), {}) : {};
  const clientId =
    (idpMode === "local" ? outputs.routes_client_id?.value : undefined) || configString(config, "terrarium_oidc_client_id");
  const clientSecret =
    (idpMode === "local" ? outputs.routes_client_secret?.value : undefined) || configString(config, "terrarium_oidc_client_secret");

  if (!configString(config, "terrarium_oidc_issuer")) {
    errors.push("route auth requires terrarium_oidc_issuer");
    return errors;
  }
  if (!clientId || !clientSecret) {
    if (idpMode === "local" && idpProvider === "logto") {
      errors.push(
        "route auth local Logto client provisioning is not implemented; set terrarium_oidc_client_id and terrarium_oidc_client_secret or provide routes_client_id/routes_client_secret in local IDP outputs"
      );
      return errors;
    }
    errors.push("route auth requires an OIDC client for published route callbacks");
    return errors;
  }
  if (![16, 24, 32].includes(cookieSecret.length)) {
    errors.push("route auth cookie secret is invalid");
    return errors;
  }

  let oauth2ProxyGid: string | null;
  try {
    oauth2ProxyGid = await resolveRouteAuthOauth2ProxyGid(config);
  } catch (error) {
    errors.push(String(error));
    return errors;
  }
  if (!oauth2ProxyGid) {
    errors.push(
      `route auth requires the ${configString(config, "terrarium_oauth2_proxy_group", DEFAULT_OAUTH2_PROXY_GROUP)} host group; rerun Terrarium provisioning`
    );
    return errors;
  }

  const clientErrors = await syncLocalRoutesClient(config, profiles);
  if (clientErrors.length) return clientErrors;

  const rendered = buildRouteAuthCompose({ ...config, terrarium_oauth2_proxy_gid: oauth2ProxyGid }, profiles, clientId, clientSecret, cookieSecret);
  const changed = writeIfChanged(ROUTE_AUTH_COMPOSE_PATH, rendered.composeYaml, { mode: 0o600, directoryMode: 0o700 }) || rendered.changed;
  const upArgs = ["docker", "compose", "-f", ROUTE_AUTH_COMPOSE_PATH, "up", "-d"];
  if (changed) {
    upArgs.push("--force-recreate");
  }
  const result = await runAllowFailure(upArgs, { timeoutMs: 180_000 });
  if (result.exitCode !== 0) {
    errors.push(formatRouteAuthCommandFailure("failed to reconcile route auth stack", result));
    return errors;
  }

  errors.push(...(await probeRouteAuthListeners(profiles)));
  return errors;
}

export function buildStaticConfig(config: Record<string, unknown>, extraEntrypoints: Record<string, { address: string }>): string {
  const acme: Record<string, unknown> = {
    email: configString(config, "terrarium_acme_email") || configString(config, "terrarium_email"),
    storage: "/var/lib/traefik/acme.json"
  };
  const dnsProvider = configString(config, "terrarium_acme_dns_provider");
  if (dnsProvider) {
    acme.dnsChallenge = { provider: dnsProvider };
  } else {
    acme.httpChallenge = { entryPoint: "web" };
  }

  return yamlStringify({
    api: {},
    ping: { entryPoint: "bootstrapweb", manualRouting: true },
    entryPoints: {
      web: { address: ":80" },
      websecure: { address: ":443" },
      bootstrapweb: { address: "127.0.0.1:18080" },
      ...extraEntrypoints
    },
    providers: {
      file: {
        directory: "/etc/traefik/dynamic",
        watch: true
      }
    },
    certificatesResolvers: {
      letsencrypt: {
        acme
      }
    },
    log: { level: "INFO" }
  });
}

export function buildDynamicConfig(
  containers: LxcInstance[], config: Record<string, unknown>,
  backendTargets: Record<string, ProxyBackendTarget> = {},
  authPorts = new Map<string, number>(), inventory = parseRouteInventory(containers)
): {
  dynamicYaml: string;
  probeHost: string;
  extraEntrypoints: Record<string, { address: string }>;
  ufwPorts: DesiredPort[];
  authProfiles: RouteAuthProfile[];
  errors: string[];
} {
  const dynamic: Record<string, unknown> = {
    http: {
      middlewares: {
        "terrarium-redirect-to-https": {
          redirectScheme: {
            scheme: "https"
          }
        }
      },
      routers: {},
      services: {}
    },
    tcp: {
      routers: {},
      services: {}
    },
    udp: {
      routers: {},
      services: {}
    }
  };

  const httpRouters = (dynamic.http as Record<string, unknown>).routers as Record<string, unknown>;
  const httpServices = (dynamic.http as Record<string, unknown>).services as Record<string, unknown>;
  const httpMiddlewares = (dynamic.http as Record<string, unknown>).middlewares as Record<string, unknown>;
  const tcpRouters = (dynamic.tcp as Record<string, unknown>).routers as Record<string, unknown>;
  const tcpServices = (dynamic.tcp as Record<string, unknown>).services as Record<string, unknown>;
  const udpRouters = (dynamic.udp as Record<string, unknown>).routers as Record<string, unknown>;
  const udpServices = (dynamic.udp as Record<string, unknown>).services as Record<string, unknown>;
  const extraEntrypoints: Record<string, { address: string }> = {};
  const ufwPorts: DesiredPort[] = [];
  const httpClaims = new Set<string>();
  const oauthProfileSchemes = new Map<string, "http" | "https">();
  const portClaims = new Set<string>();
  const dnsProvider = configString(config, "terrarium_acme_dns_provider");
  const errors: string[] = [];
  const { profiles: authProfiles, errors: authProfileErrors } = buildRouteAuthProfiles(containers, config, authPorts, inventory);
  errors.push(...authProfileErrors);
  const authProfileByKey = new Map(authProfiles.map((profile) => [profile.key, profile]));

  const callbackClaims = new Set<string>();
  if (authProfiles.length > 0) {
    for (const profile of authProfiles) {
      const claim = `${profile.callbackHost}:${profile.proxyPrefix}`;
      if (callbackClaims.has(claim)) errors.push(`duplicate auth callback ${profile.callbackHost}${profile.callbackPath}`);
      callbackClaims.add(claim);
      callbackClaims.add(`${profile.callbackHost}:${profile.callbackPath}`);
      portClaims.add(`tcp:${profile.port}`);
      httpServices[profile.serviceName] = {
        loadBalancer: {
          servers: [{ url: `http://127.0.0.1:${profile.port}` }]
        }
      };
    }
  }

  const ensureRouteAuthRouters = (profile: RouteAuthProfile, scheme: "http" | "https"): void => {
    const existingScheme = oauthProfileSchemes.get(profile.key);
    if (existingScheme === "https" || existingScheme === scheme) {
      return;
    }

    oauthProfileSchemes.set(profile.key, scheme);
    const rule = `Host(\`${profile.callbackHost}\`) && PathPrefix(\`${profile.proxyPrefix}/\`)`;
    const priority = 550 + profile.proxyPrefix.length;
    const httpRouterName = `${profile.serviceName}-oauth2-http`;
    if (scheme === "https") {
      httpRouters[httpRouterName] = {
        entryPoints: ["web"],
        rule,
        service: profile.serviceName,
        middlewares: ["terrarium-redirect-to-https"],
        priority
      };
      httpRouters[`${profile.serviceName}-oauth2-https`] = {
        entryPoints: ["websecure"],
        rule,
        service: profile.serviceName,
        tls: { certResolver: "letsencrypt" },
        priority
      };
      return;
    }

    httpRouters[httpRouterName] = {
      entryPoints: ["web"],
      rule,
      service: profile.serviceName,
      priority
    };
  };

  const ensureRouteAuthMiddleware = (profile: RouteAuthProfile): void => {
    if (httpMiddlewares[profile.middlewareName]) {
      return;
    }
    httpMiddlewares[profile.middlewareName] = {
      forwardAuth: {
        address: `http://127.0.0.1:${profile.port}/`,
        trustForwardHeader: true,
        authResponseHeaders: ["X-Auth-Request-User", "X-Auth-Request-Email", "X-Auth-Request-Groups"]
      }
    };
  };

  for (const container of containers) {
    const name = container.name ?? "unknown";
    const ipAddress = findIpv4(container);
    for (const { index, rawItem, item } of inventory.routes.get(container) ?? []) {
      if (item.kind === "http") {
        const wildcardError = validateWildcardRoute(item, rawItem, dnsProvider);
        if (wildcardError) {
          errors.push(`${name}: ${wildcardError}`);
          continue;
        }
        const backend = backendTargets[proxyBackendKey(name, "tcp", item.targetPort)];
        const backendAddress = backend?.address ?? ipAddress;
        const backendPort = backend?.port ?? item.targetPort;
        if (!backendAddress) {
          errors.push(`${name}: skipped HTTP route ${rawItem} because no backend address is available`);
          continue;
        }

        const authProfile = item.auth.enabled ? authProfileByKey.get(routeAuthProfileKey(item.host, item.auth.callbackHost ?? item.host, item.path)) : undefined;
        if (item.auth.enabled && !authProfile) {
          continue;
        }

        // HTTPS also claims the HTTP listener for its redirect.
        const claim = `${item.host}:${item.path}`;
        if (callbackClaims.has(`${item.host}:${normalizedRouteAuthPath(item.path)}`)) {
          errors.push(`${name}: HTTP route overlaps an auth callback: ${rawItem}`);
          continue;
        }
        if (httpClaims.has(claim)) {
          errors.push(`${name}: duplicate HTTP route ${rawItem}`);
          continue;
        }
        httpClaims.add(claim);

        const suffix = slugify(`${name}-${item.host}-${item.targetPort}-${index}`);
        const serviceName = `lxc-${suffix}`;
        httpServices[serviceName] = {
          loadBalancer: {
            servers: [{ url: `http://${backendAddress}:${backendPort}` }]
          }
        };

        let rule = hostRule(item.host);
        if (item.path !== "/") {
          rule += ` && PathPrefix(\`${item.path}\`)`;
        }

        if (item.scheme === "https") {
          httpRouters[`${serviceName}-http`] = {
            entryPoints: ["web"],
            rule,
            service: serviceName,
            middlewares: ["terrarium-redirect-to-https"]
          };
          httpRouters[`${serviceName}-https`] = {
            entryPoints: ["websecure"],
            rule,
            service: serviceName,
            tls: tlsConfigForRoute(item),
            ...(item.auth.enabled
              ? {
                  middlewares: [authProfile!.middlewareName]
                }
              : {})
          };
        } else {
          httpRouters[`${serviceName}-http`] = {
            entryPoints: ["web"],
            rule,
            service: serviceName,
            ...(item.auth.enabled
              ? {
                  middlewares: [authProfile!.middlewareName]
                }
              : {})
          };
        }

        if (authProfile) {
          ensureRouteAuthRouters(authProfile, item.scheme);
          ensureRouteAuthMiddleware(authProfile);
        }
        continue;
      }

      const claim = `${item.kind}:${item.hostPort}`;
      if (portClaims.has(claim)) {
        errors.push(`${name}: duplicate ${item.kind.toUpperCase()} host port ${item.hostPort}`);
        continue;
      }
      portClaims.add(claim);

      const backend = backendTargets[proxyBackendKey(name, item.kind, item.containerPort)];
      const backendAddress = backend?.address ?? ipAddress;
      const backendPort = backend?.port ?? item.containerPort;
      if (!backendAddress) {
        errors.push(`${name}: skipped ${item.kind.toUpperCase()} route ${rawItem} because no backend address is available`);
        continue;
      }

      const entrypointName = `${item.kind}-${item.hostPort}`;
      extraEntrypoints[entrypointName] = {
        address: `:${item.hostPort}/${item.kind}`
      };
      ufwPorts.push({ proto: item.kind, port: item.hostPort });

      const serviceSuffix = slugify(`${name}-${item.kind}-${item.hostPort}`);
      const serviceName = `lxc-${serviceSuffix}`;
      if (item.kind === "tcp") {
        tcpServices[serviceName] = {
          loadBalancer: {
            servers: [{ address: `${backendAddress}:${backendPort}` }]
          }
        };
        tcpRouters[`${serviceName}-router`] = {
          entryPoints: [entrypointName],
          rule: "HostSNI(`*`)",
          service: serviceName
        };
      } else {
        udpServices[serviceName] = {
          loadBalancer: {
            servers: [{ address: `${backendAddress}:${backendPort}` }]
          }
        };
        udpRouters[`${serviceName}-router`] = {
          entryPoints: [entrypointName],
          service: serviceName
        };
      }
    }
  }

  if (Object.keys(httpRouters).length === 0) {
    delete (dynamic.http as Record<string, unknown>).middlewares;
  }
  if (Object.keys(tcpRouters).length === 0 && Object.keys(tcpServices).length === 0) {
    delete dynamic.tcp;
  }
  if (Object.keys(udpRouters).length === 0 && Object.keys(udpServices).length === 0) {
    delete dynamic.udp;
  }

  // A process-level ping can succeed while Traefik is still serving the
  // previous file. Scope this probe to loopback and this exact generation.
  const generation = createHash("sha256").update(JSON.stringify(dynamic)).digest("hex").slice(0, 24);
  const probeHost = `terrarium-${generation}.invalid`;
  httpRouters["terrarium-sync-readiness"] = {
    entryPoints: ["bootstrapweb"],
    rule: `Host(\`${probeHost}\`) && Path(\`/ping\`)`,
    service: "ping@internal"
  };
  return {
    probeHost,
    dynamicYaml: yamlStringify(dynamic),
    extraEntrypoints,
    ufwPorts,
    authProfiles,
    errors
  };
}

const hostPaths = {
  staticConfig: STATIC_CONFIG_PATH,
  dynamicConfig: DYNAMIC_CONFIG_PATH,
  restartPending: "/var/lib/terrarium/traefik-restart.pending",
  backends: PROXY_BACKEND_STATE_PATH,
  firewall: UFW_STATE_PATH,
  authDir: ROUTE_AUTH_DIR
};

export async function applyProxyPlan(
  plan: ProxyPlan,
  config: Record<string, unknown>,
  paths = hostPaths,
  run: LxdRunner = runAllowFailure,
  syncAuth = syncRouteAuthStack
): Promise<void> {
  if (plan.authProfiles.length) {
    const routeAuthErrors = await syncAuth(config, plan.authProfiles);
    assertProxySyncSucceeded({ dynamicErrors: [], routeAuthErrors });
  }
  if (plan.ingress) await ensureIngressInstance(plan.ingress.member, plan.ingress.network, run);
  for (const change of plan.changes) await changeBackend(change, run);

  await publishProxyFiles(paths, plan, run);
  await applyFirewall(paths.firewall, plan.firewall, run);
  for (const entry of plan.stale) {
    const result = await run(lxcArgs("config", "device", "remove", entry.containerName, entry.deviceName), { timeoutMs: 30_000 });
    if (result.exitCode !== 0 && !deviceMissing(result.stderr || result.stdout)) {
      throw new Error(`failed to remove stale LXD proxy device ${entry.containerName}/${entry.deviceName}`);
    }
  }
  if (!plan.authProfiles.length) {
    const routeAuthErrors = await syncAuth(config, []);
    assertProxySyncSucceeded({ dynamicErrors: [], routeAuthErrors });
  } else if (plan.retiredAuth.length) {
    const result = await run(["docker", "compose", "-f", ROUTE_AUTH_COMPOSE_PATH, "up", "-d", "--remove-orphans"], { timeoutMs: 180_000 });
    if (result.exitCode !== 0) throw new Error("Failed to remove obsolete route auth services");
  }
  for (const name of plan.retiredAuth) rmSync(join(paths.authDir, `${name}.cfg`), { force: true });
  writeJsonFile(paths.backends, plan.entries);
}

export async function proxySyncCmd(configPath = DEFAULT_CONFIG_PATH): Promise<void> {
  await withProxySyncLock(async () => {
    const config = loadConfig(configPath, PREFIX);
    const [instances, host] = await Promise.all([loadInstancesForProxySync(), vmCapability()]);
    const plan = await planProxySync(instances, host, config, loadProxyBackendState(), loadUfwState(), runAllowFailure, loadRouteAuthPorts());
    await applyProxyPlan(plan, config);
  });
}
