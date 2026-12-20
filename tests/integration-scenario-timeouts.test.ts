import { describe, expect, test } from "bun:test";
import { waitForDetachedCommand } from "./integration/scenarios/common";
import type { SshHost } from "./integration/remote/ssh";

describe("integration scenario timeout guardrails", () => {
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
