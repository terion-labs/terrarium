import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runText, runInteractive, runAllowFailure } from "../lib/common";
import { TERRARIUM_ANSIBLE_PIP_PACKAGES } from "./ansible-runtime";
import { activateRelease } from "./activation";
import { configRevision, decodeConfig, readConfigDocument } from "../lib/config-store";
import { CONFIG_PATH } from "./context";

const PREFIX = "terrariumctl update";
const REPO_DIR = process.env.TERRARIUM_REPO_DIR ?? "/opt/terrarium";
const BUNDLE_DIR = process.env.TERRARIUM_BUNDLE_DIR ?? "";
const REPO_URL = process.env.TERRARIUM_REPO_URL ?? "https://github.com/terion-labs/terrarium.git";
const GITHUB_REPO = process.env.TERRARIUM_GITHUB_REPO ?? "terion-labs/terrarium";
const ANSIBLE_GALAXY_ATTEMPTS = 4;
const INSTALLED_CLI = "/usr/local/bin/terrariumctl";
const TRM_ALIAS = "/usr/local/bin/trm";
const RELEASE_SIGNER_WORKFLOW = `${GITHUB_REPO}/.github/workflows/release.yml`;
const RELEASE_ATTESTATION_BUNDLE = "terrarium-release-attestation.sigstore.json";
const GITHUB_CLI_APT_KEYRING = "/etc/apt/keyrings/githubcli-archive-keyring.gpg";
const GITHUB_CLI_APT_SOURCE = "/etc/apt/sources.list.d/github-cli.list";
const GITHUB_CLI_APT_REPO = "https://cli.github.com/packages";

export type UpdateOptions = {
  ref?: string;
  expectedRevision?: string;
  reconfigure?: boolean;
};

function requireRoot(): void {
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    throw new Error("run as root");
  }
}

function releaseArch(): string {
  if (process.arch === "x64") {
    return "x64";
  }
  if (process.arch === "arm64") {
    return "arm64";
  }
  throw new Error(`unsupported architecture: ${process.arch}`);
}

function isReleaseRef(ref: string): boolean {
  return /^v?[0-9]+(\.[0-9]+)*([.-][A-Za-z0-9]+)?$/.test(ref);
}

function localSourcePath(repoUrl: string): string {
  if (repoUrl.startsWith("file://")) {
    return repoUrl.slice("file://".length);
  }
  if (repoUrl.startsWith("/")) {
    return repoUrl;
  }
  return "";
}

function syncTree(sourceDir: string, targetDir: string): void {
  if (resolve(sourceDir) === resolve(targetDir)) {
    throw new Error(`refusing to sync Terrarium source onto itself: ${sourceDir}`);
  }
  if (!existsSync(join(sourceDir, "ansible", "site.yml"))) {
    throw new Error(`Terrarium bundle is missing ansible/site.yml: ${sourceDir}`);
  }
  if (!existsSync(join(sourceDir, "dist", "terrariumctl"))) {
    throw new Error(`Terrarium bundle is missing dist/terrariumctl: ${sourceDir}`);
  }

  if (existsSync(targetDir)) throw new Error("Candidate path already exists");
  mkdirSync(targetDir, { recursive: true });
  for (const item of ["ansible", "dist", "ansible-wheelhouse", "runtime.json", "release.json"]) {
    if (!existsSync(join(sourceDir, item))) continue;
    cpSync(join(sourceDir, item), join(targetDir, item), {
      recursive: true,
      filter: source => source.split("/").at(-1) !== ".ansible"
    });
  }
  chmodSync(join(targetDir, "dist", "terrariumctl"), 0o755);
}

async function resolveLatestReleaseRef(arch: string): Promise<string> {
  const script = `
import json
import os
import sys

asset = os.environ["TERRARIUM_ASSET"]
for release in json.load(sys.stdin):
    if release.get("draft") or release.get("prerelease"):
        continue
    if any(item.get("name") == asset for item in release.get("assets", [])):
        print(release.get("tag_name", ""))
        break
`;
  const releases = await runText(["curl", "-fsSL", `https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=50`], PREFIX);
  const resolved = await runText(["python3", "-c", script], PREFIX, {
    stdin: releases,
    env: { TERRARIUM_ASSET: `terrarium-linux-${arch}.zip` }
  });
  const ref = resolved.trim();
  if (!ref) {
    throw new Error("failed to resolve latest Terrarium release tag");
  }
  return ref;
}

export function checksumForReleaseAsset(checksums: string, assetName: string): string {
  for (const line of checksums.split("\n")) {
    const [digest, rawName] = line.trim().split(/\s+/, 2);
    const name = rawName?.replace(/^\*/, "");
    if (name === assetName && /^[a-fA-F0-9]{64}$/.test(digest ?? "")) {
      return digest.toLowerCase();
    }
  }
  throw new Error(`missing checksum for ${assetName}`);
}

function verifyReleaseChecksum(workDir: string, bundleName: string): void {
  const expected = checksumForReleaseAsset(readFileSync(join(workDir, "SHA256SUMS"), "utf8"), bundleName);
  const actual = createHash("sha256").update(readFileSync(join(workDir, bundleName))).digest("hex");
  if (actual !== expected) {
    throw new Error(`checksum mismatch for ${bundleName}`);
  }
}

async function verifyReleaseAttestation(workDir: string, bundleName: string): Promise<void> {
  await runText(
    [
      "gh",
      "attestation",
      "verify",
      join(workDir, bundleName),
      "--bundle",
      join(workDir, RELEASE_ATTESTATION_BUNDLE),
      "-R",
      GITHUB_REPO,
      "--signer-workflow",
      RELEASE_SIGNER_WORKFLOW
    ],
    PREFIX
  );
}

export function validateReleaseIdentity(source:string, ref:string) {
  const path=join(source,"release.json");
  // Pre-metadata releases remain valid after checksum and attestation verification.
  if (!existsSync(path)) return;
  const release = JSON.parse(readFileSync(path,"utf8"));
  if (release.tag!==ref || !/^[a-f0-9]{40}$/.test(release.revision)) throw new Error("Release metadata does not match the requested version");
}

async function downloadReleaseBundle(ref: string): Promise<string> {
  const arch = releaseArch();
  const resolvedRef = ref ? ref : await resolveLatestReleaseRef(arch);
  const workDir = mkdtempSync(join(tmpdir(), "terrarium-update-"));
  const bundleName = `terrarium-linux-${arch}.zip`;
  const assetUrl = `https://github.com/${GITHUB_REPO}/releases/download/${resolvedRef}/${bundleName}`;
  const checksumsUrl = `https://github.com/${GITHUB_REPO}/releases/download/${resolvedRef}/SHA256SUMS`;
  const attestationUrl = `https://github.com/${GITHUB_REPO}/releases/download/${resolvedRef}/${RELEASE_ATTESTATION_BUNDLE}`;

  try {
    await runText(["curl", "-fsSL", assetUrl, "-o", join(workDir, bundleName)], PREFIX);
    await runText(["curl", "-fsSL", checksumsUrl, "-o", join(workDir, "SHA256SUMS")], PREFIX);
    await runText(["curl", "-fsSL", attestationUrl, "-o", join(workDir, RELEASE_ATTESTATION_BUNDLE)], PREFIX);
    verifyReleaseChecksum(workDir, bundleName);
    await verifyReleaseAttestation(workDir, bundleName);
    await runText(["unzip", "-q", join(workDir, bundleName), "-d", workDir], PREFIX);
    validateReleaseIdentity(workDir,resolvedRef);
    return workDir;
  } catch (error) {
    rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}

async function buildSourceCheckout(ref: string, target: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(ref)) throw new Error("Invalid source branch");
  await runText(["git", "clone", "--depth", "1", "--branch", ref, "--", REPO_URL, target], PREFIX);
  const bun = existsSync("/opt/bun/bin/bun") ? "/opt/bun/bin/bun" : "bun";
  await runText([bun, "install", "--frozen-lockfile"], PREFIX, { cwd: target });
  await runText([bun, "scripts/build.ts"], PREFIX, { cwd: target });
  await runText([bun, "scripts/wheelhouse.ts"], PREFIX, { cwd: target });
}

async function installAnsibleCollections(root: string): Promise<void> {
  for (let attempt = 1; attempt <= ANSIBLE_GALAXY_ATTEMPTS; attempt += 1) {
    const result = await runAllowFailure(
      [join(root, "ansible-venv/bin/ansible-galaxy"), "collection", "install", "-p", ".ansible/collections", "-r", "requirements.yml"],
      { cwd: join(root, "ansible"), timeoutMs: 300_000 }
    );
    if (!result.exitCode) return;
    if (result.exitCode === 130 || result.exitCode === 143) throw new Error("Ansible collection installation interrupted");
    if (attempt < ANSIBLE_GALAXY_ATTEMPTS) {
      console.warn(`${PREFIX}: ansible-galaxy collection install failed on attempt ${attempt}/${ANSIBLE_GALAXY_ATTEMPTS}; retrying`);
      await Bun.sleep(attempt * 5000);
    }
  }

  throw new Error(`ansible-galaxy collection install failed after ${ANSIBLE_GALAXY_ATTEMPTS} attempts`);
}

async function ensureUpdateDependencies(): Promise<void> {
  await runText(["apt-get", "-o", "DPkg::Lock::Timeout=900", "update", "-y"], PREFIX);
  await runText(["apt-get", "-o", "DPkg::Lock::Timeout=900", "install", "-y", "ca-certificates", "curl"], PREFIX);
  await runText(["install", "-d", "-m", "0755", "/etc/apt/keyrings"], PREFIX);
  await runText(["curl", "-fsSL", `${GITHUB_CLI_APT_REPO}/githubcli-archive-keyring.gpg`, "-o", GITHUB_CLI_APT_KEYRING], PREFIX);
  await runText(["chown", "root:root", GITHUB_CLI_APT_KEYRING], PREFIX);
  chmodSync(GITHUB_CLI_APT_KEYRING, 0o644);
  const arch = (await runText(["dpkg", "--print-architecture"], PREFIX)).trim();
  writeFileSync(GITHUB_CLI_APT_SOURCE, `deb [arch=${arch} signed-by=${GITHUB_CLI_APT_KEYRING}] ${GITHUB_CLI_APT_REPO} stable main\n`);
  await runText(["chown", "root:root", GITHUB_CLI_APT_SOURCE], PREFIX);
  chmodSync(GITHUB_CLI_APT_SOURCE, 0o644);
  await runText(["apt-get", "-o", "DPkg::Lock::Timeout=900", "update", "-y"], PREFIX);
  await runText(["apt-get", "-o", "DPkg::Lock::Timeout=900", "install", "-y", "git", "gh", "python3", "python3-venv", "jq", "unzip"], PREFIX);
  await runText(["gh", "attestation", "verify", "--help"], PREFIX);
}

export async function prepareCandidate(source: string, target: string, config: string, run = runText, collections = installAnsibleCollections) {
  syncTree(source, target);
  const wheels = join(target, "ansible-wheelhouse");
  const venv = join(target, "ansible-venv");
  const python = join(venv, "bin/python");
  const cwd = join(target, "ansible");
  if (!existsSync(wheels) || !readdirSync(wheels).some(name => name.endsWith(".whl"))) {
    throw new Error("Missing vendored Ansible wheelhouse. Rebuild the bundle before updating.");
  }
  decodeConfig(config);
  const manifest = join(target, "runtime.json");
  let packages = TERRARIUM_ANSIBLE_PIP_PACKAGES;
  if (existsSync(manifest)) {
    const metadata = JSON.parse(readFileSync(manifest, "utf8"));
    if (metadata.arch !== process.arch || !Array.isArray(metadata.packages) ||
        metadata.packages.length !== 2 ||
        !/^ansible==[0-9]+[.][0-9]+[.][0-9]+$/.test(metadata.packages[0]) ||
        !/^passlib==[0-9]+[.][0-9]+[.][0-9]+$/.test(metadata.packages[1])) {
      throw new Error("Invalid runtime metadata or wrong architecture");
    }
    packages = metadata.packages;
  }
  await run([join(target, "dist/terrariumctl"), "--version"], PREFIX);
  await run(["python3", "-m", "venv", venv], PREFIX);
  await run([python, "-m", "pip", "install", "--no-index", "--find-links", wheels, ...packages], PREFIX);
  await run([python, "-m", "pip", "check"], PREFIX);
  await collections(target);
  const vars = join(target, ".saved-vars.yaml");
  try {
    writeFileSync(vars, config, { flag: "wx", mode: 0o600 });
    await run([join(venv, "bin/ansible-playbook"), "-i", "inventory.ini", "site.yml", "--syntax-check", "-e", "@" + vars], PREFIX, { cwd });
  } finally { rmSync(vars, { force: true }); }
}

export async function updateCmd(options: UpdateOptions = {}): Promise<void> {
  requireRoot();
  const config = readConfigDocument(CONFIG_PATH, PREFIX);
  if (options.expectedRevision && configRevision(config) !== options.expectedRevision) {
    throw new Error("The configuration changed after review. Generate a new update plan.");
  }
  decodeConfig(config);
  const requestedRef = options.ref ?? "";
  let temporary = "";
  try {
    let source = BUNDLE_DIR || localSourcePath(REPO_URL);
    await ensureUpdateDependencies();
    if (!source && requestedRef && !isReleaseRef(requestedRef)) {
      temporary = mkdtempSync(join(tmpdir(), "terrarium-build-"));
      source = join(temporary, "repo");
      await buildSourceCheckout(requestedRef, source);
    } else if (!source) {
      source = temporary = await downloadReleaseBundle(requestedRef);
    }
    if (BUNDLE_DIR && requestedRef && isReleaseRef(requestedRef)) validateReleaseIdentity(source,requestedRef);
    const previous = await activateRelease({
      root: REPO_DIR, cli: INSTALLED_CLI,
      prepare: async (candidate) => {
        await prepareCandidate(source, candidate, config);
        if (readConfigDocument(CONFIG_PATH, PREFIX) !== config) {
          throw new Error("Configuration changed during preparation. Restart the update.");
        }
      },
      apply: async () => {
        if (options.reconfigure !== false) {
          await runInteractive([INSTALLED_CLI, "reconfigure", "--skip-hardening"], PREFIX);
        } else {
          await runText([INSTALLED_CLI, "completion", "all", "install"], PREFIX);
        }
        if (!existsSync(TRM_ALIAS) && !lstatSync(TRM_ALIAS, { throwIfNoEntry: false })) {
          symlinkSync(INSTALLED_CLI, TRM_ALIAS);
        }
      }
    });
    console.log(`${PREFIX}: previous installation retained at ${previous}`);
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}
