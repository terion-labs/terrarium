import { describe, expect, test } from "bun:test";
import { statusCmd } from "./status";

type CommandResult = { exitCode: number; stdout: string; stderr: string };

function stripAnsi(text: string): string {
  return text.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
}

function active(stdout = "active\n"): CommandResult {
  return { exitCode: 0, stdout, stderr: "" };
}

describe("terrariumctl status local IDP runtime", () => {
  test("distinguishes a failed backup from a service that never ran", async () => {
    const lines: string[] = [];
    await statusCmd({ config: { terrarium_idp_mode: "oidc" }, activeConfigStore: () => "test", log: (message) => lines.push(stripAnsi(message)), runAllowFailure: async (cmd) => active(cmd.includes("show") ? "Id=terrarium-s3-backup.service\nResult=exit-code\nExecMainStartTimestamp=Fri 2026-10-02 07:00:00 UTC\n\nId=terrarium-syncoid.service\nResult=success\nExecMainStartTimestamp=\n" : "") });
    expect(lines.join("\n")).toContain("terrarium-s3-backup.service: exit-code; terrarium-syncoid.service: not run");
  });
  test("prints local ZITADEL labels, bootstrap command, and service status", async () => {
    const commands: string[][] = [];
    const lines: string[] = [];

    await statusCmd({
      config: {
        terrarium_idp_mode: "local",
        terrarium_auth_domain: "auth.example.test",
        terrarium_zitadel_instance_name: "custom-zitadel"
      },
      activeConfigStore: () => "test-store",
      runAllowFailure: async (cmd) => {
        commands.push(cmd);
        return active();
      },
      log: (message) => lines.push(stripAnsi(message))
    });

    const output = lines.join("\n");
    expect(output).toContain("ZITADEL: https://auth.example.test");
    expect(output).toContain("ZITADEL instance: custom-zitadel");
    expect(output).toContain(
      "ZITADEL bootstrap password: lxc exec custom-zitadel -- cat /etc/terrarium/secrets/zitadel_admin_password"
    );
    expect(output).toContain("terrarium-zitadel.service in LXD: active");
    expect(commands).toContainEqual([
      "lxc",
      "exec",
      "custom-zitadel",
      "--",
      "systemctl",
      "is-active",
      "terrarium-zitadel.service"
    ]);
  });

  test("prints local Logto labels, bootstrap command, and service status without a ZITADEL bootstrap command", async () => {
    const commands: string[][] = [];
    const lines: string[] = [];

    await statusCmd({
      config: {
        terrarium_idp_mode: "local",
        terrarium_idp_provider: "logto",
        terrarium_auth_domain: "auth.example.test"
      },
      activeConfigStore: () => "test-store",
      runAllowFailure: async (cmd) => {
        commands.push(cmd);
        return active();
      },
      log: (message) => lines.push(stripAnsi(message))
    });

    const output = lines.join("\n");
    expect(output).toContain("Logto: https://auth.example.test");
    expect(output).toContain("Logto instance: terrarium-idp");
    expect(output).toContain(
      "Logto bootstrap password: lxc exec terrarium-idp -- cat /etc/terrarium/secrets/logto_admin_password"
    );
    expect(output).toContain("terrarium-logto.service in LXD: active");
    expect(output).not.toContain("ZITADEL bootstrap password");
    expect(output).not.toContain("terrarium-zitadel.service in LXD");
    expect(commands).toContainEqual([
      "lxc",
      "exec",
      "terrarium-idp",
      "--",
      "systemctl",
      "is-active",
      "terrarium-logto.service"
    ]);
  });

  test("does not check a local IDP service for external generic IDP mode", async () => {
    const commands: string[][] = [];
    const lines: string[] = [];

    await statusCmd({
      config: {
        terrarium_idp_mode: "oidc",
        terrarium_auth_domain: "auth.example.test"
      },
      activeConfigStore: () => "test-store",
      runAllowFailure: async (cmd) => {
        commands.push(cmd);
        return active();
      },
      log: (message) => lines.push(stripAnsi(message))
    });

    const output = lines.join("\n");
    expect(commands.some((cmd) => cmd[0] === "lxc")).toBe(false);
    expect(output).not.toContain("ZITADEL:");
    expect(output).not.toContain("Logto:");
    expect(output).not.toContain("bootstrap password");
    expect(output).not.toContain("service in LXD");
  });
});

test("status JSON batches related units and allows partial results without exposing secrets", async () => {
  const calls: string[][] = [];
  const output: string[] = [];
  let live = 0, peak = 0;
  await statusCmd({
    json: true,
    config: { terrarium_idp_mode: "oidc", terrarium_s3_secret_key: "never-log", terrarium_enable_s3: true },
    log: line => output.push(line),
    runAllowFailure: async (cmd, options) => {
      calls.push(cmd);
      expect(options?.timeoutMs).toBeGreaterThan(0);
      peak = Math.max(peak, ++live);
      await Bun.sleep(1);
      live--;
      if (cmd[0] === "systemctl") return active("Id=traefik.service\nActiveState=active\n");
      if (cmd.includes("/1.0")) return active(JSON.stringify({ environment: { server_clustered: true, server_name: "one" } }));
      return active(JSON.stringify(["one", "two"].map(location => ({ name: location, location, type: "container", config: { "user.password": "never-log" } }))));
    }
  });
  expect(calls.filter(c => c[0] === "systemctl")).toHaveLength(1);
  expect(peak).toBe(3);
  expect(output).toHaveLength(1);
  expect(output[0]).not.toContain("never-log");
  const report = JSON.parse(output[0]);
  expect(report.version).toBe(1);
  expect(report.services["cockpit.socket"]).toBe("unknown");
  expect(report.workloads).toHaveLength(1);
  expect(report.workloads[0].backups[0].status).toBe("missing");
});

test("doctor surfaces low space, untrusted TLS and service timeouts", async () => {
  const { collectHealth, diagnose } = await import("./health");
  const config = { terrarium_root_domain: "example.test", terrarium_idp_mode: "oidc" };
  const run = async (cmd: string[]) => cmd[0] === "zpool" ? active("100\t3\tONLINE") : { exitCode: 124, stdout: "", stderr: "" };
  const report = await collectHealth(config, run, "test");
  const checks = await diagnose(config, report, "", run);
  expect(checks.filter(c => c.status === "failed")).toHaveLength(4);
  expect(checks.some(c => c.status === "unknown" && c.name === "traefik.service")).toBe(true);
  expect(checks.every(c => c.next)).toBe(true);
});

test("inspect reports resource use and only the public route, with remediation when sync failed", async () => {
  const { collectHealth, inspectWorkload, formatInspection } = await import("./health");
  const health = await collectHealth({ terrarium_idp_mode: "oidc" }, async args => {
    if (args[0] === "systemctl") return active("Id=traefik.service\nActiveState=active\n\nId=terrarium-traefik-sync.service\nResult=exit-code");
    if (args.includes("/1.0")) return active('{"environment":{"server_clustered":false}}');
    return active(JSON.stringify([{ name: "app", status: "Running", type: "container", config: {
      "user.proxy": "https://app.example.test:8080", "user.terrarium.owner": "dev",
      "user.password": "sensitive", "limits.memory": "2GiB"
    } }]));
  }, "test");
  const guest = health.workloads![0]!;
  const details = await inspectWorkload(guest, health, async args => {
    expect(args).toContain("/1.0/instances/app/state?project=default");
    return active('{"memory":{"usage":1048576},"cpu":{"usage":0},"disk":{"root":{"usage":32768}},"network":{"value":"sensitive"}}');
  });
  expect(details.next).toContain("trm proxy sync");
  expect(formatInspection(details)).toContain("1.0 MiB");
  expect(formatInspection(details)).toContain("app.example.test");
  expect(JSON.stringify(details)).not.toContain("sensitive");
  expect((await inspectWorkload(guest, health, async () => { throw new Error("stopped"); })).next).toContain("lxc info app");
});
