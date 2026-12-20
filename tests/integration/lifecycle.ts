import type { SuiteName } from "./types";

// Only fixed, operator-facing diagnostics can be rendered on CI.
export class IntegrationInputError extends Error {}

export function selectScenarios(suite: SuiteName, only: string[]): SuiteName[] {
  const available: SuiteName[] = suite === "full" ? ["smoke", "full"] : ["smoke"];
  if (only.some(name => !available.some(scenario => scenario === name))) {
    throw new IntegrationInputError(`Invalid --only for this suite. Select ${available.join(" or ")}.`);
  }
  return available.filter(name => !only.length || only.includes(name));
}

export async function runWithCleanup(
  run: () => Promise<void>,
  cleanup: () => Promise<void>,
  keepOnFailure: boolean,
  retain: () => void
): Promise<void> {
  try {
    await run();
  } catch (failure) {
    if (keepOnFailure) {
      retain();
    } else {
      try {
        await cleanup();
      } catch (cleanupFailure) {
        throw new AggregateError([failure, cleanupFailure], "Integration and cleanup both failed", { cause: failure });
      }
    }
    throw failure;
  }
  await cleanup();
}

// Report only known categories and repository coordinates. The error text may
// include provider responses, credentials or raw output from the remote host.
export function failureLocation(error: unknown): string {
  if (!(error instanceof Error)) return "unknown operation";
  const status = /\b(?:HTTP|exit) (\d{1,3})\b/i.exec(error.message)?.[1];
  const files = /\/tests\/integration\/((?:(?:provider|scenarios|remote|assertions|lib)\/)?[a-z-]+\.ts:\d{1,5}):\d+\)?$/;
  const locations = (error.stack ?? "").split("\n").filter(line => /^\s+at /.test(line))
    .map(line => files.exec(line)?.[1]).filter(Boolean).slice(0, 5);
  return [status && "status " + status, ...locations].filter(Boolean).join(" / ") || "unknown operation";
}
