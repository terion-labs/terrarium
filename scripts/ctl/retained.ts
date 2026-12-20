import { confirm } from "@inquirer/prompts";
import { checkedCommand, physicalZfsRoot } from "../lib/lxd-storage";
import { readInstance, vmCapability } from "../lib/lxd-instance";
import { rootPool, volumeIdentity } from "../lib/restore-target";
import { withBackupLock } from "../lib/backup-job";

async function retained(root: string) {
  const rows = await checkedCommand(["zfs", "list", "-H", "-d", "1", "-t", "filesystem,volume", "-o", "name,used,org.terrarium:retained", root]);
  return rows
    .trim()
    .split("\n")
    .flatMap((line) => {
      const [path, used, owner] = line.split("\t");
      if (!path?.startsWith(root + "/terrarium-restore-") || !owner || owner === "-") return [];
      const [instance, uuid, guids] = owner.split(":");
      return [{ path, used, instance, uuid, guids }];
    });
}

export async function listRetained(pool: string) {
  const items = await retained(await physicalZfsRoot(pool));
  if (!items.length) console.log("No previous disks retained after successful restores.");
  for (const item of items) console.log(`${item.instance} ${item.used} ${item.path}`);
}

export async function retirePrevious(instance: string, path: string) {
  if (!path) throw new Error("Supply --at with the exact dataset from backup retained");
  await withBackupLock(async () => {
    async function verify() {
      const guest = await readInstance(instance);
      const host = await vmCapability();
      if (guest.status.toLowerCase() !== "running" || (host.clustered && guest.location !== host.member))
        throw new Error("Verify the restored guest is running locally first");
      const root = await physicalZfsRoot(rootPool(guest));
      const item = (await retained(root)).find((row) => row.path === path);
      if (!item || item.instance !== instance || !item.uuid || item.uuid !== guest.config["volatile.uuid"])
        throw new Error("No matching retained disks for this instance");
      const children = (await checkedCommand(["zfs", "list", "-H", "-d", "1", "-t", "filesystem,volume", "-o", "name", path]))
        .trim()
        .split("\n")
        .filter((name) => name !== path);
      const parts = children
        .map((dataset) => {
          const role = dataset.startsWith(path + "/previous-filesystem-")
            ? ("filesystem" as const)
            : dataset.startsWith(path + "/previous-block-")
              ? ("block" as const)
              : undefined;
          if (!role) throw new Error(`Unexpected retained dataset ${dataset}`);
          return { dataset, role };
        })
        .sort((a, b) => b.role.localeCompare(a.role));
      if (!parts.length || item.guids !== (await volumeIdentity(parts))) throw new Error("Retained disk identities changed");
      return item;
    }
    const item = await verify();
    if (
      !(await confirm({
        message: `Permanently delete ${item.used} of previous disks and snapshot history at ${path} after verifying ${instance}?`,
        default: false
      }))
    )
      throw new Error("operation cancelled");
    const current = await verify();
    if (current.uuid !== item.uuid || current.guids !== item.guids) throw new Error("Retained disk identities changed");
    await checkedCommand(["zfs", "destroy", "-r", path]);
  });
}
