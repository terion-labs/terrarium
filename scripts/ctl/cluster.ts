import { confirm, input } from "@inquirer/prompts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { configString, runAllowFailure, runText, shellEscape, writeIfChanged } from "../lib/common";
import {
  CONFIG_PATH,
  loadMutableConfig,
  MutableConfig,
  saveMutableConfig,
  setConfigValue,
  success
} from "./context";
import { exportClusterStoreToConfigFile } from "../lib/config-store";
import { lxdEnvironment, storageCommand, type PoolIdentity } from "../lib/local-pool";
import { acquireHostLock } from "../lib/host-lock";
import { lxcCommand, readInstance, listInstances, vmCapability, isInfrastructureInstance, MANAGED_PROFILES, type InstanceType } from "../lib/lxd-instance";
import { assertJoinStorage, preflightJoinStorage, prepareJoinStorage } from "./join-storage";
import { reconfigureCmd } from "./system";
import { assertRetainedDisk } from "./workload";

const PREFIX = "terrariumctl cluster";
const DEFAULT_CLUSTER_PORT = "8443";
const DEFAULT_OVN_NETWORK = "terrarium-ovn";
const DEFAULT_OVN_PARENT = "lxdbr0";
const DEFAULT_STORAGE_POOL = "terrarium";
const DEFAULT_WIREGUARD_INTERFACE = "terrarium-wg0";
const DEFAULT_WIREGUARD_CIDR = "10.255.54.0/24";
const DEFAULT_WIREGUARD_PORT = "51820";
const WIREGUARD_PRIVATE_KEY_PATH = "/etc/terrarium/secrets/wireguard/private.key";
const WIREGUARD_CONFIG_DIR = "/etc/wireguard";
const LXC = process.env.TERRARIUM_LXC_BIN ?? "/snap/bin/lxc";
const LXD = process.env.TERRARIUM_LXD_BIN ?? "/snap/bin/lxd";
const UFW = process.env.TERRARIUM_UFW_BIN ?? "ufw";
const WG = process.env.TERRARIUM_WG_BIN ?? "wg";
const IP = process.env.TERRARIUM_IP_BIN ?? "ip";
const HOSTNAME = process.env.TERRARIUM_HOSTNAME_BIN ?? "hostname";
const GETENT = process.env.TERRARIUM_GETENT_BIN ?? "getent";
const SYSTEMCTL = process.env.TERRARIUM_SYSTEMCTL_BIN ?? "systemctl";
const OPENSSL = process.env.TERRARIUM_OPENSSL_BIN ?? "openssl";
const CLUSTER_FIREWALL_RULES = [
  { port: "8443", proto: "tcp" },
  { port: "6081", proto: "udp" },
  { port: "6641", proto: "tcp" },
  { port: "6642", proto: "tcp" }
] as const;
const PENDING_INVITES_KEY = "terrarium_cluster_pending_peer_invites";
const PENDING_WIREGUARD_INVITES_KEY = "terrarium_cluster_pending_wireguard_invites";

export type ClusterInitOptions = {
  member?: string;
  address?: string;
  network?: string;
  parent?: string;
  centralAddresses?: string;
  peerCidr?: string;
  wireguardCidr?: string;
  wireguardPort?: string;
  wireguardEndpoint?: string;
  skipReconfigure?: boolean;
};

export type ClusterJoinOptions = {
  expectedStorage?: PoolIdentity;
  token?: string;
  wireguard?: string;
  address?: string;
  storagePool?: string;
  peerCidr?: string;
  yes?: boolean;
  skipExport?: boolean;
  skipReconfigure?: boolean;
};

export type ClusterInviteOptions = {
  peerCidr?: string;
};

export type ClusterInviteCleanupOptions = {
  peerCidr?: string;
  expiresAt?: string;
};

export type ClusterOvnOptions = {
  network?: string;
  parent?: string;
  centralAddresses?: string;
  peerCidr?: string;
  skipReconfigure?: boolean;
};

export type ClusterRemoveOptions = {
  move?: boolean;
  target?: string;
  force?: boolean;
  yes?: boolean;
  skipReconfigure?: boolean;
};

export type ClusterMemberActionOptions = {
  yes?: boolean;
};

type JoinPreseedOptions = {
  serverAddress: string;
  clusterToken: string;
};

type AddressCandidate = {
  address: string;
  cidr: string;
  ifname: string;
  family: "inet" | "inet6";
  private: boolean;
};

type DiscoveredClusterNetwork = {
  address: string;
  peerCidr?: string;
  ifname?: string;
};

export type ClusterMember = {
  name?: string;
  address: string;
  online: boolean;
};

export type ClusterWorkload = {
  name: string;
  type?: InstanceType;
  architecture?: string;
  status?: string;
  location?: string;
};

export type ClusterMemberPlacement = {
  member: string;
  vmAvailable?: boolean;
  architectures?: string[];
  workloadCount: number;
  plannedWorkloadCount: number;
  memoryUsed?: number;
  memoryTotal?: number;
};

export type ClusterMovePlanItem = {
  workload: ClusterWorkload;
  target: string;
};

type PendingClusterInvite = {
  peer_cidr: string;
  expires_at: string;
  issuer?: string;
  tunnel_ip?: string;
  endpoint_cidr?: string;
};

type OvnCaMaterial = {
  cert: string;
  key: string;
};

type WireGuardKeyPair = {
  privateKey: string;
  publicKey: string;
};

type WireGuardMember = {
  name: string;
  public_key: string;
  tunnel_ip: string;
  endpoint?: string;
};

type WireGuardJoinBundle = {
  version: 1;
  interface: string;
  cidr: string;
  port: string;
  privateKey: string;
  tunnelIp: string;
  peer: {
    publicKey: string;
    tunnelIp: string;
    endpoint: string;
  };
};

export function normalizeClusterEndpoint(value: string, defaultPort = DEFAULT_CLUSTER_PORT): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("cluster address is required");
  }
  if (trimmed.startsWith("[") && trimmed.includes("]:")) {
    return trimmed;
  }
  if (/^[^:]+:\d+$/.test(trimmed)) {
    return trimmed;
  }
  return `${wireGuardEndpointHost(trimmed)}:${defaultPort}`;
}

export function parseCsv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parsePeerCidrs(value: string | undefined): string[] {
  return parseCsv(value).map((item) => {
    if (item.includes("/")) {
      return item;
    }
    return exactPeerCidrForHost(endpointHost(item)) ?? item;
  });
}

export function endpointHost(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (/^https?:\/\//.test(trimmed)) {
    const host = new URL(trimmed).hostname;
    return host.replace(/^\[|\]$/g, "");
  }

  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }

  const colonCount = [...trimmed].filter((char) => char === ":").length;
  if (colonCount === 1 && /:\d+$/.test(trimmed)) {
    return trimmed.replace(/:\d+$/, "");
  }
  return trimmed;
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }

  const [first, second] = parts;
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

function isIgnoredClusterInterface(ifname: string): boolean {
  return /^(lo|lxdbr\d*|docker\d*|br-|veth|virbr\d*|cni|flannel|zt)/.test(ifname);
}

function ipv4ToInt(address: string): number | null {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function intToIpv4(value: number): string {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join(".");
}

function ipv4FromCidr(cidr: string, hostIndex: number): string {
  const [network, prefixValue] = cidr.split("/");
  const networkInt = ipv4ToInt(network);
  const prefix = Number(prefixValue);
  if (networkInt === null || !Number.isInteger(prefix) || prefix < 1 || prefix > 30) {
    throw new Error(`WireGuard mesh CIDR must be an IPv4 network with usable host addresses, got ${cidr}`);
  }

  const hostCount = 2 ** (32 - prefix);
  if (!Number.isInteger(hostIndex) || hostIndex <= 0 || hostIndex >= hostCount - 1) {
    throw new Error(`WireGuard mesh CIDR ${cidr} does not have usable host index ${hostIndex}`);
  }

  return intToIpv4((networkInt & (0xffffffff << (32 - prefix))) + hostIndex);
}

function exactPeerCidrForHost(host: string): string | null {
  if (ipv4ToInt(host) !== null) {
    return `${host}/32`;
  }
  if (host.includes(":")) {
    return `${host}/128`;
  }
  return null;
}

export function decodeLxdJoinToken(token: string): { addresses: string[]; serverName?: string; expiresAt?: string } {
  const normalized = token.trim();
  if (!normalized) {
    throw new Error("cluster token is empty");
  }

  const padded = normalized.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as { addresses?: unknown; server_name?: unknown; expires_at?: unknown };
  const expiresAt = typeof parsed.expires_at === "string" ? parsed.expires_at : undefined;
  const addresses = Array.isArray(parsed.addresses) ? parsed.addresses.filter((item): item is string => typeof item === "string") : [];
  const decoded: { addresses: string[]; serverName?: string; expiresAt?: string } = {
    addresses,
    serverName: typeof parsed.server_name === "string" ? parsed.server_name : undefined
  };
  if (expiresAt) {
    decoded.expiresAt = expiresAt;
  }
  return decoded;
}

export function peerCidrsFromJoinToken(token: string): string[] {
  return decodeLxdJoinToken(token)
    .addresses.map((address) => exactPeerCidrForHost(endpointHost(address)))
    .filter((cidr): cidr is string => cidr !== null);
}

export function peerCidrsFromHostsOutput(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/)[0])
        .map((host) => (host ? exactPeerCidrForHost(host) : null))
        .filter((cidr): cidr is string => cidr !== null)
    )
  ];
}

export function addressCandidatesFromIpJson(value: string): AddressCandidate[] {
  const interfaces = JSON.parse(value || "[]") as Array<{
    ifname?: unknown;
    addr_info?: Array<{ family?: unknown; local?: unknown; prefixlen?: unknown; scope?: unknown }>;
  }>;

  return interfaces.flatMap((networkInterface) => {
    const ifname = typeof networkInterface.ifname === "string" ? networkInterface.ifname : "";
    if (!ifname || isIgnoredClusterInterface(ifname)) {
      return [];
    }

    return (networkInterface.addr_info ?? []).flatMap((address) => {
      if (address.family !== "inet" && address.family !== "inet6") {
        return [];
      }
      if (address.scope !== undefined && address.scope !== "global") {
        return [];
      }
      if (typeof address.local !== "string" || typeof address.prefixlen !== "number") {
        return [];
      }
      return [
        {
          address: address.local,
          cidr: `${address.local}/${address.prefixlen}`,
          ifname,
          family: address.family,
          private: address.family === "inet" && isPrivateIpv4(address.local)
        }
      ];
    });
  });
}

export function bestPeerCidrForAddress(candidate: AddressCandidate): string | undefined {
  return exactPeerCidrForHost(candidate.address) ?? candidate.cidr;
}

export function selectClusterAddressCandidate(candidates: AddressCandidate[], routeSource?: string): AddressCandidate | null {
  if (routeSource) {
    const routed = candidates.find((candidate) => candidate.address === routeSource);
    if (routed) {
      return routed;
    }
  }

  return (
    candidates.find((candidate) => candidate.family === "inet" && candidate.private) ??
    candidates.find((candidate) => candidate.family === "inet") ??
    candidates[0] ??
    null
  );
}

export function clusterMembersFromJson(value: string, options: { onlineOnly?: boolean } = {}): ClusterMember[] {
  const members = JSON.parse(value || "[]") as Array<{ server_name?: unknown; status?: unknown; url?: unknown }>;
  return members
    .map((member): ClusterMember | null => {
      if (typeof member.url !== "string" || !member.url.trim()) {
        return null;
      }
      return {
        name: typeof member.server_name === "string" ? member.server_name : undefined,
        address: endpointHost(member.url),
        online: typeof member.status !== "string" || member.status.toLowerCase() === "online"
      };
    })
    .filter(
      (member): member is ClusterMember =>
        member !== null && member.address.length > 0 && (options.onlineOnly === false || member.online)
    );
}

export function clusterMemberAddressesFromJson(value: string): string[] {
  return [...new Set(clusterMembersFromJson(value).map((member) => member.address))];
}

export function selectOvnCentralAddresses(addresses: string[]): string[] {
  const unique = [...new Set(addresses.map((address) => address.trim()).filter(Boolean))];
  if (unique.length <= 1) {
    return unique;
  }
  return unique.slice(0, unique.length % 2 === 0 ? unique.length - 1 : unique.length);
}

export function instanceNamesFromLxcListJson(value: string): string[] {
  return instancesFromLxcListJson(value).map((instance) => instance.name);
}

export function instancesFromLxcListJson(value: string): ClusterWorkload[] {
  const instances = JSON.parse(value || "[]") as Array<{ name?: unknown; status?: unknown; location?: unknown }>;
  return instances
    .map((instance): ClusterWorkload | null => {
      if (typeof instance.name !== "string" || instance.name.length === 0) {
        return null;
      }
      const workload: ClusterWorkload = { name: instance.name };
      if (typeof instance.status === "string") {
        workload.status = instance.status;
      }
      if (typeof instance.location === "string") {
        workload.location = instance.location;
      }
      return workload;
    })
    .filter((instance): instance is ClusterWorkload => instance !== null);
}

export function memoryLoadFromResourcesJson(value: string): { used?: number; total?: number } {
  const parsed = JSON.parse(value || "{}") as { memory?: { used?: unknown; total?: unknown } };
  return {
    used: typeof parsed.memory?.used === "number" ? parsed.memory.used : undefined,
    total: typeof parsed.memory?.total === "number" ? parsed.memory.total : undefined
  };
}

function placementScore(candidate: ClusterMemberPlacement): number {
  const memoryRatio =
    typeof candidate.memoryUsed === "number" && typeof candidate.memoryTotal === "number" && candidate.memoryTotal > 0
      ? candidate.memoryUsed / candidate.memoryTotal
      : 0;

  return candidate.plannedWorkloadCount * 1000 + memoryRatio;
}

export function buildWorkloadMovePlan(workloads: ClusterWorkload[], candidates: ClusterMemberPlacement[]): ClusterMovePlanItem[] {
  if (workloads.length === 0) {
    return [];
  }
  if (candidates.length === 0) {
    throw new Error("no online cluster member is available to receive workloads");
  }

  return workloads.map((workload) => {
    const target = candidates
      .filter((candidate) => (workload.type !== "virtual-machine" || candidate.vmAvailable === true) && (!workload.architecture || candidate.architectures?.includes(workload.architecture)))
      .sort((left, right) => placementScore(left) - placementScore(right) || left.member.localeCompare(right.member))[0];
    if (!target) throw new Error(`No eligible online member can run ${workload.name} (${workload.type ?? "container"}, ${workload.architecture ?? "unknown architecture"})`);
    target.plannedWorkloadCount += 1;
    return {
      workload,
      target: target.member
    };
  });
}

function configStringArray(config: MutableConfig, key: string): string[] {
  const value = config[key];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  }
  if (typeof value === "string") {
    return parseCsv(value);
  }
  return [];
}

function ovnEndpointHost(address: string): string {
  return address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
}

export function ovnDbEndpoints(addresses: string[], port: "6641" | "6642", scheme = "ssl"): string {
  return addresses.map((address) => `${scheme}:${ovnEndpointHost(address)}:${port}`).join(",");
}

function configBoolean(config: MutableConfig, key: string, fallback = false): boolean {
  const value = config[key];
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    return value.toLowerCase() === "true";
  }
  return fallback;
}

function endpointHostForCidrOrEndpoint(value: string): string {
  const withoutCidr = value.trim().split("/")[0] ?? value.trim();
  return endpointHost(withoutCidr);
}

function wireGuardEndpointHost(address: string): string {
  return address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
}

function normalizeWireGuardEndpoint(value: string, defaultPort: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("WireGuard endpoint is required");
  }
  if (!trimmed.includes("/") && trimmed.startsWith("[") && trimmed.includes("]:")) {
    return trimmed;
  }
  if (!trimmed.includes("/") && /^[^:]+:\d+$/.test(trimmed)) {
    return trimmed;
  }

  const host = endpointHostForCidrOrEndpoint(trimmed);
  return `${wireGuardEndpointHost(host)}:${defaultPort}`;
}

function endpointCidrFromWireGuardEndpoint(endpoint: string): string | null {
  return exactPeerCidrForHost(endpointHost(endpoint));
}

function base64UrlEncode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="), "base64").toString("utf8");
}

function wireGuardInterface(config: MutableConfig): string {
  return configString(config, "terrarium_cluster_wireguard_interface", DEFAULT_WIREGUARD_INTERFACE);
}

function wireGuardCidr(config: MutableConfig): string {
  return configString(config, "terrarium_cluster_wireguard_cidr", DEFAULT_WIREGUARD_CIDR);
}

function wireGuardPort(config: MutableConfig): string {
  return configString(config, "terrarium_cluster_wireguard_port", DEFAULT_WIREGUARD_PORT);
}

function wireGuardMembers(config: MutableConfig): WireGuardMember[] {
  const value = config["terrarium_cluster_wireguard_members"];
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((item): WireGuardMember[] => {
    if (typeof item !== "object" || item === null) {
      return [];
    }
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || typeof record.public_key !== "string" || typeof record.tunnel_ip !== "string") {
      return [];
    }
    const member: WireGuardMember = {
      name: record.name,
      public_key: record.public_key,
      tunnel_ip: record.tunnel_ip
    };
    if (typeof record.endpoint === "string" && record.endpoint.trim()) {
      member.endpoint = record.endpoint;
    }
    return [member];
  });
}

function setWireGuardMembers(config: MutableConfig, members: WireGuardMember[]): void {
  setConfigValue(config, "terrarium_cluster_wireguard_members", members);
}

function wireGuardEndpointCidrs(config: MutableConfig): string[] {
  return configStringArray(config, "terrarium_cluster_wireguard_endpoint_cidrs");
}

function setWireGuardEndpointCidrs(config: MutableConfig, cidrs: string[]): void {
  setConfigValue(config, "terrarium_cluster_wireguard_endpoint_cidrs", [...new Set(cidrs)]);
}

export function nextWireGuardTunnelIp(config: MutableConfig, cidr = wireGuardCidr(config)): string {
  const used = new Set(wireGuardMembers(config).map((member) => member.tunnel_ip));
  const [, prefixValue] = cidr.split("/");
  const prefix = Number(prefixValue);
  const hostCount = Number.isInteger(prefix) && prefix >= 1 && prefix <= 30 ? 2 ** (32 - prefix) : 0;

  for (let index = 1; index < hostCount - 1; index += 1) {
    const candidate = ipv4FromCidr(cidr, index);
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  throw new Error(`WireGuard mesh CIDR ${cidr} has no free tunnel addresses`);
}

function encodeWireGuardJoinBundle(bundle: WireGuardJoinBundle): string {
  return base64UrlEncode(JSON.stringify(bundle));
}

function requireWireGuardScalar(label: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`invalid WireGuard join bundle: ${label} is invalid`);
  }
  return trimmed;
}

function requireWireGuardInterface(value: string): string {
  const trimmed = requireWireGuardScalar("interface", value);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$/.test(trimmed)) {
    throw new Error("invalid WireGuard join bundle: interface is invalid");
  }
  return trimmed;
}

function requireWireGuardPort(value: string): string {
  const trimmed = requireWireGuardScalar("port", value);
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("invalid WireGuard join bundle: port is invalid");
  }
  return trimmed;
}

function requireWireGuardKey(label: string, value: string): string {
  const trimmed = requireWireGuardScalar(label, value);
  if (!/^[A-Za-z0-9+/]{43}=$/.test(trimmed)) {
    throw new Error(`invalid WireGuard join bundle: ${label} is invalid`);
  }
  return trimmed;
}

function requireWireGuardCidr(value: string): string {
  const trimmed = requireWireGuardScalar("cidr", value);
  ipv4FromCidr(trimmed, 1);
  return trimmed;
}

function requireWireGuardTunnelIp(label: string, value: string, cidr: string): string {
  const trimmed = requireWireGuardScalar(label, value);
  const ip = ipv4ToInt(trimmed);
  if (ip === null) {
    throw new Error(`invalid WireGuard join bundle: ${label} is invalid`);
  }
  const [network, prefixValue] = cidr.split("/");
  const networkInt = ipv4ToInt(network);
  const prefix = Number(prefixValue);
  if (networkInt === null || !Number.isInteger(prefix) || prefix < 1 || prefix > 30) {
    throw new Error("invalid WireGuard join bundle: cidr is invalid");
  }
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  if ((ip & mask) !== (networkInt & mask)) {
    throw new Error(`invalid WireGuard join bundle: ${label} is outside cidr`);
  }
  return trimmed;
}

function requireWireGuardEndpoint(value: string, defaultPort: string): string {
  const trimmed = requireWireGuardScalar("peer endpoint", value);
  if (/\s/.test(trimmed)) {
    throw new Error("invalid WireGuard join bundle: peer endpoint is invalid");
  }
  const normalized = normalizeWireGuardEndpoint(trimmed, defaultPort);
  if (normalized !== trimmed) {
    throw new Error("invalid WireGuard join bundle: peer endpoint must include an explicit port");
  }
  return trimmed;
}

export function decodeWireGuardJoinBundle(value: string): WireGuardJoinBundle {
  const parsed = JSON.parse(base64UrlDecode(value)) as Partial<WireGuardJoinBundle>;
  if (
    parsed.version !== 1 ||
    typeof parsed.interface !== "string" ||
    typeof parsed.cidr !== "string" ||
    typeof parsed.port !== "string" ||
    typeof parsed.privateKey !== "string" ||
    typeof parsed.tunnelIp !== "string" ||
    typeof parsed.peer !== "object" ||
    parsed.peer === null ||
    typeof parsed.peer.publicKey !== "string" ||
    typeof parsed.peer.tunnelIp !== "string" ||
    typeof parsed.peer.endpoint !== "string"
  ) {
    throw new Error("invalid WireGuard join bundle");
  }

  const cidr = requireWireGuardCidr(parsed.cidr);
  const port = requireWireGuardPort(parsed.port);
  return {
    version: 1,
    interface: requireWireGuardInterface(parsed.interface),
    cidr,
    port,
    privateKey: requireWireGuardKey("private key", parsed.privateKey),
    tunnelIp: requireWireGuardTunnelIp("tunnel IP", parsed.tunnelIp, cidr),
    peer: {
      publicKey: requireWireGuardKey("peer public key", parsed.peer.publicKey),
      tunnelIp: requireWireGuardTunnelIp("peer tunnel IP", parsed.peer.tunnelIp, cidr),
      endpoint: requireWireGuardEndpoint(parsed.peer.endpoint, port)
    }
  };
}

function wireGuardPeerCidrs(members: WireGuardMember[]): string[] {
  return members
    .map((member) => exactPeerCidrForHost(member.tunnel_ip))
    .filter((cidr): cidr is string => cidr !== null);
}

export function renderWireGuardConfig(options: {
  address: string;
  privateKey: string;
  listenPort: string;
  peers: WireGuardMember[];
}): string {
  const peerBlocks = options.peers
    .map((peer) =>
      [
        "[Peer]",
        `PublicKey = ${peer.public_key}`,
        `AllowedIPs = ${peer.tunnel_ip}/32`,
        peer.endpoint ? `Endpoint = ${peer.endpoint}` : undefined,
        peer.endpoint ? "PersistentKeepalive = 25" : undefined
      ]
        .filter(Boolean)
        .join("\n")
    )
    .join("\n\n");

  return [
    "[Interface]",
    `Address = ${options.address}/32`,
    `ListenPort = ${options.listenPort}`,
    `PrivateKey = ${options.privateKey}`,
    peerBlocks ? `\n${peerBlocks}` : ""
  ].join("\n");
}

export function buildJoinPreseed(options: JoinPreseedOptions): string {
  return stringify({
    cluster: {
      enabled: true,
      server_address: options.serverAddress,
      // prepareJoinStorage registers the verified pool before joining. LXD
      // updates existing pools with a global PUT during join. A source in
      // member_config would be rejected there as a member-specific setting.
      cluster_token: options.clusterToken
    }
  });
}

function nonEmptyLines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function extractLxdJoinToken(output: string): string {
  const token = nonEmptyLines(output).pop();

  if (!token || /\s/.test(token)) {
    throw new Error("LXD cluster add did not return a parseable join token");
  }
  return token;
}

export function applyClusterConfig(config: MutableConfig, options: { network: string; parent: string; centralAddresses: string[]; peerCidrs: string[] }): void {
  // System group IDs are assigned independently on each member.
  delete config.terrarium_oauth2_proxy_gid;
  setConfigValue(config, "terrarium_cluster_enabled", true);
  setConfigValue(config, "terrarium_lxd_network_name", options.network);
  setConfigValue(config, "terrarium_lxd_network_parent", options.parent);
  setConfigValue(config, "terrarium_ovn_central_addresses", options.centralAddresses);
  setConfigValue(config, "terrarium_cluster_peer_cidrs", options.peerCidrs);
}

function applyWireGuardConfig(
  config: MutableConfig,
  options: {
    interfaceName?: string;
    cidr?: string;
    port?: string;
    members: WireGuardMember[];
    endpointCidrs?: string[];
  }
): void {
  setConfigValue(config, "terrarium_cluster_wireguard_enabled", true);
  setConfigValue(config, "terrarium_cluster_wireguard_interface", options.interfaceName ?? wireGuardInterface(config));
  setConfigValue(config, "terrarium_cluster_wireguard_cidr", options.cidr ?? wireGuardCidr(config));
  setConfigValue(config, "terrarium_cluster_wireguard_port", options.port ?? wireGuardPort(config));
  setWireGuardMembers(config, options.members);
  if (options.endpointCidrs !== undefined) {
    setWireGuardEndpointCidrs(config, options.endpointCidrs);
  }
}

async function createOvnCaMaterial(): Promise<OvnCaMaterial> {
  const dir = mkdtempSync(join(tmpdir(), "terrarium-ovn-ca-"));
  const keyPath = join(dir, "ca.key");
  const certPath = join(dir, "ca.crt");

  try {
    await runText(
      [
        OPENSSL,
        "req",
        "-x509",
        "-newkey",
        "rsa:4096",
        "-nodes",
        "-days",
        "3650",
        "-sha256",
        "-subj",
        "/CN=Terrarium OVN CA",
        "-keyout",
        keyPath,
        "-out",
        certPath
      ],
      PREFIX
    );
    return {
      cert: readFileSync(certPath, "utf8"),
      key: readFileSync(keyPath, "utf8")
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function ensureOvnCaMaterial(config: MutableConfig): Promise<void> {
  const existingCert = configString(config, "terrarium_ovn_ca_cert");
  const existingKey = configString(config, "terrarium_ovn_ca_key");
  if (existingCert.trim() && existingKey.trim()) {
    return;
  }

  const material = await createOvnCaMaterial();
  setConfigValue(config, "terrarium_ovn_ca_cert", material.cert);
  setConfigValue(config, "terrarium_ovn_ca_key", material.key);
}

async function wireGuardPublicKey(privateKey: string): Promise<string> {
  return (await runText([WG, "pubkey"], PREFIX, { stdin: privateKey.endsWith("\n") ? privateKey : `${privateKey}\n` })).trim();
}

async function generateWireGuardKeyPair(): Promise<WireGuardKeyPair> {
  const privateKey = (await runText([WG, "genkey"], PREFIX)).trim();
  return {
    privateKey,
    publicKey: await wireGuardPublicKey(privateKey)
  };
}

async function ensureLocalWireGuardKeyPair(privateKeyOverride?: string): Promise<WireGuardKeyPair> {
  const privateKey =
    privateKeyOverride?.trim() ||
    (existsSync(WIREGUARD_PRIVATE_KEY_PATH) ? readFileSync(WIREGUARD_PRIVATE_KEY_PATH, "utf8").trim() : (await generateWireGuardKeyPair()).privateKey);

  writeIfChanged(WIREGUARD_PRIVATE_KEY_PATH, `${privateKey}\n`, { mode: 0o600, directoryMode: 0o700 });
  return {
    privateKey,
    publicKey: await wireGuardPublicKey(privateKey)
  };
}

async function startWireGuardInterface(name: string, changed: boolean): Promise<void> {
  const unit = `wg-quick@${name}`;
  await runText([SYSTEMCTL, "enable", "--now", unit], PREFIX);
  if (changed) {
    await runText([SYSTEMCTL, "restart", unit], PREFIX);
  }
}

async function configureLocalWireGuard(config: MutableConfig, privateKeyOverride?: string): Promise<void> {
  if (!configBoolean(config, "terrarium_cluster_wireguard_enabled")) {
    return;
  }

  const keyPair = await ensureLocalWireGuardKeyPair(privateKeyOverride);
  const localMember = wireGuardMembers(config).find((member) => member.public_key === keyPair.publicKey);
  if (!localMember) {
    throw new Error("local WireGuard public key is not registered in Terrarium cluster config");
  }

  const peers = wireGuardMembers(config).filter((member) => member.public_key !== keyPair.publicKey);
  const configPath = join(WIREGUARD_CONFIG_DIR, `${wireGuardInterface(config)}.conf`);
  const changed = writeIfChanged(
    configPath,
    `${renderWireGuardConfig({
      address: localMember.tunnel_ip,
      privateKey: keyPair.privateKey,
      listenPort: wireGuardPort(config),
      peers
    })}\n`,
    { mode: 0o600, directoryMode: 0o700 }
  );
  await startWireGuardInterface(wireGuardInterface(config), changed);
}

async function openWireGuardFirewall(endpointCidrs: string[], port: string): Promise<void> {
  for (const cidr of endpointCidrs) {
    await runText([UFW, "allow", "from", cidr, "to", "any", "port", port, "proto", "udp"], PREFIX);
  }
}

async function closeWireGuardFirewall(endpointCidrs: string[], port: string): Promise<void> {
  for (const cidr of endpointCidrs) {
    const result = await runAllowFailure([UFW, "--force", "delete", "allow", "from", cidr, "to", "any", "port", port, "proto", "udp"]);
    if (result.exitCode !== 0) {
      const details = (result.stderr || result.stdout).trim();
      console.warn(`Could not remove WireGuard firewall rule for ${cidr} ${port}/udp${details ? `: ${details}` : ""}`);
    }
  }
}

async function converge(skipReconfigure: boolean | undefined): Promise<void> {
  if (!skipReconfigure) {
    await reconfigureCmd({ applyHardening: false });
  }
}

async function openClusterFirewall(peerCidrs: string[]): Promise<void> {
  warnBroadPeerCidrs(peerCidrs);
  for (const cidr of peerCidrs) {
    for (const rule of CLUSTER_FIREWALL_RULES) {
      await runText([UFW, "allow", "from", cidr, "to", "any", "port", rule.port, "proto", rule.proto], PREFIX);
    }
  }
}

async function closeClusterFirewall(peerCidrs: string[]): Promise<void> {
  for (const cidr of peerCidrs) {
    for (const rule of CLUSTER_FIREWALL_RULES) {
      const result = await runAllowFailure([UFW, "--force", "delete", "allow", "from", cidr, "to", "any", "port", rule.port, "proto", rule.proto]);
      if (result.exitCode !== 0) {
        const details = (result.stderr || result.stdout).trim();
        console.warn(`Could not remove cluster firewall rule for ${cidr} ${rule.port}/${rule.proto}${details ? `: ${details}` : ""}`);
      }
    }
  }
}

function isExactPeerCidr(cidr: string): boolean {
  return exactHostFromPeerCidr(cidr) !== null;
}

function exactHostFromPeerCidr(cidr: string): string | null {
  const [host, prefix] = cidr.split("/");
  if (!host || !prefix) {
    return null;
  }
  if (ipv4ToInt(host) !== null) {
    return prefix === "32" ? host : null;
  }
  if (host.includes(":")) {
    return prefix === "128" ? host : null;
  }
  return null;
}

function warnBroadPeerCidrs(peerCidrs: string[]): void {
  const broad = peerCidrs.filter((cidr) => !isExactPeerCidr(cidr));
  if (broad.length === 0) {
    return;
  }
  console.warn(
    `Warning: broad cluster peer CIDR(s) ${broad.join(", ")} can reach LXD/OVN control-plane ports. Prefer exact /32 or /128 peer addresses unless this subnet is fully trusted.`
  );
}

function mergeClusterPeerCidrs(config: MutableConfig, peerCidrs: string[]): string[] {
  const current = configStringArray(config, "terrarium_cluster_peer_cidrs");
  const added = peerCidrs.filter((cidr) => !current.includes(cidr));
  const next = [...new Set([...current, ...peerCidrs])];
  if (next.length === current.length && next.every((cidr, index) => cidr === current[index])) {
    return [];
  }
  setConfigValue(config, "terrarium_cluster_peer_cidrs", next);
  return added;
}

function saveMergedClusterPeerCidrs(peerCidrs: string[]): boolean {
  if (peerCidrs.length === 0) {
    return false;
  }
  const config = loadMutableConfig();
  if (mergeClusterPeerCidrs(config, peerCidrs).length === 0) {
    return false;
  }
  saveMutableConfig(config);
  return true;
}

// Older releases could persist only the WireGuard half of an invitation.
// Normalize both shapes and keep a single record per exact peer on next save.
function pendingClusterInvites(config: MutableConfig): PendingClusterInvite[] {
  const invites = new Map<string, PendingClusterInvite>();
  for (const key of [PENDING_WIREGUARD_INVITES_KEY, PENDING_INVITES_KEY]) {
    const records = config[key];
    if (!Array.isArray(records)) continue;
    for (const record of records) {
      if (typeof record?.expires_at !== "string") continue;
      const peer = typeof record.tunnel_ip === "string" ? exactPeerCidrForHost(record.tunnel_ip) : record.peer_cidr;
      if (typeof peer !== "string" || !isExactPeerCidr(peer)) continue;
      invites.set(peer, { ...invites.get(peer), ...record, peer_cidr: peer });
    }
  }
  return [...invites.values()];
}

function setPendingClusterInvites(config: MutableConfig, invites: PendingClusterInvite[]): void {
  setConfigValue(config, PENDING_INVITES_KEY, invites);
  setConfigValue(config, PENDING_WIREGUARD_INVITES_KEY, []);
}

function registerInvite(config: MutableConfig, invite: PendingClusterInvite): void {
  const current = pendingClusterInvites(config);
  const existing = current.find(item => item.peer_cidr === invite.peer_cidr);
  if (existing && (existing.issuer && existing.issuer !== invite.issuer || existing.endpoint_cidr !== invite.endpoint_cidr)) {
    throw new Error("Renew this invitation on its original issuing member with the same endpoint, or wait for expiry.");
  }
  if (!existing && configStringArray(config, "terrarium_cluster_peer_cidrs").includes(invite.peer_cidr)) {
    if (invite.tunnel_ip) throw new Error("The selected tunnel address is already reserved.");
    return;
  }
  setPendingClusterInvites(config, [...current.filter(item => item.peer_cidr !== invite.peer_cidr), invite]);
}

export function registerWireGuardInvite(
  config: MutableConfig, issuer: string, member: Omit<WireGuardMember, "tunnel_ip">, endpointCidr: string | undefined, expiresAt: string
): string {
  const members = wireGuardMembers(config);
  const previous = members.find(item => item.name === member.name);
  if (previous && !pendingClusterInvites(config).some(invite => invite.tunnel_ip === previous.tunnel_ip)) {
    throw new Error(`A permanent WireGuard peer named ${member.name} already exists.`);
  }
  const tunnelIp = previous?.tunnel_ip ?? nextWireGuardTunnelIp(config);
  const peer = exactPeerCidrForHost(tunnelIp);
  if (!peer) throw new Error("Cannot resolve the joining tunnel address");
  registerInvite(config, { peer_cidr: peer, issuer, tunnel_ip: tunnelIp, expires_at: expiresAt, ...(endpointCidr ? { endpoint_cidr: endpointCidr } : {}) });
  const next = [...members.filter(item => item.name !== member.name), { ...member, tunnel_ip: tunnelIp }];
  applyWireGuardConfig(config, {
    members: next,
    endpointCidrs: [...wireGuardEndpointCidrs(config), ...(endpointCidr ? [endpointCidr] : [])]
  });
  mergeClusterPeerCidrs(config, wireGuardPeerCidrs(next));
  return tunnelIp;
}

function removeClusterPeerCidrs(config: MutableConfig, peerCidrs: string[]): boolean {
  const remove = new Set(peerCidrs);
  const current = configStringArray(config, "terrarium_cluster_peer_cidrs");
  const next = current.filter((cidr) => !remove.has(cidr));
  if (next.length === current.length) {
    return false;
  }
  setConfigValue(config, "terrarium_cluster_peer_cidrs", next);
  return true;
}

function removePendingClusterInvites(config: MutableConfig, peerCidrs: string[]): boolean {
  const remove = new Set(peerCidrs);
  const current = pendingClusterInvites(config);
  const next = current.filter((invite) => !remove.has(invite.peer_cidr));
  if (next.length === current.length) {
    return false;
  }
  setPendingClusterInvites(config, next);
  return true;
}

function removeWireGuardMembers(config: MutableConfig, tunnelIps: string[]): boolean {
  const remove = new Set(tunnelIps);
  const current = wireGuardMembers(config);
  const next = current.filter((member) => !remove.has(member.tunnel_ip));
  if (next.length === current.length) {
    return false;
  }
  setWireGuardMembers(config, next);
  const endpoints = (members: WireGuardMember[]) => new Set(members.map(member => member.endpoint && endpointCidrFromWireGuardEndpoint(member.endpoint)));
  const previousEndpoints = endpoints(current);
  const remainingEndpoints = endpoints(next);
  setWireGuardEndpointCidrs(
    config,
    wireGuardEndpointCidrs(config).filter(cidr => !previousEndpoints.has(cidr) || remainingEndpoints.has(cidr))
  );
  return true;
}

async function discoverPeerCidrsForInvite(member: string): Promise<string[]> {
  const exact = exactPeerCidrForHost(member);
  if (exact) {
    return [exact];
  }

  const result = await runAllowFailure([GETENT, "hosts", member]);
  return result.exitCode === 0 ? peerCidrsFromHostsOutput(result.stdout) : [];
}

async function peerCidrsForInvite(member: string, explicitPeerCidr: string | undefined): Promise<string[]> {
  if (explicitPeerCidr !== undefined) {
    return parsePeerCidrs(explicitPeerCidr);
  }

  const discovered = await discoverPeerCidrsForInvite(member);
  if (discovered.length > 0 || !process.stdin.isTTY || !process.stdout.isTTY) {
    return discovered;
  }

  const answer = await input({
    message: `Public or private IP/exact CIDR for joining member ${member} (leave blank to skip firewall pre-open):`,
    default: ""
  });
  return parsePeerCidrs(answer);
}

export function reconcileExpiredInvites(
  config: MutableConfig, issuer: string, memberAddresses: string[], options: ClusterInviteCleanupOptions = {}, nowMs = Date.now()
) {
  if (!memberAddresses.length || !issuer) throw new Error("Missing cluster membership. Keeping pending invites.");
  const requested = options.peerCidr ? parsePeerCidrs(options.peerCidr) : [];
  const cutoff = options.expiresAt ? Math.min(nowMs, Date.parse(options.expiresAt)) : nowMs;
  const expired = pendingClusterInvites(config).filter(invite =>
    (!invite.issuer || issuer === invite.issuer) &&
    (!requested.length || requested.includes(invite.peer_cidr)) &&
    Date.parse(invite.expires_at) <= cutoff
  );
  const expiredPeers = expired.map(item => item.peer_cidr);
  const removed = unjoinedExactInvitePeerCidrs(expiredPeers, memberAddresses);
  const joined = expiredPeers.filter(peer => !removed.includes(peer));
  const unused = expired.filter(invite => removed.includes(invite.peer_cidr));
  const tunnels = unused.flatMap(item => item.tunnel_ip ? [item.tunnel_ip] : []);
  removePendingClusterInvites(config, expiredPeers);
  removeClusterPeerCidrs(config, removed);
  const changedWireGuard = removeWireGuardMembers(config, tunnels);
  const endpoints = unused.flatMap(item => item.endpoint_cidr && !wireGuardEndpointCidrs(config).includes(item.endpoint_cidr) ? [item.endpoint_cidr] : []);
  return { removed, joined, endpoints, changedWireGuard };
}

export function unjoinedExactInvitePeerCidrs(peerCidrs: string[], memberAddresses: string[]): string[] {
  const members = new Set(memberAddresses.map(endpointHost));
  return peerCidrs.filter((cidr) => {
    const host = exactHostFromPeerCidr(cidr);
    return host !== null && !members.has(host);
  });
}

async function commandSucceeds(cmd: string[]): Promise<boolean> {
  return (await runAllowFailure(cmd)).exitCode === 0;
}

async function discoverMemberName(): Promise<string> {
  const hostname = (await runText([HOSTNAME, "-s"], PREFIX)).trim();
  if (!hostname) {
    throw new Error("could not discover local hostname; pass --member explicitly");
  }
  return hostname;
}

function routeSourceFromRouteGetJson(value: string): string | undefined {
  const routes = JSON.parse(value || "[]") as Array<{ prefsrc?: unknown; src?: unknown }>;
  const first = routes[0];
  if (!first) {
    return undefined;
  }
  return typeof first.prefsrc === "string" ? first.prefsrc : typeof first.src === "string" ? first.src : undefined;
}

async function discoverClusterNetwork(targetHost?: string): Promise<DiscoveredClusterNetwork> {
  const addressResult = await runAllowFailure([IP, "-j", "addr", "show", "scope", "global"]);
  const routeGetResult = targetHost ? await runAllowFailure([IP, "-j", "route", "get", targetHost]) : undefined;

  const candidates = addressResult.exitCode === 0 ? addressCandidatesFromIpJson(addressResult.stdout) : [];
  const routeSource = routeGetResult?.exitCode === 0 ? routeSourceFromRouteGetJson(routeGetResult.stdout) : undefined;
  const selected = selectClusterAddressCandidate(candidates, routeSource);

  if (selected) {
    const peerCidr = selected.private ? bestPeerCidrForAddress(selected) : undefined;
    return {
      address: selected.address,
      peerCidr,
      ifname: selected.ifname
    };
  }

  if (routeSource) {
    return {
      address: routeSource,
      peerCidr: exactPeerCidrForHost(routeSource) ?? undefined
    };
  }

  throw new Error("could not discover a reachable cluster address; pass --address explicitly");
}

function singleAddressFromJoinToken(token: string): string | undefined {
  const address = decodeLxdJoinToken(token).addresses[0];
  return address ? endpointHost(address) : undefined;
}

async function discoverClusterMembers(options: { onlineOnly?: boolean } = {}): Promise<ClusterMember[]> {
  const result = await runText([LXC, "cluster", "list", "--format", "json"], PREFIX);
  return clusterMembersFromJson(result, options);
}

async function listInstanceNamesOnMember(member: string): Promise<string[]> {
  return (await listInstancesOnMember(member)).map((instance) => instance.name);
}

async function listInstancesOnMember(member: string) {
  return (await listInstances()).filter((instance) => instance.location === member && !isInfrastructureInstance(instance));
}

async function preflightWorkloadMove(name: string, target: string) {
  const instance = await readInstance(name);
  assertRetainedDisk(instance);
  if (isInfrastructureInstance(instance)) throw new Error(`${name} is Terrarium infrastructure`);
  if (instance.location === target) throw new Error(`${name} is already on ${target}`);
  const members = await discoverClusterMembers();
  if (!members.some((member) => member.name === target && member.online)) throw new Error(`${target} is not an online cluster member`);
  const capability = await vmCapability(target);
  if (instance.type === "virtual-machine" && !capability.available) throw new Error(`${target}: ${capability.reason}`);
  if (!capability.architectures.includes(instance.architecture)) throw new Error(`${target} cannot run ${instance.architecture} instances`);
  for (const [name, device] of Object.entries(instance.expanded_devices)) {
    if (device.type === "proxy" && name.startsWith("terrarium-proxy-")) continue;
    if (!["disk", "nic", "none"].includes(device.type ?? "")) throw new Error(`${instance.name}/${name}: host-bound ${device.type} device must be detached before moving`);
    if (device.type === "disk" && device.source?.startsWith("/")) throw new Error(`${instance.name}/${name}: host directory ${device.source} must be detached before moving; attach the share again on ${target}`);
    if (device.type === "disk" && device.pool) {
      const path = `/1.0/storage-pools/${encodeURIComponent(device.pool)}${device.path !== "/" && device.source ? `/volumes/custom/${encodeURIComponent(device.source)}` : ""}?target=${encodeURIComponent(target)}&project=default`;
      await lxcCommand(["query", path], { timeoutMs: 15_000 });
    }
    if (device.type === "nic" && !device.network) throw new Error(`${instance.name}/${name}: a host-local NIC must be replaced with a managed network before moving`);
  }
  return instance;
}

// Revoke only the departed member. A pending invite may still be present for
// a recently joined member, and multiple members can share one NAT endpoint.
export function removeMemberAccess(config: MutableConfig, removedAddress: string, survivors: string[]) {
  const peer = exactPeerCidrForHost(removedAddress);
  const previous = wireGuardEndpointCidrs(config);
  if (peer) {
    removePendingClusterInvites(config, [peer]);
    removeClusterPeerCidrs(config, [peer]);
  }
  removeWireGuardMembers(config, [removedAddress]);
  const remaining = wireGuardEndpointCidrs(config);
  const central = configStringArray(config, "terrarium_ovn_central_addresses");
  if (central.includes(removedAddress)) {
    const candidates = [...central.filter(address => address !== removedAddress), ...survivors];
    setConfigValue(config, "terrarium_ovn_central_addresses", selectOvnCentralAddresses(candidates));
  }
  return { peer, endpoints: previous.filter(cidr => !remaining.includes(cidr)) };
}

async function reconcileAfterMemberRemove(removedAddress: string, survivors: string[], skipReconfigure: boolean | undefined): Promise<void> {
  const config = loadMutableConfig();
  const { peer, endpoints } = removeMemberAccess(config, removedAddress, survivors);
  saveMutableConfig(config);
  if (peer) await closeClusterFirewall([peer]);
  await closeWireGuardFirewall(endpoints, wireGuardPort(config));
  if (skipReconfigure) await configureLocalWireGuard(config);
  await converge(skipReconfigure);
}

async function memberMemoryLoad(member: string): Promise<{ used?: number; total?: number }> {
  const result = await runAllowFailure([LXC, "query", `/1.0/resources?target=${encodeURIComponent(member)}`]);
  if (result.exitCode !== 0) {
    return {};
  }
  try {
    return memoryLoadFromResourcesJson(result.stdout);
  } catch {
    return {};
  }
}

async function buildPlacementCandidates(sourceMember: string): Promise<ClusterMemberPlacement[]> {
  const members = await discoverClusterMembers();
  const targets = members.filter((member) => member.online).map((member) => member.name).filter((name): name is string => Boolean(name) && name !== sourceMember);
  const candidates: ClusterMemberPlacement[] = [];

  for (const member of targets) {
    const [workloads, memory, capability] = await Promise.all([listInstancesOnMember(member), memberMemoryLoad(member), vmCapability(member)]);
    candidates.push({
      member,
      vmAvailable: capability.available,
      architectures: capability.architectures,
      workloadCount: workloads.length,
      plannedWorkloadCount: workloads.length,
      memoryUsed: memory.used,
      memoryTotal: memory.total
    });
  }

  return candidates;
}

async function buildRemovalMovePlan(
  sourceMember: string,
  workloads: ClusterWorkload[],
  requestedTarget: string | undefined
): Promise<ClusterMovePlanItem[]> {
  if (requestedTarget?.trim()) {
    const target = requestedTarget.trim();
    return workloads.map((workload) => ({ workload, target }));
  }

  return buildWorkloadMovePlan(workloads, await buildPlacementCandidates(sourceMember));
}

function printMovePlan(plan: ClusterMovePlanItem[]): void {
  console.log("Workload move plan:");
  for (const item of plan) {
    console.log(`  ${item.workload.name} -> ${item.target}`);
  }
}

async function removeProfileDeviceIfPresent(profile: string, device: string): Promise<void> {
  await runAllowFailure([LXC, "profile", "device", "remove", profile, device]);
}

async function deleteProfileIfPresent(profile: string): Promise<void> {
  if (await commandSucceeds([LXC, "profile", "show", profile])) {
    await runText([LXC, "profile", "delete", profile], PREFIX);
  }
}

async function deleteNetworkIfPresent(network: string): Promise<void> {
  if (await commandSucceeds([LXC, "network", "show", network])) {
    await runText([LXC, "network", "delete", network], PREFIX);
  }
}

async function prepareLocalLxdForClusterJoin(): Promise<void> {
  // Remove standalone network references. Preserve the matching LXD storage
  // pool and its underlying ZFS vdev, even if LXD later rejects the join.
  for (const profile of MANAGED_PROFILES) {
    await removeProfileDeviceIfPresent(profile, "eth0");
  }

  for (const profile of MANAGED_PROFILES.filter((profile) => profile !== "default")) {
    await deleteProfileIfPresent(profile);
  }

  await deleteNetworkIfPresent(DEFAULT_OVN_NETWORK);
  await deleteNetworkIfPresent(DEFAULT_OVN_PARENT);
}

export async function clusterStatusCmd(): Promise<void> {
  const cluster = await runText([LXC, "cluster", "list"], PREFIX);
  const networkName = configString(loadMutableConfig(), "terrarium_lxd_network_name", DEFAULT_OVN_NETWORK);
  const network = await runText([LXC, "network", "show", networkName], PREFIX).catch(() => "");
  console.log(cluster.trimEnd());
  if (network.trim()) {
    console.log("");
    console.log(network.trimEnd());
  }
}

export function assertClusterSeed(config: MutableConfig, environment: Record<string, unknown>) {
  if (config.terrarium_joiner === true) throw new Error("This host was prepared as a joining member. Run cluster join with an invitation.");
  if (environment.server_clustered !== false || configBoolean(config, "terrarium_cluster_enabled") ||
      configBoolean(config, "terrarium_cluster_wireguard_enabled") || wireGuardMembers(config).length) {
    throw new Error("Cluster initialization requires a standalone server. Inspect cluster status before changing its mesh.");
  }
}

export async function clusterInitCmd(options: ClusterInitOptions): Promise<void> {
  const config = loadMutableConfig();
  assertClusterSeed(config, await lxdEnvironment(storageCommand));
  const discovered = options.address ? undefined : await discoverClusterNetwork();
  const member = options.member || (await discoverMemberName());
  const bootstrapAddress = options.address ?? discovered?.address;
  if (!bootstrapAddress) {
    throw new Error("could not discover a reachable cluster address; pass --address explicitly");
  }

  const network = options.network || DEFAULT_OVN_NETWORK;
  const parent = options.parent || DEFAULT_OVN_PARENT;
  const wireguardCidr = requireWireGuardCidr(options.wireguardCidr || DEFAULT_WIREGUARD_CIDR);
  const wireguardPort = requireWireGuardPort(options.wireguardPort || DEFAULT_WIREGUARD_PORT);
  const wireguardEndpoint = requireWireGuardEndpoint(normalizeWireGuardEndpoint(options.wireguardEndpoint || bootstrapAddress, wireguardPort), wireguardPort);
  const keyPair = await ensureLocalWireGuardKeyPair();
  const localTunnelIp = ipv4FromCidr(wireguardCidr, 1);
  const localMember: WireGuardMember = {
    name: member,
    public_key: keyPair.publicKey,
    tunnel_ip: localTunnelIp,
    endpoint: wireguardEndpoint
  };
  const centralAddresses = options.centralAddresses === undefined ? [localTunnelIp] : parseCsv(options.centralAddresses);
  const peerCidrs =
    options.peerCidr === undefined ? [exactPeerCidrForHost(localTunnelIp)].filter((cidr): cidr is string => cidr !== null) : parsePeerCidrs(options.peerCidr);

  await openClusterFirewall(peerCidrs);
  applyWireGuardConfig(config, {
    cidr: wireguardCidr,
    port: wireguardPort,
    members: [localMember],
    endpointCidrs: [endpointCidrFromWireGuardEndpoint(wireguardEndpoint)].filter((cidr): cidr is string => cidr !== null)
  });
  await configureLocalWireGuard(config);
  const endpoint = normalizeClusterEndpoint(localTunnelIp);
  await runText([LXC, "config", "set", "core.https_address", endpoint], PREFIX);
  await runText([LXC, "cluster", "enable", member], PREFIX);

  applyClusterConfig(config, { network, parent, centralAddresses, peerCidrs });
  if (centralAddresses.length > 0) {
    await ensureOvnCaMaterial(config);
  }
  saveMutableConfig(config);
  await converge(options.skipReconfigure);

  console.log(success(`Initialized LXD cluster member ${member} at ${endpoint}`));
  if (options.address === undefined) {
    console.log(success(`Auto-discovered WireGuard endpoint ${wireguardEndpoint}${discovered?.ifname ? ` on ${discovered.ifname}` : ""}`));
  }
  if (options.peerCidr === undefined && peerCidrs.length === 0) {
    console.warn("Terrarium did not auto-open cluster peer firewall rules because no exact tunnel peer address was discovered.");
  }
}

async function mintClusterToken(member: string): Promise<string> {
  const normalized = member.trim();
  if (!normalized) {
    throw new Error("cluster token requires a member name");
  }
  const token = await runText([LXC, "cluster", "add", normalized], PREFIX);
  return extractLxdJoinToken(token);
}

export async function clusterTokenCmd(member: string): Promise<void> {
  console.log(await mintClusterToken(member));
}

// The dqlite revision check protects the saved document. Serialize the
// issuer's local firewall and WireGuard changes with its cleanup timer too.
export async function withInviteLock(work: () => Promise<void>, lock = acquireHostLock): Promise<void> {
  const release = await lock("cluster-invite", 10);
  if (!release) throw new Error("Another cluster invitation operation is running. Retry after it completes.");
  try { await work(); } finally { await release(); }
}

export function clusterInviteCmd(member: string, options: ClusterInviteOptions = {}): Promise<void> {
  return withInviteLock(() => issueInvitation(member, options));
}

async function issueInvitation(member: string, options: ClusterInviteOptions): Promise<void> {
  const normalized = member.trim();
  if (!normalized) {
    throw new Error("cluster invite requires a member name");
  }

  await runText([SYSTEMCTL, "is-active", "--quiet", "terrarium-invite-cleanup.timer"], PREFIX);
  const token = await mintClusterToken(normalized);
  const tokenExpiry = decodeLxdJoinToken(token).expiresAt;
  if (!tokenExpiry || !Number.isFinite(Date.parse(tokenExpiry)) || Date.parse(tokenExpiry) <= Date.now()) {
    throw new Error("LXD did not provide a future token expiry. Configure cluster.join_token_expiry before inviting a member.");
  }
  const issuer = (await vmCapability()).member;
  if (!issuer) throw new Error("LXD did not report the issuing member name.");
  const peerCidrs = await peerCidrsForInvite(normalized, options.peerCidr);
  const config = loadMutableConfig();

  if (configBoolean(config, "terrarium_cluster_wireguard_enabled")) {
    const endpointCidr = peerCidrs[0];
    const endpointInput = parseCsv(options.peerCidr)[0] || normalized;
    const endpoint = normalizeWireGuardEndpoint(endpointInput, wireGuardPort(config));
    const endpointCidrs = endpointCidr ? [endpointCidr] : [];
    const joinerKeyPair = await generateWireGuardKeyPair();
    const seedKeyPair = await ensureLocalWireGuardKeyPair();
    const seedMember = wireGuardMembers(config).find((item) => item.public_key === seedKeyPair.publicKey);
    if (!seedMember?.endpoint) {
      throw new Error("local WireGuard member is missing an endpoint; rerun cluster init with --wireguard-endpoint");
    }

    const joinerTunnelIp = registerWireGuardInvite(config, issuer, { name: normalized, public_key: joinerKeyPair.publicKey, endpoint }, endpointCidr, tokenExpiry);
    saveMutableConfig(config);
    await openWireGuardFirewall(endpointCidrs, wireGuardPort(config));
    await openClusterFirewall([joinerTunnelIp + "/32"]);
    await configureLocalWireGuard(config);

    const bundle = encodeWireGuardJoinBundle({
      version: 1,
      interface: wireGuardInterface(config),
      cidr: wireGuardCidr(config),
      port: wireGuardPort(config),
      privateKey: joinerKeyPair.privateKey,
      tunnelIp: joinerTunnelIp,
      peer: {
        publicKey: seedMember.public_key,
        tunnelIp: seedMember.tunnel_ip,
        endpoint: seedMember.endpoint
      }
    });
    console.log(success(`Invited cluster member ${normalized} as WireGuard peer ${joinerTunnelIp}`));
    if (endpointCidrs.length === 0) {
      console.warn(`Terrarium could not resolve ${normalized} to an IP address, so WireGuard UDP/${wireGuardPort(config)} was not pre-opened for the joining node.`);
    }
    console.log("Run this on the new node:");
    console.log(`terrariumctl cluster join --token ${shellEscape(token)} --wireguard ${shellEscape(bundle)}`);
    return;
  }

  if (peerCidrs.length > 0) {
    for (const peer of peerCidrs.filter(isExactPeerCidr)) registerInvite(config, { issuer, peer_cidr: peer, expires_at: tokenExpiry });
    mergeClusterPeerCidrs(config, peerCidrs);
    saveMutableConfig(config);
    await openClusterFirewall(peerCidrs);
    console.log(success(`Allowed cluster peer ${peerCidrs.join(", ")}`));
  } else {
    console.warn(
      `Terrarium could not resolve ${normalized} to an IP address, so this member's firewall was not pre-opened for the joining node. If join cannot reach this member, rerun with --peer-cidr <joining-node-ip>/32.`
    );
  }

  console.log("Run this on the new node:");
  console.log(`terrariumctl cluster join --token ${shellEscape(token)}`);
}

export function clusterInviteCleanupCmd(options: ClusterInviteCleanupOptions = {}): Promise<void> {
  return withInviteLock(() => cleanInvitations(options));
}

async function cleanInvitations(options: ClusterInviteCleanupOptions): Promise<void> {
  const config = loadMutableConfig();
  if (!pendingClusterInvites(config).some(item => Date.parse(item.expires_at) <= Date.now())) return;
  const issuer = (await vmCapability()).member;
  // Include offline members. Unknown or incomplete membership must never evict a peer.
  const response = await runText([LXC, "cluster", "list", "--format", "json"], PREFIX);
  const members = clusterMembersFromJson(response, { onlineOnly: false });
  if (members.length !== JSON.parse(response).length || !members.some(item => item.name === issuer)) {
    throw new Error("Incomplete LXD cluster membership. Keeping pending invites.");
  }
  const { removed, joined, endpoints, changedWireGuard } = reconcileExpiredInvites(config, issuer, members.map(item => item.address), options);
  if (!removed.length && !joined.length) return;
  if (removed.length) {
    await closeClusterFirewall(removed);
    await closeWireGuardFirewall(endpoints, wireGuardPort(config));
    if (changedWireGuard) await configureLocalWireGuard(config);
  }
  saveMutableConfig(config);
  if (removed.length) console.log(success(`Removed expired cluster invite peer ${removed.join(", ")}`));
  if (joined.length) console.log(success(`Kept joined cluster peer ${joined.join(", ")}`));
}

export function classifyJoinError(stderr: string): string {
  if (/storage[- ]pool|cluster member specific|zfs/i.test(stderr)) return "storage registration";
  if (/connection (?:refused|reset)|no route|timeout|timed out|network is unreachable/i.test(stderr)) return "peer connection";
  if (/trust|token|certificate|fingerprint/i.test(stderr)) return "peer authentication";
  if (/ovn|network/i.test(stderr)) return "network registration";
  return "membership setup";
}

export async function clusterJoinCmd(options: ClusterJoinOptions): Promise<void> {
  if (!options.token) {
    throw new Error("--token is required");
  }

  console.log("Checking cluster invitation and local storage");
  const { expiresAt } = decodeLxdJoinToken(options.token);
  if (expiresAt && !(Date.parse(expiresAt) > Date.now())) throw new Error("The cluster token expired. Request a new invitation.");
  const storagePool = options.storagePool || DEFAULT_STORAGE_POOL;
  const joiner = loadMutableConfig().terrarium_joiner === true;
  const storage = await preflightJoinStorage(storagePool, undefined, undefined, joiner);
  if (options.expectedStorage) assertJoinStorage(storage, options.expectedStorage);
  console.log(`Preserve ${storage.pool} (GUID ${storage.guid}) on ${storage.source}${storage.partuuid ? " PARTUUID " + storage.partuuid : ""}.`);
  if (!options.yes) {
    const approved = await confirm({
      message: "Replace this node's local LXD database, profiles and networks and join the cluster?",
      default: false
    });
    if (!approved) {
      throw new Error("operation cancelled");
    }
  }

  const wireGuardBundle = options.wireguard ? decodeWireGuardJoinBundle(options.wireguard) : undefined;
  const tokenPeerHost = wireGuardBundle?.peer.tunnelIp ?? singleAddressFromJoinToken(options.token);
  const discovered = options.address || wireGuardBundle ? undefined : await discoverClusterNetwork(tokenPeerHost);
  const address = options.address ?? wireGuardBundle?.tunnelIp ?? discovered?.address;
  if (!address) {
    throw new Error("could not discover this node's cluster address; pass --address explicitly");
  }
  const preseed = buildJoinPreseed({
    serverAddress: normalizeClusterEndpoint(address),
    clusterToken: options.token
  });
  const peerCidrs =
    options.peerCidr === undefined
      ? wireGuardBundle
        ? [exactPeerCidrForHost(wireGuardBundle.peer.tunnelIp)].filter((cidr): cidr is string => cidr !== null)
        : peerCidrsFromJoinToken(options.token)
      : parsePeerCidrs(options.peerCidr);
  if (wireGuardBundle && endpointHost(address) !== wireGuardBundle.tunnelIp) {
    throw new Error("The join address must match the WireGuard tunnel address in the invitation.");
  }
  console.log("Registering verified member storage");
  await prepareJoinStorage(storage, joiner);
  console.log("Configuring member networking and firewall");
  if (wireGuardBundle) {
    const localMemberName = decodeLxdJoinToken(options.token).serverName || (await discoverMemberName());
    const localPublicKey = await wireGuardPublicKey(wireGuardBundle.privateKey);
    const config: MutableConfig = {};
    applyWireGuardConfig(config, {
      interfaceName: wireGuardBundle.interface,
      cidr: wireGuardBundle.cidr,
      port: wireGuardBundle.port,
      members: [
        {
          name: localMemberName,
          public_key: localPublicKey,
          tunnel_ip: wireGuardBundle.tunnelIp
        },
        {
          name: "seed",
          public_key: wireGuardBundle.peer.publicKey,
          tunnel_ip: wireGuardBundle.peer.tunnelIp,
          endpoint: wireGuardBundle.peer.endpoint
        }
      ],
      endpointCidrs: [endpointCidrFromWireGuardEndpoint(wireGuardBundle.peer.endpoint)].filter((cidr): cidr is string => cidr !== null)
    });
    await openWireGuardFirewall(wireGuardEndpointCidrs(config), wireGuardPort(config));
    await configureLocalWireGuard(config, wireGuardBundle.privateKey);
  }
  await openClusterFirewall(peerCidrs);
  if (!joiner) await prepareLocalLxdForClusterJoin();
  console.log("Joining the LXD cluster");
  const result = await runAllowFailure([LXD, "init", "--preseed"], { stdin: preseed, timeoutMs: 600000 });
  if (result.exitCode !== 0) {
    // The preseed and some LXD errors include credentials. Share only the category.
    const reason = classifyJoinError(result.stderr);
    throw new Error(`LXD join failed during ${reason} (exit ${result.exitCode}). Check membership on the seed before retrying.`);
  }
  console.log("Reading shared cluster configuration");

  if (!options.skipExport && !exportClusterStoreToConfigFile(CONFIG_PATH, PREFIX)) {
    throw new Error("joined cluster, but Terrarium config was not found in the LXD dqlite store");
  }
  if (!options.skipExport) {
    const localPeerCidr = exactPeerCidrForHost(endpointHost(normalizeClusterEndpoint(address)));
    saveMergedClusterPeerCidrs([...peerCidrs, localPeerCidr].filter((cidr): cidr is string => cidr !== null));
    if (wireGuardBundle) {
      await configureLocalWireGuard(loadMutableConfig(), wireGuardBundle.privateKey);
    }
  }
  if (!options.skipReconfigure) {
    await reconfigureCmd({ applyHardening: joiner });
  }

  console.log(success("Joined the LXD cluster"));
}

async function confirmClusterMemberAction(member: string, action: "evacuate" | "restore", options: ClusterMemberActionOptions): Promise<void> {
  if (options.yes) {
    return;
  }
  const approved = await confirm({
    message: `${action === "evacuate" ? "Evacuate" : "Restore"} LXD cluster member ${member}?`,
    default: false
  });
  if (!approved) {
    throw new Error("operation cancelled");
  }
}

export async function clusterEvacuateCmd(member: string, options: ClusterMemberActionOptions = {}): Promise<void> {
  const normalized = member.trim();
  if (!normalized) {
    throw new Error("cluster evacuate requires a member name");
  }
  const workloads = await listInstancesOnMember(normalized);
  for (const instance of workloads) assertRetainedDisk(instance);
  const vms = workloads.filter((instance) => instance.type === "virtual-machine");
  const plan = await buildRemovalMovePlan(normalized, vms, undefined);
  for (const item of plan) await preflightWorkloadMove(item.workload.name, item.target);
  await confirmClusterMemberAction(normalized, "evacuate", options);
  await runText([LXC, "cluster", "evacuate", normalized], PREFIX, { stdin: "yes\n" });
  console.log(success(`Evacuated LXD cluster member ${normalized}`));
}

export async function clusterRestoreCmd(member: string, options: ClusterMemberActionOptions = {}): Promise<void> {
  const normalized = member.trim();
  if (!normalized) {
    throw new Error("cluster restore requires a member name");
  }
  await confirmClusterMemberAction(normalized, "restore", options);
  await runText([LXC, "cluster", "restore", normalized], PREFIX, { stdin: "yes\n" });
  console.log(success(`Restored LXD cluster member ${normalized}`));
}

export async function clusterMoveCmd(workload: string, targetMember: string): Promise<void> {
  const normalizedWorkload = workload.trim();
  const normalizedTarget = targetMember.trim();
  if (!normalizedWorkload || !normalizedTarget) {
    throw new Error("cluster move requires a workload name and target member");
  }
  await moveWorkload(normalizedWorkload, normalizedTarget);
  console.log(success(`Moved ${normalizedWorkload} to ${normalizedTarget}`));
}

async function moveWorkload(name: string, targetMember: string): Promise<void> {
  const instance = await preflightWorkloadMove(name, targetMember);
  const wasRunning = instance.status.toLowerCase() === "running";
  if (wasRunning) {
    console.log(`Stopping ${instance.name} before moving it to ${targetMember}`);
    await lxcCommand(["stop", instance.name, "--timeout", "60"], { timeoutMs: 90_000 });
  }
  try {
    // Host loopback proxies belong to the old placement; each ingress host recreates its own route.
    for (const [name, device] of Object.entries(instance.devices)) if (device.type === "proxy" && name.startsWith("terrarium-proxy-")) await lxcCommand(["config", "device", "remove", instance.name, name]);
    await lxcCommand(["move", instance.name, instance.name, "--target", targetMember], { timeoutMs: 30 * 60_000 });
  } catch (error) {
    const current = await readInstance(instance.name);
    if (wasRunning && current.location === instance.location && current.status.toLowerCase() === "stopped") {
      try { await lxcCommand(["start", instance.name], { timeoutMs: 90_000 }); }
      catch (restart) { throw new Error(`${error}; restarting the source also failed: ${restart}`); }
    }
    throw error;
  }
  if (wasRunning) await lxcCommand(["start", instance.name], { timeoutMs: 90_000 });

}

export async function clusterRemoveCmd(member: string, options: ClusterRemoveOptions): Promise<void> {
  const normalized = member.trim();
  if (!normalized) {
    throw new Error("cluster remove requires a member name");
  }

  const members = await discoverClusterMembers({ onlineOnly: false });
  const removedAddress = members.find((item) => item.name === normalized)?.address;
  if (!removedAddress) throw new Error("Cannot establish the member address for removal. Inspect cluster status.");
  const survivors = members.filter(item => item.name !== normalized && item.online).map(item => item.address);
  if (!survivors.length) throw new Error("Cannot remove the last online cluster member.");

  if (options.force) {
    if (!options.yes) {
      const approved = await confirm({
        message: `Force-remove ${normalized}? Workloads that only existed on that member are not recovered automatically.`,
        default: false
      });
      if (!approved) {
        throw new Error("operation cancelled");
      }
    }
    await runText([LXC, "cluster", "remove", normalized, "--force"], PREFIX);
    await reconcileAfterMemberRemove(removedAddress, survivors, options.skipReconfigure);
    console.log(success(`Force-removed LXD cluster member ${normalized}`));
    return;
  }

  const workloads = await listInstancesOnMember(normalized);
  if (workloads.length > 0) {
    let shouldMove = Boolean(options.move);
    if (!shouldMove) {
      shouldMove = await confirm({
        message: `${normalized} still has ${workloads.length} workload(s): ${workloads.map((workload) => workload.name).join(", ")}. Move them before removing this member?`,
        default: true
      });
    }
    if (!shouldMove) {
      throw new Error(`cluster member ${normalized} still has workloads; move them or rerun with --move`);
    }

    const plan = await buildRemovalMovePlan(normalized, workloads, options.target);
    for (const item of plan) await preflightWorkloadMove(item.workload.name, item.target);
    printMovePlan(plan);
    if (!options.yes) {
      const approved = await confirm({
        message: "Apply this workload move plan?",
        default: true
      });
      if (!approved) {
        throw new Error("operation cancelled");
      }
    }

    for (const item of plan) {
      await moveWorkload(item.workload.name, item.target);
    }

    const remaining = await listInstanceNamesOnMember(normalized);
    if (remaining.length > 0) {
      throw new Error(`cluster member ${normalized} still has workloads after move: ${remaining.join(", ")}`);
    }
  }

  if (!options.yes) {
    const approved = await confirm({
      message: `Remove LXD cluster member ${normalized}? The removed host should be rebuilt before reuse.`,
      default: false
    });
    if (!approved) {
      throw new Error("operation cancelled");
    }
  }

  for (const instance of await listInstances()) {
    if (instance.location === normalized && isInfrastructureInstance(instance) && instance.config["user.terrarium.member"] === normalized) await lxcCommand(["delete", instance.name, "--force"], { timeoutMs: 60_000 });
  }
  await runText([LXC, "cluster", "remove", normalized], PREFIX);
  await reconcileAfterMemberRemove(removedAddress, survivors, options.skipReconfigure);
  console.log(success(`Removed LXD cluster member ${normalized}`));
}

export async function clusterOvnConfigureCmd(options: ClusterOvnOptions): Promise<void> {
  const network = options.network || DEFAULT_OVN_NETWORK;
  const parent = options.parent || DEFAULT_OVN_PARENT;
  const config = loadMutableConfig();
  const members =
    options.centralAddresses === undefined || options.peerCidr === undefined ? await discoverClusterMembers({ onlineOnly: false }) : [];
  const discoveredMemberAddresses = members.filter(member => member.online).map(member => member.address);
  const existingCentralAddresses = configStringArray(config, "terrarium_ovn_central_addresses");
  const discoveredCentralAddresses = selectOvnCentralAddresses(discoveredMemberAddresses);
  const usedDiscoveredCentralAddresses =
    options.centralAddresses === undefined && discoveredCentralAddresses.length > existingCentralAddresses.length;
  const centralAddresses =
    options.centralAddresses === undefined
      ? usedDiscoveredCentralAddresses
        ? discoveredCentralAddresses
        : existingCentralAddresses
      : parseCsv(options.centralAddresses);
  const existingPeerCidrs = configStringArray(config, "terrarium_cluster_peer_cidrs");
  const discoveredPeerCidrs = members
    .map(member => exactPeerCidrForHost(member.address))
    .filter((cidr): cidr is string => cidr !== null);
  const pendingPeerCidrs = pendingClusterInvites(config).map((invite) => invite.peer_cidr);
  const peerCidrs =
    options.peerCidr === undefined
      ? discoveredPeerCidrs.length > 0
        ? [...new Set([...discoveredPeerCidrs, ...pendingPeerCidrs])]
        : existingPeerCidrs
      : parsePeerCidrs(options.peerCidr);
  warnBroadPeerCidrs(peerCidrs);

  if (centralAddresses.length > 0 && centralAddresses.length % 2 === 0) {
    throw new Error("--central-addresses should contain an odd number of OVN central members");
  }

  applyClusterConfig(config, { network, parent, centralAddresses, peerCidrs });
  if (centralAddresses.length > 0) {
    await ensureOvnCaMaterial(config);
  }
  saveMutableConfig(config);
  await converge(options.skipReconfigure);

  console.log(success(`Configured Terrarium OVN network ${network}`));
  if (usedDiscoveredCentralAddresses) {
    console.log(success(`Auto-discovered OVN central members: ${centralAddresses.join(", ")}`));
  }
  if (centralAddresses.length > 0) {
    console.log(success(`OVN central northbound: ${ovnDbEndpoints(centralAddresses, "6641")}`));
  }
}
