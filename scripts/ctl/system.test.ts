import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configRevision } from "../lib/config-store";

test("reconfigure validates the planned revision before invoking the selected runtime and cleans failed runs", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "reconfigure-test-")));
  try {
    const root = join(dir, "custom-release");
    const config = join(dir, "saved.yaml");
    const log = join(root, "ansible/command");
    for (const path of ["ansible", "ansible-venv/bin", "dist"]) mkdirSync(join(root, path), { recursive: true });
    writeFileSync(join(root, "ansible/site.yml"), "---");
    writeFileSync(join(root, "dist/terrariumctl"), "fixture");
    writeFileSync(join(root, "ansible-venv/bin/ansible-playbook"), '#!/bin/sh\nprintf "%s\\n" "$@" >command\nexit 7\n', {
      mode: 0o700
    });
    const run = (revision: string) =>
      Bun.spawnSync(
        [
          process.execPath,
          "-e",
          'import {reconfigureCmd} from "./scripts/ctl/system.ts"; await reconfigureCmd({expectedRevision:process.env.REVISION,backupsOnly:true})'
        ],
        {
          cwd: join(import.meta.dir, "../.."),
          env: {
            PATH: process.env.PATH,
            TMPDIR: dir,
            TERRARIUM_CONFIG_PATH: config,
            TERRARIUM_CONFIG_BACKEND: "file",
            TERRARIUM_REPO_DIR: root,
            REVISION: revision
          }
        }
      );
    const saved = "terrarium_secret: private-test-marker\n";
    writeFileSync(config, saved);
    const stale = run(configRevision("older: true"));
    expect(stale.stderr.toString()).toContain("Configuration changed after planning");
    expect(existsSync(log)).toBeFalse();
    const failed = run(configRevision(saved));
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr.toString()).not.toContain("private-test-marker");
    const args = readFileSync(log, "utf8").split("\n");
    expect(args).toContain("terrarium_expected_revision=" + configRevision(saved));
    expect(args).toContain("terrarium_backups");
    expect(args).toContain('{"terrarium_config_read_only":false}');
    const path = args.find((arg) => arg.startsWith("@"))!.slice(1);
    expect(existsSync(path)).toBeFalse();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("joining members consume the exact dqlite document and reject missing or changed revisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "reconfigure-join-"));
  try {
    const root = join(import.meta.dir, "../..");
    const path = join(dir, "config.yaml");
    const curl = join(dir, "curl");
    const store = join(dir, "response");
    const args = join(dir, "args");
    const initial = "terrarium_joiner: true\n";
    const shared = "terrarium_cluster_enabled: true\nterrarium_cluster_pending_peer_invites:\n  - expires_at: 2027-01-02T01:02:03.123456789Z\n";
    const rendered = shared.replace("T01:02:03.123456789Z", " 01:02:03.123456+00:00");
    const publish = (document?: string) => writeFileSync(store, JSON.stringify({ metadata: { config: document
      ? { "user.terrarium.config_b64": Buffer.from(document).toString("base64") }
      : {} } }));
    const env = { PATH: process.env.PATH, TERRARIUM_CONFIG_PATH: path, TERRARIUM_REPO_DIR: dir, TERRARIUM_CURL_BIN: curl };
    const reconcile = () => Bun.spawnSync([process.execPath, "-e",
      'import {reconfigureCmd} from "./scripts/ctl/system.ts"; await reconfigureCmd({readOnlyClusterConfig:true})'
    ], { cwd: root, env });
    const exportConfig = () => Bun.spawnSync([process.execPath, "scripts/terrariumctl.ts", "config", "export"], {
      cwd: root, env: { ...env, TERRARIUM_EXPECTED_REVISION: configRevision(shared) }
    });
    for (const sub of ["ansible", "ansible-venv/bin", "dist"]) mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, "ansible/site.yml"), "---");
    writeFileSync(join(dir, "dist/terrariumctl"), "fixture");
    writeFileSync(curl, `#!/bin/sh
case "$*" in *PUT*) exit 9;; esac
printf 'HTTP/1.1 200 OK\\r\\nETag: "v1"\\r\\n\\r\\n'
cat "$TERRARIUM_REPO_DIR/response"
`, { mode: 0o700 });
    writeFileSync(join(dir, "ansible-venv/bin/ansible-playbook"), `#!/bin/sh
printf '%s\\n' "$@" >../args
for arg do
  case "$arg" in @*) cat "\${arg#@}" >../consumed ;; esac
done
`, { mode: 0o700 });
    writeFileSync(path, initial);
    publish();
    expect(reconcile().exitCode).not.toBe(0);
    expect(existsSync(args)).toBeFalse();
    publish(shared);
    expect(reconcile().exitCode).toBe(0);
    expect(readFileSync(join(dir, "consumed"), "utf8")).toBe(shared);
    const flags = readFileSync(args, "utf8").split("\n");
    expect(flags).toContain('{"terrarium_config_read_only":true}');
    expect(flags).toContain("terrarium_expected_revision=" + configRevision(shared));

    writeFileSync(path, rendered);
    publish();
    expect(exportConfig().exitCode).not.toBe(0);
    publish(shared + "# concurrent edit\n");
    expect(exportConfig().stderr.toString()).toContain("changed concurrently");
    expect(readFileSync(path, "utf8")).toBe(rendered);
    publish(shared);
    expect(exportConfig().exitCode).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(shared);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
