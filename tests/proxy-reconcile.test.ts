import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "yaml";
import { applyProxyPlan, planProxySync, type LxcInstance } from "../scripts/terrarium-traefik-sync";
import type { LxdRunner } from "../scripts/lib/lxd-instance";

const local = { member: "server", clustered: false };
const config = { terrarium_root_domain: "example.test" };
const ok = { stdout: "OK", stderr: "", exitCode: 0 };
const failure = { stdout: "", stderr: "failed", exitCode: 1 };
const noAuth = async () => [];
const unexpected: LxdRunner = async args => { throw new Error(`unexpected command: ${args.join(" ")}`); };
const workspaces: string[] = [];

function files() {
  const root = mkdtempSync(join(tmpdir(), "proxy-sync-"));
  workspaces.push(root);
  const dir = join(root, "config");
  mkdirSync(dir);
  return {
    staticConfig: join(dir, "static.yml"),
    dynamicConfig: join(dir, "dynamic.yml"),
    restartPending: join(dir, "pending"),
    backends: join(dir, "backends.json"),
    firewall: join(dir, "rules.json"),
    authDir: join(dir, "auth")
  };
}

afterEach(() => {
  for (const root of workspaces.splice(0)) rmSync(root, { force: true, recursive: true });
});

function instance(name: string, label = `https://${name}.example.test:8080`): LxcInstance {
  return { name, config: { "user.proxy": label }, type: "container", status: "Running", devices: {} };
}

test("fresh and TCP/UDP-only hosts render a valid HTTP readiness router without an empty service map", async () => {
  for (const inventory of [[], [instance("app", "tcp://12340:80,udp://12341:53")]]) {
    const plan = await planProxySync(inventory, local, config, [], [], unexpected);
    const { http } = parse(plan.dynamicYaml);
    expect(Object.keys(http)).toEqual(["routers"]);
    expect(http.routers["terrarium-sync-readiness"]).toEqual({
      entryPoints: ["bootstrapweb"],
      rule: `Host(\`${plan.probeHost}\`) && Path(\`/ping\`)`,
      service: "ping@internal"
    });
  }
});

test("rejects conflicting listeners, incomplete inventory and invalid firewall state before any changes", async () => {
  const a = instance("a");
  await expect(planProxySync([a, instance("b", "http://a.example.test")], local, config, [], [], unexpected))
    .rejects.toThrow("duplicate HTTP route");
  await expect(planProxySync([{ ...a, status: "" }], local, config, [], [], unexpected)).rejects.toThrow("Incomplete");
  await expect(planProxySync([a], local, config, [], [{ proto: "tcp", port: 0 }], unexpected)).rejects.toThrow("firewall");
});

test("100 complete backends need zero device reads, and a drifted device gets one in-place update", async () => {
  const instances = Array.from({ length: 100 }, (_, i) => instance(`app${i}`));
  const first = await planProxySync(instances, local, config, [], [], unexpected);
  for (const entry of first.entries) {
    const owner = instances.find(item => item.name === entry.containerName)!;
    owner.devices![entry.deviceName] = {
      type: "proxy", listen: `tcp:127.0.0.1:${entry.hostPort}`, connect: `tcp:127.0.0.1:${entry.targetPort}`
    };
  }
  const again = await planProxySync(instances, local, config, first.entries, [], unexpected);
  expect(again.entries).toHaveLength(100);
  expect(again.changes).toEqual([]);
  expect(again.dynamicYaml).toBe(first.dynamicYaml);
  const shuffled = await planProxySync([...instances].reverse(), local, config, first.entries, [], unexpected);
  expect(shuffled.probeHost).toBe(first.probeHost);
  Object.values(instances[2].devices!)[0].connect = "tcp:127.0.0.1:80";
  const drift = await planProxySync(instances, local, config, first.entries, [], unexpected);
  expect(drift.changes.map(change => [change.operation, change.entry.containerName])).toEqual([["set", "app2"]]);
});

test("only running labeled guests needing a helper get bounded network queries", async () => {
  const vm = (name: string): LxcInstance => ({
    ...instance(name), type: "virtual-machine",
    expanded_devices: { eth0: { type: "nic", network: "terrarium-ovn", name: "eth0" } }
  });
  const vms = Array.from({ length: 11 }, (_, i) => vm(`vm${i}`));
  let active = 0;
  let peak = 0;
  let count = 0;
  const query: LxdRunner = async args => {
    expect(args.at(-1)).toMatch(/^\/1\.0\/instances\/vm\d+\/state\?project=default$/);
    count++;
    peak = Math.max(peak, ++active);
    await Bun.sleep(1);
    active--;
    return { ...ok, stdout: JSON.stringify({ network: { eth0: {
      addresses: [{ family: "inet", scope: "global", address: "192.0.2.42" }]
    } } }) };
  };
  const plan = await planProxySync([...vms, instance("local"), instance("none", ""),
    { ...vm("stopped"), status: "Stopped" }, { ...vm("ignored"), config: { "user.terrarium.role": "ingress" } }],
    local, config, [], [], query);
  expect(count).toBe(11);
  expect(peak).toBe(4);
  expect(plan.entries).toHaveLength(12);
  expect(plan.ingress?.member).toBe("server");
  await expect(planProxySync([vm("offline")], local, config, [], [], async () => failure)).rejects.toThrow("LXD");
});

test("unavailable route auth leaves published files and old backends alone", async () => {
  const paths = files();
  writeFileSync(paths.dynamicConfig, "working");
  const plan = await planProxySync([instance("app", "https://app.example.test@auth")], local, config, [], [], unexpected);
  await expect(applyProxyPlan(plan, config, paths, unexpected, async () => ["auth unavailable"])).rejects.toThrow("auth unavailable");
  expect(readFileSync(paths.dynamicConfig, "utf8")).toBe("working");
  expect(existsSync(paths.staticConfig)).toBeFalse();
  expect(existsSync(paths.backends)).toBeFalse();
});

test("failed restart rolls back both files and retries even with identical bytes on disk", async () => {
  const paths = files();
  const plan = await planProxySync([], local, config, [], [], unexpected);
  writeFileSync(paths.staticConfig, "working static");
  writeFileSync(paths.dynamicConfig, "working dynamic");
  let restarts = 0;
  const run: LxdRunner = async args => args[0] === "systemctl" && ++restarts === 1 ? failure : ok;
  await expect(applyProxyPlan(plan, config, paths, run, noAuth)).rejects.toThrow("restart failed");
  expect(readFileSync(paths.staticConfig, "utf8")).toBe("working static");
  expect(readFileSync(paths.dynamicConfig, "utf8")).toBe("working dynamic");
  expect(existsSync(paths.restartPending)).toBeTrue();
  expect(existsSync(paths.backends)).toBeFalse();
  writeFileSync(paths.staticConfig, plan.staticYaml);
  const beforeRetry = restarts;
  await applyProxyPlan(plan, config, paths, run, noAuth);
  expect(restarts).toBe(beforeRetry + 1);
  expect(existsSync(paths.restartPending)).toBeFalse();
  await applyProxyPlan(plan, config, paths, run, noAuth);
  expect(restarts).toBe(beforeRetry + 1);
});

test("only the published generation permits cleanup, and a failed UFW deletion remains retryable", async () => {
  const paths = files();
  const obsolete = { ...instance("old", ""), devices: {
    "terrarium-proxy-tcp-1234-old": { type: "proxy", listen: "tcp:127.0.0.1:18081", connect: "tcp:127.0.0.1:1234" }
  } };
  const ports = [{ proto: "tcp" as const, port: 9999 }];
  writeFileSync(paths.firewall, JSON.stringify(ports));
  const plan = await planProxySync([instance("app"), obsolete], local, config, [], ports, unexpected);
  expect(plan.entries[0].hostPort).not.toBe(18081);
  const events: string[] = [];
  let ready = false;
  let allowDelete = false;
  const run: LxdRunner = async args => {
    if (args[0] === "curl") {
      const router = parse(readFileSync(paths.dynamicConfig, "utf8")).http.routers["terrarium-sync-readiness"];
      expect(router.rule).toContain(plan.probeHost);
      expect(args).toContain(`Host: ${plan.probeHost}`);
      events.push("probe");
      return ready ? ok : failure;
    }
    if (args[0] === "ufw") {
      events.push("firewall");
      return allowDelete ? ok : failure;
    }
    if (args.includes("remove")) events.push("cleanup");
    return ok;
  };
  await expect(applyProxyPlan(plan, config, paths, run, noAuth)).rejects.toThrow("readiness");
  expect(events).toEqual(["probe"]);
  ready = true;
  await expect(applyProxyPlan(plan, config, paths, run, noAuth)).rejects.toThrow("remove UFW rule tcp:9999");
  expect(JSON.parse(readFileSync(paths.firewall, "utf8"))).toEqual(ports);
  expect(events).not.toContain("cleanup");
  allowDelete = true;
  await applyProxyPlan(plan, config, paths, run, noAuth);
  expect(events.slice(-3)).toEqual(["probe", "firewall", "cleanup"]);
  expect(JSON.parse(readFileSync(paths.firewall, "utf8"))).toEqual([]);
  expect(JSON.parse(readFileSync(paths.backends, "utf8"))).toEqual(plan.entries);
});

test("changing the auth inventory does not reassign ports while earlier routes are live", async () => {
  const protectedApp = (name: string) => instance(name, `https://${name}.example.test@auth`);
  const initial = await planProxySync([protectedApp("b"), protectedApp("z")], local, config, [], [], unexpected);
  const previous = new Map(initial.authProfiles.map(profile => [profile.containerName, profile.port]));
  const changed = await planProxySync([protectedApp("a"), protectedApp("b")], local, config, [], [], unexpected, previous);
  expect(changed.authProfiles[1].port).toBe(initial.authProfiles[0].port);
  expect([...previous.values()]).not.toContain(changed.authProfiles[0].port);
  expect(changed.retiredAuth).toEqual([initial.authProfiles[1].containerName]);
});

test("one partial device map gets one read for multiple backends, and missing data blocks publication", async () => {
  const app = instance("app", "tcp://8080:80,tcp://8081:81");
  const initial = await planProxySync([app], local, config, [], [], unexpected);
  const devices = Object.fromEntries(initial.entries.map(entry => [entry.deviceName, {
    type: "proxy", listen: `tcp:127.0.0.1:${entry.hostPort}`, connect: `tcp:127.0.0.1:${entry.targetPort}`
  }]));
  const partial = () => ({ ...app, devices: { [initial.entries[0].deviceName]: { type: "proxy" } } });
  let reads = 0;
  const complete = await planProxySync([partial()], local, config, initial.entries, [], async args => {
    expect(args.at(-1)).toBe("/1.0/instances/app?project=default");
    reads++;
    return { ...ok, stdout: JSON.stringify({ ...app, devices }) };
  });
  expect(complete.changes).toEqual([]);
  expect(reads).toBe(1);
  await expect(planProxySync([partial()], local, config, initial.entries, [], async () =>
    ({ ...ok, stdout: JSON.stringify(partial()) }))).rejects.toThrow("incomplete LXD device inventory");
});

test("blocks overlaps with management and local provider listeners before firewall publication", async () => {
  for (const port of [22, 8443, 9090, 3001, 3002, 8082, 8083]) {
    const guest = instance("app", `tcp://${port}:80`);
    await expect(planProxySync([guest], local, { ...config, terrarium_idp_mode: "local" }, [], [], unexpected)).rejects.toThrow();
  }
});
