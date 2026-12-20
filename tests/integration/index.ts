import { cac } from "cac";
import { createContext, type IntegrationContext } from "./context";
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

try {
  let context: IntegrationContext | undefined;
  let cleanupStarted = false;
  let fatalCleanupStarted = false;

  async function cleanupOnce(reason: string): Promise<void> {
    if (!context || cleanupStarted) {
      return;
    }
    cleanupStarted = true;
    context.logger.warn(`running integration cleanup (${reason})`);
    await context.runCleanup();
  }

  async function failFast(error: Error): Promise<void> {
    if (fatalCleanupStarted) {
      return;
    }
    fatalCleanupStarted = true;
    context?.logger.error(error.message);
    console.error(`terrarium-integration: ${error.message}`);
    await cleanupOnce("resource-guard");
    process.exit(1);
  }

  function installSignalHandler(signal: NodeJS.Signals): void {
    process.on(signal, () => {
      void (async () => {
        await cleanupOnce(signal);
        process.exit(signal === "SIGINT" ? 130 : 143);
      })();
    });
  }

  const parsed = cli.parse();
  if ((parsed.options as Record<string, unknown>).help) {
    process.exit(0);
  }
  const options = cli.options as unknown as Record<string, unknown>;
  const suite = String(options.suite || "smoke") as SuiteName;
  if (!["smoke", "full"].includes(suite)) {
    throw new Error(`unsupported suite: ${suite}`);
  }

  const normalized: IntegrationCliOptions = {
    suite,
    only: Array.isArray(options.only) ? (options.only as string[]) : options.only ? [String(options.only)] : [],
    keepOnFailure: Boolean(options.keepOnFailure),
    reuseInfra: Boolean(options.reuseInfra),
    releasePreflight: Boolean(options.releasePreflight),
    cleanupOnly: Boolean(options.cleanupOnly)
  };

  context = createContext(normalized);
  installSignalHandler("SIGINT");
  installSignalHandler("SIGTERM");

  if (normalized.cleanupOnly) {
    await cleanupOnce("cleanup-only");
    process.exit(0);
  }

  context.startResourceGuard((error) => {
    void failFast(error);
  });

  await context.buildLinuxBundle();

  try {
    if (suite === "smoke") {
      await context.withScenario("smoke", async () => {
        await runSmokeSuite(context);
      });
    } else {
      await context.withScenario("smoke", async () => {
        await runSmokeSuite(context);
      });
      await context.withScenario("full", async () => {
        await runFullSuite(context);
      });
    }
  } finally {
    if (!context.config.keepOnFailure) {
      await cleanupOnce("normal-exit");
    } else {
      context.logger.warn("KEEP_ON_FAILURE enabled, leaving infrastructure in place");
    }
  }
} catch (error) {
  console.error("terrarium-integration failed. See operation statuses in the integration log.");
  process.exit(1);
}
