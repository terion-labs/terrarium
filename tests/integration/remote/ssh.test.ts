import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SshHost } from "./ssh";
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SCP_ATTEMPTS,
  DEFAULT_SCP_COMMAND_TIMEOUT_MS,
  DEFAULT_SSH_HOUSEKEEPING_ATTEMPTS,
  DEFAULT_SSH_HOUSEKEEPING_TIMEOUT_MS,
  DEFAULT_SSH_COMMAND_TIMEOUT_MS,
  sshCommandTimeoutMs
} from "./ssh";

describe("SSH helpers", () => {
  test("applies a local timeout to SSH commands by default", () => {
    expect(sshCommandTimeoutMs()).toBe(DEFAULT_SSH_COMMAND_TIMEOUT_MS);
    expect(sshCommandTimeoutMs({ timeoutMs: 1234 })).toBe(1234);
  });

  test("bounds stalled SCP attempts below the full remote command timeout", () => {
    expect(DEFAULT_SCP_ATTEMPTS).toBeGreaterThan(1);
    expect(DEFAULT_SCP_COMMAND_TIMEOUT_MS).toBeLessThan(DEFAULT_SSH_COMMAND_TIMEOUT_MS);
  });

  test("bounds SSH housekeeping commands so chmod stalls fail fast", () => {
    expect(DEFAULT_SSH_HOUSEKEEPING_ATTEMPTS).toBeGreaterThan(1);
    expect(DEFAULT_SSH_HOUSEKEEPING_TIMEOUT_MS).toBeLessThan(DEFAULT_SSH_COMMAND_TIMEOUT_MS);
    expect(DEFAULT_SSH_HOUSEKEEPING_TIMEOUT_MS * DEFAULT_SSH_HOUSEKEEPING_ATTEMPTS).toBeLessThan(DEFAULT_SSH_COMMAND_TIMEOUT_MS);
  });
});

test("detached commands publish their exact status separately from private output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trm-ssh-"));
  const script = join(dir, "run.sh");
  const status = join(dir, "run status");
  const log = join(dir, "run.log");
  const fixture = {
    async write(path: string, body: string) { writeFileSync(path, body); },
    async exec() {
      const result = Bun.spawnSync(["bash", script]);
      expect(result.exitCode).toBe(19);
      expect(result.stdout.length + result.stderr.length).toBe(0);
    }
  };
  try {
    await SshHost.prototype.execDetached.call(fixture as unknown as SshHost, "echo fixture-private >&2; exit 19", script, status, log);
    expect(readFileSync(status, "utf8")).toBe("19\n");
    expect(readFileSync(log, "utf8")).toBe("fixture-private\n");
    expect(statSync(log).mode & 0o077).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(["run status", "run.log", "run.sh"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
