import { configString, shellEscape, runAllowFailure } from "../lib/common";
import { checkedCommand, zfsColumns, verifyHeldSnapshots, withSnapshotHolds, type SnapshotComponent } from "../lib/lxd-storage";
import { runBackupJobs, withBackupLock } from "../lib/backup-job";

type Remote = (args: string[]) => Promise<string>;

/** Validate all incoming siblings before writing any pair marker, including historical snapshots. */
export async function markReplica(sets: SnapshotComponent[][], destination: string, remote: Remote) {
  const datasets = sets[0]!.map((part) => destination + (part.role === "block" ? ".block" : ""));
  const inspect = async () => {
    const result = await remote([
      "zfs",
      "list",
      "-H",
      "-p",
      "-t",
      "snapshot",
      "-o",
      "name,guid,org.terrarium:source-txg",
      "-r",
      ...datasets
    ]);
    const inventory = new Map(
      result
        .trim()
        .split("\n")
        .map((row) => {
          const [snapshot, guid, txg] = zfsColumns(row);
          return [snapshot, { guid, txg }];
        })
    );
    const changed: string[] = [];
    for (const part of sets.flat()) {
      const name = destination + (part.role === "block" ? ".block" : "") + "@" + part.snapshot.split("@")[1];
      const copy = inventory.get(name);
      if (!copy || copy.guid !== part.guid) throw new Error(`${name}: replica snapshot identity mismatch`);
      if (copy.txg !== part.txg) changed.push(["zfs", "set", `org.terrarium:source-txg=${part.txg}`, name].map(shellEscape).join(" "));
    }
    return changed;
  };
  const changed = await inspect();
  for (let i = 0; i < changed.length; i += 96) await remote(["sh", "-ec", changed.slice(i, i + 96).join("\n")]);
  if (changed.length && (await inspect()).length) throw new Error(`${destination}: incomplete replica markers`);
}

export async function replicateBackupSets(config: Record<string, unknown>): Promise<void> {
  const target = configString(config, "terrarium_syncoid_target");
  const containerRoot = configString(config, "terrarium_syncoid_target_dataset");
  const key = configString(config, "terrarium_syncoid_ssh_key");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.@:-]*$/.test(target) || !/^[a-zA-Z][a-zA-Z0-9_./-]*$/.test(containerRoot) || !key) {
    throw new Error("Configure a valid Syncoid host, target dataset and SSH key first");
  }
  const ssh = (args: string[]) => [
    "ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=15",
    "-i",
    key,
    target,
    args.map(shellEscape).join(" ")
  ];
  const remote: Remote = (args) => checkedCommand(ssh(args));
  await withBackupLock(() =>
    runBackupJobs(config, "syncoid", async (instance, storage, sets) => {
      const root = instance.type === "virtual-machine" ? containerRoot + "-virtual-machines" : containerRoot;
      await remote([
        "sh",
        "-ec",
        `zfs list -H ${shellEscape(root)} >/dev/null 2>&1 || zfs create -p -o mountpoint=none ${shellEscape(root)}`
      ]);
      const parts = sets.flat();
      const destination = `${root}/${instance.name}`;
      await withSnapshotHolds(
        parts.map((part) => part.snapshot),
        async () => {
          await verifyHeldSnapshots(parts);
          for (const component of storage.components) {
            const dataset = destination + (component.role === "block" ? ".block" : "");
            const existing = await runAllowFailure(ssh(["zfs", "list", "-H", dataset]));
            if (!existing.exitCode) {
              const rows = await remote(["zfs", "list", "-H", "-p", "-t", "snapshot", "-o", "guid", "-r", dataset]);
              const remoteGuids = new Set(rows.trim().split("\n"));
              if (!parts.some((part) => part.role === component.role && remoteGuids.has(part.guid)))
                throw new Error(`${dataset}: existing replica has no common snapshot. Refusing to replace unrelated history`);
            } else if (!/dataset does not exist/.test(existing.stderr))
              throw new Error(`Could not inspect ${dataset}: ${existing.stderr.trim()}`);
            await checkedCommand([
              "syncoid",
              "--recursive",
              "--no-sync-snap",
              "--no-clone-handling",
              "--no-rollback",
              "--recvoptions=u",
              `--sshkey=${key}`,
              component.dataset,
              `${target}:${dataset}`
            ]);
          }
          await markReplica(sets, destination, remote);
        }
      );
      const point = sets.at(-1)![0]!.snapshot;
      console.log(`Replicated ${instance.name} (${instance.type}): complete set ${point}`);
      return point;
    })
  );
}
