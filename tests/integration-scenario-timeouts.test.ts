import { describe, expect, test } from "bun:test";
import { waitForDetachedCommand } from "./integration/scenarios/common";
import type { SshHost } from "./integration/remote/ssh";
import { classifyJoinError } from "../scripts/ctl/cluster";
import { lastTaskLocation } from "./integration/remote/task-location";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

test("provisioning failures report only a checked-in Ansible task coordinate", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "terrarium-status-"));
  const path = "/root/terrarium-install-full-file.log";
  const log = join(tmp, "install.log");
  try {
    const host = {
      async execAllowFailure(command: string) {
        const proc = Bun.spawnSync(["bash", "-c", command.replace(path, log)]);
        return { exitCode: proc.exitCode ?? 1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
      }
    };
    writeFileSync(log, "TASK [first]\nTASK [Run Traefik sync after all dependent services are configured] ***\nfatal: secret\n");
    expect(await lastTaskLocation(host, path)).toMatch(/^ansible\/site.yml:\d+$/);
    writeFileSync(log, "TASK [base : Install terrariumctl] ***\nfatal: secret\n");
    expect(await lastTaskLocation(host, path)).toMatch(/^ansible\/roles\/base\/tasks\/main.yml:\d+$/);
    const reason = classifyJoinError("Failed to initialize storage pool: key source is cluster member specific; private data");
    writeFileSync(log, "Joining the LXD cluster\nLXD join failed during " + reason + " (exit 1). Private token");
    expect(await lastTaskLocation(host, path)).toBe("LXD join failed during storage registration");
    writeFileSync(log, "TASK [Report the configuration failure without exposing the document] ***\nfatal: Configuration store unavailable. secret\n");
    expect(await lastTaskLocation(host, path)).toBe("Configuration store unavailable");
    writeFileSync(log, "TASK [malformed private data] ***\nsecret\n");
    expect(await lastTaskLocation(host, path)).toBeUndefined();
    expect(await lastTaskLocation({ async execAllowFailure() {
      return { exitCode: 0, stdout: "42\nsecret", stderr: "" };
    } }, path)).toBeUndefined();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
