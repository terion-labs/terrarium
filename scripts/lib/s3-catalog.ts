import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { backupChain, parseBackupManifest, selectBackup, type BackupComponent, type BackupManifest } from "./backup-manifest";
import { configString, normalizeS3Endpoint, runAllowFailure } from "./common";

export function s3Connection(config: Record<string, unknown>) {
  const endpoint = normalizeS3Endpoint(configString(config, "terrarium_s3_endpoint"));
  if (endpoint) {
    let url;
    try {
      url = new URL(endpoint);
    } catch {
      throw new Error("Invalid S3 endpoint");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("Use an HTTP(S) S3 endpoint without credentials, query or fragment");
    }
  }
  const bucket = configString(config, "terrarium_s3_bucket");
  if (!bucket) throw new Error("S3 bucket is not configured");
  const env: Record<string, string> = {
    AWS_EC2_METADATA_DISABLED: "true",
    AWS_RETRY_MODE: "standard",
    AWS_MAX_ATTEMPTS: "5",
    AWS_DEFAULT_REGION: configString(config, "terrarium_s3_region", "us-east-1"),
    AWS_PAGER: ""
  };
  const key = configString(config, "terrarium_s3_access_key");
  const secret = configString(config, "terrarium_s3_secret_key");
  if (key) env.AWS_ACCESS_KEY_ID = key;
  if (secret) env.AWS_SECRET_ACCESS_KEY = secret;
  const prefix = configString(config, "terrarium_s3_prefix", "terrarium").replace(/\/+$/, "");
  if (!prefix || prefix.startsWith("/") || prefix.split("/").includes("..")) throw new Error("Invalid S3 prefix");
  return { endpoint, args: ["aws", ...(endpoint ? ["--endpoint-url", endpoint] : [])], env, bucket, prefix };
}

type Key = { id: string; version: 2 | 3; modified: string; etag?: string };
type Connection = ReturnType<typeof s3Connection>;

export class MissingBackup extends Error {}

// CLI diagnostics can echo credentials, presigned URLs and provider-controlled bodies.
// Recognize only the error-code field, never a number elsewhere in the message.
export function s3Code(result: { stderr: string; exitCode: number }) {
  const raw = result.stderr.trim();
  // The pinned v2 CLI prefixes service errors. Older releases print only the diagnostic.
  let code = /^(?:aws: \[ERROR\]: )?An error occurred \(([A-Za-z0-9]+)\) when calling /m.exec(raw)?.[1] ?? "";
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.Code === "string") code = parsed.Code;
    } catch {
      // An incomplete error response cannot establish absence or a conflict.
    }
  }
  return [
    "NoSuchKey",
    "NotFound",
    "404",
    "PreconditionFailed",
    "412",
    "AccessDenied",
    "NoSuchBucket",
    "InvalidAccessKeyId",
    "NotImplemented",
    "InvalidRequest",
    "ConditionalRequestConflict",
    "ExpiredToken",
    "SlowDown",
    "SignatureDoesNotMatch",
    "RequestTimeout"
  ].includes(code)
    ? code
    : "AWS CLI exit " + result.exitCode;
}

/** The S3 key index is authoritative. No local checkpoint can reserve a remote ID. */
export class S3Catalog {
  constructor(
    readonly s3: Connection,
    readonly work: string,
    private run = runAllowFailure,
    private index = join(work, "..", "catalog")
  ) {}

  private async request(operation: string, args: string[]) {
    return this.run([...this.s3.args, "s3api", operation, "--bucket", this.s3.bucket, "--output", "json", ...args], {
      env: this.s3.env,
      timeoutMs: 120_000
    });
  }

  async keys(identity = ""): Promise<Key[]> {
    const entries: Key[] = [];
    for (const version of [3, 2] as const) {
      const root = `${this.s3.prefix}/manifests-v${version}/`;
      const result = await this.request("list-objects-v2", [
        "--prefix",
        root + (identity ? identity + "/" : ""),
        "--query",
        "Contents[].{key:Key,modified:LastModified,etag:ETag}"
      ]);
      if (result.exitCode) throw new Error(`Could not list backup manifests: ${s3Code(result)}`);
      for (const { key, modified, etag } of JSON.parse(result.stdout) ?? []) {
        if (key.startsWith(root) && key.endsWith(".json")) entries.push({ id: key.slice(root.length, -5), version, modified, etag });
      }
    }
    return entries.sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified));
  }

  private validate(item: unknown, id: string, version: number) {
    const manifest = parseBackupManifest(item);
    const path = this.s3.prefix + "/streams-v" + version + "/" + id + (version === 3 ? "/" + manifest.generation : "");
    if (
      manifest.version !== version ||
      manifest.id !== id ||
      manifest.components.some((part) => part.object_key !== path + "/" + part.role + ".zfs.zst")
    ) {
      throw new Error("Backup does not match its object key " + id);
    }
    return manifest;
  }

  /** Listing is authoritative. Discard the local index at any time to rebuild from S3. */
  async indexed({ id, version, etag }: Key) {
    if (!etag) return this.get(id, version);
    const { args, bucket, prefix } = this.s3;
    const cacheKey = createHash("sha256")
      .update(JSON.stringify([args, bucket, prefix, version, id]))
      .digest("hex");
    const file = join(this.index, cacheKey + ".json");
    try {
      const previous = JSON.parse(readFileSync(file, "utf8"));
      if (previous.etag === etag) return this.validate(previous.manifest, id, version);
    } catch {
      // Missing, unreadable or corrupt index entries are disposable.
    }
    const manifest = await this.get(id, version);
    if (!manifest) return;
    const tmp = join(this.work, randomUUID());
    try {
      mkdirSync(this.index, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify({ etag, manifest }), { mode: 0o600, flag: "wx" });
      renameSync(tmp, file);
    } catch {
      // Read-only state or insufficient cache space must not block a recovery.
      rmSync(tmp, { force: true });
    }
    return manifest;
  }

  async get(id: string, version?: 2 | 3): Promise<BackupManifest | undefined> {
    const file = join(this.work, randomUUID());
    for (const v of version ? [version] : [3, 2]) {
      try {
        const key = `${this.s3.prefix}/manifests-v${v}/${id}.json`;
        const direct = await this.signedRequest(key);
        if (direct) {
          if (direct.status === 404 && !direct.body.includes("<Code>NoSuchBucket</Code>")) continue;
          if (direct.status !== 200) throw new Error("Cannot inspect S3 manifest. HTTP " + direct.status);
          let manifest: unknown;
          try {
            manifest = JSON.parse(direct.body);
          } catch {
            throw new Error("Invalid S3 manifest JSON");
          }
          return this.validate(manifest, id, v);
        }
        const result = await this.request("get-object", ["--key", key, file]);
        if (result.exitCode) {
          if (["404", "NoSuchKey", "NotFound"].includes(s3Code(result))) continue;
          throw new Error(`Cannot inspect ${key}: ${s3Code(result)}`);
        }
        return this.validate(JSON.parse(readFileSync(file, "utf8")), id, v!);
      } finally {
        rmSync(file, { force: true });
      }
    }
    return undefined;
  }

  /** Exact IDs bypass enumeration. The key index can be rebuilt by listing objects on any host. */
  async select(instance: string, at: string, uuid?: string) {
    const ids = at.includes("/")
      ? [{ id: at, version: undefined }]
      : (await this.keys()).filter(({ id }) => {
          const parts = id.split("/");
          return parts[2] === instance && (!uuid || parts[3] === uuid);
        });
    const candidates: BackupManifest[] = [];
    if (!at && new Set(ids.map(({ id }) => id.split("/").slice(0, 4).join("/"))).size > 1) {
      throw new Error(`Multiple backup identities exist for ${instance}. Pass an exact ID from backup list`);
    }
    const exact = ids.filter(({ id }) => id.split("/")[4] === at.replace(/^@/, ""));
    // Object modification dates can change during migration. Resolve a latest-selection tie
    // using the creation timestamps from the manifests, never the path or the upload date.
    for (const entry of exact.length ? exact : ids) {
      const item = entry.version ? await this.indexed(entry) : await this.get(entry.id);
      if (item) candidates.push(item);
    }
    const selected = selectBackup(candidates, instance, at, uuid);
    if (!selected)
      throw new Error(`No matching versioned S3 backup for ${instance}. For legacy container backups use --source s3-legacy`);
    // Only use the index to select a point. Recovery always downloads and validates the entire selected chain.
    const current = at.includes("/") ? selected : await this.get(selected.id, selected.version);
    if (!current || JSON.stringify(current) !== JSON.stringify(selected))
      throw new Error("Selected backup changed during recovery. Retry");
    return this.chain(current);
  }

  async verifyStream(part: BackupComponent) {
    const result = await this.request("head-object", ["--key", part.object_key]);
    if (result.exitCode) {
      if (["404", "NoSuchKey", "NotFound"].includes(s3Code(result)))
        throw new MissingBackup(`Missing backup stream ${part.object_key}`);
      throw new Error(`Could not check ${part.object_key}: ${s3Code(result)}`);
    }
    const meta = JSON.parse(result.stdout);
    if (meta.ContentLength !== part.bytes || (meta.Metadata?.sha256 !== undefined && meta.Metadata.sha256 !== part.sha256)) {
      throw new MissingBackup(`Backup stream size or digest metadata mismatch: ${part.object_key}`);
    }
  }

  /** Re-read the published parent, not a possibly stale checkpoint from a different bucket. */
  async chain(selected: BackupManifest, checkStreams = false, maxDepth = Infinity) {
    const manifests = [selected];
    const ids = new Set([selected.id]);
    let current = selected;
    while (current.parent) {
      if (manifests.length >= maxDepth) throw new MissingBackup("Next export requires a new full baseline");
      if (ids.has(current.parent)) throw new Error("Backup chain contains a cycle");
      const parent = await this.get(current.parent, current.version === 2 ? 2 : undefined);
      if (!parent) throw new MissingBackup(`Backup chain is missing parent ${current.parent}`);
      ids.add(parent.id);
      manifests.push(parent);
      current = parent;
    }
    const chain = backupChain(manifests, selected);
    if (checkStreams) {
      for (const manifest of chain) await Promise.all(manifest.components.map((part) => this.verifyStream(part)));
    }
    return chain;
  }

  // Some S3-compatible services return bodyless 404/412 responses. The
  // CLI can report either as exit 255, indistinguishable from transport
  // failures. Use HTTP status for small catalog objects when credentials
  // are explicit and retain CLI credential discovery for IAM.
  private async signedRequest(key: string, json?: string) {
    const { endpoint, bucket, env } = this.s3;
    if (!endpoint || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) return;
    const method = json === undefined ? "GET" : "PUT";
    try {
      const client = new Bun.S3Client({
        endpoint, bucket, region: env.AWS_DEFAULT_REGION,
        accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY
      });
      const url = client.presign(key, { method, expiresIn: 120 });
      const response = await fetch(url, {
        method, body: json, headers: method === "PUT" ? { "If-None-Match": "*" } : {},
        redirect: "error", signal: AbortSignal.timeout(60000)
      });
      return { status: response.status, body: await response.text() };
    } catch {
      // Fetch errors may include the signed URL. Never log it.
      throw new Error("Cannot confirm S3 catalog request. Check connectivity and retry.");
    }
  }

  private async create(key: string, json: string): Promise<boolean> {
    const direct = await this.signedRequest(key, json);
    if (direct) {
      if (direct.status === 412) return false;
      if ([200, 201, 204].includes(direct.status)) return true;
      throw new Error("Conditional S3 write failed with HTTP " + direct.status);
    }
    const file = join(this.work, randomUUID());
    writeFileSync(file, json, { mode: 0o600 });
    try {
      const result = await this.request("put-object", ["--key", key, "--body", file, "--if-none-match", "*"]);
      if (!result.exitCode) return true;
      if (["412", "PreconditionFailed"].includes(s3Code(result))) return false;
      throw new Error(
        `Conditional S3 write failed for ${key}: ${s3Code(result)}. Require an AWS CLI and endpoint supporting If-None-Match.`
      );
    } finally {
      rmSync(file, { force: true });
    }
  }

  /** Some S3-compatible endpoints silently ignore the precondition. Reject them before publishing data. */
  async checkConditionalWrites() {
    const key = `${this.s3.prefix}/probes/conditional-create`;
    if ((await this.create(key, "one")) && (await this.create(key, "two"))) {
      throw new Error("S3 endpoint ignored If-None-Match. Cannot protect existing backups");
    }
  }

  async upload(file: string, part: BackupComponent) {
    const result = await this.run(
      [
        ...this.s3.args,
        "s3",
        "cp",
        file,
        `s3://${this.s3.bucket}/${part.object_key}`,
        "--metadata",
        `sha256=${part.sha256}`,
        "--only-show-errors"
      ],
      { env: this.s3.env }
    );
    if (result.exitCode) throw new Error(`Stream upload failed: ${s3Code(result)}`);
    await this.verifyStream(part);
  }

  async publish(manifest: BackupManifest) {
    const key = `${this.s3.prefix}/manifests-v3/${manifest.id}.json`;
    const created = await this.create(key, JSON.stringify(manifest) + "\n");
    const winner = await this.get(manifest.id, 3);
    if (!winner || ((created || winner.generation === manifest.generation) && JSON.stringify(winner) !== JSON.stringify(manifest))) {
      throw new Error(`Could not verify published manifest ${key}`);
    }
    return winner;
  }
}
