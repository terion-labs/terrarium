import { randomUUID } from "node:crypto";
import { checkedCommand, completeSnapshot } from "../lib/lxd-storage";
import { withBackupLock } from "../lib/backup-job";
import { lxcCommand, readInstance } from "../lib/lxd-instance";
import { resolveRestoreStorage } from "./restore-set";

export function guestExecutable(path: string | undefined) {
  if (!path || !/^\/[a-zA-Z0-9_./+-]+$/.test(path)) throw new Error("Supply an absolute executable path inside the guest");
  return path;
}

export async function withSnapshotHooks(work: () => Promise<void>, before?: () => Promise<void>, after?: () => Promise<void>) {
  if (!!before !== !!after) throw new Error("Supply both --before and --after");
  if (!before || !after) return work();
  let failure: unknown;
  try {
    await before();
    await work();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await after();
    } catch (error) {
      throw new Error(`${failure ? failure + ". " : ""}Post-snapshot hook failed. Check the application immediately: ${error}`);
    }
  }
}

export async function snapshotGuest(instance: string, pool: string, before?: string, after?: string) {
  const hook = (path?: string) => {
    if (path === undefined) return;
    const executable = guestExecutable(path);
    return async () => {
      await lxcCommand(["exec", instance, "--", executable], { timeoutMs: 60_000 });
    };
  };
  await withBackupLock(async () => {
    const subject = await readInstance(instance);
    const storage = await resolveRestoreStorage(instance, pool);
    if (subject.type !== storage.type) throw new Error("Instance changed while preparing snapshot");
    const suffix = "manual-" + randomUUID();
    await withSnapshotHooks(
      async () => {
        await checkedCommand(["zfs", "snapshot", "-r", ...storage.components.map((part) => part.dataset + "@" + suffix)], {
          timeoutMs: 60_000
        });
      },
      hook(before),
      hook(after)
    );
    if (!(await completeSnapshot(storage, "@" + suffix)).length) throw new Error("The new snapshot set is incomplete");
    console.log(`Created ${instance} restore point ${suffix}`);
  });
}
