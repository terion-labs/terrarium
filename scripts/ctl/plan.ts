import { isReleaseRef } from "../lib/release-ref";
import { hostname } from "node:os";
import { configString } from "../lib/common";
import { configRevision, decodeConfig, readConfigSnapshot } from "../lib/config-store";
import { DEFAULT_POOL, storageCommand, verifyStorage, type PoolIdentity } from "../lib/local-pool";
import { planStorage } from "../lib/storage-plan";
import { readInstance } from "../lib/lxd-instance";
import { completeSnapshot } from "../lib/lxd-storage";
import { selectS3Chain } from "../lib/s3-backup-sets";
import { assertApproval, installPlanId, planId } from "../lib/approval";
import { readProxyPlan } from "../terrarium-traefik-sync";
import { preflightJoinStorage } from "./join-storage";
import { resolveRestoreStorage } from "./restore-set";
import { rootPool } from "../lib/restore-target";
import { cliOption, CONFIG_PATH } from "./context";
import { endpoints } from "./health";

type Options = Record<string, unknown>;
type Config = Record<string, unknown>;
type ProxyPlan = Awaited<ReturnType<typeof readProxyPlan>>;
type Plan = {
  version: 1;
  operation: string;
  host: string;
  id: string;
  impact: string;
  recovery: string;
  changes: Record<string, unknown> & { storage?: PoolIdentity | Awaited<ReturnType<typeof planStorage>> };
  availableBytes?: string;
  revision?: string;
  point?: string;
  recoveryId?: string;
};

const impact: Record<string, [string, string]> = {
  install: ["Initialize or reuse local storage. Installation may change SSH and network services.",
    "Creating a pool on a block device is irreversible. This approval covers storage and joiner mode only."],
  join: ["Replace local LXD membership, profiles and network settings. Existing pool data must be empty.",
    "Membership and peer changes require manual recovery. Keep console access."],
  reconfigure: ["Reconcile host and management services. Service restarts can interrupt access.",
    "Keep console access. Reapplying saved settings cannot undo database migrations."],
  update: ["Stage the selected release and switch the installed runtime. Reconciliation may restart services.",
    "Automatic rollback covers the runtime only. Protect host state and provider databases separately."],
  proxy: ["Publish routes and reconcile firewall rules. Static listener changes can restart Traefik.",
    "Publication failure restores proxy files. Backend and auth preparation may need another sync."],
  restore: ["Stage an independent copy. Replacing an existing guest requires stopping it.",
    "An existing root is retained for recovery. A new copy starts isolated. Verify before retiring data."]
};

export function proxyReview(plan: ProxyPlan, config: Config) {
  return {
    id: planId("proxy", [config, plan]),
    changes: {
      generation: plan.probeHost, open: plan.firewall.add, close: plan.firewall.remove,
      backends: plan.changes.map(({ entry, operation }) => ({
        operation, instance: entry.containerName, listen: entry.hostPort, target: entry.targetPort, protocol: entry.proto
      })),
      retire: plan.stale.map(entry => entry.deviceName),
      managedAuth: plan.authProfiles.map(profile => profile.host),
      ingress: plan.ingress
    }
  };
}

function restoreRequest(options: Options) {
  const instance = cliOption(options, "instance") ?? "";
  const target = cliOption(options, "asNew", ["as-new"]);
  const source = cliOption(options, "source") ?? "local";
  const at = cliOption(options, "at") ?? "";
  for (const name of [instance, target ?? instance]) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(name)) throw new Error("Provide a valid --instance and optional --as-new");
  }
  if (!["local", "s3"].includes(source)) throw new Error("Restore plans require a local or versioned S3 point");
  return { instance, target, source, at };
}

async function restoreReview(config: Config, pool: string, options: Options) {
  const { instance, target, source, at } = restoreRequest(options);
  const existing = target ? undefined : await readInstance(instance);
  const uuid = existing?.config["volatile.uuid"];
  if (existing && !uuid) throw new Error("Missing restore target identity");
  const common = { source, instance, target: target || instance, replace: !target, owner: existing?.config["user.terrarium.owner"] };
  if (existing && rootPool(existing) !== pool) throw new Error("Restore target and configured pool differ");
  if (source === "s3") {
    const chain = await selectS3Chain(config, instance, at, uuid);
    const selected = chain.at(-1);
    if (!selected) throw new Error("No matching S3 recovery point");
    return { point: selected.id, changes: { ...common, chainLength: chain.length }, binding: [uuid, chain] };
  }
  const storage = await resolveRestoreStorage(instance, pool);
  if (storage.pool !== pool) throw new Error("Restore source and configured pool differ");
  const parts = await completeSnapshot(storage, at);
  if (!parts.length) throw new Error("No matching complete recovery point");
  return { point: parts[0]!.snapshot, changes: { ...common, datasets: parts.map(p => p.snapshot) }, binding: [uuid, parts] };
}

export async function reviewPlan(operation: string, options: Options): Promise<Plan> {
  if (!Object.hasOwn(impact, operation)) throw new Error("Choose install, join, reconfigure, update, proxy or restore");
  const [summary, recovery] = impact[operation]!;
  const base = { version: 1 as const, operation, host: hostname(), impact: summary, recovery };
  const option = (name: string) => cliOption(options, name, [name.replace(/[A-Z]/g, c => "-" + c.toLowerCase())]);
  if (operation === "install") {
    const storage = await planStorage({ mode: option("storageMode") ?? "", source: option("storageSource") ?? "", size: option("storageSize") ?? "" });
    const joiner = Boolean(options.joiner);
    return { ...base, id: installPlanId(storage, joiner), changes: { storage, joiner } };
  }
  const ref = option("ref") ?? "";
  if (operation === "update" && (!isReleaseRef(ref) || !/^v?\d+\.\d+\.\d+(?:-[A-Za-z0-9]+)?$/.test(ref))) {
    throw new Error("Provide an explicit release version with --ref for an update plan");
  }
  if (operation === "restore") restoreRequest(options);
  const saved = readConfigSnapshot(CONFIG_PATH);
  const config = decodeConfig(saved.document);
  const revision = configRevision(saved.document);
  if (operation === "proxy") return { ...base, ...proxyReview(await readProxyPlan(config), config) };
  const pool = operation === "join" ? option("storagePool") || DEFAULT_POOL : configString(config, "terrarium_lxd_pool_name", DEFAULT_POOL);
  const storage = operation === "join" ? await preflightJoinStorage(pool, undefined, undefined, config.terrarium_joiner === true) : await verifyStorage(pool);
  const availableBytes = await storageCommand(["zfs", "list", "-Hp", "-o", "available", pool]);
  if (!/^\d+$/.test(availableBytes)) throw new Error("Cannot establish available ZFS space");
  let point: string | undefined;
  let binding: unknown;
  let detail: Options;
  if (operation === "restore") {
    const selected = await restoreReview(config, pool, options);
    ({ point, binding } = selected);
    detail = selected.changes;
  } else if (operation === "join") {
    if (!option("token")) throw new Error("A join plan requires the same --token and optional --wireguard as cluster join");
    binding = [option("token"), option("wireguard")];
    detail = { address: option("address"), peerCidr: option("peerCidr"), reconfigure: !options.skipReconfigure, export: !options.skipExport };
  } else {
    detail = operation === "update" ? { release: option("ref"), reconfigure: !options.skipReconfigure }
      : { hardening: !options.skipHardening, endpoints: endpoints(config) };
  }
  const changes = { storage, ...detail };
  // Free space is advisory. Do not invalidate a reviewed plan on every filesystem write.
  const id = planId(operation, [revision, changes, binding]);
  return { ...base, id, revision, availableBytes, changes, point, recoveryId: point ? planId("point", binding) : undefined };
}

export async function approvedPlan(operation: string, options: Options) {
  if (options.expectPlan === undefined) return;
  const plan = await reviewPlan(operation, options);
  assertApproval(options.expectPlan, plan.id);
  const storage = plan.changes.storage;
  return { ...plan, storage: storage && "guid" in storage ? storage : undefined };
}

export function renderPlan(plan: Plan) {
  return [
    plan.operation + " on " + plan.host, plan.impact,
    JSON.stringify(plan.changes, null, 2),
    plan.availableBytes && "Available ZFS space in bytes  " + plan.availableBytes,
    plan.point && "Selected point  " + plan.point,
    plan.recovery, "Apply with --expect-plan " + plan.id
  ].filter(Boolean).join("\n");
}
