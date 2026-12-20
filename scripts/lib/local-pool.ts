import { existsSync, readFileSync } from "node:fs";
import { runAllowFailure, writeIfChanged } from "./common";
import { lxcArgs, record } from "./lxd-instance";

export const DEFAULT_POOL = "terrarium";
export const POOL_DIR = "/var/lib/terrarium/storage";
const IDENTITY_FILE = POOL_DIR + "/identity.json";

export type PoolIdentity = { pool: string; guid: string; source: string; partuuid: string };
export type StorageCommand = (args: string[]) => Promise<string>;

export const storageCommand: StorageCommand = async (args) => {
  const result = await runAllowFailure(args, { timeoutMs: 60_000, env: { LC_ALL: "C" } });
  if (result.exitCode) throw new Error(`${args.slice(0, 2).join(" ")} failed: ${result.stderr.trim() || result.exitCode}`);
  return result.stdout.trim();
};

export function savedPool(): PoolIdentity | null {
  if (!existsSync(IDENTITY_FILE)) return null;
  const data = JSON.parse(readFileSync(IDENTITY_FILE, "utf8"));
  if (!data?.pool || !data.guid || !data.source || typeof data.partuuid !== "string") {
    throw new Error(`Invalid storage identity in ${IDENTITY_FILE}. Inspect the local pool before retrying.`);
  }
  return data;
}

// Physical storage is local to this member. Never copy a seed member's GUID through dqlite.
export function rememberPool(identity: PoolIdentity): void {
  writeIfChanged(IDENTITY_FILE, JSON.stringify(identity) + "\n", { mode: 0o600, directoryMode: 0o700 });
}

export async function activePools(run: StorageCommand): Promise<Map<string, string>> {
  // A failed per-pool probe cannot distinguish an absent pool from a broken command.
  const output = await run(["zpool", "list", "-Hp", "-o", "name,guid,health"]);
  const pools = new Map<string, string>();
  for (const row of output ? output.split("\n") : []) {
    const fields = row.split(/\s+/);
    if (fields.length !== 3 || !/^\d+$/.test(fields[1]) || pools.has(fields[0])) {
      throw new Error("Unrecognized zpool list response. No storage changes made.");
    }
    if (fields[2] !== "ONLINE") throw new Error(`Pool ${fields[0]} is ${fields[2]}. Check zpool status before continuing.`);
    pools.set(fields[0], fields[1]);
  }
  return pools;
}

export async function importedCandidates(run: StorageCommand): Promise<string[]> {
  const outputs = [await run(["zpool", "import"])];
  if (existsSync(POOL_DIR)) outputs.push(await run(["zpool", "import", "-d", POOL_DIR]));
  return outputs.flatMap((output) => {
    if (!output || output === "no pools available to import") return [];
    const names = Array.from(output.matchAll(/^\s*pool:\s*(\S+)\s*$/gm), match => match[1]);
    if (!names.length) throw new Error("Unrecognized zpool import response. Inspect storage manually.");
    return names;
  });
}

export function singleVdev(status: string): string {
  const leaves = status.split("\n").map(line => line.trim().split(/\s+/)).filter(([path]) => path.startsWith("/"));
  if (leaves.length !== 1 || leaves[0][1] !== "ONLINE") {
    throw new Error("Expected exactly one online Terrarium vdev. Inspect zpool status -LP.");
  }
  return leaves[0][0];
}

export async function localPool(pool: string, run: StorageCommand): Promise<PoolIdentity> {
  const guid = (await activePools(run)).get(pool);
  if (!guid) {
    const candidates = await importedCandidates(run);
    throw new Error(`Pool ${pool} is not imported. Discovery found ${candidates.join(", ") || "no importable pools"}. Verify the device and import the original pool before retrying. No storage was initialized.`);
  }
  const source = singleVdev(await run(["zpool", "status", "-LP", pool]));
  if (source === `${POOL_DIR}/${pool}.img`) return { pool, guid, source, partuuid: "" };
  if (!source.startsWith("/dev/")) throw new Error(`Unexpected vdev ${source} for ${pool}`);
  const partuuid = await run(["lsblk", "-dnro", "PARTUUID", source]);
  if (!/^[a-f\d-]+$/i.test(partuuid)) throw new Error(`Unable to verify PARTUUID on ${source}`);
  return { pool, guid, source, partuuid };
}

export function assertPoolIdentity(current: PoolIdentity, expected: PoolIdentity): void {
  if (current.pool !== expected.pool || current.guid !== expected.guid || current.partuuid !== expected.partuuid ||
      (!current.partuuid && current.source !== expected.source)) {
    throw new Error(`Pool identity changed. Expected ${expected.pool} GUID ${expected.guid} on ${expected.source}, found ${current.pool} GUID ${current.guid} on ${current.source}. Inspect zpool status -LP.`);
  }
}

export async function lxdEnvironment(run: StorageCommand) {
  const host = record(JSON.parse(await run(lxcArgs("query", "/1.0"))), "LXD server");
  return record(host.environment, "LXD environment");
}

export async function verifyLxdPool(pool: string, run: StorageCommand, environment?: Record<string, unknown>) {
  const env = environment ?? await lxdEnvironment(run);
  if (typeof env.server_clustered !== "boolean" || (env.server_clustered && (typeof env.server_name !== "string" || !env.server_name))) {
    throw new Error("Cannot identify the local LXD member for storage verification.");
  }
  const target = env.server_clustered === true ? `?target=${encodeURIComponent(String(env.server_name))}` : "";
  const storage = record(JSON.parse(await run(lxcArgs("query", `/1.0/storage-pools/${encodeURIComponent(pool)}${target}`))), "LXD pool");
  const config = record(storage.config, "LXD pool configuration");
  if (storage.name !== pool || storage.driver !== "zfs" || config["zfs.pool_name"] !== pool || config.source !== pool ||
      (storage.status !== undefined && storage.status !== "Created")) {
    throw new Error(`The local LXD pool does not own ZFS pool ${pool}. Check lxc storage show ${pool}.`);
  }
  return env;
}

export async function verifyStorage(pool: string, remember = false, run = storageCommand, saved = savedPool()): Promise<PoolIdentity> {
  const current = await localPool(pool, run);
  if (saved) assertPoolIdentity(current, saved);
  else {
    // Before the first upgrade from an unrecorded installation the existing LXD
    // registration is independent evidence that this member owns the pool.
    await verifyLxdPool(pool, run);
    if (remember) rememberPool(current);
  }
  return current;
}
