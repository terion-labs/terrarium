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
