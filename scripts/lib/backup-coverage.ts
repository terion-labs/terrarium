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

/** Allow five minutes of clock skew, never a missing or far-future timestamp. */
export function freshBackup(timestamp: string | undefined, maxAgeMs = staleMs, now = Date.now()) {
  const age = now - Date.parse(timestamp ?? "");
  return Number.isFinite(age) && age >= -300_000 && age <= maxAgeMs;
}

function loadCoverage(path: string, instance: string, destination: BackupDestination): BackupCoverage {
  const missing: BackupCoverage = { instance, destination, status: "missing" };
  try {
    const row = readJsonFile<BackupCoverage>(path, missing);
    if (
      row?.instance === instance &&
      row.destination === destination &&
      ["ok", "pending", "failed", "missing"].includes(row.status) &&
      (row.status !== "ok" || (row.point && row.lastVerified))
    ) return row;
  } catch (error) {
    // A truncated history file must alert, but cannot permanently block the next export.
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { ...missing, status: "failed" };
}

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
        const row = loadCoverage(coveragePath(config, instance, destination, root), instance.name, destination);
        // Re-checking the same snapshot hourly must not make an old point look fresh.
        const timestamp = row.status === "pending" ? (row.pointCreated ?? row.lastAttempt) : row.pointCreated;
        if ((row.status === "pending" || row.status === "ok") && !freshBackup(timestamp, staleMs, now))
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
  const previous = loadCoverage(path, instance.name, destination);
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
    if (!freshBackup(result.created))
      console.warn(`${instance.name}: latest ${destination} point is stale or has an invalid timestamp`);
    return true;
  } catch (error) {
    save({ ...attempt, status: "failed" });
    throw error;
  }
}
