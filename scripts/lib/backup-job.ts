import { acquireHostLock } from "./host-lock";
import { isBackupGuest, readBackupCoverage, recordBackup, type BackupDestination } from "./backup-coverage";
import { listInstances, vmCapability, type LxdInstance } from "./lxd-instance";
import { instanceStorage, snapshotInventory, snapshotSets, type InstanceStorage, type SnapshotComponent } from "./lxd-storage";

/** Timers can wait up to 30 minutes. Interactive jobs report a busy lock immediately. */
export async function withBackupLock<T>(
  work: () => Promise<T>,
  scheduled = process.env.TERRARIUM_BACKUP_SCHEDULED === "1",
  lock = (wait: number) => acquireHostLock("backup", wait)
) {
  for (let i = 0; i < (scheduled ? 3 : 1); i++) {
    const release = await lock(scheduled ? 600 : 0);
    if (!release) continue;
    try {
      return await work();
    } finally {
      await release();
    }
  }
  throw new Error("Another Terrarium backup or restore is running");
}

export async function localBackupGuests(host = vmCapability, list = listInstances) {
  const [server, guests] = await Promise.all([host(), list()]);
  if (server.clustered && (!server.member || guests.some(guest => !guest.location))) {
    throw new Error("Cannot determine local backup ownership. Check LXD cluster membership.");
  }
  return guests.filter(guest => isBackupGuest(guest) && (!server.clustered || guest.location === server.member));
}

export async function checkBackupCoverage(config: Record<string, unknown>, guests = localBackupGuests) {
  const rows = readBackupCoverage(config, await guests());
  const overdue = rows.filter(row => row.status !== "ok" && row.status !== "pending");
  if (overdue.length) throw new Error(overdue.map(row => [row.instance, row.destination, row.status].join(" ")).join("\n"));
  return rows;
}

export async function runBackupJobs(
  config: Record<string, unknown>,
  destination: BackupDestination,
  transfer: (instance: LxdInstance, storage: InstanceStorage, sets: SnapshotComponent[][]) => Promise<string>
) {
  const instances = await localBackupGuests();
  const inventory = await snapshotInventory();
  const pools = new Map<string, string>();
  const errors: string[] = [];
  let verified = 0;
  for (const instance of instances) {
    try {
      const completed = await recordBackup(config, instance, destination, async () => {
        const storage = await instanceStorage(instance, pools);
        const sets = snapshotSets(storage.components, inventory)
          .filter((set) => !set.issue && !(destination === "s3" && /(^|_)frequently$/.test(set.suffix)))
          .map((set) => set.parts);
        if (!sets.length) return;
        return { point: await transfer(instance, storage, sets), created: sets.at(-1)![0]!.created };
      });
      if (completed) verified++;
    } catch (error) {
      errors.push(`${instance.name}: ${String(error).replace(/^Error: /, "")}`);
    }
  }
  if (errors.length) throw new Error(errors.join("\n"));
  if (instances.length && !verified) throw new Error(`No guest has a complete ${destination} restore point. Check Sanoid and retry`);
  if (!instances.length) console.log("No eligible guests on this member");
}
