import { isReleaseRef } from "./lib/release-ref";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BRIDGE_PACKAGES, TERRARIUM_ANSIBLE_PIP_PACKAGES } from "./ctl/ansible-runtime";

const platforms = { x64: "manylinux2014_x86_64", arm64: "manylinux2014_aarch64" };
type Arch = keyof typeof platforms;
export type Release = { tag: string; revision: string };
export const attestationFile = "terrarium-release-attestation.sigstore.json";
export const bundleName = (arch: string) => `terrarium-linux-${arch}.zip`;

export function releaseMetadata(tag: string, revision: string): Release {
  if (!isReleaseRef(tag) || !/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error("Expected a release tag and a full commit SHA");
  }
  return { tag, revision };
}

function run(cmd: string, args: string[], cwd = process.cwd()): void {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

function compileRuntime(dir: string, arch: Arch): void {
  run("bun", ["build", "--compile", `--target=bun-linux-${arch}`, "scripts/terrariumctl.ts",
    "--outfile", join(dir, "dist", "terrariumctl")]);
  for (const version of ["312", "314"]) {
    const download = (packages: string[]) => run("python3", ["-m", "pip", "download", "--dest", join(dir, "ansible-wheelhouse"),
      "--only-binary=:all:", "--implementation", "cp", "--python-version", version,
      "--abi", `cp${version}`, "--platform", platforms[arch], ...packages]);
    download(TERRARIUM_ANSIBLE_PIP_PACKAGES);
    download(BRIDGE_PACKAGES);
  }
}

/** Package tracked playbooks, including local edits but never the surrounding checkout. */
export function buildBundle(output: string, target: string, release?: Release, compile = compileRuntime): string {
  if (target !== "x64" && target !== "arm64") throw new Error("Unsupported Linux architecture");
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(join(output, ".bundle-"));
  try {
    const tracked = execFileSync("git", ["ls-files", "-z", "--", "ansible"], { encoding: "utf8" });
    for (const path of tracked.split("\0").filter(Boolean)) {
      mkdirSync(join(dir, dirname(path)), { recursive: true });
      copyFileSync(path, join(dir, path));
    }
    mkdirSync(join(dir, "dist"));
    compile(dir, target);
    writeFileSync(join(dir, "runtime.json"), JSON.stringify({ arch: target, packages: TERRARIUM_ANSIBLE_PIP_PACKAGES }) + "\n");
    if (release) writeFileSync(join(dir, "release.json"), JSON.stringify(release) + "\n");
    const zip = resolve(output, bundleName(target));
    // zip updates existing archives in place, retaining removed entries.
    rmSync(zip, { force: true });
    run("zip", ["-rq", zip, "dist", "ansible", "ansible-wheelhouse", "runtime.json", ...(release ? ["release.json"] : [])], dir);
    return zip;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function prepareAssets(output: string, metadata: Release): void {
  const { tag } = releaseMetadata(metadata.tag, metadata.revision);
  const source = readFileSync("install.sh", "utf8");
  const placeholder = 'EMBEDDED_BOOTSTRAP_REF="" # TERRARIUM_RELEASE_REF';
  if (!source.includes(placeholder)) throw new Error("Missing bootstrap release placeholder");
  writeFileSync(join(output, "install.sh"), source.replace(placeholder, `EMBEDDED_BOOTSTRAP_REF='${tag}' # TERRARIUM_RELEASE_REF`));
  const lines = [bundleName("x64"), bundleName("arm64"), "install.sh"].map(name => {
    const hash = createHash("sha256").update(readFileSync(join(output, name))).digest("hex");
    return `${hash}  ${name}\n`;
  });
  writeFileSync(join(output, "SHA256SUMS"), lines.join(""));
}

if (import.meta.main) {
  const release = releaseMetadata(process.env.TERRARIUM_VERSION ?? "", process.env.TERRARIUM_REVISION ?? "");
  run("bun", ["scripts/build.ts", "--metadata-only"]);
  for (const arch of Object.keys(platforms)) buildBundle("release-assets", arch, release);
  prepareAssets("release-assets", release);
}
