import { exportBackupSets } from "./lib/s3-backup-sets";
import { configBoolean, configString, loadConfig } from "./lib/common";

const PREFIX = "terrariumctl backup export";
const DEFAULT_CONFIG_PATH = process.env.TERRARIUM_CONFIG_PATH ?? "/etc/terrarium/config.yaml";

export async function backupExportCmd(configPath = DEFAULT_CONFIG_PATH): Promise<void> {
  const config = loadConfig(configPath, PREFIX);
  if (!configBoolean(config, "terrarium_enable_s3")) {
    throw new Error('S3 export is disabled. Configure trm set s3 --enable first');
  }

  const bucket = configString(config, "terrarium_s3_bucket");
  if (!bucket) {
    throw new Error('S3 export requires a configured bucket');
  }

  await exportBackupSets(config);
}
