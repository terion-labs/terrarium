export { prepareRootfsDirectoryForLxdRecover, mountRootfsDatasetForLxdRecover } from "../lib/recovery-rootfs";
export { rewriteRecoveredBackupMetadata, rewriteBackupYaml } from "../lib/recovery-metadata";
export { assertNewRestoreTargetIsUnused } from "../lib/restore-target";
import { checkBackupCoverage } from "../lib/backup-job";
import { verifyRecovery } from "./backup-verify";
import { snapshotGuest } from "./snapshot";
import { replicateBackupSets } from "./replicate";
import { restoreLocalSet, restoreS3Set } from "./restore-set";
import { listRetained, retirePrevious } from "./retained";
import { checkedCommand, physicalZfsRoot, snapshotInventory, snapshotSets, instanceComponents } from "../lib/lxd-storage";
import { loadBackupManifests } from "../lib/s3-backup-sets";
import { s3Connection } from "../lib/s3-catalog";
import { vmCapability } from "../lib/lxd-instance";
import { heading, requireConfig } from "./context";
import { configBoolean, configString } from "../lib/common";
import { backupExportCmd } from "../terrarium-s3-export";

export async function backupListCmd(filter?: string) {
  const config = requireConfig();
  const pool = configString(config, "terrarium_lxd_pool_name", "terrarium");
  const root = await physicalZfsRoot(pool);
  const { member } = await vmCapability();
  console.log(heading("Local ZFS restore sets"));
  const inventory = await snapshotInventory();
  const seen = new Set<string>();
  for (const dataset of inventory.keys()) {
    if (!dataset.startsWith(root + "/")) continue;
    const parts = dataset.slice(root.length + 1).split("/");
    if (parts.length !== 2 || !["containers", "virtual-machines"].includes(parts[0]!)) continue;
    const type = parts[0] === "containers" ? "container" : "virtual-machine";
    const name = parts[1]!.replace(/\.block$/, "");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(name) || (filter && name !== filter)) continue;
    const components = instanceComponents(root, type, name);
    const id = components[0]!.dataset;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const point of snapshotSets(components, inventory)) {
      console.log(
        `${point.created} ${member} ${type} ${id}@${point.suffix} ${point.issue ? "incomplete: " + point.issue : "complete"}`
      );
    }
  }
  if (configBoolean(config, "terrarium_enable_s3")) {
    const s3 = s3Connection(config);
    console.log(heading("S3 restore sets"));
    for (const item of await loadBackupManifests(config, filter)) {
      console.log(
        `${item.created_at} ${s3.bucket} ${item.instance_type} ${item.id} ${item.components.length} components (manifest only)`
      );
    }
    console.log(heading("Legacy S3 manifests (--source s3-legacy)"));
    const path = `${s3.prefix}/manifests/${filter ? filter + "/" : ""}`;
    const output = await checkedCommand(
      [
        ...s3.args,
        "s3api",
        "list-objects-v2",
        "--bucket",
        s3.bucket,
        "--prefix",
        path,
        "--query",
        "Contents[].Key",
        "--output",
        "json"
      ],
      { env: s3.env }
    );
    for (const key of JSON.parse(output) ?? []) console.log(key);
  }
}

export async function backupActionCmd(
  action: string,
  options: {
    source?: string;
    recoveryId?: string;
    instance?: string;
    at?: string;
    asNew?: string;
    before?: string;
    after?: string;
    level?: string;
    check?: string;
    maxAge?: string;
  }
): Promise<void> {
  const { source = "local", instance, at = "", asNew = "" } = options;
  for (const name of [instance, asNew].filter(Boolean))
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(name!)) throw new Error(`Invalid LXD instance name: ${name}`);
  if (action === "list") return backupListCmd(instance);
  if (action === "coverage") {
    const rows = await checkBackupCoverage(requireConfig());
    console.log("Checked " + rows.length + " local backup destinations");
    return;
  }
  if (action === "export") return backupExportCmd();
  if (action === "replicate") return replicateBackupSets(requireConfig());
  if (action === "retained") return listRetained(configString(requireConfig(), "terrarium_lxd_pool_name", "terrarium"));
  if (!["restore", "retire", "verify", "snapshot"].includes(action)) throw new Error(`unsupported backup action: ${action}`);
  if (!instance) throw new Error(`backup ${action} requires --instance`);
  if (action === "retire") return retirePrevious(instance, at);
  const config = requireConfig();
  const pool = configString(config, "terrarium_lxd_pool_name", "terrarium");
  if (action === "snapshot") return snapshotGuest(instance, pool, options.before, options.after);
  if (action === "verify") return verifyRecovery(instance, config, options);
  if (source === "local") return restoreLocalSet(instance, at, asNew, pool, options.recoveryId);
  if (source === "s3" || source === "s3-legacy") return restoreS3Set(config, instance, at, asNew, pool, source === "s3-legacy", options.recoveryId);
  throw new Error(`unsupported restore source: ${source}`);
}
