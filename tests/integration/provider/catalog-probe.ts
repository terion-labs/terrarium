import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishSnapshotSet } from "../../../scripts/lib/publish-snapshot";
import { S3Catalog, s3Code } from "../../../scripts/lib/s3-catalog";
import { runAllowFailure } from "../../../scripts/lib/common";
import { IntegrationLogger } from "../lib/logger";
import { S3Provider, s3Failure, workflowPrefix } from "./s3";

// Exercise the real storage adapter before paying for Linux hosts. No raw
// CLI output or credentials should ever leave this process.
async function probe(work: string) {
  const env = (key: string) => {
    const value = process.env[key]?.trim();
    if (!value) throw new Error("Missing storage configuration");
    return value;
  };
  if (env("GITHUB_ACTIONS") !== "true") throw new Error("Expected a CI workflow");
  const slug = `gha-${env("GITHUB_RUN_ID")}-${env("GITHUB_RUN_ATTEMPT")}-catalog`;
  const prefix = workflowPrefix(slug, env("GITHUB_RUN_ID"), env("GITHUB_RUN_ATTEMPT"));
  const provider = new S3Provider({
    s3Endpoint: env("S3_ENDPOINT"), s3Bucket: env("S3_BUCKET"), s3Region: env("S3_REGION"),
    s3AccessKey: env("S3_ACCESS_KEY"), s3SecretKey: env("S3_SECRET_KEY")
  }, new IntegrationLogger(join(work, "summary")));
  await provider.verifyBucket(slug);
  const version = await runAllowFailure(["aws", "--version"]);
  console.log("Catalog AWS CLI " + (/aws-cli\/([0-9.]+)/.exec(version.stdout)?.[1] ?? "unknown"));
  const catalog = new S3Catalog(provider.connection(prefix), work, async (args, options) => {
    const result = await runAllowFailure(args, options);
    if (result.exitCode === 255 && args.includes("put-object")) {
      // Ask the endpoint directly about this same test-only key. Never print
      // a signed URL, body, headers or the raw error text.
      const client = new Bun.S3Client({
        endpoint: provider.endpoint, region: provider.region, bucket: provider.bucket,
        accessKeyId: env("S3_ACCESS_KEY"), secretAccessKey: env("S3_SECRET_KEY")
      });
      const url = client.presign(prefix + "probes/conditional-create", { method: "PUT", expiresIn: 60 });
      const response = await fetch(url, { method: "PUT", headers: { "If-None-Match": "*" },
        body: "two", redirect: "error", signal: AbortSignal.timeout(15_000) });
      console.log("Catalog conditional HTTP status " + response.status);
      await response.body?.cancel();
    }
    const action = ["put-object", "list-objects-v2", "cp", "get-object", "head-object"].find(name => args.includes(name));
    const shape = result.stderr.trim().startsWith("{") ? "json" : result.stderr.trim() ? "text" : "empty";
    console.log("Catalog " + (action ?? "request") + " " +
      (result.exitCode ? [result.exitCode, shape, s3Code(result), s3Failure(result.stderr)].join(" ") : "ok"));
    return result;
  }, join(work, "index"));
  const input = {
    installation: randomUUID(), instance: "test", instance_type: "container" as const, instance_uuid: randomUUID(),
    architecture: "x86_64", pool: "test",
    snapshots: [{ role: "filesystem" as const, dataset: "test/containers/test", snapshot: "test/containers/test@initial", guid: "1", txg: "2" }]
  };
  try {
    await catalog.checkConditionalWrites();
    const probeFile = join(work, "conditional-create");
    const { args, bucket, env: credentials } = catalog.s3;
    const result = await runAllowFailure([...args, "s3api", "get-object", "--bucket", bucket,
      "--key", prefix + "probes/conditional-create", probeFile], { env: credentials, timeoutMs: 60000 });
    if (result.exitCode || readFileSync(probeFile, "utf8") !== "one") throw new Error("Conditional write changed the original");
    console.log("Verified conditional create retained original data");
    const manifest = await publishSnapshotSet(catalog, input, async () => false, async (_, key) => {
      const file = join(work, "payload");
      const payload = Buffer.from(randomUUID());
      writeFileSync(file, payload);
      const part = input.snapshots[0]!;
      const stream = { ...part, object_key: key(part), bytes: payload.length, sha256: createHash("sha256").update(payload).digest("hex") };
      await catalog.upload(file, stream);
      return [stream];
    });
    const selected = await catalog.select(input.instance, "", input.instance_uuid);
    if (selected.length !== 1 || selected[0]?.generation !== manifest.generation) throw new Error("Catalog mismatch");
    await catalog.chain(manifest, true);
  } finally {
    await provider.clearWorkflowPrefix(slug);
  }
}

if (import.meta.main) {
  const work = mkdtempSync(join(tmpdir(), "trm-catalog-"));
  try {
    await probe(work);
  } catch {
    console.error("S3 catalog preflight failed. Check conditional write and readback support.");
    process.exitCode = 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
