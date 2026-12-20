import { randomUUID } from "node:crypto";
import { backupChain, parseBackupManifest, type BackupComponent, type BackupManifest } from "./backup-manifest";
import { type SnapshotComponent } from "./lxd-storage";
import { MissingBackup, type S3Catalog } from "./s3-catalog";

type ExportInput = Pick<BackupManifest, "installation" | "instance" | "instance_uuid" | "instance_type" | "architecture" | "pool"> & {
  snapshots: SnapshotComponent[];
  checkpoint?: string;
};
type Prepare = (parent: BackupManifest | undefined, key: (snapshot: SnapshotComponent) => string) => Promise<BackupComponent[]>;

const MAX_CHAIN = 24;

export function backupIdentity(input: ExportInput) {
  for (const value of [input.installation, input.instance, input.instance_uuid]) {
    if (!value || value === "." || value === ".." || !/^[a-zA-Z0-9_.:-]+$/.test(value)) throw new Error("Invalid backup identity");
  }
  return `${input.installation}/default/${input.instance}/${input.instance_uuid}`;
}

/** Only the conditional creation of the manifest commits a generation. Unpublished streams are never reused. */
export async function publishSnapshotSet(
  catalog: S3Catalog,
  input: ExportInput,
  retained: (parent: BackupManifest) => Promise<boolean>,
  prepare: Prepare,
  now = Date.now
): Promise<BackupManifest> {
  const { snapshots, checkpoint, ...source } = input;
  const snapshot = snapshots[0]!.snapshot.split("@")[1]!;
  const identity = backupIdentity(input);
  const id = `${identity}/${snapshot}`;
  const reuse = async (existing: BackupManifest) => {
    if (
      existing.instance_type !== input.instance_type ||
      existing.architecture !== input.architecture ||
      existing.components.length !== snapshots.length ||
      !snapshots.every((part) => existing.components.some((previous) => previous.role === part.role && previous.guid === part.guid))
    ) {
      throw new Error(
        `Snapshot name ${snapshot} was reused with different contents. Create a uniquely named snapshot before exporting`
      );
    }
    await catalog.chain(existing, true);
    return existing;
  };
  // A rollback can make the live suffix older than the local checkpoint.
  const existing = await catalog.get(id);
  if (existing) return reuse(existing);

  const previous = checkpoint?.startsWith(identity + "/") ? checkpoint : (await catalog.keys(identity))[0]?.id;
  const candidate = previous ? await catalog.get(previous) : undefined;
  let chain: BackupManifest[] = [];
  if (
    candidate &&
    candidate.instance_type === input.instance_type &&
    candidate.architecture === input.architecture &&
    (await retained(candidate))
  ) {
    if (Date.parse(candidate.created_at) > now() + MAX_CHAIN)
      throw new Error("Backup parent timestamp is in the future. Check the host clock");
    try {
      chain = await catalog.chain(candidate, true, MAX_CHAIN - 1);
    } catch (error) {
      if (!(error instanceof MissingBackup)) throw error;
      console.warn(`${input.instance}: ${error.message}. Starting a new baseline`);
    }
  }

  const generation = randomUUID();
  const parent = chain.at(-1);
  const components = await prepare(parent, (part) => `${catalog.s3.prefix}/streams-v3/${id}/${generation}/${part.role}.zfs.zst`);
  const manifest = parseBackupManifest({
    ...source,
    version: 3,
    id,
    project: "default",
    snapshot,
    generation,
    snapshot_created: snapshots[0]?.created,
    created_at: new Date(Math.max(now(), parent ? Date.parse(parent.created_at) + 1 : 0)).toISOString(),
    parent: parent?.id ?? null,
    components
  });
  backupChain([...chain, manifest], manifest);
  const winner = await catalog.publish(manifest);
  return winner.generation === generation ? winner : reuse(winner);
}
