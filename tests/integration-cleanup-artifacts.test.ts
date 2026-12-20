import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, spyOn, test } from "bun:test";
import { collectHostArtifacts } from "./integration/cleanup";
import type { IntegrationContext } from "./integration/context";
import { IntegrationLogger } from "./integration/lib/logger";
import { SshHost } from "./integration/remote/ssh";
import type { ManagedHost } from "./integration/types";

test("failed SSH and diagnostic probes never emit arguments, command output or private files", async () => {
  const outputDir = mkdtempSync(join(tmpdir(), "terrarium-report-"));
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const secret = "SYNTHETIC-MARKER";
    const logger = new IntegrationLogger(join(outputDir, "ssh.log"));
    let count = 0;
    const ssh = new SshHost("example.test", "root", "fake-key", logger, async () => {
      if (++count === 4) throw new Error(secret);
      return { exitCode: 1, stdout: secret, stderr: secret };
    });
    const context = { config: { outputDir }, ssh: () => ssh } as unknown as IntegrationContext;
    await expect(ssh.exec(`cluster join --token ${secret}`, { env: { PASSWORD: secret } })).rejects.toThrow(/^SSH command failed \(exit 1\)$/);
    await collectHostArtifacts(context, { label: "primary" } as ManagedHost);

    expect(readdirSync(outputDir).sort()).toEqual(["diagnostics", "ssh.log"]);
    expect(readdirSync(join(outputDir, "diagnostics"))).toEqual(["primary.json"]);
    const report = readFileSync(join(outputDir, "diagnostics/primary.json"), "utf8");
    const status = JSON.parse(report);
    expect(status.map((check: { status: number | null }) => check.status)).toEqual([1, 1, null]);
    expect(Object.keys(status[0]).sort()).toEqual(["elapsedMs", "name", "status"]);
    expect(report.length).toBeLessThan(1024);
    const transcript = readFileSync(logger.path, "utf8");
    expect(transcript).toContain("ssh exit=1 elapsed_ms=");
    expect([transcript, report, JSON.stringify(log.mock.calls)].join("")).not.toContain(secret);
  } finally {
    log.mockRestore();
    rmSync(outputDir, { recursive: true, force: true });
  }
});
