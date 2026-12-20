import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertApproval, installPlanId } from "../lib/approval";
import { planProxySync } from "../terrarium-traefik-sync";
import { proxyReview } from "./plan";

test("installation approval is scoped to both the exact device and joining mode", () => {
  const file = { action: "create-file" as const, source: "/data/terrarium.img", bytes: 2 ** 36 };
  const approved = installPlanId(file, false);
  expect(() => assertApproval(approved, installPlanId(file, true))).toThrow("changed");
  expect(() => assertApproval(approved, installPlanId({ ...file, source: "/other" }, false))).toThrow("changed");
  expect(() => assertApproval([approved], approved)).toThrow("invalid");
  assertApproval(approved, installPlanId(file, false));
});

test("proxy review reports the firewall delta and binds the generation without exposing config", async () => {
  const config = { terrarium_oidc_client_secret: "test-secret" };
  const plan = await planProxySync([], { clustered: false, member: "" }, config, [], [{ proto: "tcp", port: 5888 }]);
  const reviewed = proxyReview(plan, config);
  expect(reviewed.changes.close).toContainEqual({ proto: "tcp", port: 5888 });
  expect(JSON.stringify(reviewed)).not.toContain("test-secret");
  expect(proxyReview({ ...plan, dynamicYaml: "different" }, config).id).not.toBe(reviewed.id);
});

test("the CLI reads inventory without mutations and refuses a stale review before reconciliation", () => {
  const root = mkdtempSync(join(tmpdir(), "terrarium-plan-"));
  try {
    const config = join(root, "config.yaml");
    const log = join(root, "calls");
    writeFileSync(config, "terrarium_root_domain: one.example\nterrarium_oidc_client_secret: test-secret\n");
    for (const command of ["zpool", "zfs", "lxc"]) {
      writeFileSync(join(root, command), `#!/bin/sh
echo "$*" >>"$PLAN_CALLS"
case "$*" in
  'list -Hp -o name,guid,health') echo 'terrarium 2147483648123456789 ONLINE';;
  'status -LP terrarium') echo '/var/lib/terrarium/storage/terrarium.img ONLINE';;
  'query /1.0') echo '{"environment":{"server_clustered":false}}';;
  'query /1.0/storage-pools/terrarium') echo '{"name":"terrarium","driver":"zfs","config":{"zfs.pool_name":"terrarium","source":"terrarium"}}';;
  'list -Hp -o available terrarium') echo "$PLAN_FREE";;
  *) echo unexpected >>"$PLAN_CALLS"; exit 45;;
esac
`, { mode: 0o700 });
    }
    const run = (free: string, ...args: string[]) => {
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../terrariumctl.ts"), ...args], {
        env: { ...process.env, PATH: root + ":" + process.env.PATH, TERRARIUM_CONFIG_PATH: config,
          TERRARIUM_CONFIG_BACKEND: "file", TERRARIUM_LXC_BIN: join(root, "lxc"), PLAN_CALLS: log, PLAN_FREE: free }
      });
      return { status: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
    };
    const first = run("43210", "plan", "reconfigure", "--json");
    expect(first.err).toBe("");
    expect(first.status).toBe(0);
    expect(first.out).not.toContain("test-secret");
    const plan = JSON.parse(first.out);
    expect(plan.changes.storage.guid).toBe("2147483648123456789");
    expect(plan.availableBytes).toBe("43210");
    expect(run("12345", "plan", "reconfigure").out).toContain("--expect-plan " + plan.id);
    expect(run("12345", "reconfigure", "--skip-hardening", "--expect-plan", plan.id).err).toContain("plan has changed");
    writeFileSync(config, "terrarium_root_domain: two.example\n");
    const stale = run("12345", "reconfigure", "--expect-plan", plan.id);
    expect(stale.status).toBe(1);
    expect(stale.err).toContain("plan has changed");
    for (const ref of ["main", "1.0.0-rc.1", "v2.0.0.."]) {
      expect(run("12345", "plan", "update", "--ref", ref).status).toBe(1);
    }
    expect(run("12345", "plan", "update", "--ref", "0.0.40").out).toContain("0.0.40");
    expect(readFileSync(log, "utf8")).not.toContain("unexpected");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
