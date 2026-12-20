import type { IntegrationConfig } from "../types";
import { IntegrationLogger } from "../lib/logger";
import { run } from "../lib/process";

export function workflowPrefix(slug: string, runId?: string, attempt?: string): string {
  if (runId && attempt && /^\d+$/.test(runId) && /^\d+$/.test(attempt)) {
    const root = `gha-${runId}-${attempt}-`;
    if (slug.startsWith(root) && /^(post-)?smoke-(24|26)-04$/.test(slug.slice(root.length))) {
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

  constructor(config: IntegrationConfig, logger: IntegrationLogger) {
    this.logger = logger;
    this.bucket = config.s3Bucket;
    this.endpoint = config.s3Endpoint;
    this.region = config.s3Region;
    this.env = {
      AWS_ACCESS_KEY_ID: config.s3AccessKey,
      AWS_SECRET_ACCESS_KEY: config.s3SecretKey,
      AWS_DEFAULT_REGION: config.s3Region,
      AWS_EC2_METADATA_DISABLED: "true"
    };
  }

  private baseArgs(): string[] {
    return this.endpoint ? ["aws", "--endpoint-url", this.endpoint] : ["aws"];
  }

  async verifyBucket(): Promise<void> {
    this.logger.info(`verify S3 bucket ${this.bucket}`);
    await run([...this.baseArgs(), "s3api", "head-bucket", "--bucket", this.bucket], { env: this.env });
  }

  async clearWorkflowPrefix(slug: string): Promise<void> {
    const prefix = workflowPrefix(slug, process.env.GITHUB_RUN_ID, process.env.GITHUB_RUN_ATTEMPT);
    this.logger.info("remove this workflow's S3 objects");
    await run([...this.baseArgs(), "s3", "rm", `s3://${this.bucket}/${prefix}`, "--recursive", "--only-show-errors"],
      { env: this.env, timeoutMs: 300000 });
  }

  async listPrefix(prefix: string): Promise<string> {
    return await run([...this.baseArgs(), "s3", "ls", `s3://${this.bucket}/${prefix}`, "--recursive"], { env: this.env });
  }
}
