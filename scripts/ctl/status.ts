import { activeConfiguration, collectHealth } from "./health";
import {
  adminGroup,
  heading,
  idpEnabled,
  idpMode,
  label,
  oidcIssuer,
  value,
  type MutableConfig
} from "./context";
import { localIdpRuntimeDescriptor } from "./idp-runtime";
import { configString, runAllowFailure } from "../lib/common";

type StatusCommandDeps = {
  json?: boolean;
  config?: MutableConfig;
  requireConfig?: () => MutableConfig;
  activeConfigStore?: () => string;
  runAllowFailure?: typeof runAllowFailure;
  log?: (message: string) => void;
};

export async function statusCmd(deps: StatusCommandDeps = {}): Promise<void> {
  const supplied = deps.config ?? deps.requireConfig?.();
  const { config, store } = supplied ? { config: supplied, store: deps.activeConfigStore?.() ?? "supplied" } : activeConfiguration();
  const log = deps.log ?? console.log;
  const health = await collectHealth(config, deps.runAllowFailure ?? runAllowFailure, store);
  if (deps.json) {
    log(JSON.stringify(health));
    return;
  }
  const { pool, endpoints: { manage, proxy, lxd }, workloads } = health;
  const auth = configString(config, "terrarium_auth_domain");
  const oidc = oidcIssuer(config);
  const mode = idpMode(config);
  const idp = idpEnabled(config);
  const adminRole = adminGroup(config);
  const localIdpRuntime = localIdpRuntimeDescriptor(config);

  const workloadStatus = workloads
    ? `${workloads.filter(i => i.type === "container").length} containers, ${workloads.filter(i => i.type === "virtual-machine").length} VMs`
    : "unknown";
  log(heading("Terrarium status"));
  log(`  ${label("Config store:")} ${value(store)}`);
  log(`  ${label("Config export:")} ${value("/etc/terrarium/config.yaml (run terrariumctl config export)")}`);
  log(`  ${label("Pool:")} ${value(pool)}`);
  log(`  ${label("VM support:")} ${value(health.vm)}`);
  log(`  ${label("Local workloads:")} ${value(workloadStatus)}`);
  log(`  ${label("OVN ingress:")} ${value(health.ingress)}`);
  if (health.backups.length) {
    log(`  ${label("Last backup results:")} ${health.backups.map(row => row.id + ": " + row.result).join("; ")}`);
  }
  for (const guest of workloads ?? []) {
    for (const row of guest.backups) log(`  ${guest.name} ${row.destination}: ${row.status} (verified ${row.lastVerified ?? "never"})`);
  }
  log(`  ${label("Cockpit:")} ${value(`https://${manage}`)}`);
  log(`  ${label("Traefik dashboard:")} ${value(`https://${proxy}`)}`);
  log(`  ${label("LXD:")} ${value(`https://${lxd}`)}`);
  log(`  ${label("IDP mode:")} ${value(mode)}`);
  if (oidc) {
    log(`  ${label("OIDC issuer:")} ${value(oidc)}`);
  }
  if (adminRole) {
    log(`  ${label("Admin group:")} ${value(adminRole)}`);
  }
  if (localIdpRuntime) {
    log(`  ${label(`${localIdpRuntime.label}:`)} ${value(`https://${auth}`)}`);
    log(`  ${label(`${localIdpRuntime.label} instance:`)} ${value(localIdpRuntime.instanceName)}`);
    if (localIdpRuntime.bootstrapPasswordCommand) {
      log(`  ${label(`${localIdpRuntime.label} bootstrap password:`)} ${value(localIdpRuntime.bootstrapPasswordCommand)}`);
    }
  }
  for (const [unit, state] of Object.entries(health.services)) {
    if (unit.includes("oauth2") && !idp) continue;
    log(`  ${label(unit + ":")} ${value(state)}`);
  }
  if (localIdpRuntime && health.idp) log(`  ${label(localIdpRuntime.serviceName + " in LXD:")} ${value(health.idp.state)}`);
}
