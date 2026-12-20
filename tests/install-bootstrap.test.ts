import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Execute the real shell functions in an isolated harness. Replace host setup
// and the final executable, never run privileged provisioning in a unit test.
function bootstrap(args: string[], fixture: string) {
  const dir = mkdtempSync(join(tmpdir(), "bootstrap-"));
  try {
    const source = readFileSync(join(import.meta.dir, "../install.sh"), "utf8");
    const harness = source
      .slice(0, source.lastIndexOf('main "$@"'))
      .replace('bootstrap_parent="/var/lib/terrarium/bootstrap"', 'bootstrap_parent="$PWD/bootstrap"');
    writeFileSync(
      join(dir, "test.sh"),
      harness +
        `
require_root() { return 0; }
ensure_os() { return 0; }
ensure_bootstrap_deps() { return 0; }
install() { mkdir -p "$PWD/bootstrap"; }
detect_arch() { echo x64; }
build_from_source() { echo "source $2"; }
run_terrariumctl_install() { shift 2; printf 'run <%s>\\n' "$@"; }
curl() {
  if [[ $2 = *api.github.com* ]]; then
    if [[ $CASE = no-release ]]; then echo '[]'; else
      echo '[{"tag_name":"draft","draft":true},{"tag_name":"1.2.3","assets":[{"name":"terrarium-linux-x64.zip"}]}]'
    fi
    return
  fi
  if [[ $2 = */SHA256SUMS ]]; then
    printf '%s  terrarium-linux-x64.zip\\n' "$DIGEST" > "$4"
  elif [[ $CASE = corrupt ]]; then echo corrupt > "$4"
  else printf 'test bundle' > "$4"; fi
}
gh() { [[ "$1 $2" = "attestation verify" && "$*" = *--signer-workflow* && $CASE != bad-signer ]]; }
unzip() { mkdir -p "$4/dist"; touch "$4/dist/terrariumctl"; chmod 755 "$4/dist/terrariumctl"; }
main "$@"
`
    );
    const result = Bun.spawnSync(["bash", "test.sh", ...args], {
      cwd: dir,
      env: { PATH: process.env.PATH, CASE: fixture, DIGEST: new Bun.CryptoHasher("sha256").update("test bundle").digest("hex") }
    });
    return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a missing latest release, incorrect digest or wrong signer cannot fall back to a checkout", () => {
  for (const failure of ["no-release", "corrupt", "bad-signer"]) {
    const r = bootstrap([], failure);
    expect(r.code).not.toBe(0);
    expect(r.output).not.toContain("source ");
    expect(r.output).not.toContain("run <");
  }
});

test("a verified latest bundle receives arguments intact and an explicit branch selects a build", () => {
  const r = bootstrap(["--update", "--non-interactive", "--flag", "two words"], "valid");
  expect(r.output).toContain("run <1.2.3>");
  expect(r.output).toContain("run <two words>");
  expect(r.code).toBe(0);
  expect(bootstrap(["--ref", "feature/next"], "valid").output).toContain("source feature/next");
});

test("interactive bootstrap preserves installer failure even when the tty closes successfully", () => {
  const dir = mkdtempSync(join(tmpdir(), "bootstrap-tty-"));
  try {
    const source = readFileSync(join(import.meta.dir, "../install.sh"), "utf8");
    // Use a fixed descriptor for older Bash versions that lack dynamic descriptor allocation.
    const functions = source
      .slice(0, source.lastIndexOf('main "$@"'))
      .replace("exec {tty_fd}</dev/tty", "tty_fd=3; exec 3</dev/null")
      .replace("exec {tty_fd}<&-", "exec 3<&-");
    writeFileSync(
      join(dir, "test.sh"),
      functions +
        `
FORWARD_ARGS=()
installer() { return 23; }
run_terrariumctl_install "$PWD" installer 1.0.1 || exit $?
`
    );
    const result = Bun.spawnSync(["bash", "test.sh"], { cwd: dir });
    expect(result.exitCode).toBe(23);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
