import { statfsSync } from "node:fs";
import { checkedCommand, type StorageComponent } from "./lxd-storage";

export function compressionThreads(value = process.env.TERRARIUM_BACKUP_THREADS ?? "2") {
  if (!/^[1-9][0-9]*$/.test(value) || Number(value) > 256) throw new Error("TERRARIUM_BACKUP_THREADS must be between 1 and 256");
  return "-T" + value;
}

export function requireSpoolSpace(directory: string, bytes: number, stat = statfsSync) {
  const { bavail, bsize } = stat(directory);
  const available = Number(bavail) * Number(bsize);
  if (available < bytes) throw new Error(`Backup spool needs ${bytes} bytes. Only ${available} available at ${directory}`);
}

/** Compression ratios and shared blocks make source space an estimate. Never treat it as an exact quota. */
export async function reportStagingSpace(root: string, components: StorageComponent[], spoolBytes?: number) {
  const free = Number((await checkedCommand(["zfs", "list", "-H", "-p", "-o", "available", root])).trim());
  if (!Number.isFinite(free) || free <= 0) throw new Error(`No available ZFS staging space reported on ${root}`);
  if (spoolBytes !== undefined) {
    console.log(
      `S3 restore needs ${spoolBytes} bytes of temporary spool space. ${free} bytes free for uncompressed staging on ${root}.`
    );
    return;
  }
  const used = (await checkedCommand(["zfs", "list", "-H", "-p", "-o", "used", ...components.map((part) => part.dataset)]))
    .trim()
    .split("\n")
    .map(Number);
  const peak = used.reduce((sum, size) => sum + size, 0) + Math.max(...used);
  console.log(`Estimated peak staging space: ${peak} bytes. ${free} bytes available on ${root}.`);
  if (peak > free) console.warn("Staging may exceed available space. Actual use depends on compression and shared blocks.");
}
