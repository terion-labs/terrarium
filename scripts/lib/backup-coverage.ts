import { createHash } from "node:crypto";
import { join } from "node:path";
import { configBoolean, configString, readJsonFile, writeIfChanged } from "./common";
import { isInfrastructureInstance, type LxdInstance } from "./lxd-instance";

export type BackupDestination = "s3" | "syncoid";
export type BackupCoverage = {
  instance: string;
  destination: BackupDestination;
  lastAttempt?: string;
  lastVerified?: string;
  point?: string;
  pointCreated?: string;
  status: "ok" | "pending" | "missing" | "stale" | "failed";
};

export function isBackupGuest(guest: LxdInstance) {
  return (
    !isInfrastructureInstance(guest) &&
    !["image-staging", "restore-drill"].includes(guest.config["user.terrarium.role"] ?? "") &&
    !guest.config["user.terrarium.quarantined-nics"]
  );
}

function coveragePath(config: Record<string, unknown>, instance: LxdInstance, destination: BackupDestination, root: string) {
  const target = destination === "s3" ? ["endpoint", "bucket", "prefix"] : ["target", "target_dataset"];
  const identity = [
    instance.name,
    instance.config["volatile.uuid"],
    ...target.map((key) => configString(config, `terrarium_${destination}_${key}`))
  ];
  const id = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return join(root, "backup-coverage", destination, id + ".json");
}

const staleMs = 2 * 60 * 60 * 1000;

export function readBackupCoverage(
  config: Record<string, unknown>,
  instances: LxdInstance[],
  now = Date.now(),
  root = process.env.TERRARIUM_STATE_DIR ?? "/var/lib/terrarium"
): BackupCoverage[] {
  const rows: BackupCoverage[] = [];
  for (const instance of instances.filter(isBackupGuest)) {
    for (const destination of ["s3", "syncoid"] as const) {
      if (!configBoolean(config, "terrarium_enable_" + destination)) continue;
      const missing: BackupCoverage = { instance: instance.name, destination, status: "missing" };
      try {
        const row = readJsonFile<BackupCoverage>(coveragePath(config, instance, destination, root), missing);
        // Re-checking the same snapshot hourly must not make an old point look fresh.
        const timestamp = row.status === "pending" ? (row.pointCreated ?? row.lastAttempt) : row.pointCreated;
        const age = now - Date.parse(timestamp ?? "");
        if ((row.status === "pending" || row.status === "ok") && (!Number.isFinite(age) || age < -300_000 || age > staleMs))
          row.status = "stale";
        rows.push(row);
      } catch {
        rows.push({ ...missing, status: "failed" });
      }
    }
  }
  return rows;
}

export async function recordBackup(
  config: Record<string, unknown>,
  instance: LxdInstance,
  destination: BackupDestination,
  work: () => Promise<{ point: string; created?: string } | undefined>,
  root = process.env.TERRARIUM_STATE_DIR ?? "/var/lib/terrarium"
) {
  const path = coveragePath(config, instance, destination, root);
  const save = (row: BackupCoverage) => writeIfChanged(path, JSON.stringify(row) + "\n", { mode: 0o600, directoryMode: 0o700 });
  const previous = readJsonFile<Partial<BackupCoverage>>(path, {});
  const attempt: BackupCoverage = {
    ...previous,
    instance: instance.name,
    destination,
    status: "pending",
    lastAttempt: new Date().toISOString()
  };
  save(attempt);
  try {
    const result = await work();
    if (!result) {
      save({ ...attempt, status: "missing" });
      console.warn(`${instance.name}: no complete snapshot set for ${destination}`);
      return false;
    }
    save({ ...attempt, status: "ok", point: result.point, pointCreated: result.created, lastVerified: new Date().toISOString() });
    if (!result.created || Date.now() - Date.parse(result.created) > staleMs)
      console.warn(`${instance.name}: latest ${destination} point is stale or has no timestamp`);
    return true;
  } catch (error) {
    save({ ...attempt, status: "failed" });
    throw error;
  }
}
