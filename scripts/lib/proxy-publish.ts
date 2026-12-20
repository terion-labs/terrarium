import { existsSync, readFileSync, rmSync } from "node:fs";
import { type runAllowFailure, writeIfChanged, writeJsonFile } from "./common";

type Run = typeof runAllowFailure;
type Port = { proto: "tcp" | "udp"; port: number };
const portKey = ({ proto, port }: Port) => `${proto}:${port}`;

export function planFirewall(previous: Port[], desired: Port[]) {
  if (!Array.isArray(previous) || !previous.every(item =>
    (item?.proto === "tcp" || item?.proto === "udp") && Number.isInteger(item.port) && item.port >= 1 && item.port <= 65535
  )) throw new Error("Invalid saved proxy firewall state");

  const applied = new Map(previous.map(item => [portKey(item), item]));
  const requested = new Map(desired.map(item => [portKey(item), item]));
  return {
    previous,
    add: desired.filter(item => !applied.has(portKey(item))),
    remove: previous.filter(item => !requested.has(portKey(item)))
  };
}

export async function applyFirewall(path: string, plan: ReturnType<typeof planFirewall>, run: Run): Promise<void> {
  const applied = new Map(plan.previous.map(item => [portKey(item), item]));
  for (const operation of ["add", "remove"] as const) {
    for (const rule of plan[operation]) {
      const args = operation === "remove" ? ["--force", "delete"] : [];
      const result = await run(["ufw", ...args, "allow", "proto", rule.proto, "from", "any", "to", "any",
        "port", String(rule.port), "comment", "terrarium-proxy"], { timeoutMs: 30_000 });
      if (result.exitCode !== 0) {
        throw new Error(`failed to ${operation} UFW rule ${portKey(rule)}: ${result.stderr.trim() || result.exitCode}`);
      }
      if (operation === "add") applied.set(portKey(rule), rule);
      else applied.delete(portKey(rule));
      // A later failure must leave successful adds and pending deletes tracked.
      writeJsonFile(path, [...applied.values()]);
    }
  }
}

type ProxyPaths = { staticConfig: string; dynamicConfig: string; restartPending: string };

function previous(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function restore(path: string, contents: string | null): void {
  if (contents === null) rmSync(path, { force: true });
  else writeIfChanged(path, contents);
}

async function restart(run: Run): Promise<void> {
  const result = await run(["systemctl", "restart", "traefik"], { timeoutMs: 90_000 });
  if (result.exitCode !== 0) throw new Error(`Traefik restart failed: ${result.stderr.trim() || result.exitCode}`);
}

/** Keep the retry marker across interrupted writes and failed restarts. */
export async function publishProxyFiles(
  paths: ProxyPaths, next: { staticYaml: string; dynamicYaml: string; probeHost: string }, run: Run
): Promise<void> {
  const oldStatic = previous(paths.staticConfig);
  const oldDynamic = previous(paths.dynamicConfig);
  const needsRestart = oldStatic !== next.staticYaml || existsSync(paths.restartPending);
  if (needsRestart) writeIfChanged(paths.restartPending, "pending\n");
  try {
    writeIfChanged(paths.staticConfig, next.staticYaml);
    writeIfChanged(paths.dynamicConfig, next.dynamicYaml);
    if (needsRestart) await restart(run);
    const ping = await run(["curl", "--disable", "-fsS", "--noproxy", "*", "--max-time", "2",
      "-H", `Host: ${next.probeHost}`, "--retry", "4", "--retry-all-errors", "--retry-delay", "1", "http://127.0.0.1:18080/ping"], { timeoutMs: 20_000 });
    if (ping.exitCode !== 0 || ping.stdout.trim() !== "OK") throw new Error("Traefik did not answer the local readiness probe");
    if (needsRestart) rmSync(paths.restartPending, { force: true });
  } catch (error) {
    try {
      restore(paths.dynamicConfig, oldDynamic);
      restore(paths.staticConfig, oldStatic);
      if (needsRestart && oldStatic !== null) await restart(run);
      // A process can die without any config change. Retry on the next pass.
      writeIfChanged(paths.restartPending, "pending\n");
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], `${error}; Traefik rollback also failed: ${rollbackError}`);
    }
    throw error;
  }
}
