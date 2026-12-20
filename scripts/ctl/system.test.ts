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
    const path = args.find((arg) => arg.startsWith("@"))!.slice(1);
    expect(existsSync(path)).toBeFalse();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
