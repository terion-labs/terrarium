import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import {
  addressCandidatesFromIpJson,
  applyClusterConfig,
  assertClusterSeed,
  bestPeerCidrForAddress,
  buildWorkloadMovePlan,
  buildJoinPreseed,
  clusterMemberAddressesFromJson,
  clusterMembersFromJson,
  decodeWireGuardJoinBundle,
  decodeLxdJoinToken,
  endpointHost,
  extractLxdJoinToken,
  instanceNamesFromLxcListJson,
  instancesFromLxcListJson,
  memoryLoadFromResourcesJson,
  normalizeClusterEndpoint,
  nextWireGuardTunnelIp,
  ovnDbEndpoints,
  parseCsv,
  parsePeerCidrs,
  peerCidrsFromHostsOutput,
  peerCidrsFromJoinToken,
  selectClusterAddressCandidate,
  selectOvnCentralAddresses,
  renderWireGuardConfig,
  registerWireGuardInvite,
  removeMemberAccess,
  withInviteLock,
  reconcileExpiredInvites,
  unjoinedExactInvitePeerCidrs
} from "./cluster";

function encodeWireGuardBundle(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

describe("terrariumctl cluster", () => {
  test.each([["move", "app", "target"], ["evacuate", "seed", "--yes"]])(
    "%s refuses ephemeral workloads before LXD can stop them",
    (action, first, second) => {
      const dir = mkdtempSync(join(tmpdir(), "trm-cluster-"));
      try {
        const fake = join(dir, "lxc");
        const history = join(dir, "commands");
        const instance = { name: "app", location: "seed", type: "container", ephemeral: true, status: "Running" };
        writeFileSync(fake, `#!/bin/sh
echo "$*" >> "$HISTORY"
case "$*" in
  'query /1.0/instances/app?project=default') echo '${JSON.stringify(instance)}' ;;
  'query /1.0/instances?recursion=1&project=default') echo '${JSON.stringify([instance])}' ;;
  *) exit 58 ;;
esac
`, { mode: 0o700 });
        const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../terrariumctl.ts"), "cluster", action, first, second], {
          cwd: dir, timeout: 5_000, env: { PATH: process.env.PATH, TERRARIUM_LXC_BIN: fake, HISTORY: history }
        });
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain("ephemeral");
        expect(readFileSync(history, "utf8").trim()).toMatch(/^query [^\n]+$/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  test("a confirmed force removal runs non-interactively and revokes only the departed peer", () => {
    const dir = mkdtempSync(join(tmpdir(), "trm-remove-"));
    try {
      const config = join(dir, "config.yaml");
      const helper = join(dir, "mock");
      writeFileSync(config, "terrarium_cluster_peer_cidrs: [10.0.0.1/32, 10.0.0.2/32]\n");
      writeFileSync(helper, `#!/bin/sh
case "$*" in
  'cluster list --format json')
    echo '[{"server_name":"seed","status":"Online","url":"https://10.0.0.1:8443"},{"server_name":"lost","status":"Offline","url":"https://10.0.0.2:8443"}]' ;;
  'cluster remove lost --force --yes') touch departed ;;
  '--force delete allow from 10.0.0.2/32 '*) test -f departed ;;
  *) exit 58 ;;
esac
`, { mode: 0o700 });
      const command = [process.execPath, join(import.meta.dir, "../terrariumctl.ts"), "cluster", "remove"];
      const remove = (member: string) => Bun.spawnSync([...command, member, "--force", "--yes", "--skip-reconfigure"], {
        cwd: dir, timeout: 5_000, env: {
          PATH: process.env.PATH, TERRARIUM_CONFIG_PATH: config, TERRARIUM_CONFIG_BACKEND: "file",
          TERRARIUM_LXC_BIN: helper, TERRARIUM_UFW_BIN: helper
        }
      });
      expect(remove("seed").stderr.toString()).toContain("last online cluster member");
      const result = remove("lost");
      expect(result.exitCode).toBe(0);
      expect(result.stderr.toString()).toBe("");
      expect(parse(readFileSync(config, "utf8")).terrarium_cluster_peer_cidrs).toEqual(["10.0.0.1/32"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("normalizes cluster listener endpoints", () => {
    expect(normalizeClusterEndpoint("10.0.0.10")).toBe("10.0.0.10:8443");
    expect(normalizeClusterEndpoint("10.0.0.10:9443")).toBe("10.0.0.10:9443");
    expect(normalizeClusterEndpoint("[2001:db8::10]:8443")).toBe("[2001:db8::10]:8443");
    expect(normalizeClusterEndpoint("2001:db8::10")).toBe("[2001:db8::10]:8443");
  });

  test("initialization never overwrites a configured or indeterminate mesh", () => {
    const standalone = { server_clustered: false };
    expect(() => assertClusterSeed({}, standalone)).not.toThrow();
    expect(() => assertClusterSeed({ terrarium_joiner: true }, standalone)).toThrow("cluster join");
    expect(() => assertClusterSeed({}, { server_clustered: true })).toThrow("standalone");
    expect(() => assertClusterSeed({}, {})).toThrow("standalone");
    expect(() => assertClusterSeed({ terrarium_cluster_wireguard_enabled: true }, standalone)).toThrow("standalone");
  });

  test("joins with a token without overriding the pre-registered pool's member-specific source", () => {
    const preseed = parse(buildJoinPreseed({ serverAddress: "10.0.0.20:8443", clusterToken: "token-123" }));
    expect(preseed.cluster).toEqual({
      enabled: true,
      server_address: "10.0.0.20:8443",
      cluster_token: "token-123"
    });
  });

  test("extracts the machine-usable join token from LXD output", () => {
    const token = "eyJzZXJ2ZXJfbmFtZSI6ImNsdXN0ZXItam9pbiJ9";

    expect(extractLxdJoinToken(`Member cluster-join join token:\n${token}\n`)).toBe(token);
    expect(extractLxdJoinToken(`${token}\n`)).toBe(token);
  });

  test("decodes LXD join tokens for address auto-discovery", () => {
    const token = Buffer.from(
      JSON.stringify({
        server_name: "node2",
        addresses: ["10.0.0.11:8443", "[2001:db8::11]:8443"],
        expires_at: "2026-05-02T12:00:00Z"
      }),
      "utf8"
    ).toString("base64");

    expect(decodeLxdJoinToken(token)).toEqual({
      serverName: "node2",
      addresses: ["10.0.0.11:8443", "[2001:db8::11]:8443"],
      expiresAt: "2026-05-02T12:00:00Z"
    });
    expect(peerCidrsFromJoinToken(token)).toEqual(["10.0.0.11/32", "2001:db8::11/128"]);
  });

  test("derives exact peer CIDRs from resolved host records", () => {
    expect(
      peerCidrsFromHostsOutput(`
        10.0.0.12 node2
        10.0.0.12 node2.local
        2001:db8::12 node2
      `)
    ).toEqual(["10.0.0.12/32", "2001:db8::12/128"]);
  });

  test("extracts hosts from cluster endpoints", () => {
    expect(endpointHost("10.0.0.11:8443")).toBe("10.0.0.11");
    expect(endpointHost("cluster.example.test")).toBe("cluster.example.test");
    expect(endpointHost("https://10.0.0.11:8443")).toBe("10.0.0.11");
    expect(endpointHost("[2001:db8::11]:8443")).toBe("2001:db8::11");
  });

  test("normalizes peer IP input to exact CIDRs", () => {
    expect(parsePeerCidrs("10.0.0.12, [2001:db8::12]:8443, 10.0.0.0/24")).toEqual([
      "10.0.0.12/32",
      "2001:db8::12/128",
      "10.0.0.0/24"
    ]);
  });

  test("plans temporary invite cleanup from token expiry and joined members", () => {
    expect(unjoinedExactInvitePeerCidrs(["10.0.0.12/32", "10.0.0.0/24", "2001:db8::12/128"], ["10.0.0.13", "2001:db8::12"])).toEqual([
      "10.0.0.12/32"
    ]);
  });

  test("derives safe OVN central defaults from LXD cluster JSON", () => {
    const clusterJson = JSON.stringify([
      { server_name: "node1", status: "Online", url: "https://10.0.0.11:8443" },
      { server_name: "node2", status: "Online", url: "https://10.0.0.12:8443" },
      { server_name: "node3", status: "Online", url: "https://10.0.0.13:8443" },
      { server_name: "node4", status: "Offline", url: "https://10.0.0.14:8443" }
    ]);
    const addresses = clusterMemberAddressesFromJson(clusterJson);

    expect(addresses).toEqual(["10.0.0.11", "10.0.0.12", "10.0.0.13"]);
    expect(clusterMembersFromJson(clusterJson, { onlineOnly: false }).map((member) => member.name)).toEqual(["node1", "node2", "node3", "node4"]);
    expect(selectOvnCentralAddresses(addresses)).toEqual(["10.0.0.11", "10.0.0.12", "10.0.0.13"]);
    expect(selectOvnCentralAddresses([...addresses, "10.0.0.15"])).toEqual(["10.0.0.11", "10.0.0.12", "10.0.0.13"]);
  });

  test("derives workload movement defaults", () => {
    expect(
      instanceNamesFromLxcListJson(
        JSON.stringify([
          { name: "app-a", status: "Running" },
          { name: "app-b", status: "Stopped" },
          { status: "Broken" }
        ])
      )
    ).toEqual(["app-a", "app-b"]);
    expect(
      instancesFromLxcListJson(
        JSON.stringify([
          { name: "app-a", status: "Running", location: "node1" },
          { name: "app-b", status: "Stopped", location: "node2" }
        ])
      )
    ).toEqual([
      { name: "app-a", status: "Running", location: "node1" },
      { name: "app-b", status: "Stopped", location: "node2" }
    ]);
    expect(
      buildWorkloadMovePlan(
        [
          { name: "app-a", status: "Running" },
          { name: "app-b", status: "Stopped" },
          { name: "app-c", status: "Running" }
        ],
        [
          { member: "node1", workloadCount: 1, plannedWorkloadCount: 1, memoryUsed: 2, memoryTotal: 8 },
          { member: "node3", workloadCount: 3, plannedWorkloadCount: 3, memoryUsed: 1, memoryTotal: 8 }
        ]
      )
    ).toEqual([
      { workload: { name: "app-a", status: "Running" }, target: "node1" },
      { workload: { name: "app-b", status: "Stopped" }, target: "node1" },
      { workload: { name: "app-c", status: "Running" }, target: "node3" }
    ]);
    expect(memoryLoadFromResourcesJson(JSON.stringify({ memory: { used: 512, total: 1024 } }))).toEqual({ used: 512, total: 1024 });
  });

  test("never plans a VM move to a container-only member or another architecture", () => {
    const workload = { name: "vm", type: "virtual-machine" as const, architecture: "x86_64" };
    const candidates = [
      { member: "container-only", workloadCount: 0, plannedWorkloadCount: 0, vmAvailable: false, architectures: ["x86_64"] },
      { member: "arm", workloadCount: 0, plannedWorkloadCount: 0, vmAvailable: true, architectures: ["aarch64"] },
      { member: "compatible", workloadCount: 5, plannedWorkloadCount: 5, vmAvailable: true, architectures: ["x86_64"] }
    ];
    expect(buildWorkloadMovePlan([workload], candidates)[0]?.target).toBe("compatible");
    expect(() => buildWorkloadMovePlan([workload], candidates.slice(0, 2))).toThrow("No eligible");
  });

  test("selects private non-LXD host addresses for cluster defaults", () => {
    const candidates = addressCandidatesFromIpJson(
      JSON.stringify([
        {
          ifname: "lxdbr0",
          addr_info: [{ family: "inet", local: "10.154.0.1", prefixlen: 24, scope: "global" }]
        },
        {
          ifname: "eth0",
          addr_info: [{ family: "inet", local: "46.0.0.5", prefixlen: 32, scope: "global" }]
        },
        {
          ifname: "ens10",
          addr_info: [{ family: "inet", local: "10.0.0.12", prefixlen: 32, scope: "global" }]
        }
      ])
    );
    const selected = selectClusterAddressCandidate(candidates);

    expect(selected?.address).toBe("10.0.0.12");
    expect(selected && bestPeerCidrForAddress(selected)).toBe("10.0.0.12/32");
  });

  test("stores only global cluster networking settings in Terrarium config", () => {
    const config: Record<string, unknown> = { terrarium_oauth2_proxy_gid: "997" };

    applyClusterConfig(config, {
      network: "terrarium-ovn",
      parent: "lxdbr0",
      centralAddresses: ["10.0.0.10", "10.0.0.11", "10.0.0.12"],
      peerCidrs: ["10.0.0.0/24"]
    });

    expect(config).toEqual({
      terrarium_cluster_enabled: true,
      terrarium_lxd_network_name: "terrarium-ovn",
      terrarium_lxd_network_parent: "lxdbr0",
      terrarium_ovn_central_addresses: ["10.0.0.10", "10.0.0.11", "10.0.0.12"],
      terrarium_cluster_peer_cidrs: ["10.0.0.0/24"]
    });
  });

  test("formats TLS OVN database endpoints from central member IPs", () => {
    const addresses = parseCsv("10.0.0.10, 10.0.0.11,,10.0.0.12,2001:db8::12");

    expect(addresses).toEqual(["10.0.0.10", "10.0.0.11", "10.0.0.12", "2001:db8::12"]);
    expect(ovnDbEndpoints(addresses, "6641")).toBe(
      "ssl:10.0.0.10:6641,ssl:10.0.0.11:6641,ssl:10.0.0.12:6641,ssl:[2001:db8::12]:6641"
    );
    expect(ovnDbEndpoints(addresses, "6642")).toBe(
      "ssl:10.0.0.10:6642,ssl:10.0.0.11:6642,ssl:10.0.0.12:6642,ssl:[2001:db8::12]:6642"
    );
  });

  test("allocates and renders WireGuard mesh peers", () => {
    expect(
      nextWireGuardTunnelIp({
        terrarium_cluster_wireguard_members: [
          { name: "node1", public_key: "pub1", tunnel_ip: "10.255.54.1" },
          { name: "node2", public_key: "pub2", tunnel_ip: "10.255.54.2" }
        ]
      })
    ).toBe("10.255.54.3");

    const config = renderWireGuardConfig({
      address: "10.255.54.1",
      privateKey: "private",
      listenPort: "51820",
      peers: [
        {
          name: "node2",
          public_key: "pub2",
          tunnel_ip: "10.255.54.2",
          endpoint: "203.0.113.12:51820"
        }
      ]
    });

    expect(config).toContain("Address = 10.255.54.1/32");
    expect(config).toContain("ListenPort = 51820");
    expect(config).toContain("AllowedIPs = 10.255.54.2/32");
    expect(config).toContain("Endpoint = 203.0.113.12:51820");
    expect(config).toContain("PersistentKeepalive = 25");
  });

  test("validates WireGuard join bundle fields before writing local config", () => {
    const validBundle = {
      version: 1 as const,
      interface: "terrarium-wg0",
      cidr: "10.255.54.0/24",
      port: "51820",
      privateKey: `${"A".repeat(43)}=`,
      tunnelIp: "10.255.54.2",
      peer: {
        publicKey: `${"B".repeat(43)}=`,
        tunnelIp: "10.255.54.1",
        endpoint: "203.0.113.10:51820"
      }
    };

    expect(decodeWireGuardJoinBundle(encodeWireGuardBundle(validBundle))).toEqual(validBundle);
    expect(() => decodeWireGuardJoinBundle(encodeWireGuardBundle({ ...validBundle, interface: "../../etc/systemd/system/pwn" }))).toThrow(
      "interface is invalid"
    );
  });

  test("rejects WireGuard join bundle config-injection fields", () => {
    const validBundle = {
      version: 1 as const,
      interface: "terrarium-wg0",
      cidr: "10.255.54.0/24",
      port: "51820",
      privateKey: `${"A".repeat(43)}=`,
      tunnelIp: "10.255.54.2",
      peer: {
        publicKey: `${"B".repeat(43)}=`,
        tunnelIp: "10.255.54.1",
        endpoint: "203.0.113.10:51820"
      }
    };

    expect(() => decodeWireGuardJoinBundle(encodeWireGuardBundle({ ...validBundle, privateKey: `${"A".repeat(43)}=\nPostUp = touch /root/pwn` }))).toThrow(
      "private key is invalid"
    );
    expect(() =>
      decodeWireGuardJoinBundle(encodeWireGuardBundle({ ...validBundle, peer: { ...validBundle.peer, endpoint: "203.0.113.10\nAllowedIPs = 0.0.0.0/0" } }))
    ).toThrow("peer endpoint is invalid");
  });
});


describe("cluster invite lifecycle", () => {
  test("a renewal excludes timer cleanup until local work has finished, even when it fails", async () => {
    let busy = false;
    const lock = async () => {
      if (busy) return;
      busy = true;
      return async () => { busy = false; };
    };
    let cleanups = 0;
    const clean = () => withInviteLock(async () => { cleanups++; }, lock);
    await expect(withInviteLock(async () => {
      await expect(clean()).rejects.toThrow("running");
      throw new Error("network unavailable");
    }, lock)).rejects.toThrow("network unavailable");
    await clean();
    expect(cleanups).toBe(1);
  });
  const seed = { name: "seed", public_key: "key-1", tunnel_ip: "10.255.54.1", endpoint: "192.0.2.11:51820" };
  const peer = { name: "node2", public_key: "key-2", endpoint: "192.0.2.12:51820" };
  const expiry = "2030-01-01T00:00:00Z";
  const later = "2030-01-01T01:00:00Z";
  const now = Date.parse(later);
  const endpoint = "192.0.2.12/32";
  const tunnel = "10.255.54.2";
  const cidr = tunnel + "/32";
  function invite() {
    const config: Record<string, unknown> = {
      terrarium_cluster_wireguard_members: [seed],
      terrarium_cluster_wireguard_endpoint_cidrs: ["192.0.2.11/32"],
      terrarium_cluster_peer_cidrs: [seed.tunnel_ip + "/32"]
    };
    expect(registerWireGuardInvite(config, seed.name, peer, endpoint, expiry)).toBe(tunnel);
    return config;
  }
  test("a first invite survives restart and the issuer reclaims only an unused tunnel", () => {
    const config = JSON.parse(JSON.stringify(invite()));
    expect(config.terrarium_cluster_pending_peer_invites).toHaveLength(1);
    expect(config.terrarium_cluster_peer_cidrs).toContain(cidr);
    expect(reconcileExpiredInvites(config, "other", [seed.tunnel_ip], {}, now).removed).toEqual([]);
    expect(() => reconcileExpiredInvites(config, seed.name, [], {}, now)).toThrow("Missing");
    expect(reconcileExpiredInvites(config, seed.name, [seed.tunnel_ip], {}, now)).toEqual({
      removed: [cidr], joined: [], endpoints: [endpoint], changedWireGuard: true
    });
    expect(config.terrarium_cluster_pending_peer_invites).toEqual([]);
    expect(config.terrarium_cluster_wireguard_members).toEqual([seed]);
    expect(config.terrarium_cluster_peer_cidrs).toEqual([seed.tunnel_ip + "/32"]);
  });
  test("renewal keeps the same address and supersedes a stale cleanup", () => {
    const config = invite();
    expect(registerWireGuardInvite(config, seed.name, { ...peer, public_key: "new-key" }, endpoint, later)).toBe(tunnel);
    expect(config.terrarium_cluster_pending_peer_invites).toHaveLength(1);
    expect(reconcileExpiredInvites(config, seed.name, [seed.tunnel_ip], { expiresAt: expiry }, now).removed).toEqual([]);
    expect(reconcileExpiredInvites(config, seed.name, [seed.tunnel_ip], {}, now).removed).toEqual([cidr]);
  });
  test("a joined member becomes permanent without retaining pending metadata", () => {
    const config = invite();
    const before = config.terrarium_cluster_wireguard_members;
    expect(reconcileExpiredInvites(config, seed.name, [seed.tunnel_ip, tunnel], {}, now).joined).toEqual([cidr]);
    expect(config.terrarium_cluster_wireguard_members).toEqual(before);
    expect(config.terrarium_cluster_pending_peer_invites).toEqual([]);
    expect(() => registerWireGuardInvite(config, seed.name, peer, endpoint, later)).toThrow("permanent");
  });
  test("a legacy tunnel-only record is reconciled after upgrade", () => {
    const config = invite();
    delete config.terrarium_cluster_pending_peer_invites;
    config.terrarium_cluster_pending_wireguard_invites = [{ tunnel_ip: tunnel, endpoint_cidr: endpoint, expires_at: expiry }];
    expect(reconcileExpiredInvites(config, seed.name, [seed.tunnel_ip], {}, now).removed).toEqual([cidr]);
    expect(config.terrarium_cluster_pending_wireguard_invites).toEqual([]);
  });

  test("removal before expiry keeps offline members and shared endpoint rules, then frees both addresses", () => {
    const config = invite();
    const other = registerWireGuardInvite(config, seed.name, { ...peer, name: "other", public_key: "key-3" }, endpoint, expiry);
    config.terrarium_ovn_central_addresses = [tunnel];
    const first = removeMemberAccess(config, tunnel, [seed.tunnel_ip]);
    expect(first).toEqual({ peer: cidr, endpoints: [] });
    expect(config.terrarium_ovn_central_addresses).toEqual([seed.tunnel_ip]);
    expect(config.terrarium_cluster_peer_cidrs).toEqual([seed.tunnel_ip + "/32", other + "/32"]);
    expect(config.terrarium_cluster_pending_peer_invites).toHaveLength(1);
    expect(nextWireGuardTunnelIp(config)).toBe(tunnel);
    expect(removeMemberAccess(config, other, [seed.tunnel_ip])).toEqual({ peer: other + "/32", endpoints: [endpoint] });
    expect(config.terrarium_cluster_pending_peer_invites).toEqual([]);
  });
});
