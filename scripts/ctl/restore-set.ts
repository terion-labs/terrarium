import { assertApproval, planId } from "../lib/approval";
import { reportStagingSpace } from "../lib/backup-space";
import { isolateDrillMetadata } from "../lib/drill";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { parse, stringify } from "yaml";
import { confirm } from "@inquirer/prompts";
import { runAllowFailure, runInteractiveChecked, shellEscape } from "../lib/common";
import { lxcArgs, lxcCommand, readInstance, instanceType, record, vmCapability, type InstanceType, type LxdInstance } from "../lib/lxd-instance";
import { checkedCommand, completeSnapshot, verifyHeldSnapshots, instanceComponents, instanceStorage, physicalZfsRoot, withSnapshotHolds, withIndependentFullStream, type InstanceStorage, type StorageComponent } from "../lib/lxd-storage";
import { selectS3Chain, promoteBackupSet, stageBackupSet } from "../lib/s3-backup-sets";
import { withBackupLock } from "../lib/backup-job";
import { stageLegacyBackup } from "../terrarium-zfs-reconstruct";
import { assertNewRestoreTargetIsUnused, checkImportedCopy, checkRestoreTarget, rootPool, volumeIdentity, withStagedRestore } from "../lib/restore-target";
import { prepareVmGuestIdentity, quarantineVm, sanitizeInstanceHostState, ensureQuarantineAcl } from "../lib/guest-identity";
import { rewriteRecoveredBackupMetadata, relocateRecoveredStorage } from "../lib/recovery-metadata";
import { prepareRootfsDirectoryForLxdRecover, mountRootfsDatasetForLxdRecover } from "../lib/recovery-rootfs";

type RestoreSet = { components: StorageComponent[]; stagingRoot: string; point: string };

async function optionalInstance(name: string): Promise<LxdInstance | undefined> {
  const result = await runAllowFailure(lxcArgs("query", `/1.0/instances/${encodeURIComponent(name)}?project=default`), { timeoutMs: 15_000 });
  if (result.exitCode === 0) return readInstance(name);
  if (/not found|404/i.test(result.stderr + result.stdout)) return undefined;
  throw new Error(`Cannot inspect restore target ${name}: ${result.stderr.trim()}`);
}

export async function resolveRestoreStorage(name: string, pool: string): Promise<InstanceStorage> {
  const instance = await optionalInstance(name);
  if (instance) {
    const host = await vmCapability();
    if (host.clustered && instance.location !== host.member) throw new Error(`${name} is on ${instance.location}; restore it on that member`);
    return instanceStorage(instance);
  }
  const root = await physicalZfsRoot(pool);
  const matches: InstanceStorage[] = [];
  for (const type of ["container", "virtual-machine"] as const) {
    const components = instanceComponents(root, type, name);
    if ((await runAllowFailure(["zfs", "list", "-H", components[0]!.dataset])).exitCode === 0) matches.push({ pool, root, type, components });
  }
  if (matches.length !== 1) throw new Error(`${name}: expected one local instance dataset, found ${matches.length}`);
  return matches[0]!;
}

export async function stageLocal(storage: InstanceStorage, at: string, review?: { id: string; uuid?: string }): Promise<RestoreSet> {
  const snapshots = await completeSnapshot(storage, at);
  if (review) assertApproval(review.id, planId("point", [review.uuid, snapshots]));
  if (!snapshots.length) throw new Error(`No complete local snapshot set matches ${at || "the requested instance"}`);
  await reportStagingSpace(storage.root,storage.components);
  const stagingRoot = `${storage.root}/terrarium-restore-${randomUUID()}`;
  await checkedCommand(["zfs", "create", "-o", "mountpoint=none", stagingRoot]);
  const components = storage.components.map((part) => ({ role: part.role, dataset: `${stagingRoot}/${part.role}` }));
  try {
    await withSnapshotHolds(snapshots.map((part) => part.snapshot), async () => {
      await verifyHeldSnapshots(snapshots);
      for (const snapshot of snapshots) {
        const target = components.find((part) => part.role === snapshot.role)!;
        await withIndependentFullStream(snapshot, storage.root, async (send) => {
          await checkedCommand(["bash", "-c", `set -o pipefail; ${send.map(shellEscape).join(" ")} | zfs receive -u ${snapshot.role === "filesystem" ? "-o mountpoint=none " : "-o volmode=none "}${shellEscape(target.dataset)}`]);
        });
        const guid = (await checkedCommand(["zfs", "get", "-H", "-p", "-o", "value", "guid", `${target.dataset}@${snapshot.snapshot.split("@")[1]}`])).trim();
        if (guid !== snapshot.guid) throw new Error(`${target.dataset}: local snapshot GUID mismatch`);
        await checkedCommand(["zfs", "set", `org.terrarium:source-txg=${snapshot.txg}`, `${target.dataset}@${snapshot.snapshot.split("@")[1]}`]);
      }
    });
    return { components, stagingRoot, point:snapshots[0]!.snapshot };
  } catch (error) {
    const result = await runAllowFailure(["zfs", "destroy", "-r", stagingRoot]);
    if (result.exitCode) throw new Error(`${error}. Cleanup failed at ${stagingRoot}`);
    throw error;
  }
}

function storageMountPath(pool: string, type: InstanceType, name: string): string {
  const root = existsSync("/var/snap/lxd/common/lxd/storage-pools") ? "/var/snap/lxd/common/lxd/storage-pools" : "/var/lib/lxd/storage-pools";
  return join(root, pool, type === "virtual-machine" ? "virtual-machines" : "containers", name);
}

export async function inspectStagedMetadata(staged: RestoreSet, type: InstanceType, source: string, target: string, pool: string, asNew:boolean, drill?:string): Promise<{ architecture: string; restoreId?: string }> {
  const path = join(process.env.TERRARIUM_STATE_DIR ?? "/var/lib/terrarium", "restore", randomUUID());
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const filesystem = staged.components.find((part) => part.role === "filesystem")!.dataset;
  await checkedCommand(["zfs", "set", "mountpoint=legacy", filesystem]);
  await checkedCommand(["mount", "-t", "zfs", filesystem, path]);
  try {
    const metadata = record(parse(readFileSync(join(path, "backup.yaml"), "utf8")), "LXD recovery metadata");
    if (metadata.version !== undefined && metadata.version !== 2) throw new Error(`Unsupported LXD recovery metadata version ${metadata.version}`);
    const instance = record(metadata.instance ?? metadata.container, "recovered instance");
    if (instance.name !== source) throw new Error(`Snapshot metadata belongs to ${instance.name}, expected ${source}`);
    const metadataType = instance.type === undefined && type === "container" ? "container" : instanceType(instance.type);
    if (metadataType !== type) throw new Error("Snapshot metadata and storage component type disagree");
    if (type === "container" && (await runAllowFailure(["zfs", "list", "-H", `${filesystem}/rootfs`])).exitCode !== 0) prepareRootfsDirectoryForLxdRecover(path);
    const host = await vmCapability();
    const destinationPool = record(JSON.parse(await lxcCommand(["query", `/1.0/storage-pools/${encodeURIComponent(pool)}${host.clustered ? `?target=${encodeURIComponent(host.member)}` : ""}`])), "destination pool");
    const restoreId = asNew && !drill ? randomUUID() : undefined;
    let rewritten = relocateRecoveredStorage(metadata, destinationPool, host.member);
    if (asNew) {
      rewritten = rewriteRecoveredBackupMetadata(rewritten, source, target, restoreId);
      if (drill) {
        isolateDrillMetadata(rewritten, drill);
      } else if (type === "virtual-machine") {
        await ensureQuarantineAcl();
        const guest = record(rewritten.instance, "recovery instance");
        const config = record(guest.config, "recovery config");
        const devices = record(guest.devices, "recovery devices");
        const expanded = record(guest.expanded_devices ?? guest.devices, "expanded recovery devices");
        const saved = [];
        for (const [name, value] of Object.entries(expanded)) {
          const device = record(value, "recovery NIC");
          if (device.type !== "nic") continue;
          if (typeof device.network !== "string") throw new Error(`${name}: restore-as-new requires an OVN NIC for identity quarantine`);
          const network = record(JSON.parse(await lxcCommand(["query", `/1.0/networks/${encodeURIComponent(device.network)}?project=default`])), "recovery network");
          if (network.type !== "ovn") throw new Error(`${name}: restore-as-new requires OVN quarantine support`);
          saved.push({ name, original: device });
          devices[name] = { ...device, "security.acls": "terrarium-clone-quarantine", "security.acls.default.ingress.action": "drop", "security.acls.default.egress.action": "drop" };
        }
        config["user.terrarium.quarantined-nics"] = JSON.stringify(saved);
        guest.config = config;
        guest.devices = devices;
      }
    }
    writeFileSync(join(path, "backup.yaml"), stringify(rewritten));
    return { architecture: String(instance.architecture ?? ""), restoreId };
  } finally {
    await checkedCommand(["umount", path]);
    rmSync(path, { recursive: true });
  }
}

async function mountRestoredFilesystem(pool: string, type: InstanceType, name: string, components: StorageComponent[]): Promise<void> {
  const filesystem = components.find((part) => part.role === "filesystem")!.dataset;
  const path = storageMountPath(pool, type, name);
  mkdirSync(path, { recursive: true });
  await checkedCommand(["zfs", "set", "mountpoint=legacy", filesystem]);
  await checkedCommand(["mount", "-t", "zfs", filesystem, path]);
  if (type === "container") {
    const rootfs = `${filesystem}/rootfs`;
    if ((await runAllowFailure(["zfs", "list", "-H", rootfs])).exitCode === 0) await mountRootfsDatasetForLxdRecover(rootfs, join(path, "rootfs"));
    else prepareRootfsDirectoryForLxdRecover(path);
  }
}

export async function prepareImportedFilesystem(pool:string,type:InstanceType,target:string,targets:StorageComponent[]) {
  // LXD must mount VM metadata inside its own mount namespace.
  if (type === "container" && (await runAllowFailure(["zfs","list","-H",targets[0]!.dataset+"/rootfs"])).exitCode === 0) {
    await mountRestoredFilesystem(pool,type,target,targets);
  }
}

async function executeRestore(source:string, target:string, storage:InstanceStorage, existing:LxdInstance|undefined, stage:()=>Promise<RestoreSet>) {
  const {pool,root,type} = storage;
  const host = await vmCapability();
  const targets = instanceComponents(root,type,target);
  const checkAvailable = () => assertNewRestoreTargetIsUnused(target, targets.map(part => part.dataset));
  if (type === "virtual-machine" && !host.available) throw new Error(host.reason);
  if (existing) {
    if (host.clustered && existing.location !== host.member) throw new Error(`Restore ${target} on ${existing.location}`);
    if (existing.type !== type) throw new Error("Backup and target types differ");
    checkRestoreTarget(existing,existing);
  } else await checkAvailable();
  const before = existing ? await volumeIdentity(targets) : "";
  const staged = await stage();
  await withStagedRestore(staged.stagingRoot, async beginPromotion => {
    const metadata = await inspectStagedMetadata(staged,type,source,target,pool,!existing);
    if (metadata.architecture && !host.architectures.includes(metadata.architecture)) throw new Error(`This host cannot run restored ${metadata.architecture} instances`);
    if (existing) {
      if (existing.architecture !== metadata.architecture) throw new Error("Restore architecture does not match the existing instance");
      const used = (await checkedCommand(["zfs","list","-H","-o","used",staged.stagingRoot])).trim();
      const prompt = `Restore ${staged.point} to ${target} on ${host.member} (${used} staged)? This stops the guest until manually restarted. Previous disks stay at ${staged.stagingRoot}.`;
      if (!(await confirm({message:prompt, default:false}))) throw new Error("operation cancelled");
      const current = await readInstance(target);
      checkRestoreTarget(existing,current);
      if (before !== await volumeIdentity(targets)) throw new Error("Root volume changed during restore");
      if (current.status.toLowerCase() === "running") await lxcCommand(["stop",target,"--timeout","60"], {timeoutMs:90_000});
      checkRestoreTarget(existing,await readInstance(target),true);
      if (before !== await volumeIdentity(targets) || root !== await physicalZfsRoot(pool)) throw new Error("Storage changed before replacement");
    } else await checkAvailable();
    beginPromotion();
    await promoteBackupSet(staged,targets,!!existing);
    await prepareImportedFilesystem(pool,type,target,targets);
    if (!existing) {
      console.log(`Prepared ${target} (${type}) from ${staged.point} in LXD pool ${pool}. Select this pool and import the instance in the following LXD recovery dialog.`);
      await runInteractiveChecked([process.env.TERRARIUM_LXD_BIN ?? "/snap/bin/lxd", "recover"]);
      const imported = await readInstance(target);
      const expected = { name: target, type, pool, restoreId: metadata.restoreId, member: host.clustered ? host.member : undefined };
      checkImportedCopy(imported, expected);
      await sanitizeInstanceHostState(target);
      if (type === "virtual-machine") {
        const saved = await quarantineVm(await readInstance(target));
        await prepareVmGuestIdentity(target,false,saved);
      }
      const prepared = await readInstance(target);
      checkImportedCopy(prepared, expected);
      const uuid = imported.config["volatile.uuid"];
      if (uuid && prepared.config["volatile.uuid"] !== uuid) throw new Error("Recovered instance changed during preparation");
      await lxcCommand(["config", "unset", target, "user.terrarium.restore-id"]);
    } else {
      await checkedCommand(["zfs","set",`org.terrarium:retained=${target}:${existing.config["volatile.uuid"]}:${before}`,staged.stagingRoot]);
    }
    console.log(`Restored ${target} (${type}) from ${staged.point}. Start it with lxc start ${target}`);
  });
}

export async function restoreLocalSet(instance:string, at:string, newName:string, pool:string, recoveryId?: string) {
  await withBackupLock(async () => {
    const storage = await resolveRestoreStorage(instance,pool);
    const existing = newName ? undefined : await readInstance(instance);
    await executeRestore(instance,newName || instance,storage,existing,()=>stageLocal(storage,at,
      recoveryId ? { id: recoveryId, uuid: existing?.config["volatile.uuid"] } : undefined));
  });
}

export async function restoreS3Set(config:Record<string,unknown>, instance:string, at:string, newName:string, pool:string, legacy=false, recoveryId?:string) {
  await withBackupLock(async () => {
    const existing = newName ? undefined : await readInstance(instance);
    if (existing && !existing.config["volatile.uuid"]) throw new Error("Restore target has no instance UUID");
    const chain = legacy ? [] : await selectS3Chain(config,instance,at,existing?.config["volatile.uuid"]);
    if (recoveryId) assertApproval(recoveryId, planId("point", [existing?.config["volatile.uuid"], chain]));
    const selected = chain.at(-1);
    const restorePool = existing ? rootPool(existing) : pool;
    const root = await physicalZfsRoot(restorePool);
    const type = selected?.instance_type ?? "container";
    const storage = {type,pool:restorePool,root,components:instanceComponents(root,type,newName || instance)};
    await executeRestore(instance,newName || instance,storage,existing,async () => {
      if (legacy) return stageLegacyBackup(instance,at,root);
      if (!selected) throw new Error("Missing selected manifest");
      const staged = await stageBackupSet(config,chain,selected,root);
      return {...staged,point:selected.id};
    });
  });
}
