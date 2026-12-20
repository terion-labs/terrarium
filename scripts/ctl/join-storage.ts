import { lxcArgs, record } from "../lib/lxd-instance";
import { assertPoolIdentity, localPool, lxdEnvironment, savedPool, storageCommand, verifyLxdPool, type PoolIdentity } from "../lib/local-pool";

// LXD creates these filesystem containers even on an unused ZFS pool.
// An unexpected dataset, zvol, bookmark or snapshot requires operator review.
function requireEmptyDatasets(pool: string, output: string): void {
  const allowed = new Set([pool, pool + "/deleted"]);
  for (const name of ["containers", "virtual-machines", "custom", "images", "buckets"]) {
    allowed.add(pool + "/" + name);
    allowed.add(pool + "/deleted/" + name);
  }
  for (const row of output.split("\n")) {
    const [name, type, extra] = row.split("\t");
    if (extra !== undefined || type !== "filesystem" || !allowed.delete(name)) {
      throw new Error(`Cluster join requires empty ZFS storage. Inspect ${name || pool} before continuing.`);
    }
  }
  if (allowed.has(pool)) throw new Error("Missing root dataset in ZFS inventory.");
}

export async function preflightJoinStorage(pool: string, run = storageCommand, saved = savedPool(), joiner = false): Promise<PoolIdentity> {
  if (!saved) throw new Error("Missing local pool identity. Inspect trm storage verify and run it with --remember before joining.");
  const identity = await localPool(pool, run);
  assertPoolIdentity(identity, saved);
  const env = joiner ? await lxdEnvironment(run) : await verifyLxdPool(pool, run);
  if (env.server_clustered !== false) throw new Error("Cluster join requires a standalone LXD server.");
  const query = async (url: string): Promise<unknown[]> => {
    const items = JSON.parse(await run(lxcArgs("query", "/1.0/" + url)));
    if (!Array.isArray(items)) throw new Error("Invalid LXD inventory for " + url);
    return items;
  };
  const pools = await query("storage-pools");
  if (joiner) {
    if (pools.length !== 0) throw new Error("An empty joining member must have no registered LXD storage pools.");
  } else if (pools.length !== 1 || pools[0] !== "/1.0/storage-pools/" + encodeURIComponent(pool)) {
    throw new Error("Cluster join requires exactly one local Terrarium pool.");
  }
  const paths = ["instances"];
  if (!joiner) paths.push("storage-pools/" + encodeURIComponent(pool) + "/volumes");
  for (const path of paths) {
    const items = await query(path + "?recursion=1&all-projects=true");
    if (items.length) {
      const list = items.map(item => {
        const entry = record(item, "LXD " + path);
        return `${entry.project || "default"}/${entry.name || "unknown"}`;
      });
      throw new Error(`Cluster join requires an empty server. Found ${path}: ${list.join(", ")}. Use a fresh joining host without a local IdP.`);
    }
  }
  const datasets = await run(["zfs", "list", "-Hr", "-t", "all", "-o", "name,type", pool]);
  if (joiner && datasets !== pool + "\tfilesystem") throw new Error("A prepared joining pool must contain only its empty root dataset.");
  requireEmptyDatasets(pool, datasets);
  return identity;
}
