import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAllowFailure, shellEscape } from "../lib/process";
import { IntegrationLogger } from "../lib/logger";

export type SshExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

const REMOTE_READ_ATTEMPTS = 5;
const REMOTE_READ_TIMEOUT_MS = 20000;
export const DEFAULT_SSH_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_SSH_HOUSEKEEPING_TIMEOUT_MS = 30 * 1000;
export const DEFAULT_SSH_HOUSEKEEPING_ATTEMPTS = 4;
export const DEFAULT_SCP_COMMAND_TIMEOUT_MS = 90 * 1000;
export const DEFAULT_SCP_ATTEMPTS = 4;

export function sshCommandTimeoutMs(options: { timeoutMs?: number } = {}): number {
  return options.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS;
}

/**
 * Thin SSH client for driving ephemeral Terrarium test hosts.
 *
 * The integration suite uses plain `ssh`/`scp` so local manual runs and GitHub
 * Actions behave the same way and we avoid a second transport stack.
 */
export class SshHost {
  readonly host: string;
  readonly user: string;
  readonly keyPath: string;
  readonly logger: IntegrationLogger;

  constructor(host: string, user: string, keyPath: string, logger: IntegrationLogger, private readonly execute = runAllowFailure) {
    this.host = host;
    this.user = user;
    this.keyPath = keyPath;
    this.logger = logger;
  }

  private connectionArgs(): string[] {
    return [
      "-i",
      this.keyPath,
      "-o",
      "BatchMode=yes",
      "-o",
      "LogLevel=ERROR",
      "-o",
      "ConnectTimeout=15",
      "-o",
      "ServerAliveInterval=30",
      "-o",
      "ServerAliveCountMax=20",
      "-o",
      "TCPKeepAlive=yes",
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null"
    ];
  }

  private baseArgs(): string[] {
    return [
      ...this.connectionArgs(),
      `${this.user}@${this.host}`
    ];
  }

  async waitForSsh(timeoutMs = 420000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastFailure = "";
    while (Date.now() < deadline) {
      const perAttemptTimeoutMs = Math.min(15000, Math.max(5000, deadline - Date.now()));
      const result = await this.attempt("ssh", [...this.baseArgs(), "true"], perAttemptTimeoutMs);
      if (result.exitCode === 0) {
        return;
      }
      lastFailure = `exit ${result.exitCode}`;
      await Bun.sleep(5000);
    }
    const suffix = lastFailure ? `; last failure: ${lastFailure}` : "";
    throw new Error(`timed out waiting for SSH on ${this.host}${suffix}`);
  }

  async exec(command: string, options: { env?: Record<string, string>; timeoutMs?: number } = {}): Promise<string> {
    const result = await this.execAllowFailure(command, options);
    if (result.exitCode !== 0) {
      throw new Error(`SSH command failed (exit ${result.exitCode})`);
    }
    return result.stdout;
  }

  private async attempt(operation: "ssh" | "scp", args: string[], timeoutMs: number): Promise<SshExecResult> {
    const start = Date.now();
    const result = await this.execute([operation, ...args], { timeoutMs });
    this.logger.info(`${operation} exit=${result.exitCode} elapsed_ms=${Date.now() - start}`);
    return result;
  }

  async execAllowFailure(command: string, options: { env?: Record<string, string>; timeoutMs?: number } = {}): Promise<SshExecResult> {
    const envPrefix =
      options.env && Object.keys(options.env).length > 0
        ? `${Object.entries(options.env)
            .map(([key, value]) => `${key}=${shellEscape(value)}`)
            .join(" ")} `
        : "";
    return this.attempt("ssh", [...this.baseArgs(), `${envPrefix}bash -lc ${shellEscape(command)}`], sshCommandTimeoutMs(options));
  }

  async execScript(script: string, remotePath: string): Promise<void> {
    await this.write(remotePath, script, "700");
    await this.exec(shellEscape(remotePath));
  }

  async copyTo(localPath: string, remotePath: string): Promise<void> {
    await this.scpWithRetries([...this.connectionArgs(), localPath, `${this.user}@${this.host}:${remotePath}`]);
  }

  async read(remotePath: string): Promise<string> {
    let lastFailure = "";
    for (let attempt = 1; attempt <= REMOTE_READ_ATTEMPTS; attempt += 1) {
      const result = await this.execAllowFailure(`cat ${shellEscape(remotePath)}`, { timeoutMs: REMOTE_READ_TIMEOUT_MS });
      if (result.exitCode === 0) {
        return result.stdout;
      }
      lastFailure = `exit ${result.exitCode}`;
      if (attempt < REMOTE_READ_ATTEMPTS) {
        await Bun.sleep(attempt * 1000);
      }
    }

    throw new Error(`SSH read failed: ${lastFailure}`);
  }

  async write(remotePath: string, content: string, mode = "600"): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "terrarium-ssh-"));
    try {
      const path = join(dir, "upload");
      writeFileSync(path, content, { mode: 0o600 });
      await this.copyTo(path, remotePath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    await this.execHousekeeping(`chmod ${mode} ${shellEscape(remotePath)}`);
  }

  async uploadKeypair(privateKeyPath: string, publicKeyPath: string, remotePrivateKeyPath: string): Promise<void> {
    await this.copyTo(privateKeyPath, remotePrivateKeyPath);
    await this.execHousekeeping(`chmod 600 ${shellEscape(remotePrivateKeyPath)}`);
    await this.copyTo(publicKeyPath, `${remotePrivateKeyPath}.pub`);
    await this.execHousekeeping(`chmod 644 ${shellEscape(`${remotePrivateKeyPath}.pub`)}`);
  }

  private async execHousekeeping(command: string): Promise<string> {
    let lastFailure = "";
    for (let attempt = 1; attempt <= DEFAULT_SSH_HOUSEKEEPING_ATTEMPTS; attempt += 1) {
      const result = await this.execAllowFailure(command, { timeoutMs: DEFAULT_SSH_HOUSEKEEPING_TIMEOUT_MS });
      if (result.exitCode === 0) {
        return result.stdout;
      }

      lastFailure = `exit ${result.exitCode}`;
      if (attempt < DEFAULT_SSH_HOUSEKEEPING_ATTEMPTS && isRetryableHousekeepingFailure(result)) {
        this.logger.warn(
          `SSH housekeeping failed on attempt ${attempt}/${DEFAULT_SSH_HOUSEKEEPING_ATTEMPTS}; retrying: ${lastFailure}`
        );
        await Bun.sleep(attempt * 1000);
        continue;
      }
      break;
    }

    throw new Error(`SSH housekeeping failed after SSH housekeeping retries\n${lastFailure}`);
  }

  private async scpWithRetries(cmd: string[]): Promise<void> {
    let lastFailure = "";
    for (let attempt = 1; attempt <= DEFAULT_SCP_ATTEMPTS; attempt += 1) {
      const result = await this.attempt("scp", cmd, DEFAULT_SCP_COMMAND_TIMEOUT_MS);
      if (result.exitCode === 0) {
        return;
      }

      lastFailure = `exit ${result.exitCode}`;
      if (attempt < DEFAULT_SCP_ATTEMPTS) {
        this.logger.warn(`SCP failed on attempt ${attempt}/${DEFAULT_SCP_ATTEMPTS}; retrying: ${lastFailure}`);
        await this.waitForSsh(45000).catch(() => undefined);
        await Bun.sleep(attempt * 2000);
      }
    }

    throw new Error(`SCP failed after ${DEFAULT_SCP_ATTEMPTS} attempts\n${lastFailure}`);
  }

  /**
   * Starts a long-running shell command remotely without holding the SSH session open.
   *
   * Terrarium install and reconfigure flows can restart SSH-related services.
   * Detached execution plus a status file lets the harness reconnect and keep
   * observing progress instead of treating that restart as a hard failure.
   */
  async execDetached(command: string, remoteScriptPath: string, remoteStatusPath: string, remoteLogPath: string): Promise<void> {
    const script = `#!/usr/bin/env bash
set -euo pipefail
umask 077
set +e
(
  ${command}
) >${shellEscape(remoteLogPath)} 2>&1
status=$?
printf '%s\n' "$status" >${shellEscape(remoteStatusPath + ".tmp")} &&
  mv -f -- ${shellEscape(remoteStatusPath + ".tmp")} ${shellEscape(remoteStatusPath)}
exit "$status"
`;
    await this.write(remoteScriptPath, script, "700");
    await this.exec(`nohup ${shellEscape(remoteScriptPath)} >/dev/null 2>&1 &`);
  }
}

function isRetryableHousekeepingFailure(result: SshExecResult): boolean {
  return result.exitCode === 124 || result.exitCode === 255;
}
