import { IntegrationInputError, runWithCleanup, selectScenarios } from "./lifecycle";
import { cac } from "cac";
import { createContext } from "./context";
import type { IntegrationCliOptions, SuiteName } from "./types";
import { runSmokeSuite } from "./scenarios/smoke";
import { runFullSuite } from "./scenarios/full";

/** Main CLI entrypoint for the Terrarium real-infra integration harness. */
const cli = cac("terrarium-integration");

cli
  .option("--suite <suite>", "Suite to run: smoke or full", { default: "smoke" })
  .option("--only <scenario>", "Run only the named scenario", { default: [] })
  .option("--keep-on-failure", "Skip teardown when a scenario fails")
  .option("--reuse-infra", "Reuse previously created infrastructure when supported")
  .option("--release-preflight", "Mark the run as a release-preflight invocation")
  .option("--cleanup-only", "Clean resources from the existing output-dir manifest without provisioning")
  .help();

const suites = { smoke: runSmokeSuite, full: runFullSuite };

try {
  const parsed = cli.parse();
  if ((parsed.options as Record<string, unknown>).help) {
    process.exit(0);
  }
  const options = cli.options as unknown as Record<string, unknown>;
  const suite = String(options.suite || "smoke") as SuiteName;
  if (!["smoke", "full"].includes(suite)) {
    throw new IntegrationInputError("Unsupported --suite. Select smoke or full.");
  }

  const normalized: IntegrationCliOptions = {
    suite,
    only: Array.isArray(options.only) ? (options.only as string[]) : options.only !== undefined ? [String(options.only)] : [],
    keepOnFailure: Boolean(options.keepOnFailure),
    reuseInfra: Boolean(options.reuseInfra),
    releasePreflight: Boolean(options.releasePreflight),
    cleanupOnly: Boolean(options.cleanupOnly)
  };

  const selected = selectScenarios(suite, normalized.only);
  const context = createContext(normalized);
  let stopping = false;
  async function stop(exitCode: number): Promise<void> {
    if (stopping) return;
    stopping = true;
    try {
      await context.runCleanup();
    } finally {
      process.exit(exitCode);
    }
  }
  process.on("SIGINT", () => void stop(130));
  process.on("SIGTERM", () => void stop(143));

  if (normalized.cleanupOnly) {
    await context.runCleanup();
  } else {
    await runWithCleanup(async () => {
      if (process.env.GITHUB_ACTIONS === "true") await context.s3.verifyBucket(context.config.slug);
      context.startResourceGuard(error => {
        context.logger.error(error.message);
        void stop(1);
      });
      await context.buildLinuxBundle();
      for (const name of selected) {
        await context.withScenario(name, () => suites[name](context));
      }
    }, () => context.runCleanup(), context.config.keepOnFailure, () => {
      context.stopResourceGuard();
      context.logger.warn("KEEP_ON_FAILURE enabled, leaving infrastructure in place");
    });
  }
} catch (error) {
  console.error(error instanceof IntegrationInputError
    ? error.message
    : "terrarium-integration failed. See operation statuses in the integration log.");
  process.exit(1);
}
