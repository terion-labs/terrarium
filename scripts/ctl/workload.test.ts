import { describe, expect, test } from "bun:test";
import { parse, stringify } from "yaml";
import type { LxdRunner } from "../lib/lxd-instance";
import { buildLaunchPlan, executeLaunch, type LaunchOptions } from "./launch";
import { parseWorkloadFile, previewOptions, removePreview } from "./preview";
import { EGRESS, EXPIRY, LEASE, OWNER, PREVIEW, expireWorkloads, forkWorkload, renewWorkload, workloadLabels } from "./workload";

const now = Date.parse("2030-01-01T12:00:00Z");
const revision = "abcd".repeat(10);
const spec = { version: 1, image: "ubuntu:24.04", repository: "https://github.com/owner/repo.git", revision, compose: "compose.yml",
  profile: "terrarium", cpu: "1", memory: "2GiB", disk: "12GiB", ttl: "2h", route: "https://app.example.test:8080@auth:dev", health: "/health", backup: "inherit" };
const preview = { revision, id: "test-deployment", owner: "ci", yes: true };

function lab() {
  const config: Record<string, string> = {
    [OWNER]: "ci", [LEASE]: preview.id, [PREVIEW]: preview.id, [EXPIRY]: new Date(now).toISOString(),
    "volatile.uuid": "lxd-id", "user.terrarium.revision": revision
  };
  const devices: Record<string, Record<string, string>> = { root: { type: "disk", path: "/" }, eth0: { type: "nic" } };
  const instance = { name: "app", type: "container", status: "Running", location: "seed", ephemeral: false, config, expanded_devices: devices };
  const log: string[] = [];
  const state = { fail: "", snapshots: [] as string[], renewed: false, replaced: false, blockNetwork: false,
    expireOnInit: false, expireAfterProbe: false };
  const run: LxdRunner = async args => {
    const cmd = args.join(" ");
    log.push(cmd);
    if (state.fail && cmd.includes(state.fail)) return { stdout: "", stderr: "secret-from-process", exitCode: 1 };
    let data: unknown;
    if (args.includes("query")) {
      const path = args[2];
      if (path === "/1.0") data = { environment: { server_name: "seed", server_clustered: true } };
      else if (path.includes("snapshots")) data = state.snapshots;
      else if (path.includes("recursion")) data = [instance];
      else {
        if (state.renewed) config[EXPIRY] = new Date(now + 3600_000).toISOString();
        data = instance;
      }
    } else if (args.includes("init") && args.some(arg => arg.startsWith(LEASE + "="))) {
      instance.status = "Stopped";
      for (let i = 1; i < args.length; i++) {
        if (args[i - 1] !== "--config") continue;
        const [key, ...value] = args[i].split("=");
        config[key] = value.join("=");
      }
      if (state.expireOnInit) config[EXPIRY] = new Date(0).toISOString();
    } else if (args.includes("start")) instance.status = "Running";
    else if (args.includes("curl") && state.expireAfterProbe) config[EXPIRY] = new Date(0).toISOString();
    else if (cmd.includes(" device add ") && !state.blockNetwork) devices.eth0 = { type: "none" };
    else if (cmd.includes(" stop ")) {
      instance.status = "Stopped";
      if (state.replaced) instance.config = { ...instance.config, "volatile.uuid": "replacement" };
    }
    return { exitCode: 0, stdout: args.includes("curl") ? args[0] === "curl" ? "302" : "200" : data ? JSON.stringify(data) : "", stderr: "" };
  };
  return { config, devices, instance, state, log, run };
}

describe("bounded workloads", () => {
  test("launch limits and expiry are applied at creation, including reboot behavior", () => {
    const labels = workloadLabels({ owner: "ci", ttl: "2h", purpose: "test", egress: "none" }, now, "lease");
    expect(labels).toContain(EXPIRY + "=2030-01-01T14:00:00.000Z");
    expect(labels).toContain(EGRESS + "=none");
    expect(labels).toContain("boot.autostart=false");
    expect(() => workloadLabels({ ttl: "1h" })).toThrow("--owner");
    expect(() => workloadLabels({ owner: "ci", ttl: "0h" })).toThrow("--ttl");
    expect(() => workloadLabels({ egress: "maybe" })).toThrow("--egress");
  });

  test("expiry on restart handles only this member and retains storage", async () => {
    const { log, run, instance } = lab();
    instance.location = "other";
    await expireWorkloads(run, now);
    instance.location = "seed";
    await expireWorkloads(run, now);
    await expireWorkloads(run, now);
    expect(log.filter(cmd => cmd.includes(" stop "))).toHaveLength(1);
    expect(log.join("\n")).not.toContain("delete");
  });

  test("a lease that elapsed while fetching the image never starts", async () => {
    const { log, run, state } = lab();
    state.expireOnInit = true;
    const options = { owner: "ci", ttl: "1m" };
    await expect(executeLaunch(buildLaunchPlan("ubuntu:24.04", "app", options), options, run)).rejects.toThrow("unexpired");
    expect(log.some(cmd => cmd.includes(" init "))).toBeTrue();
    expect(log.some(cmd => cmd.includes(" start "))).toBeFalse();
  });

  test("an ephemeral LXD instance is never stopped by lease expiry or preview cleanup", async () => {
    const { log, run, instance } = lab();
    instance.ephemeral = true;
    await expect(expireWorkloads(run, now)).rejects.toThrow("ephemeral");
    await expect(removePreview("app", preview, run)).rejects.toThrow("ephemeral");
    expect(log.every(cmd => cmd.includes(" query "))).toBeTrue();
  });

  test("a concurrent renewal cancels expiry and an incorrect owner cannot renew", async () => {
    const { log, run, state } = lab();
    state.renewed = true;
    await expireWorkloads(run, now);
    await expect(renewWorkload("app", { owner: "other", ttl: "4h" }, run, now)).rejects.toThrow("exact --owner");
    await expect(renewWorkload("app", { owner: "ci", ttl: "30m" }, run, now)).rejects.toThrow("extend");
    expect(log.every(line => line.includes(" query "))).toBeTrue();
    await renewWorkload("app", { owner: "ci", ttl: "4h" }, run, now);
    expect(log.at(-1)).toEndWith(EXPIRY + "=2030-01-01T16:00:00.000Z");
  });

  test("a private fork records an exact source, strips inherited preview metadata and never starts automatically", async () => {
    const { log, run, instance } = lab();
    instance.status = "Stopped";
    const sanitized: string[] = [];
    const sanitize = async (name: string) => { sanitized.push(name); };
    await expect(forkWorkload("app/snap-1", "fork", { owner: "other", ttl: "1h" }, run, sanitize)).rejects.toThrow("parent owner");
    await forkWorkload("app/snap-1", "fork", { owner: "ci", ttl: "1h" }, run, sanitize);
    expect(sanitized).toEqual(["fork"]);
    expect(log.filter(line => line.includes(" copy "))).toHaveLength(1);
    expect(log.find(line => line.includes("copy app/snap-1 fork"))).toContain("user.terrarium.parent=app/snap-1");
    expect(log.join("\n")).toContain("config unset fork " + PREVIEW);
    expect(log.join("\n")).toContain("device add fork eth0 none");
    expect(log.join("\n")).not.toContain(" start ");
  });

  test("an offline guest only starts after its inherited NIC is masked and rechecked", async () => {
    const options = { egress: "none" };
    const plan = buildLaunchPlan("ubuntu:24.04", "app", options);
    for (const fail of [true, false]) {
      const { log, run, state, instance } = lab();
      state.blockNetwork = fail;
      instance.status = "Stopped";
      if (fail) await expect(executeLaunch(plan, options, run)).rejects.toThrow("network isolation");
      else await executeLaunch(plan, options, run);
      expect(log.some(cmd => cmd.includes("config device add app eth0 none"))).toBeTrue();
      expect(log.some(cmd => cmd.includes(" start "))).toBe(!fail);
    }
    expect(() => buildLaunchPlan("ubuntu:24.04", "app", { egress: "none", proxies: [spec.route] })).toThrow("offline");
  });
});

describe("staged launches", () => {
  test.each(["cloud-init.user-data", " start "])("a failure at %s is resumable only for the original plan", async failure => {
    const { log, state, run, config, instance } = lab();
    const options: LaunchOptions = { owner: "ci", vars: ["TOKEN=sensitive"] };
    const plan = buildLaunchPlan("ubuntu:24.04", "app", options);
    state.fail = failure;
    await expect(executeLaunch(plan, options, run)).rejects.toThrow("--resume " + plan.operation);
    expect(log.join("\n")).not.toContain("sensitive");
    expect(log.join("\n")).not.toContain("delete");
    instance.status = "Stopped";
    state.fail = "";
    const resume = { ...options, resume: plan.operation };
    const next = buildLaunchPlan("ubuntu:24.04", "app", resume);
    await expect(executeLaunch(next, resume, run)).rejects.toThrow("same incomplete launch");
    config["user.terrarium.launch_id"] = plan.operation!;
    config["user.terrarium.launch_plan"] = plan.fingerprint!;
    const changed = buildLaunchPlan("ubuntu:24.04", "app", { ...resume, cpu: "2" });
    await expect(executeLaunch(changed, resume, run)).rejects.toThrow("unchanged");
    await executeLaunch(next, resume, run);
    expect(log.filter(cmd => cmd.includes(" init "))).toHaveLength(1);
    expect(log.at(-1)).toEndWith("unset app user.terrarium.launch_id");
  });

  test("cloud-init failure leaves the created instance intact and the preview private", async () => {
    const { state, run, log } = lab();
    const options = previewOptions(parseWorkloadFile(stringify(spec)), { owner: "ci" });
    const plan = buildLaunchPlan(spec.image, "app", options);
    state.fail = "cloud-init status";
    await expect(executeLaunch(plan, options, run)).rejects.toThrow("cloud-init failed");
    expect(log.join("\n")).not.toMatch(/delete|user\.proxy=/);
  });
});

describe("pinned previews", () => {
  test("an expired preview cannot publish after a successful backend probe", async () => {
    const { run, log, state } = lab();
    state.expireAfterProbe = true;
    const options = previewOptions(parseWorkloadFile(stringify(spec)), { owner: "ci" });
    await expect(executeLaunch(buildLaunchPlan(spec.image, "app", options), options, run)).rejects.toThrow("expired");
    expect(log.join("\n")).not.toContain("user.proxy=");
  });

  test("the reviewed revision is verified and the public route waits for backend health", async () => {
    const { run, log } = lab();
    const options = previewOptions(parseWorkloadFile(stringify(spec)), { owner: "ci" });
    const plan = buildLaunchPlan(spec.image, "app", options);
    const script = parse(plan.cloudInit!).runcmd[0][2];
    expect(script).toContain("rev-parse HEAD");
    expect(script).toContain(revision);
    expect(script).not.toContain("|| true");
    await executeLaunch(plan, options, run);
    const health = log.findIndex(line => line.endsWith("http://127.0.0.1:8080/health"));
    const published = log.findIndex(line => line.includes("user.proxy="));
    expect(health).toBeGreaterThan(0);
    expect(published).toBeGreaterThan(health);
    expect(log.at(-1)).toEndWith("https://app.example.test/health");
  });

  test("rejects mutable refs, host file paths, embedded credentials, implicit budgets and unknown fields", () => {
    for (const invalid of [{ revision: "main" }, { compose: "../compose.yml" }, { compose: "/root/docker.yml" },
      { repository: "https://user:token@host.test/project" }, { cpu: "0" }, { secrets: "plaintext" }, { version: 2 }, { route: "tcp://443:80" }]) {
      expect(() => parseWorkloadFile(stringify({ ...spec, ...invalid }))).toThrow();
    }
  });

  test.each(["id", "owner", "revision", "approval", "snapshot", "mount", "system", "missing UUID", "changed UUID"])("cleanup refuses unsafe %s", async risk => {
    const { run, state, devices, config, log } = lab();
    const options = { ...preview };
    if (risk === "approval") options.yes = false;
    if (risk === "owner") options.owner = "other";
    if (risk === "id") options.id = "another";
    if (risk === "revision") options.revision = "different";
    if (risk === "snapshot") state.snapshots = ["saved"];
    if (risk === "mount") devices.share = { type: "disk", source: "/srv/shared", path: "/data" };
    if (risk === "system") config["user.terrarium.system"] = "idp";
    if (risk === "missing UUID") delete config["volatile.uuid"];
    if (risk === "changed UUID") state.replaced = true;
    await expect(removePreview("app", options, run)).rejects.toThrow();
    expect(log.join("\n")).not.toContain("delete");
    if (risk !== "changed UUID") expect(log.join("\n")).not.toContain(" stop ");
  });

  test("only the matching preview is stopped and deleted without force", async () => {
    const { run, log } = lab();
    await removePreview("app", preview, run);
    expect(log.some(line => line.includes("stop app"))).toBeTrue();
    expect(log.at(-1)).toEndWith("delete app");
  });
});
