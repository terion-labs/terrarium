import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { freshBackup } from "../lib/backup-coverage";
import { withBackupLock } from "../lib/backup-job";
import { configString } from "../lib/common";
import { bootDrill } from "../lib/drill";
import { completeSnapshot, instanceComponents, physicalZfsRoot } from "../lib/lxd-storage";
import { assertNewRestoreTargetIsUnused, withStagedRestore } from "../lib/restore-target";
import { privateWorkDirectory, promoteBackupSet, stageBackupSet } from "../lib/s3-backup-sets";
import { S3Catalog, s3Connection } from "../lib/s3-catalog";
import { inspectStagedMetadata, prepareImportedFilesystem, resolveRestoreStorage, stageLocal } from "./restore-set";
import { guestExecutable } from "./snapshot";

type Options = { source?: string; at?: string; level?: string; check?: string; maxAge?: string };

export function validateDrill({ level = "catalog", check, source = "local", maxAge }: Options) {
  if (!["catalog", "stream", "boot", "application"].includes(level))
    throw new Error("Choose --level catalog, stream, boot or application");
  if (source !== "local" && source !== "s3") throw new Error("Verification supports local and versioned S3 sets");
  if (level === "application") guestExecutable(check);
  else if (check !== undefined) throw new Error("--check requires --level application");
  if (maxAge !== undefined && (!Number.isFinite(Number(maxAge)) || Number(maxAge) <= 0))
    throw new Error("--max-age must be positive hours");
  return { boot: level === "boot" || level === "application", level, source };
}

export async function verifyRecovery(instance: string, config: Record<string, unknown>, options: Options) {
  const { boot, level, source } = validateDrill(options);
  const start = Date.now();
  const pool = configString(config, "terrarium_lxd_pool_name", "terrarium");
  const at = options.at ?? "";
  await withBackupLock(async () => {
    const local = source === "local" ? await resolveRestoreStorage(instance, pool) : undefined;
    const snapshots = local ? await completeSnapshot(local, at) : [];
    if (local && !snapshots.length) throw new Error("No matching complete local restore point");
    const getChain = async () => {
      const work = privateWorkDirectory();
      try {
        const catalog = new S3Catalog(s3Connection(config), work);
        const chain = await catalog.select(instance, at);
        if (level === "catalog") {
          for (const manifest of chain) await Promise.all(manifest.components.map((part) => catalog.verifyStream(part)));
        }
        return chain;
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    };
    const chain = local ? [] : await getChain();
    const manifest = chain.at(-1);
    const point = manifest?.id ?? snapshots[0]!.snapshot;
    const created = manifest?.snapshot_created ?? manifest?.created_at ?? snapshots[0]?.created;
    if (options.maxAge && !freshBackup(created, Number(options.maxAge) * 3_600_000)) {
      throw new Error(`Restore point ${point} is older than ${options.maxAge} hours or has an invalid timestamp`);
    }
    if (level !== "catalog") {
      const root = local?.root ?? (await physicalZfsRoot(pool));
      const type = local?.type ?? manifest!.instance_type;
      const token = randomUUID();
      const target = boot ? "trm-drill-" + token : instance;
      const targets = instanceComponents(root, type, target);
      if (boot)
        await assertNewRestoreTargetIsUnused(
          target,
          targets.map((part) => part.dataset)
        );
      const staged = local ? await stageLocal(local, point) : { ...(await stageBackupSet(config, chain, manifest!, root)), point };
      await withStagedRestore(staged.stagingRoot, async (promote) => {
        await inspectStagedMetadata(staged, type, instance, target, local?.pool ?? pool, boot, boot ? token : undefined);
        if (!boot) return;
        await assertNewRestoreTargetIsUnused(
          target,
          targets.map((part) => part.dataset)
        );
        promote();
        await promoteBackupSet(staged, targets, false);
        try {
          await prepareImportedFilesystem(local?.pool ?? pool, type, target, targets);
          await bootDrill(target, token, options.check);
        } catch (error) {
          throw new Error(`${error}. Inspect drill copy ${target} in ${root}`);
        }
      });
    }
    console.log(`Verified ${source} ${point} at level ${level} in ${Date.now() - start} ms`);
  });
}
