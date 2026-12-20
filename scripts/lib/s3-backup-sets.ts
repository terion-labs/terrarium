import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { runAllowFailure, shellEscape, writeIfChanged } from "./common";
import { isInfrastructureInstance, listInstances, vmCapability, lxcCommand } from "./lxd-instance";
import { checkedCommand, selectCompleteSnapshot, snapshotInventory, verifyHeldSnapshots, instanceStorage, withSnapshotHolds, withIndependentFullStream, type StorageComponent } from "./lxd-storage";
import { backupChain, type BackupManifest, type BackupComponent } from "./backup-manifest";

import { S3Catalog, s3Connection } from "./s3-catalog";
import { backupIdentity, publishSnapshotSet } from "./publish-snapshot";

const STATE = process.env.TERRARIUM_STATE_DIR ?? "/var/lib/terrarium";

/** Kernel-owned lock: a killed backup process cannot leave a stale userspace lock behind. */
export async function withBackupLock<T>(work: () => Promise<T>): Promise<T> {
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const child = Bun.spawn(["flock", "--nonblock", join(STATE, "backup.lock"), "sh", "-c", "printf 'locked\\n'; cat >/dev/null"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader();
  const acquired = await reader.read();
  reader.releaseLock();
  if (acquired.done || new TextDecoder().decode(acquired.value).trim() !== "locked") {
    child.stdin.end();
    await child.exited;
    throw new Error("Another Terrarium backup or restore is running");
  }
  try { return await work(); } finally { child.stdin.end(); await child.exited; }
}

async function checksum(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export function privateWorkDirectory(): string {
  const root = join(STATE, "backup-spool");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(root, "transfer-"));
}

export async function exportBackupSets(config: Record<string, unknown>): Promise<void> {
  await withBackupLock(async () => {
    const s3 = s3Connection(config);
    const installationPath = join(STATE, "backup-installation-id");
    if (!existsSync(installationPath)) writeFileSync(installationPath, `${randomUUID()}\n`, { mode: 0o600, flag: "wx" });
    const localInstallation = readFileSync(installationPath, "utf8").trim();
    const host = await vmCapability();
    const pools = new Map<string,string>();
    const inventory = await snapshotInventory();
    let checked = false;
    const errors: string[] = [];
    for (const instance of await listInstances()) {
      if (isInfrastructureInstance(instance) || instance.config["user.terrarium.role"] === "image-staging" || instance.config["user.terrarium.quarantined-nics"] || host.clustered && instance.location !== host.member) continue;
      try {
        const storage = await instanceStorage(instance,pools);
        const snapshots = selectCompleteSnapshot(storage.components, inventory, "", true);
        if (!snapshots.length) {
          console.warn(`${instance.name}: no complete exportable snapshot set`);
          continue;
        }
        const uuid = instance.config["volatile.uuid"];
        if (!uuid) throw new Error(`${instance.name}: LXD instance UUID is missing; cannot establish backup provenance`);
        // LXD carries this origin with the instance across cluster members.
        const installation = instance.config["user.terrarium.backup-origin"] || localInstallation;
        if (!instance.config["user.terrarium.backup-origin"]) await lxcCommand(["config", "set", instance.name, `user.terrarium.backup-origin=${installation}`]);
        const source = { installation, instance: instance.name, instance_uuid: uuid, instance_type: instance.type, architecture: instance.architecture, pool: storage.pool, snapshots };
        const statePath = join(STATE, "backup-v2", backupIdentity(source), "last.json");
        const checkpoint = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")).id : undefined;
        const work = privateWorkDirectory();
        try {
          const catalog = new S3Catalog(s3, work);
          if (!checked) { await catalog.checkConditionalWrites(); checked = true; }
          const retained = async (parent: BackupManifest) => {
            for (const part of parent.components) {
              const guid = await runAllowFailure(["zfs", "get", "-H", "-p", "-o", "value", "guid", part.snapshot]);
              if (guid.exitCode !== 0 || guid.stdout.trim() !== part.guid || !snapshots.some(item => item.dataset === part.dataset)) return false;
            }
            return true;
          };
          const manifest = await publishSnapshotSet(catalog, {...source, checkpoint}, retained, (parent, key) =>
            withSnapshotHolds([...snapshots, ...(parent?.components ?? [])].map(part => part.snapshot), async () => {
              await verifyHeldSnapshots([...snapshots,...(parent?.components ?? [])]);
              const components: BackupComponent[] = [];
              for (const snapshot of snapshots) {
                const file = join(work, `${snapshot.role}.zfs.zst`);
                const base = parent?.components.find(part => part.role === snapshot.role);
                const saveStream = async (send: string[]) => {
                  await checkedCommand(["bash", "-c", `set -o pipefail; ${send.map(shellEscape).join(" ")} | zstd -T0 -q > ${shellEscape(file)}`]);
                };
                if (base) await saveStream(["zfs", "send", instance.type === "virtual-machine" ? "-p" : "-R", "-I", base.snapshot, snapshot.snapshot]);
                else await withIndependentFullStream(snapshot, storage.root, saveStream);
                const part = {...snapshot, object_key: key(snapshot), sha256: await checksum(file), bytes: statSync(file).size};
                await catalog.upload(file, part);
                components.push(part);
                rmSync(file);
              }
              return components;
            })
          );
          writeIfChanged(statePath, JSON.stringify(manifest) + "\n", {mode: 0o600, directoryMode: 0o700});
          console.log(`Verified export ${manifest.id} (${instance.type}): ${manifest.components.length} components`);
        } finally { rmSync(work, {recursive: true, force:true}); }
      } catch (error) { errors.push(`${instance.name}: ${String(error).replace(/^Error: /, "")}`); }
    }
    if (errors.length) throw new Error(errors.join("\n"));
  });
}

export async function loadBackupManifests(config: Record<string, unknown>, filter?:string): Promise<BackupManifest[]> {
  const s3 = s3Connection(config);
  const work = privateWorkDirectory();
  try {
    const catalog = new S3Catalog(s3, work);
    const manifests: BackupManifest[] = [];
    for (const {id, version} of await catalog.keys()) {
      if (filter && id.split("/")[2] !== filter) continue;
      try {
        const item = await catalog.get(id, version);
        if (item) manifests.push(item);
      } catch (error) { console.warn(`Unreadable S3 manifest ${id}: ${error}`); }
    }
    return manifests;
  } finally { rmSync(work, { recursive: true, force: true }); }
}

export async function selectS3Chain(config:Record<string,unknown>, instance:string, at:string, uuid?:string) {
  const work = privateWorkDirectory();
  try { return await new S3Catalog(s3Connection(config), work).select(instance, at, uuid); }
  finally { rmSync(work, {recursive:true, force:true}); }
}

export type StagedBackup = { manifest: BackupManifest; components: StorageComponent[]; stagingRoot: string };

/** Receive into a private ZFS tree; the live destination is never touched by download/retry failures. */
export async function stageBackupSet(config: Record<string, unknown>, manifests: BackupManifest[], selected: BackupManifest, root: string): Promise<StagedBackup> {
  const chain = backupChain(manifests, selected);
  const s3 = s3Connection(config);
  const stagingRoot = `${root}/terrarium-restore-${randomUUID()}`;
  const work = privateWorkDirectory();
  let created = false;
  const components = selected.components.map((part) => ({ role: part.role, dataset: `${stagingRoot}/${part.role}` }));
  try {
    await checkedCommand(["zfs", "create", "-o", "mountpoint=none", stagingRoot]);
    created = true;
    for (const manifest of chain) {
      for (const component of manifest.components) {
        const file = join(work, "stream.zfs.zst");
        await checkedCommand([...s3.args, "s3", "cp", `s3://${s3.bucket}/${component.object_key}`, file, "--only-show-errors"], { env: s3.env });
        if (statSync(file).size !== component.bytes || await checksum(file) !== component.sha256) throw new Error(`${manifest.id}/${component.role}: downloaded stream checksum or size mismatch`);
        const dataset = components.find((part) => part.role === component.role)!.dataset;
        await checkedCommand(["bash", "-c", `set -o pipefail; zstd -d -q -c ${shellEscape(file)} | zfs receive -u -F ${component.role === "filesystem" ? "-o mountpoint=none " : ""}${shellEscape(dataset)}`]);
        const guid = (await checkedCommand(["zfs", "get", "-H", "-p", "-o", "value", "guid", `${dataset}@${manifest.snapshot}`])).trim();
        if (guid !== component.guid) throw new Error(`${dataset}: received snapshot GUID mismatch`);
        await checkedCommand(["zfs", "set", `org.terrarium:source-txg=${component.txg}`, `${dataset}@${manifest.snapshot}`]);
        rmSync(file);
      }
    }
    return { manifest: selected, components, stagingRoot };
  } catch (error) {
    if (created && (await runAllowFailure(["zfs","destroy","-r",stagingRoot])).exitCode) throw new Error(`${error}. Cleanup failed at ${stagingRoot}`);
    throw error;
  } finally { rmSync(work, { recursive: true, force: true }); }
}

/** Keep originals until every sibling is installed. Failed promotion reverses completed renames. */
export async function promoteBackupSet(staged: Pick<StagedBackup, "components" | "stagingRoot">, targets: StorageComponent[], replace: boolean, run = runAllowFailure): Promise<void> {
  const checked = async (args:string[]) => {
    const result = await run(args);
    if (result.exitCode) throw new Error(`ZFS promotion failed: ${result.stderr.trim()}`);
  };
  const movedOld: { from: string; to: string; role: StorageComponent["role"] }[] = [];
  const movedNew: { from: string; to: string; role: StorageComponent["role"] }[] = [];
  const token = randomUUID();
  try {
    // ZVOL device names can remain cached across a rename. Let LXD activate the
    // received volume under its final name instead of importing a stale device.
    for (const source of staged.components) if (source.role === "block") await checked(["zfs", "set", "volmode=none", source.dataset]);
    for (const target of targets) {
      const probe = await run(["zfs", "list", "-H", target.dataset]);
      const exists = probe.exitCode === 0;
      if (!exists && (replace || !/dataset does not exist/i.test(probe.stderr))) throw new Error(`Restore target changed or cannot be inspected: ${target.dataset}`);
      if (exists && !replace) throw new Error(`Restore target ${target.dataset} already exists`);
      if (exists) {
        if (target.role === "block") await checked(["zfs", "set", "volmode=none", target.dataset]);
        const previous = `${staged.stagingRoot}/previous-${target.role}-${token}`;
        await checked(["zfs", "rename", ...(target.role === "filesystem" ? ["-u"] : []), target.dataset, previous]);
        movedOld.push({ from: previous, to: target.dataset, role: target.role });
      }
    }
    for (const target of targets) {
      const source = staged.components.find((part) => part.role === target.role);
      if (!source) throw new Error(`Restore is missing ${target.role}`);
      await checked(["zfs", "rename", ...(target.role === "filesystem" ? ["-u"] : []), source.dataset, target.dataset]);
      movedNew.push({ from: target.dataset, to: source.dataset, role: target.role });
    }
  } catch (error) {
    const rollbackErrors: string[] = [];
    for (const move of [...movedNew.reverse(), ...movedOld.reverse()]) {
      const result = await run(["zfs", "rename", ...(move.role === "filesystem" ? ["-u"] : []), move.from, move.to]);
      if (result.exitCode !== 0) rollbackErrors.push(`${move.from} → ${move.to}: ${result.stderr.trim()}`);
    }
    throw new Error(`${error}${rollbackErrors.length ? `; rollback needs attention: ${rollbackErrors.join("; ")}` : ""}; staging retained at ${staged.stagingRoot}`);
  }
  if (movedOld.length) console.log(`Previous datasets retained at ${staged.stagingRoot}; remove after verifying the restored guest`);
  else await checked(["zfs", "destroy", staged.stagingRoot]);
}
