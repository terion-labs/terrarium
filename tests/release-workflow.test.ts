import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { TERRARIUM_ANSIBLE_PIP_PACKAGES } from "../scripts/ctl/ansible-runtime";
import { attestationFile, buildBundle, prepareAssets, releaseMetadata } from "../scripts/release";

const workflow = (name: string) => YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows", name + ".yml"), "utf8"));
const release = workflow("release");
const checkout = (job: any) => job.steps.find((step: any) => step.uses?.startsWith("actions/checkout@"));

test("release uses the same revision and manifest for build, cloud checks and publication", () => {
  const { build, verify_bundle, integration_preflight, publish } = release.jobs;
  expect(workflow("validate").on.push.tags).toBeUndefined();
  expect(release.on.push.tags).toEqual(["*"]);
  expect(build.needs).toBe("release_tag");
  expect(verify_bundle.needs).toContain("build");
  expect(integration_preflight.uses).toBe("./.github/workflows/integration-full.yml");
  expect(integration_preflight.needs).toContain("verify_bundle");
  expect(publish.needs).toContain("integration_preflight");
  expect(publish.permissions.contents).toBe("write");
  expect(release.permissions.contents).toBe("read");
  const revision = "${{ needs.release_tag.outputs.sha }}";
  expect(integration_preflight.with.revision).toBe(revision);
  for (const job of [build, publish]) expect(checkout(job).with.ref).toBe(revision);
  const manifest = "${{ needs.build.outputs.manifest }}";
  expect(integration_preflight.with.manifest).toBe(manifest);
  expect(publish.steps.at(-1).env.MANIFEST).toBe(manifest);
  const cloud = workflow("integration-full").jobs;
  for (const job of [cloud.smoke, cloud.post_smoke]) {
    expect(checkout(job).with.ref).toBe("${{ inputs.revision || github.sha }}");
    expect(job.steps.find((step: any) => step.uses?.startsWith("actions/download-artifact@")).with.name).toBe("release-candidate");
  }
});

test("manual dispatch resolves an annotated tag behind HEAD and rejects unrelated commits or untrusted refs", () => {
  const dir = mkdtempSync(join(tmpdir(), "terrarium-tag-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=test@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "release");
    const sha = git("rev-parse", "HEAD");
    git("tag", "-a", "1.2.3", "-m", "candidate");
    git("commit", "-q", "--allow-empty", "-m", "later");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("commit", "-q", "--allow-empty", "-m", "outside main");
    git("tag", "1.2.4");
    const out = join(dir, "output");
    const script = release.jobs.release_tag.steps.find((step: any) => step.id === "tag").run;
    const resolve = (tag: string, ref = "refs/heads/main", event = "workflow_dispatch") =>
      spawnSync("bash", ["-c", script], { cwd: dir, env: {
        PATH: process.env.PATH, DEFAULT_BRANCH: "main", TAG: tag, GITHUB_REF: ref, GITHUB_EVENT_NAME: event,
        GITHUB_SHA: git("rev-parse", "HEAD"), GITHUB_OUTPUT: out
      } }).status;
    expect(resolve("1.2.3")).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(`value=1.2.3\nsha=${sha}\n`);
    expect(resolve("1.2.4")).not.toBe(0);
    expect(resolve("1.2.3", "refs/heads/topic")).not.toBe(0);
    expect(resolve("1.2.3", "refs/tags/1.2.3", "push")).not.toBe(0);
    expect(resolve("missing")).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("candidate ZIP contains the shared runtime and the pinned installer rejects tampering, bad provenance and wrong revisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "terrarium-candidate-"));
  const metadata = releaseMetadata("1.2.3", "a".repeat(40));
  try {
    for (const arch of ["x64", "arm64"]) {
      buildBundle(dir, arch, metadata, stage => {
        writeFileSync(join(stage, "dist/terrariumctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        mkdirSync(join(stage, "ansible-wheelhouse"));
        writeFileSync(join(stage, "ansible-wheelhouse/fixture.whl"), arch);
      });
    }
    expect(() => prepareAssets(dir, { ...metadata, tag: "bad tag" })).toThrow();
    prepareAssets(dir, metadata);
    writeFileSync(join(dir, attestationFile), "fixture");
    const verify = (revision = metadata.revision, auth = "0") => {
      const output = mkdtempSync(join(dir, "unpacked-"));
      const script = [
        readFileSync(join(dir, "install.sh"), "utf8").split('\nmain "$@"')[0],
        'gh() { [[ "$1 $2" == "attestation verify" ]] || return 1; return "$VERIFY_STATUS"; }',
        'curl() { exit 99; }',
        'download_release_bundle "$OUTPUT" x64 "$EMBEDDED_BOOTSTRAP_REF"'
      ].join("\n");
      const result = spawnSync("bash", ["-c", script], { cwd: dir, env: {
        PATH: process.env.PATH, TERRARIUM_RELEASE_DIR: dir, TERRARIUM_REVISION: revision,
        OUTPUT: output, VERIFY_STATUS: auth
      } });
      return { output, status: result.status };
    };
    const verified = verify();
    expect(verified.status).toBe(0);
    expect(JSON.parse(readFileSync(join(verified.output, "release.json"), "utf8"))).toEqual(metadata);
    expect(JSON.parse(readFileSync(join(verified.output, "runtime.json"), "utf8"))).toEqual({
      arch: "x64", packages: TERRARIUM_ANSIBLE_PIP_PACKAGES
    });
    expect(existsSync(join(verified.output, "ansible/site.yml"))).toBeTrue();
    expect(existsSync(join(verified.output, "tests"))).toBeFalse();
    expect(verify("b".repeat(40)).status).not.toBe(0);
    expect(verify(metadata.revision, "1").status).not.toBe(0);
    appendFileSync(join(dir, "terrarium-linux-x64.zip"), "tampered");
    expect(verify().status).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
