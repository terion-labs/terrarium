import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TERRARIUM_ANSIBLE_PLAYBOOK } from "./ansible-runtime";
import { CONFIG_PATH, PREFIX } from "./context";
import { runInteractive } from "../lib/common";
import { readConfigSnapshot, writePrivateConfig } from "../lib/config-store";

export type ReconfigureOptions = {
  applyHardening?: boolean;
  backupsOnly?: boolean;
};

const BLOCKING_STDIO_EXEC = `
import fcntl
import os
import sys

for fd in (0, 1, 2):
    try:
        flags = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, flags & ~os.O_NONBLOCK)
    except OSError:
        pass

os.execvp(sys.argv[1], sys.argv[1:])
`;

/**
 * Re-runs the installed Ansible reconciliation against the persisted host config.
 *
 * This is the command Terrarium uses for day-2 convergence after config changes.
 */
export async function reconfigureCmd(options: ReconfigureOptions = {}): Promise<void> {
  if (!existsSync("/opt/terrarium/ansible/site.yml")) {
    throw new Error("/opt/terrarium/ansible/site.yml not found");
  }
  if (!existsSync("/opt/terrarium/dist/terrariumctl")) {
    throw new Error("compiled Terrarium binaries are missing from /opt/terrarium/dist; rerun install.sh");
  }

  const tempDir = mkdtempSync(join(tmpdir(), "terrarium-reconfigure-"));
  const tempConfigPath = join(tempDir, "config.yaml");
  try {
    const saved = readConfigSnapshot(CONFIG_PATH);
    writePrivateConfig(tempConfigPath, saved.document);
    const args = [TERRARIUM_ANSIBLE_PLAYBOOK, "-i", "inventory.ini", "site.yml", "-e", `@${tempConfigPath}`,
      "-e", "terrarium_expected_revision=" + saved.revision];
    if (options.backupsOnly) args.push("--tags", "terrarium_backups");
    if (options.applyHardening === false) {
      args.push("-e", "terrarium_apply_hardening=false");
    }

    console.log(`${PREFIX}: running Ansible reconciliation`);
    await runInteractive(["python3", "-c", BLOCKING_STDIO_EXEC, ...args], PREFIX, { cwd: "/opt/terrarium/ansible" });
    console.log(`${PREFIX}: reconfigure finished`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });

  }
}
