import { runAllowFailure } from "./common";
import { lxcArgs, type LxdInstance } from "./lxd-instance";
import { checkedCommand, type StorageComponent } from "./lxd-storage";

export async function assertNewRestoreTargetIsUnused(instance: string, datasets: string | string[], run = runAllowFailure) {
  const check = await run(lxcArgs("query", `/1.0/instances/${encodeURIComponent(instance)}?project=default`), { timeoutMs: 15_000 });
  if (!check.exitCode) throw new Error(`restore target instance '${instance}' already exists`);
  if (!/not found|404/i.test(check.stderr + check.stdout))
    throw new Error(`Cannot inspect restore target ${instance}: ${check.stderr}`);
  for (const dataset of [datasets].flat()) {
    const probe = await run(["zfs", "list", "-H", dataset], { timeoutMs: 15_000 });
    if (!probe.exitCode) throw new Error(`restore target dataset '${dataset}' already exists`);
    if (!/dataset does not exist|not found/i.test(probe.stderr)) throw new Error(`Cannot inspect ${dataset}: ${probe.stderr}`);
  }
}

export function rootPool(instance: LxdInstance) {
  const pool = Object.values(instance.expanded_devices).find((device) => device.type === "disk" && device.path === "/")?.pool;
  if (!pool) throw new Error(`${instance.name} has no root pool`);
  return pool;
}

/** The recovery dialog can be left open while an unrelated guest takes the target name. */
export function checkImportedCopy(
  guest: LxdInstance,
  expected: { name: string; type: LxdInstance["type"]; pool: string; member?: string; restoreId?: string }
) {
  if (
    !expected.restoreId ||
    guest.name !== expected.name ||
    guest.type !== expected.type ||
    guest.config["user.terrarium.restore-id"] !== expected.restoreId ||
    guest.status.toLowerCase() !== "stopped" ||
    guest.expanded_config["boot.autostart"] !== "false" ||
    (expected.member !== undefined && guest.location !== expected.member) ||
    rootPool(guest) !== expected.pool
  ) {
    throw new Error("Cannot confirm ownership of the recovered copy " + expected.name + ". Inspect the imported guest before retrying");
  }
}

export function checkRestoreTarget(expected: LxdInstance, current: LxdInstance, stopped = false) {
  const uuid = expected.config["volatile.uuid"];
  if (
    !uuid ||
    current.config["volatile.uuid"] !== uuid ||
    current.type !== expected.type ||
    current.architecture !== expected.architecture ||
    current.location !== expected.location ||
    (!stopped && current.status.toLowerCase() !== expected.status.toLowerCase()) ||
    rootPool(current) !== rootPool(expected)
  ) {
    throw new Error(`Restore target ${expected.name} changed. Refusing disk replacement`);
  }
  if (!(stopped ? ["stopped"] : ["running", "stopped"]).includes(current.status.toLowerCase())) {
    throw new Error(`Restore target ${expected.name} is ${current.status}. Refusing disk replacement`);
  }
}

export async function volumeIdentity(components: StorageComponent[]) {
  const ids = await Promise.all(
    components.map(async (part) => {
      const guid = (await checkedCommand(["zfs", "get", "-H", "-p", "-o", "value", "guid", part.dataset])).trim();
      if (!/^\d+$/.test(guid)) throw new Error(`Missing volume identity for ${part.dataset}`);
      return guid;
    })
  );
  return ids.join(",");
}

/** Ownership ends as soon as promotion can put original disks inside the staging tree. */
export async function withStagedRestore<T>(
  root: string,
  work: (beginPromotion: () => void) => Promise<T>,
  run = runAllowFailure
): Promise<T> {
  let promoting = false;
  let result: T;
  try {
    result = await work(() => {
      promoting = true;
    });
  } catch (error) {
    if (promoting)
      throw new Error(`${error}. Promotion started. Inspect the target and any previous disks at ${root} before retrying`);
    const result = await run(["zfs", "destroy", "-r", root]);
    if (result.exitCode) throw new Error(`${error}. Could not clean staging at ${root}: ${result.stderr.trim()}`);
    throw error;
  }
  if (!promoting) {
    const cleanup = await run(["zfs", "destroy", "-r", root]);
    if (cleanup.exitCode) throw new Error(`Could not clean verification copy at ${root}: ${cleanup.stderr.trim()}`);
  }
  return result;
}
