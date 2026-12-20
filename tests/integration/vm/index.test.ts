import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function runLab(expected: string) {
  const dir = mkdtempSync(join(tmpdir(), "vm-harness-"));
  try {
    // PATH contains only this fake transport. No host or installed SSH client is reachable.
    writeFileSync(join(dir, "ssh"), `#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  *"/1.0"*)
    case "$*" in *lab-a*) name=node1;; *) name=node2;; esac
    printf '{"environment":{"server_clustered":true,"server_name":"%s","instance_types":["virtual-machine"]}}\\n' "$name"
    ;;
  *sha256sum*) printf '%s  /usr/local/bin/terrariumctl\\n' "$DIGEST";;
  *) echo synthetic-marker >&2; exit 1;;
esac
`, { mode: 0o700 });
    const calls = join(dir, "calls");
    const result = spawnSync(process.execPath, [join(import.meta.dir, "index.ts"),
      "--host", "lab-a", "--peer", "lab-b", "--expect-sha256", expected, "--output", dir], {
      encoding: "utf8", timeout: 5000, env: { PATH: dir, DIGEST: "a".repeat(64), CALLS: calls }
    });
    return { status: result.status, stderr: result.stderr, calls: readFileSync(calls, "utf8"),
      results: JSON.parse(readFileSync(join(dir, "results.json"), "utf8")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an incorrect lab binary never starts provisioning or cleanup", () => {
  const run = runLab("b".repeat(64));
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("Unexpected CLI build");
  expect(run.calls.trim().split("\n")).toHaveLength(2);
  expect(run.calls).not.toContain("delete");
  expect(run.calls).not.toContain("proxy");
  expect(run.results.cleanupFailures).toEqual([]);
});

test("pinned members reach provisioning and report teardown failures without forwarding SSH output", () => {
  const run = runLab("a".repeat(64));
  expect(run.status).toBe(1);
  expect(run.calls).toContain("StrictHostKeyChecking=yes");
  expect(run.calls).toContain("delete");
  expect(run.results.cleanupFailures.length).toBeGreaterThan(0);
  expect(run.stderr).toContain("VM lab cleanup failed");
  expect(JSON.stringify([run.results, run.stderr])).not.toContain("synthetic-marker");
});
