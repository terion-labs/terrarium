import { expect, test } from "bun:test";
import type { IntegrationContext } from "./integration/context";
import type { ManagedHost } from "./integration/types";
import { runFullSuite, verifyRejectedCredentials } from "./integration/scenarios/full";

test("finishes file setup before partition provisioning and frees the quota before cluster checks", async () => {
  const events: string[] = [];
  const active = new Set<string>();
  const context = {
    config: { slug: "test" },
    registerHetznerKey: async () => 42,
    releaseHetznerHost: async ({ label }: ManagedHost) => {
      events.push("release " + label);
      active.delete(label);
    }
  } as unknown as IntegrationContext;
  await runFullSuite(context, {
    provisionHost: async (_, { label }) => {
      active.add(label);
      events.push("create " + label);
      expect(active.size).toBeLessThanOrEqual(2);
      return { label } as ManagedHost;
    },
    prepareFileHost: async () => {
      events.push("file");
      return { externalFixture: {} as never, composeRouteLabels: [] };
    },
    installPartitionHost: async () => { events.push("partition"); },
    verifyFileHost: async () => { events.push("verify"); },
    verifyTerrariumCluster: async (_, key) => {
      expect(key).toBe(42);
      expect(active.size).toBe(0);
      events.push("cluster");
    }
  });
  expect(events).toEqual(["create full-file", "file", "create full-partition", "partition", "verify",
    "release full-file", "release full-partition", "cluster"]);
});

test("only credential rejection with unchanged configuration qualifies as a negative check", async () => {
  const check = (exitCode: number, stderr: string, after = "original") => {
    const contents = ["original", after];
    return verifyRejectedCredentials({
      exec: async () => contents.shift()!,
      execAllowFailure: async () => ({ exitCode, stdout: "", stderr })
    }, "S3", "reject bad credentials");
  };
  await check(1, "Forbidden");
  for (const code of [0, 124, 127, 255]) {
    await expect(check(code, "Forbidden")).rejects.toThrow("expected an explicit S3");
  }
  await expect(check(1, "socket reset")).rejects.toThrow("expected an explicit S3");
  await expect(check(1, "Forbidden", "modified")).rejects.toThrow("changed the saved configuration");
});
