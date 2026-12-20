import { assertPoolIdentity, verifyStorage, type PoolIdentity } from "../lib/local-pool";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TERRARIUM_ANSIBLE_PLAYBOOK } from "./ansible-runtime";
import { CONFIG_PATH, PREFIX } from "./context";
import { runPlaybook } from "./ansible";
import { configRevision, decodeConfig, readConfigSnapshot, writePrivateConfig } from "../lib/config-store";

export type ReconfigureOptions = {
  applyHardening?: boolean;
  backupsOnly?: boolean;
  readOnlyClusterConfig?: boolean;
  expectedRevision?: string;
  expectedStorage?: PoolIdentity;
};

/**
 * Re-runs the installed Ansible reconciliation against the persisted host config.
 *
 * This is the command Terrarium uses for day-2 convergence after config changes.
 */
export async function reconfigureCmd(options: ReconfigureOptions = {}): Promise<void> {
  const root = resolve(process.env.TERRARIUM_REPO_DIR ?? "/opt/terrarium");
  const ansible = join(root, "ansible");
  const playbook = process.env.TERRARIUM_ANSIBLE_VENV ? TERRARIUM_ANSIBLE_PLAYBOOK : join(root, "ansible-venv/bin/ansible-playbook");
  if (!existsSync(join(ansible, "site.yml"))) throw new Error(join(ansible, "site.yml") + " not found");
  if (!existsSync(join(root, "dist/terrariumctl")))
    throw new Error("Compiled Terrarium binary missing from " + root + "/dist. Rerun install.sh");
  const saved = readConfigSnapshot(CONFIG_PATH, { requireClusterStore: options.readOnlyClusterConfig });
  if (
    options.expectedRevision !== undefined &&
    options.expectedRevision !== saved.revision &&
    options.expectedRevision !== configRevision(saved.document)
  ) {
    throw new Error("Configuration changed after planning. Review a new plan before reconfiguring.");
  }
  decodeConfig(saved.document);
  if (options.expectedStorage) {
    assertPoolIdentity(await verifyStorage(options.expectedStorage.pool), options.expectedStorage);
  }
  const tempDir = mkdtempSync(join(tmpdir(), "terrarium-reconfigure-"));
  const tempConfigPath = join(tempDir, "config.yaml");
  try {
    writePrivateConfig(tempConfigPath, saved.document);
    const args = [
      playbook,
      "-i",
      "inventory.ini",
      "site.yml",
      "-e",
      `@${tempConfigPath}`,
      "-e",
      "terrarium_expected_revision=" + saved.revision,
      "-e",
      JSON.stringify({ terrarium_config_read_only: options.readOnlyClusterConfig === true })
    ];
    if (options.backupsOnly) args.push("--tags", "terrarium_backups");
    if (options.applyHardening === false) {
      args.push("-e", "terrarium_apply_hardening=false");
    }

    console.log(`${PREFIX}: running Ansible reconciliation`);
    await runPlaybook(ansible, args, PREFIX);
    console.log(`${PREFIX}: reconfigure finished`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
