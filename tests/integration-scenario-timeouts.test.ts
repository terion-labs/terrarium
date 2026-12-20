import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { waitForDetachedCommand } from "./integration/scenarios/common";
import type { SshHost } from "./integration/remote/ssh";

describe("integration scenario timeout guardrails", () => {
  const commonSource = readFileSync(new URL("./integration/scenarios/common.ts", import.meta.url), "utf8");

  test("logs and bounds LXD API verification after identity-provider switches", () => {
    expect(commonSource).toContain("verify ${host.label} LXD API");
    expect(commonSource).toContain("verified ${host.label} LXD API");
    expect(commonSource).toContain("LXD API verification for ${host.label}");
    expect(commonSource).toContain("Date.now() + (options.timeoutMs ?? LXD_API_POLL_TIMEOUT_MS)");
    expect(commonSource).toContain("assertSafeLxdApiRootResponse(response, host.domains.lxd, host.domains.auth);");
    expect(commonSource).toContain("external OIDC LXD API for ${host.label}");
    expect(commonSource).toContain("local IDP LXD API for ${host.label}");
    expect(commonSource.match(/verifyLxdApi\(host, context\)/g)?.length).toBe(2);
  });

  test("reports the exit status without fetching sensitive installer logs", async () => {
    const calls: string[] = [];
    const host = {
      execAllowFailure: async (command: string) => {
        calls.push(command);
        return { exitCode: 0, stdout: "2\n", stderr: "sensitive" };
      }
    } as unknown as SshHost;

    await expect(waitForDetachedCommand(host, "/root/command.exit", 5000)).rejects.toThrow(/^remote command failed with exit 2$/);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("command.exit");
    await expect(waitForDetachedCommand(host, "/root/command.exit", 0)).rejects.toThrow("timed out");
    expect(calls).toHaveLength(1);
  });
});
