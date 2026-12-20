import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IntegrationContext } from "./context";
import type { ManagedHost } from "./types";

// Diagnostic data crosses the CI artifact boundary. Never forward files,
// command output, stack traces or values sourced from the remote machine.
const probes = {
  docker: "systemctl is-active --quiet docker.service",
  traefik: "systemctl is-active --quiet traefik.service",
  logto: "systemctl is-active --quiet terrarium-logto.service",
  oauth2: "curl -fs --max-time 5 -o /dev/null http://127.0.0.1:4180/ping",
  pool: "zpool list -H terrarium",
  lxd: "lxc info"
};

export async function collectHostArtifacts(context: IntegrationContext, host: ManagedHost): Promise<void> {
  if (!/^[a-z0-9_-]{1,64}$/i.test(host.label)) {
    throw new Error("invalid host label");
  }
  const ssh = context.ssh(host);
  const checks = [];
  for (const [name, command] of Object.entries(probes)) {
    const start = Date.now();
    let status: number | null = null;
    try {
      const result = await ssh.execAllowFailure(`(${command}) >/dev/null 2>&1`, { timeoutMs: 10_000 });
      if (Number.isInteger(result.exitCode)) status = result.exitCode;
    } catch {
      // A transport failure must not obscure the original failure.
    }
    checks.push({ name, status, elapsedMs: Date.now() - start });
    if (status === null || status === 255 || status === 124) break;
  }

  const dir = join(context.config.outputDir, "diagnostics");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${host.label}.json`), JSON.stringify(checks, null, 2) + "\n", { mode: 0o600 });
}
