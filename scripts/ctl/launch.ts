import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { stringify } from "yaml";
import { runAllowFailure, shellEscape } from "../lib/common";
import { parseProxyLabel } from "../terrarium-traefik-sync";
import { cliOption } from "./context";
import { createHash, randomUUID } from "node:crypto";
import { assertLease, disconnectWorkload, EXPIRY, LEASE, OWNER, PREVIEW, workloadLabels, workloadName, type WorkloadOptions } from "./workload";
import { instanceType, lxcArgs, lxcCommand, readinessTimeout, record, vmLaunchTarget, waitForInstanceReady, readInstance, type LxdRunner } from "../lib/lxd-instance";

const LAUNCH_DIR = "/var/lib/terrarium-launch";

type GitAsset = {
  kind: "git";
  source: string;
  repo: string;
  path: string;
  ref?: string;
};

type LocalAsset = {
  kind: "local";
  source: string;
  targetPath: string;
  content: string;
};

type LaunchAsset = GitAsset | LocalAsset;

type LaunchCloudInitPlan = {
  requirements: LaunchAsset[];
  playbooks: LaunchAsset[];
  roles: string[];
  composeFiles: LaunchAsset[];
  variables: Record<string, string>;
};

export type LaunchOptions = WorkloadOptions & {
  resume?: string;
  healthPath?: string;
  preview?: { revision: string; backup: string };
  vm?: boolean;
  target?: string;
  wait?: boolean;
  timeout?: string;
  profiles?: string[];
  disk?: string;
  memory?: string;
  cpu?: string;
  requirements?: string[];
  playbooks?: string[];
  roles?: string[];
  dockerCompose?: string[];
  cloudInit?: string;
  proxies?: string[];
  vars?: string[];
  varsFiles?: string[];
};

export type LaunchPlan = {
  args: string[];
  instanceName: string;
  cloudInit?: string;
  routes: ReturnType<typeof parseProxyLabel>;
  operation?: string;
  fingerprint?: string;
};

type CloudInitFile = {
  path: string;
  permissions: string;
  content: string;
};

type CloudInit = {
  package_update?: boolean;
  packages?: string[];
  write_files?: CloudInitFile[];
  runcmd?: string[][];
  final_message?: string;
};

export function launchOptionsFromCli(options: Record<string, unknown>): LaunchOptions {
  return {
    vm: options.vm === true ? true : undefined,
    owner: cliOption(options, "owner"),
    ttl: cliOption(options, "ttl"),
    purpose: cliOption(options, "purpose"),
    egress: cliOption(options, "egress"),
    resume: cliOption(options, "resume"),
    target: cliOption(options, "target"),
    wait: options.wait === true,
    timeout: cliOption(options, "timeout"),
    profiles: multiOption(options, "profile"),
    disk: cliOption(options, "disk"),
    memory: cliOption(options, "memory"),
    cpu: cliOption(options, "cpu"),
    requirements: multiOption(options, "requirements"),
    playbooks: multiOption(options, "playbook"),
    roles: multiOption(options, "role"),
    dockerCompose: multiOption(options, "dockerCompose", ["docker-compose"]),
    cloudInit: cliOption(options, "cloudInit", ["cloud-init"]),
    proxies: multiOption(options, "proxy"),
    vars: multiOption(options, "var"),
    varsFiles: multiOption(options, "vars")
  };
}

function multiOption(options: Record<string, unknown>, key: string, aliases: string[] = []): string[] {
  const candidates = [key, ...aliases];
  const rawValues = rawMultiOption(candidates);
  if (rawValues.length > 0) {
    return uniqueNonEmpty(rawValues);
  }

  const values: string[] = [];
  for (const candidate of candidates) {
    const value = options[candidate];
    if (Array.isArray(value)) {
      values.push(...value.map(String));
    } else if (typeof value === "string" || typeof value === "number") {
      values.push(String(value));
    }
  }

  return uniqueNonEmpty(values);
}

function uniqueNonEmpty(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function rawMultiOption(names: string[]): string[] {
  const longNames = new Set(names.map((name) => `--${name}`));
  const argv = process.argv;
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (longNames.has(arg)) {
      const value = argv[index + 1];
      if (value && !value.startsWith("--")) {
        values.push(value);
      }
      continue;
    }
    for (const longName of longNames) {
      if (arg.startsWith(`${longName}=`)) {
        values.push(arg.slice(longName.length + 1));
      }
    }
  }
  return values;
}

function validateResourceValue(value: string | undefined, optionName: string): void {
  if (value !== undefined && !/^[0-9][0-9A-Za-z.]*$/.test(value)) {
    throw new Error(`${optionName} must be a simple LXD resource value such as 2, 4G, or 40GiB`);
  }
}

function validateRoleName(role: string): string {
  const normalized = role.trim();
  if (!/^[A-Za-z0-9_.-]+(?:\.[A-Za-z0-9_.-]+)*$/.test(normalized)) {
    throw new Error(`unsupported Galaxy role name: ${role}`);
  }
  return normalized;
}

function parseGitAsset(source: string): GitAsset | null {
  if (!source.startsWith("git+")) {
    return null;
  }
  const withoutScheme = source.slice("git+".length);
  const separator = withoutScheme.indexOf("//", "https://".length);
  if (separator === -1) {
    throw new Error(`git asset must include //path inside the repository: ${source}`);
  }
  const repo = withoutScheme.slice(0, separator);
  const pathAndQuery = withoutScheme.slice(separator + 2);
  const queryIndex = pathAndQuery.indexOf("?");
  const path = queryIndex === -1 ? pathAndQuery : pathAndQuery.slice(0, queryIndex);
  const params = new URLSearchParams(queryIndex === -1 ? "" : pathAndQuery.slice(queryIndex + 1));
  const ref = params.get("ref")?.trim() || undefined;
  if (!repo || !path || path.startsWith("/")) {
    throw new Error(`git asset must look like git+https://repo.git//path?ref=tag: ${source}`);
  }
  return { kind: "git", source, repo, path, ...(ref ? { ref } : {}) };
}

function localAsset(source: string, group: string, index: number): LocalAsset {
  if (!existsSync(source)) {
    throw new Error(`missing launch asset: ${source}`);
  }
  return {
    kind: "local",
    source,
    targetPath: `${LAUNCH_DIR}/${group}-${index}-${basename(source) || "asset"}`,
    content: readFileSync(source, "utf8")
  };
}

function unquoteDotEnvValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function parseVariableAssignment(raw: string, source: string): [string, string] {
  const separator = raw.indexOf("=");
  if (separator <= 0) {
    throw new Error(`${source} must contain KEY=value assignments`);
  }
  const key = raw.slice(0, separator).trim().replace(/^export\s+/, "");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`invalid launch variable name: ${key || "<empty>"}`);
  }
  return [key, unquoteDotEnvValue(raw.slice(separator + 1))];
}

function stripDotEnvComment(line: string): string {
  let quote: "'" | '"' | "" = "";
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === "\\" && quote === '"' && index + 1 < line.length) {
      index += 1;
      continue;
    }
    if ((char === "'" || char === '"') && !quote) {
      quote = char;
      continue;
    }
    if (char === quote) {
      quote = "";
      continue;
    }
    if (char === "#" && !quote && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
      return line.slice(0, index).trimEnd();
    }
  }
  return line;
}

function parseDotEnv(content: string, source: string): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const [index, line] of content.split(/\r?\n/).entries()) {
    const trimmed = stripDotEnvComment(line).trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const [key, value] = parseVariableAssignment(trimmed, `${source}:${index + 1}`);
    variables[key] = value;
  }
  return variables;
}

function loadLaunchVariables(options: LaunchOptions): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const varsFile of options.varsFiles ?? []) {
    if (!existsSync(varsFile)) {
      throw new Error(`missing launch vars file: ${varsFile}`);
    }
    Object.assign(variables, parseDotEnv(readFileSync(varsFile, "utf8"), varsFile));
  }
  for (const assignment of options.vars ?? []) {
    const [key, value] = parseVariableAssignment(assignment, "--var");
    variables[key] = value;
  }
  return variables;
}

function renderDotEnv(variables: Record<string, string>): string {
  return Object.entries(variables)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join("\n")
    .concat(Object.keys(variables).length > 0 ? "\n" : "");
}

function renderShellEnv(variables: Record<string, string>): string {
  return Object.entries(variables)
    .map(([key, value]) => `export ${key}=${shellEscape(value)}`)
    .join("\n")
    .concat(Object.keys(variables).length > 0 ? "\n" : "");
}

function launchAsset(source: string, group: string, index: number): LaunchAsset {
  return parseGitAsset(source) ?? localAsset(source, group, index);
}

function buildCloudInitPlan(options: LaunchOptions): LaunchCloudInitPlan {
  return {
    requirements: (options.requirements ?? []).map((source, index) => launchAsset(source, "requirements", index + 1)),
    playbooks: (options.playbooks ?? []).map((source, index) => launchAsset(source, "playbook", index + 1)),
    roles: (options.roles ?? []).map(validateRoleName),
    composeFiles: (options.dockerCompose ?? []).map((source, index) => launchAsset(source, "compose", index + 1)),
    variables: loadLaunchVariables(options)
  };
}

function assetPath(asset: LaunchAsset, gitTargets: Map<GitAsset, string>): string {
  if (asset.kind === "local") {
    return asset.targetPath;
  }
  const target = gitTargets.get(asset);
  if (!target) {
    throw new Error(`missing git checkout for launch asset: ${asset.source}`);
  }
  return `${target}/${asset.path}`;
}

function cloneCommand(asset: GitAsset, target: string): string {
  const dir = shellEscape(target);
  const commands = [`rm -rf ${dir}`, `git clone --depth 1 ${asset.ref ? "--no-checkout " : ""}${shellEscape(asset.repo)} ${dir}`];
  if (asset.ref) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(asset.ref)) throw new Error("Invalid Git revision.");
    commands.push(`git -C ${dir} fetch --depth 1 origin ${shellEscape(asset.ref)}`);
    commands.push(`git -C ${dir} checkout --detach FETCH_HEAD`);
    if (/^[a-f0-9]{40}$/i.test(asset.ref)) commands.push(`test "$(git -C ${dir} rev-parse HEAD)" = ${shellEscape(asset.ref.toLowerCase())}`);
  }
  return commands.join("\n");
}

function requirementCommand(path: string): string {
  const escaped = shellEscape(path);
  return [
    `if grep -Eq '^[[:space:]]*collections:' ${escaped}; then ansible-galaxy collection install -r ${escaped}; fi`,
    `if grep -Eq '^[[:space:]]*roles:' ${escaped} || ! grep -Eq '^[[:space:]]*(roles|collections):' ${escaped}; then ansible-galaxy role install -r ${escaped}; fi`
  ].join(" && ");
}

function rolePlaybook(roles: string[]): string {
  return stringify([
    {
      hosts: "localhost",
      connection: "local",
      become: true,
      roles
    }
  ]);
}

function generatedCloudInit(options: LaunchOptions): string {
  const plan = buildCloudInitPlan(options);
  const files: CloudInitFile[] = [];
  const commands = [`mkdir -p ${shellEscape(LAUNCH_DIR)}`];
  const gitAssets = [...plan.requirements, ...plan.playbooks, ...plan.composeFiles].filter((asset): asset is GitAsset => asset.kind === "git");
  const localAssets = [...plan.requirements, ...plan.playbooks, ...plan.composeFiles].filter((asset): asset is LocalAsset => asset.kind === "local");
  const gitTargets = new Map(gitAssets.map((asset, index) => [asset, `${LAUNCH_DIR}/git-${index + 1}`] as const));
  const hasVariables = Object.keys(plan.variables).length > 0;
  const varsEnvPath = `${LAUNCH_DIR}/vars.env`;
  const varsJsonPath = `${LAUNCH_DIR}/vars.json`;

  for (const asset of localAssets) {
    files.push({ path: asset.targetPath, permissions: "0600", content: asset.content });
  }
  if (hasVariables) {
    commands.push(`. ${shellEscape(`${LAUNCH_DIR}/vars.sh`)}`);
    files.push({ path: varsEnvPath, permissions: "0600", content: renderDotEnv(plan.variables) });
    files.push({ path: `${LAUNCH_DIR}/vars.sh`, permissions: "0600", content: renderShellEnv(plan.variables) });
    files.push({ path: varsJsonPath, permissions: "0600", content: `${JSON.stringify(plan.variables, null, 2)}\n` });
  }
  for (const [asset, target] of gitTargets) commands.push(cloneCommand(asset, target));
  for (const asset of plan.requirements) commands.push(requirementCommand(assetPath(asset, gitTargets)));

  const playbook = (path: string) => `ansible-playbook -i localhost, -c local ${hasVariables ? `--extra-vars @${shellEscape(varsJsonPath)} ` : ""}${shellEscape(path)}`;
  if (plan.roles.length) {
    const rolesPath = `${LAUNCH_DIR}/galaxy-roles.yml`;
    files.push({ path: rolesPath, permissions: "0600", content: rolePlaybook(plan.roles) });
    for (const role of plan.roles) commands.push(`ansible-galaxy role install ${shellEscape(role)}`);
    commands.push(playbook(rolesPath));
  }
  for (const asset of plan.playbooks) commands.push(playbook(assetPath(asset, gitTargets)));

  const hasCompose = plan.composeFiles.length > 0;
  if (hasCompose) {
    commands.push("systemctl enable --now docker");
    for (const asset of plan.composeFiles) {
      commands.push(`docker compose ${hasVariables ? `--env-file ${shellEscape(varsEnvPath)} ` : ""}-f ${shellEscape(assetPath(asset, gitTargets))} up -d`);
    }
  }

  const cloudInit: CloudInit = {
    package_update: true,
    packages: ["ca-certificates", "curl", "git", "python3", "python3-apt", "ansible",
      ...(hasCompose ? ["docker.io", "docker-compose-v2"] : [])],
    write_files: files,
    // One fail-fast script prevents deploying a different ref after a failed checkout.
    runcmd: [["bash", "-ec", commands.join("\n")]],
    final_message: "Terrarium launch provisioning finished."
  };
  if (cloudInit.write_files?.length === 0) {
    delete cloudInit.write_files;
  }
  return `#cloud-config\n${stringify(cloudInit)}`;
}

function explicitCloudInit(path: string): string {
  if (!existsSync(path)) {
    throw new Error(`missing cloud-init file: ${path}`);
  }
  return readFileSync(path, "utf8");
}

function needsGeneratedCloudInit(options: LaunchOptions): boolean {
  return (
    (options.requirements?.length ?? 0) > 0 ||
    (options.playbooks?.length ?? 0) > 0 ||
    (options.roles?.length ?? 0) > 0 ||
    (options.dockerCompose?.length ?? 0) > 0 ||
    (options.vars?.length ?? 0) > 0 ||
    (options.varsFiles?.length ?? 0) > 0
  );
}

function prepareLaunch(image: string, name: string, options: LaunchOptions) {
  const normalizedImage = image.trim();
  const normalizedName = name.trim();
  if (!normalizedImage || !normalizedName) {
    throw new Error("launch requires: <image> <name>");
  }

  workloadName(normalizedName);
  if (normalizedImage.startsWith("-")) throw new Error("Invalid image name.");
  if (options.egress === "none" && (options.proxies?.length || needsGeneratedCloudInit(options))) {
    throw new Error("An offline guest cannot publish routes or download provisioning packages. Use a prepared image or raw offline cloud-init.");
  }
  const operation = options.resume || randomUUID();
  const labels = workloadLabels(options, Date.now(), operation);
  if (options.preview && !options.ttl) throw new Error("Every preview needs an expiry.");
  if (options.preview) {
    labels.push(PREVIEW + "=" + operation, "user.terrarium.revision=" + options.preview.revision, "user.terrarium.backup=" + options.preview.backup);
  }
  const proxyLabel = options.proxies?.join(",") || "";
  const routes = proxyLabel ? parseProxyLabel(proxyLabel) : [];
  if (options.resume && !/^[a-f0-9-]{36}$/.test(options.resume)) throw new Error("Use the --resume ID printed by the failed launch.");
  validateResourceValue(options.disk, "--disk");
  validateResourceValue(options.memory, "--memory");
  validateResourceValue(options.cpu, "--cpu");
  readinessTimeout(options.timeout);

  if (options.cloudInit && needsGeneratedCloudInit(options)) {
    throw new Error("--cloud-init cannot be combined with --requirements, --playbook, --role, --docker-compose, --var, or --vars");
  }

  const cloudInit = options.cloudInit
    ? explicitCloudInit(options.cloudInit)
    : needsGeneratedCloudInit(options)
      ? generatedCloudInit(options)
      : undefined;
  return { normalizedImage, normalizedName, cloudInit, operation, labels, proxyLabel, routes };
}

function finalizeLaunch(inputs: ReturnType<typeof prepareLaunch>, options: LaunchOptions): LaunchPlan {
  const { normalizedImage, normalizedName, cloudInit, operation, labels, proxyLabel, routes } = inputs;
  if (options.vm && options.profiles?.some((profile) => ["default", "terrarium", "strict", "dev", "kvm"].includes(profile))) {
    throw new Error("Container profiles cannot be used for VMs; choose vm, vm-dev, or a VM-compatible custom profile");
  }
  const staged = Boolean(cloudInit || options.egress === "none" || options.ttl);
  if (options.resume && !staged) throw new Error("Only a staged launch can be resumed.");
  const args = lxcArgs(staged ? "init" : "launch", normalizedImage, normalizedName);
  if (options.vm) args.push("--vm");
  if (options.target) args.push("--target", options.target);
  for (const profile of options.profiles?.length ? options.profiles : options.vm ? ["vm"] : []) {
    args.push("--profile", profile);
  }
  if (options.disk) {
    args.push("--device", `root,size=${options.disk}`);
  }
  if (options.memory) {
    args.push("--config", `limits.memory=${options.memory}`);
  }
  if (options.cpu) {
    args.push("--config", `limits.cpu=${options.cpu}`);
  }
  if (proxyLabel && !options.preview) args.push("--config", "user.proxy=" + proxyLabel);
  const fingerprint = createHash("sha256").update(JSON.stringify([args, cloudInit, proxyLabel, options.healthPath, options.ttl,
    labels.filter(label => !label.startsWith(EXPIRY + "="))])).digest("hex");
  for (const label of labels) args.push("--config", label);
  if (staged) args.push("--config", "user.terrarium.launch_id=" + operation, "--config", "user.terrarium.launch_plan=" + fingerprint);
  return { args, instanceName: normalizedName, routes, cloudInit, ...(staged ? { operation, fingerprint } : {}) };
}

export function buildLaunchPlan(image: string, name: string, options: LaunchOptions = {}): LaunchPlan {
  return finalizeLaunch(prepareLaunch(image, name, options), options);
}

export function buildLaunchArgs(image: string, name: string, options: LaunchOptions = {}): string[] {
  return buildLaunchPlan(image, name, options).args;
}

export async function launchCmd(image: string, name: string, options: LaunchOptions): Promise<void> {
  const inputs = prepareLaunch(image, name, options);
  const info = await lxcCommand(["image", "info", image, ...(options.vm ? ["--vm"] : [])], { timeoutMs: 120_000 });
  const type = instanceType(info.match(/^Type: (.+)$/m)?.[1]?.trim());
  if (options.vm && type !== "virtual-machine") throw new Error(`Image ${image} is a container image, not a VM image`);
  const resolved: LaunchOptions = { ...options, vm: type === "virtual-machine" };
  if (resolved.vm) {
    resolved.target = await vmLaunchTarget(options.target, info.match(/^Architecture: (.+)$/m)?.[1]?.trim());
    for (const profile of resolved.profiles?.length ? resolved.profiles : ["vm"]) {
      const data = record(JSON.parse(await lxcCommand(["query", `/1.0/profiles/${encodeURIComponent(profile)}?project=default`])), "LXD profile");
      const config = record(data.config ?? {}, "profile config");
      const incompatible = Object.keys(config).filter((key) => /^(security\.(nesting|privileged|idmap\.|syscalls\.)|raw\.idmap|limits\.(kernel\.|processes))/.test(key));
      if (incompatible.length) throw new Error(`Profile ${profile} contains container-only settings: ${incompatible.join(", ")}`);
    }
  }
  await executeLaunch(finalizeLaunch(inputs, resolved), resolved);
}

/** Never re-send user data to an existing guest identified by name alone. */
async function verifyStagedGuest(plan: LaunchPlan, options: LaunchOptions, run: LxdRunner): Promise<void> {
  const existing = await readInstance(plan.instanceName, run);
  const config = existing.config;
  if (options.ttl) assertLease(existing, options.owner);
  if (existing.status.toLowerCase() !== "stopped" || !plan.operation || !plan.fingerprint ||
      config["user.terrarium.launch_id"] !== plan.operation || config["user.terrarium.launch_plan"] !== plan.fingerprint ||
      config[OWNER] !== options.owner || (options.ttl && (config[LEASE] !== plan.operation || !(Date.parse(config[EXPIRY]) > Date.now()))) ||
      (config["cloud-init.user-data"] && config["cloud-init.user-data"] !== plan.cloudInit)) {
    throw new Error(`${plan.instanceName}: expected the same incomplete launch, unchanged inputs and an unexpired stopped guest.`);
  }
}

export async function executeLaunch(plan: LaunchPlan, options: LaunchOptions, run: LxdRunner = runAllowFailure): Promise<void> {
  const name = plan.instanceName;
  const expiry = plan.args.find(arg => arg.startsWith(EXPIRY + "="))?.slice(EXPIRY.length + 1);
  if (expiry && Date.parse(expiry) <= Date.now()) throw new Error("The workload expired during planning. Review its lifetime.");
  if (!options.resume) {
    const result = await run(plan.args, { timeoutMs: 30 * 60_000 });
    if (result.exitCode !== 0) {
      throw new Error(`${name}: creation failed (exit ${result.exitCode}). Check lxc info ${name} and the selected image, profile and limits.`);
    }
    console.log(`${name}: instance created.`);
  }
  if (plan.operation) {
    if (options.preview) console.log("Preview ID " + plan.operation);
    // The initial image fetch can take longer than a short lease. Check the
    // actual guest (including its original resume deadline) before starting.
    if (options.resume || options.ttl) await verifyStagedGuest(plan, options, run);
    let phase = "network isolation";
    try {
      if (options.egress === "none") await disconnectWorkload(name, run);
      if (plan.cloudInit) {
        phase = "cloud-init configuration";
        await lxcCommand(["config", "set", name, "cloud-init.user-data", "-"], { stdin: plan.cloudInit, timeoutMs: 30_000 }, run);
      }
      phase = "start";
      await lxcCommand(["start", name], { timeoutMs: 120_000 }, run);
    } catch {
      throw new Error(`${name}: ${phase} failed. Check lxc info ${name}. If stopped, repeat the original command with --resume ${plan.operation}.`);
    }
    try {
      await lxcCommand(["config", "unset", name, "user.terrarium.launch_id"], { timeoutMs: 15_000 }, run);
    } catch {
      throw new Error(`${name} started but could not clear the launch marker. Inspect lxc info ${name} before further changes.`);
    }
  }
  console.log(`${name}: started.`);
  if (!options.wait) {
    console.log(`${name}: readiness unchecked. Check lxc exec ${name} -- cloud-init status --long.`);
    return;
  }
  const deadline = Date.now() + readinessTimeout(options.timeout);
  await waitForInstanceReady(name, { provisioning: true, timeoutMs: deadline - Date.now() }, run);
  console.log(`${name}: guest agent ready and cloud-init complete.`);
  for (const route of plan.routes) {
    if (route.kind !== "http") {
      console.log(`${name}: probe ${route.kind} port ${route.hostPort} with the service's client.`);
      continue;
    }
    const path = options.healthPath ?? route.path;
    const probe = ["curl", "-qgsS", "--max-time", "5", "-o", "/dev/null", "-w", "%{http_code}", "--"];
    await waitForHttp(name, "backend", lxcArgs("exec", name, "--", ...probe, `http://127.0.0.1:${route.targetPort}${path}`), deadline, run);
    if (options.preview) {
      const current = await readInstance(name, run);
      assertLease(current, options.owner);
      const { config } = current;
      if (current.status.toLowerCase() !== "running" || config[PREVIEW] !== plan.operation ||
          config[LEASE] !== plan.operation || config["user.terrarium.revision"] !== options.preview.revision ||
          config["user.terrarium.launch_plan"] !== plan.fingerprint || Date.parse(config[EXPIRY]) <= Date.now()) {
        throw new Error(`${name}: preview changed or expired during provisioning. No route was published.`);
      }
      await lxcCommand(["config", "set", name, "user.proxy=" + options.proxies!.join(",")], { timeoutMs: 15_000 }, run);
    }
    if (route.wildcardBaseHost) {
      console.log(`${name}: test the wildcard route with a concrete hostname.`);
      continue;
    }
    await waitForHttp(name, route.auth.enabled ? "public authentication gateway" : "public route",
      [...probe, `${route.scheme}://${route.host}${path}`], deadline, run, route.auth.enabled);
  }
}

async function waitForHttp(name: string, phase: string, args: string[], deadline: number, run: LxdRunner, allowLoginRedirect = false): Promise<void> {
  while (Date.now() < deadline) {
    const result = await run(args, { timeoutMs: Math.min(6000, Math.max(1, deadline - Date.now())) });
    const status = Number(result.stdout.trim());
    if (result.exitCode === 0 && (status >= 200 && status < 300 || allowLoginRedirect && [302, 303, 307].includes(status))) {
      console.log(`${name}: ${phase} reachable.`);
      return;
    }
    await Bun.sleep(Math.max(0, Math.min(1000, deadline - Date.now())));
  }
  const next = phase === "backend" ? "check curl, the listener and health path inside the guest" : "check DNS, TLS and trm proxy sync";
  throw new Error(`${name}: ${phase} did not become ready. Please ${next}. Guest retained.`);
}
