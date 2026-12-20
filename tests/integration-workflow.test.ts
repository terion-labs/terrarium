import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { spawnSync } from "node:child_process";

const repoRoot = join(import.meta.dir, "..");

function workflow(name: string): Record<string, any> {
  return YAML.parse(readFileSync(join(repoRoot, ".github/workflows", name), "utf8"));
}

describe("integration workflows", () => {
  test("full integration runs smoke and post-smoke as independent slices", () => {
    const full = workflow("integration-full.yml");
    const smoke = full.jobs.smoke;
    const postSmoke = full.jobs.post_smoke;

    expect(smoke).toBeDefined();
    expect(postSmoke).toBeDefined();
    expect(smoke.needs).toBe("validate");
    expect(postSmoke.needs).toBe("validate");
    const validate = full.jobs.validate.steps[0].run;
    for (const only of ["", "all", "smoke", "full", "s3", "typo"]) {
      expect(spawnSync("bash", ["-c", validate], { env: { ONLY: only } }).status).toBe(only === "typo" ? 1 : 0);
    }
    expect(smoke.if).toBe("${{ inputs.only == '' || inputs.only == 'all' || inputs.only == 'smoke' }}");
    expect(postSmoke.if).toBe("${{ inputs.only == '' || inputs.only == 'all' || inputs.only == 'full' }}");
    expect(smoke.steps.find((step: { name: string }) => step.name === "Run smoke suite").run).toContain("bun run tests/integration/index.ts --suite smoke");
    expect(postSmoke.steps.find((step: { name: string }) => step.name === "Run post-smoke suite").run).toContain("bun run tests/integration/index.ts --suite full --only full");
  });

  test("parallel integration slices use isolated resources and SSH keys", () => {
    const full = workflow("integration-full.yml");
    const standaloneSmoke = workflow("integration-smoke.yml");
    const fullSmoke = full.jobs.smoke;
    const postSmoke = full.jobs.post_smoke;
    const smoke = standaloneSmoke.jobs.smoke;

    expect(fullSmoke.env.TERRARIUM_INTEGRATION_SLUG).toBe("gha-${{ github.run_id }}-${{ github.run_attempt }}-smoke-${{ matrix.ubuntu }}");
    expect(postSmoke.env.TERRARIUM_INTEGRATION_SLUG).toBe("gha-${{ github.run_id }}-${{ github.run_attempt }}-post-smoke-${{ matrix.ubuntu }}");
    expect(fullSmoke.env.TERRARIUM_INTEGRATION_IP_DNS_DOMAIN).toBe(
      "${{ vars.TERRARIUM_INTEGRATION_IP_DNS_DOMAIN || 'nip.io' }}"
    );
    expect(postSmoke.env.TERRARIUM_INTEGRATION_IP_DNS_DOMAIN).toBe(
      "${{ vars.TERRARIUM_INTEGRATION_IP_DNS_DOMAIN || 'nip.io' }}"
    );
    expect(fullSmoke.env.TERRARIUM_INTEGRATION_OUTPUT_DIR).toBe("${{ github.workspace }}/tests/integration/output/smoke-${{ matrix.ubuntu }}");
    expect(postSmoke.env.TERRARIUM_INTEGRATION_OUTPUT_DIR).toBe("${{ github.workspace }}/tests/integration/output/post-smoke-${{ matrix.ubuntu }}");

    expect(smoke.env.TERRARIUM_INTEGRATION_SLUG).toBe("gha-${{ github.run_id }}-${{ github.run_attempt }}-smoke-${{ matrix.ubuntu }}");
    expect(smoke.env.TERRARIUM_INTEGRATION_IP_DNS_DOMAIN).toBe("${{ vars.TERRARIUM_INTEGRATION_IP_DNS_DOMAIN || 'nip.io' }}");
    // Standalone, full and release jobs draw on the same six-host allocation.
    expect(smoke.concurrency).toEqual(fullSmoke.concurrency);
    expect(fullSmoke.concurrency).toEqual({ group: "terrarium-integration-smoke-${{ matrix.ubuntu }}", "cancel-in-progress": false });
    expect(postSmoke.concurrency).toEqual({ group: "terrarium-integration-post-smoke", "cancel-in-progress": false });
    expect(postSmoke.strategy["max-parallel"]).toBe(1);

    for (const job of [fullSmoke, postSmoke, smoke]) {
      for (const [key, value] of Object.entries(job.env)) {
        expect([key, value].join(" ")).not.toContain("secrets.");
      }
      expect(job.steps.filter((step: { env?: Record<string, string> }) => step.env?.HCLOUD_TOKEN)
        .map((step: { name: string }) => step.name)).toEqual([job === postSmoke ? "Run post-smoke suite" : "Run smoke suite"]);
      expect(job.strategy.matrix.ubuntu).toEqual(["24.04", "26.04"]);
      expect(job.env.HCLOUD_IMAGE).toBe("ubuntu-${{ matrix.ubuntu }}");
      const keygenStep = job.steps.find((step: { name?: string }) => step.name === "Generate integration SSH key");
      expect(keygenStep?.run).toContain("ssh-keygen -t ed25519");
      expect(keygenStep?.run).toContain("HCLOUD_SSH_PRIVATE_KEY_FILE=");
      expect(keygenStep?.run).toContain("HCLOUD_SSH_PUBLIC_KEY_FILE=");
    }
  });

  test("failed cloud jobs only publish short-lived status reports", () => {
    for (const job of Object.values<any>(workflow("integration-full.yml").jobs)) {
      if (!job.env?.TERRARIUM_INTEGRATION_OUTPUT_DIR) continue;
      const uploads = job.steps.filter((step: {uses?: string}) => step.uses?.startsWith("actions/upload-artifact@"));
      expect(uploads).toHaveLength(1);
      expect(uploads[0].with.path).toBe("${{ env.TERRARIUM_INTEGRATION_OUTPUT_DIR }}/diagnostics/*.json");
      expect(uploads[0].with["retention-days"]).toBeLessThanOrEqual(3);
    }
  });
});
