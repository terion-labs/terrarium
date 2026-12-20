import type { IntegrationConfig } from "../types";
import { IntegrationLogger } from "../lib/logger";
import { runAllowFailure } from "../lib/process";
import { normalizeS3Endpoint } from "../../../scripts/lib/common";
import { s3Connection } from "../../../scripts/lib/s3-catalog";

export function s3Failure(stderr: string) {
  const status = /\((400|401|403|404|409|412|429|5\d\d)\) when calling /.exec(stderr);
  if (status) return "HTTP " + status[1];
  const reason = ["PreconditionFailed", "NoSuchKey", "NotImplemented", "InvalidArgument", "InvalidRequest", "AccessDenied", "InvalidAccessKeyId", "SignatureDoesNotMatch", "NoSuchBucket", "Forbidden",
    "AuthorizationHeaderMalformed", "PermanentRedirect", "Invalid endpoint", "Invalid region", "SSL validation failed",
    "Could not connect to the endpoint URL", "Unable to locate credentials", "RequestTimeTooSkewed", "Not Found"]
    .find(code => stderr.includes(code));
  return reason ?? "AWS CLI failed";
}

export function workflowPrefix(slug: string, runId?: string, attempt?: string): string {
  if (runId && attempt && /^\d+$/.test(runId) && /^\d+$/.test(attempt)) {
    const root = `gha-${runId}-${attempt}-`;
    if (slug.startsWith(root) && /^(catalog|(post-)?smoke-(24|26)-04)$/.test(slug.slice(root.length))) {
      return `terrarium/${slug}/`;
    }
  }
  throw new Error("Refusing to clear a prefix outside this workflow attempt");
}

/** Wrapper around AWS CLI prefix-scoped operations used by the real S3 tests. */
export class S3Provider {
  private readonly logger: IntegrationLogger;
  private readonly env: Record<string, string>;
  readonly bucket: string;
  readonly endpoint: string;
  readonly region: string;

  constructor(config: Pick<IntegrationConfig, "s3AccessKey" | "s3SecretKey" | "s3Endpoint" | "s3Bucket" | "s3Region">, logger: IntegrationLogger) {
    this.logger = logger;
    this.bucket = config.s3Bucket;
    this.endpoint = normalizeS3Endpoint(config.s3Endpoint);
    this.region = config.s3Region;
    this.env = {
      AWS_ACCESS_KEY_ID: config.s3AccessKey,
      AWS_SECRET_ACCESS_KEY: config.s3SecretKey,
      AWS_DEFAULT_REGION: config.s3Region,
      AWS_EC2_METADATA_DISABLED: "true"
    };
  }

  connection(prefix: string) {
    return s3Connection({
      terrarium_s3_endpoint: this.endpoint, terrarium_s3_bucket: this.bucket, terrarium_s3_region: this.region,
      terrarium_s3_access_key: this.env.AWS_ACCESS_KEY_ID, terrarium_s3_secret_key: this.env.AWS_SECRET_ACCESS_KEY,
      terrarium_s3_prefix: prefix
    });
  }

  private baseArgs(): string[] {
    return this.endpoint ? ["aws", "--endpoint-url", this.endpoint] : ["aws"];
  }

  private async check(operation: string, args: string[], timeoutMs = 60000) {
    const result = await runAllowFailure([...this.baseArgs(), ...args], { env: this.env, timeoutMs });
    if (result.exitCode) {
      // Raw CLI errors can contain endpoints, account details and object names.
      this.logger.error(`S3 ${operation} failed (${s3Failure(result.stderr)}, exit ${result.exitCode})`);
      throw new Error("S3 operation failed");
    }
  }

  async verifyBucket(slug: string): Promise<void> {
    const prefix = workflowPrefix(slug, process.env.GITHUB_RUN_ID, process.env.GITHUB_RUN_ATTEMPT);
    this.logger.info("verify S3 bucket and prefix access before provisioning");
    await this.check("bucket probe", ["s3api", "head-bucket", "--bucket", this.bucket]);
    await this.check("prefix probe", ["s3api", "list-objects-v2", "--bucket", this.bucket, "--prefix", prefix,
      "--max-keys", "1", "--no-paginate", "--query", "KeyCount"]);
  }

  async clearWorkflowPrefix(slug: string): Promise<void> {
    const prefix = workflowPrefix(slug, process.env.GITHUB_RUN_ID, process.env.GITHUB_RUN_ATTEMPT);
    this.logger.info("remove this workflow's S3 objects");
    await this.check("cleanup", ["s3", "rm", `s3://${this.bucket}/${prefix}`, "--recursive", "--only-show-errors"], 300000);
  }
}
