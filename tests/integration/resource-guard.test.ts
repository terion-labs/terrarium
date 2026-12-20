import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { IntegrationLogger } from "./lib/logger";
import { IntegrationResourceGuard } from "./resource-guard";
import { CleanupManifestStore } from "./resources";

const logger = {
  path: "",
  info() {},
  warn() {},
  error() {},
  child() {
    return logger;
  }
} as unknown as IntegrationLogger;

function createStore(): { dir: string; store: CleanupManifestStore } {
  const dir = mkdtempSync(join(tmpdir(), "terrarium-resource-guard-"));
  return {
    dir,
    store: new CleanupManifestStore(join(dir, "resources.json"), "guard-test")
  };
}

describe("integration resource guard", () => {
  test.each(["release", "stop"])("ignores late probe results after %s", async operation => {
    const { dir, store } = createStore();
    try {
      store.recordHetznerServer({ id: 42, name: "primary", label: "primary", ipv4: "192.0.2.42" });
      const errors: Error[] = [];
      const probe = Promise.withResolvers<boolean>();
      const guard = new IntegrationResourceGuard({
        resources: store,
        logger,
        hetzner: { serverExists: () => probe.promise },
        onFatal: error => { errors.push(error); }
      });
      const check = guard.checkOnce();
      if (operation === "stop") guard.stop();
      else await guard.allowExpectedServerDeletion(42, async () => store.removeHetznerServer(42));
      probe.resolve(false);
      await check;
      expect(errors).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails fast when a tracked Hetzner server disappears", async () => {
    const { dir, store } = createStore();
    try {
      store.recordHetznerServer({ id: 42, name: "terrarium-guard-test-primary", label: "primary", ipv4: "192.0.2.42" });
      const fatalErrors: Error[] = [];
      const guard = new IntegrationResourceGuard({
        resources: store,
        logger,
        hetzner: {
          async serverExists() {
            return false;
          }
        },
        onFatal(error) {
          fatalErrors.push(error);
        }
      });

      await guard.checkOnce();

      expect(fatalErrors).toHaveLength(1);
      expect(fatalErrors[0]?.message).toContain("primary/terrarium-guard-test-primary (42)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ignores intentional server release while the delete is in progress", async () => {
    const { dir, store } = createStore();
    try {
      store.recordHetznerServer({ id: 42, name: "terrarium-guard-test-primary", label: "primary", ipv4: "192.0.2.42" });
      const fatalErrors: Error[] = [];
      const guard = new IntegrationResourceGuard({
        resources: store,
        logger,
        hetzner: {
          async serverExists() {
            return false;
          }
        },
        onFatal(error) {
          fatalErrors.push(error);
        }
      });

      await guard.allowExpectedServerDeletion(42, async () => {
        await guard.checkOnce();
      });

      expect(fatalErrors).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
