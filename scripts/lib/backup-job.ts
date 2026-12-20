import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { isBackupGuest, recordBackup, type BackupDestination } from "./backup-coverage";
import { listInstances, vmCapability, type LxdInstance } from "./lxd-instance";
import { instanceStorage, snapshotInventory, snapshotSets, type InstanceStorage, type SnapshotComponent } from "./lxd-storage";

/** The child owns the kernel lock until its stdin closes, including abrupt parent exits. */
async function acquire(waitSeconds: number): Promise<(() => Promise<void>) | undefined> {
  const root = process.env.TERRARIUM_STATE_DIR ?? "/var/lib/terrarium";
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const args = [
    "flock",
    "--conflict-exit-code",
    "75",
    "--wait",
    String(waitSeconds),
    join(root, "backup.lock"),
    "sh",
    "-c",
    "printf 'locked\\n'; cat >/dev/null"
  ];
  const child = Bun.spawn(args, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader();
  const acquired = await reader.read();
  reader.releaseLock();
  if (acquired.done || new TextDecoder().decode(acquired.value).trim() !== "locked") {
    child.stdin.end();
    if ((await child.exited) === 75) return;
    throw new Error(`Could not acquire backup lock: ${(await new Response(child.stderr).text()).trim()}`);
  }
  return async () => {
    child.stdin.end();
    await child.exited;
  };
}

/** Timers can wait up to 30 minutes. Interactive jobs report a busy lock immediately. */
export async function withBackupLock<T>(
  work: () => Promise<T>,
  scheduled = process.env.TERRARIUM_BACKUP_SCHEDULED === "1",
  lock = acquire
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

export async function runBackupJobs(
  config: Record<string, unknown>,
  destination: BackupDestination,
  transfer: (instance: LxdInstance, storage: InstanceStorage, sets: SnapshotComponent[][]) => Promise<string>
) {
  const host = await vmCapability();
  const instances = (await listInstances()).filter(
    (guest) => isBackupGuest(guest) && (!host.clustered || guest.location === host.member)
  );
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
