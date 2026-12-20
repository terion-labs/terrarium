import aws from "../../ansible/roles/backups/defaults/main.yml" with { type: "yaml" };
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { normalizeS3Endpoint, runAllowFailure } from "../lib/common";

/** Input required to verify a writable S3-compatible backup target. */
export type S3VerificationOptions = {
  endpoint: string;
  bucket: string;
  region: string;
  prefix: string;
  accessKey: string;
  secretKey: string;
};

/** Input required to verify an external OIDC issuer and confidential client. */
export type OidcVerificationOptions = {
  issuer: string;
  clientId: string;
  clientSecret: string;
  lxdClientId?: string;
  lxdClientSecret?: string;
  manageDomain: string;
  proxyDomain: string;
  lxdDomain: string;
};

export type OidcVerificationResult = {
  issuer: string;
};

const AWS_CLI_VERSION = aws.terrarium_awscli_version;
const AWS_CLI_DOWNLOAD_DIR = aws.terrarium_awscli_download_dir;
const AWS_CLI_STAGE_DIR = aws.terrarium_awscli_stage_dir;
const AWS_CLI_SHA256: Record<string, string> = aws.terrarium_awscli_sha256;
const S3_VERIFICATION_ATTEMPTS = 3;
const S3_VERIFICATION_RETRY_MS = 3000;

function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

async function runAwsInstallerStep(cmd: string[], message: string): Promise<void> {
  const result = await runAllowFailure(cmd);
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || message);
  }
}

export function validateAwsCliZipPath(member: string): void {
  if (!member) {
    return;
  }
  if (member.startsWith("/") || member === ".." || member.startsWith("../") || member.endsWith("/..") || member.includes("/../")) {
    throw new Error(`unsafe AWS CLI archive member path: ${member}`);
  }
  if (member !== "aws" && !member.startsWith("aws/")) {
    throw new Error(`AWS CLI archive member outside installer tree: ${member}`);
  }
}

async function validateAwsCliArchive(archivePath: string, expectedSha256: string): Promise<void> {
  const checksum = await runAllowFailure(["sha256sum", archivePath]);
  const actualSha256 = checksum.stdout.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (checksum.exitCode !== 0 || actualSha256 !== expectedSha256) {
    throw new Error(`AWS CLI archive checksum mismatch for ${archivePath}`);
  }

  const names = await runAllowFailure(["unzip", "-Z1", archivePath]);
  if (names.exitCode !== 0) {
    throw new Error(names.stderr.trim() || names.stdout.trim() || "failed to inspect AWS CLI fallback archive");
  }
  for (const member of names.stdout.split(/\r?\n/)) {
    validateAwsCliZipPath(member.trim());
  }

  const details = await runAllowFailure(["unzip", "-Zl", archivePath]);
  if (details.exitCode !== 0) {
    throw new Error(details.stderr.trim() || details.stdout.trim() || "failed to inspect AWS CLI fallback archive metadata");
  }
  for (const line of details.stdout.split(/\r?\n/)) {
    const mode = line.trim().split(/\s+/)[0] ?? "";
    if (/^[lbcps]/.test(mode)) {
      throw new Error(`unsafe AWS CLI archive member type: ${line.trim()}`);
    }
  }
}

/**
 * Ensures the AWS CLI is available before Terrarium performs S3 verification.
 *
 * Terrarium uses the CLI here because it already depends on it for backup
 * export/restore workflows and it gives us a provider-neutral test path.
 *
 * Noble no longer ships a usable `awscli` apt package, so this follows the
 * AWS-documented Linux installer path directly instead of probing dead distro
 * packages first.
 */
async function ensureAwsCli(): Promise<void> {
  const check = await runAllowFailure(["bash", "-lc", "command -v aws >/dev/null 2>&1"]);
  if (check.exitCode === 0) {
    return;
  }

  const fallbackArch = ({ x64: "x86_64", x86_64: "x86_64", amd64: "x86_64", aarch64: "aarch64", arm64: "aarch64" } as Record<string, string>)[
    process.arch
  ] ?? process.arch;
  const expectedSha256 = AWS_CLI_SHA256[fallbackArch];
  if (!expectedSha256) {
    throw new Error(`unsupported AWS CLI fallback architecture: ${fallbackArch}`);
  }

  ensurePrivateDirectory(AWS_CLI_DOWNLOAD_DIR);
  ensurePrivateDirectory(AWS_CLI_STAGE_DIR);
  const archivePath = join(AWS_CLI_DOWNLOAD_DIR, `awscli-exe-linux-${fallbackArch}-${AWS_CLI_VERSION}.zip`);
  const stageDir = mkdtempSync(join(AWS_CLI_STAGE_DIR, "awscli-"));

  try {
    await runAwsInstallerStep(["apt-get", "update", "-y"], "apt-get update failed");
    await runAwsInstallerStep(["apt-get", "install", "-y", "curl", "unzip"], "failed to install AWS CLI installer prerequisites");
    await runAwsInstallerStep(
      [
        "curl",
        "-fsSL",
        `https://awscli.amazonaws.com/awscli-exe-linux-${fallbackArch}-${AWS_CLI_VERSION}.zip`,
        "-o",
        archivePath
      ],
      "failed to download AWS CLI fallback archive"
    );
    chmodSync(archivePath, 0o600);
    await validateAwsCliArchive(archivePath, expectedSha256);
    await runAwsInstallerStep(["unzip", "-q", archivePath, "-d", stageDir], "failed to extract AWS CLI fallback archive");
    await runAwsInstallerStep(
      [
        join(stageDir, "aws", "install"),
        "--bin-dir",
        "/usr/local/bin",
        "--install-dir",
        "/usr/local/aws-cli",
        "--update"
      ],
      "failed to install AWS CLI"
    );
  } catch (error) {
    throw new Error(`failed to install awscli: ${String(error).replace(/^Error: /, "")}`);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

/** Builds the environment used for authenticated AWS CLI calls. */
function s3Env(options: S3VerificationOptions): Record<string, string> {
  return {
    AWS_ACCESS_KEY_ID: options.accessKey,
    AWS_SECRET_ACCESS_KEY: options.secretKey,
    AWS_DEFAULT_REGION: options.region || "us-east-1",
    AWS_EC2_METADATA_DISABLED: "true"
  };
}

/** Builds the common AWS CLI prefix, including custom endpoint handling. */
function s3BaseArgs(options: S3VerificationOptions): string[] {
  const args = ["aws"];
  const endpoint = normalizeS3Endpoint(options.endpoint);
  if (endpoint) {
    args.push("--endpoint-url", endpoint);
  }
  return args;
}

export function isRetriableS3VerificationError(message: string): boolean {
  const lowered = message.toLowerCase();
  return [
    "argument of type 'nonetype'",
    "gatewaytimeout",
    "gateway timeout",
    "requesttimeout",
    "request timeout",
    "slowdown",
    "service unavailable",
    "connection reset",
    "connection broken",
    "connection aborted",
    "timeout",
    "timed out",
    "temporarily unavailable",
    "503",
    "504"
  ].some((needle) => lowered.includes(needle));
}

function awsFailureMessage(result: Awaited<ReturnType<typeof runAllowFailure>>, fallback: string): string {
  return result.stderr.trim() || result.stdout.trim() || fallback;
}

async function runS3VerificationCommand(args: string[], env: Record<string, string>, label: string): Promise<void> {
  let lastError = "";
  for (let attempt = 1; attempt <= S3_VERIFICATION_ATTEMPTS; attempt += 1) {
    const result = await runAllowFailure(args, { env });
    if (result.exitCode === 0) {
      return;
    }

    lastError = awsFailureMessage(result, `${label} failed`);
    if (attempt >= S3_VERIFICATION_ATTEMPTS || !isRetriableS3VerificationError(lastError)) {
      throw new Error(lastError);
    }

    console.warn(`S3 verification ${label} failed on attempt ${attempt}; retrying: ${lastError}`);
    await Bun.sleep(S3_VERIFICATION_RETRY_MS);
  }

  throw new Error(lastError || `${label} failed`);
}

/**
 * Verifies that the configured S3 target exists and accepts write/delete operations.
 *
 * The probe performs a real write followed by a cleanup delete. This catches
 * wrong credentials, wrong endpoint, wrong bucket, and missing write
 * permissions instead of only testing a read-only bucket listing.
 */
export async function verifyS3Config(options: S3VerificationOptions): Promise<void> {
  if (!options.bucket) {
    throw new Error("S3 verification requires a bucket");
  }

  await ensureAwsCli();

  const env = s3Env(options);
  const baseArgs = s3BaseArgs(options);
  const tempDir = mkdtempSync(join(tmpdir(), "terrarium-s3-verify-"));
  const tempFile = join(tempDir, "probe.txt");
  const objectKey = `${options.prefix || "terrarium"}/verify/${Date.now()}-${randomUUID()}.txt`;
  writeFileSync(tempFile, `terrarium verification ${new Date().toISOString()}\n`, "utf8");

  try {
    await runS3VerificationCommand([...baseArgs, "s3api", "head-bucket", "--bucket", options.bucket], env, `bucket access probe for ${options.bucket}`);
    await runS3VerificationCommand(
      [...baseArgs, "s3api", "put-object", "--bucket", options.bucket, "--key", objectKey, "--body", tempFile],
      env,
      "write probe"
    );
    await runS3VerificationCommand([...baseArgs, "s3api", "delete-object", "--bucket", options.bucket, "--key", objectKey], env, "delete probe");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Performs a minimal, explicit fetch with a short timeout for verification probes. */
async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 10000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function issuerComparisonKey(value: string): string {
  const parsed = new URL(value);
  const rendered = parsed.toString();
  return parsed.pathname === "/" ? rendered.replace(/\/$/, "") : rendered;
}

function verifiedDiscoveryIssuer(configuredIssuer: string, discoveryIssuer: unknown): string {
  if (typeof discoveryIssuer !== "string" || !discoveryIssuer.trim()) {
    throw new Error("OIDC discovery document is missing issuer");
  }

  const discovered = discoveryIssuer.trim();
  if (issuerComparisonKey(configuredIssuer) !== issuerComparisonKey(discovered)) {
    throw new Error(`OIDC discovery issuer mismatch: configured ${configuredIssuer}, discovery returned ${discovered}`);
  }
  return discovered;
}

async function verifyAuthorizationProbe(authorizationEndpoint: string, clientId: string, redirectUri: string): Promise<void> {
  const deadline = Date.now() + 120000;
  let lastStatus = 0;
  let lastBody = "";
  let lastLocation = "";

  while (Date.now() < deadline) {
    const authUrl = new URL(authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", "openid");
    authUrl.searchParams.set("state", randomUUID());
    authUrl.searchParams.set("nonce", randomUUID());
    authUrl.searchParams.set("code_challenge", Buffer.from(randomUUID()).toString("base64url"));
    authUrl.searchParams.set("code_challenge_method", "S256");

    const authResponse = await fetchWithTimeout(authUrl.toString(), { redirect: "manual" });
    const location = authResponse.headers.get("location") ?? "";
    const body = await authResponse.text().catch(() => "");
    lastStatus = authResponse.status;
    lastBody = body;
    lastLocation = location;

    if (authResponse.status < 400 && !location.includes("error=")) {
      return;
    }

    const retryable =
      authResponse.status >= 500 ||
      (authResponse.status === 400 &&
        (body.includes("Errors.App.NotFound") || body.includes("Errors.Internal") || body.includes("Errors.ResourceOwner")));
    if (!retryable) {
      break;
    }

    await Bun.sleep(5000);
  }

  if (lastStatus >= 400) {
    const suffix = lastBody ? `: ${lastBody.slice(0, 500)}` : "";
    throw new Error(`OIDC authorization probe failed for ${redirectUri} with HTTP ${lastStatus}${suffix}`);
  }
  if (lastLocation.includes("error=")) {
    throw new Error(`OIDC authorization probe was rejected for ${redirectUri}: ${lastLocation}`);
  }
}

async function verifyConfidentialClientProbe(
  tokenEndpoint: string,
  clientId: string,
  clientSecret: string,
  redirectUri: string
): Promise<void> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: `terrarium-verification-${randomUUID()}`,
    redirect_uri: redirectUri,
    code_verifier: randomUUID()
  });
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
  const tokenResponse = await fetchWithTimeout(tokenEndpoint, {
    method: "POST",
    headers: {
      authorization: `Basic ${basicAuth}`,
      "content-type": "application/x-www-form-urlencoded"
    },
    body: body.toString()
  });

  const raw = await tokenResponse.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    parsed = {};
  }

  if (tokenResponse.ok) {
    return;
  }

  const errorCode = String(parsed.error || "").trim();
  const errorDescription = String(parsed.error_description || "").trim();
  const failure = `OIDC token probe failed with HTTP ${tokenResponse.status}`;
  if (errorCode === "invalid_client") throw new Error(failure + " (invalid_client)");
  if (tokenResponse.status === 401 || tokenResponse.status === 403) {
    throw new Error(failure);
  }

  if (errorCode === "invalid_grant" || [errorCode, errorDescription].some((value) => value.includes("Errors.User.Code.Invalid"))) {
    return;
  }

  const known = ["unsupported_grant_type", "invalid_request", "unauthorized_client", "invalid_scope"];
  throw new Error(known.includes(errorCode) ? failure + " (" + errorCode + ")" : failure);
}

/**
 * Verifies that an external OIDC issuer is reachable and that the configured
 * client credentials are at least recognized by the provider.
 *
 * The probe intentionally combines two checks:
 * - discovery plus authorization-endpoint requests for the expected callback URIs
 * - a token-endpoint confidential-client probe
 *
 * The token probe submits a deliberately invalid authorization code using
 * client authentication. A response such as `invalid_grant` proves the provider
 * recognized the client and secret before rejecting the fake code. `invalid_client`
 * still means the configured client credentials are not proven.
 */
export async function verifyOidcConfig(options: OidcVerificationOptions): Promise<OidcVerificationResult> {
  const discoveryUrl = `${options.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
  const discoveryResponse = await fetchWithTimeout(discoveryUrl);
  if (!discoveryResponse.ok) {
    throw new Error(`OIDC discovery failed at ${discoveryUrl} with HTTP ${discoveryResponse.status}`);
  }

  const discovery = (await discoveryResponse.json()) as Record<string, unknown>;
  const verifiedIssuer = verifiedDiscoveryIssuer(options.issuer, discovery.issuer);
  const authorizationEndpoint = String(discovery.authorization_endpoint || "");
  const tokenEndpoint = String(discovery.token_endpoint || "");
  if (!authorizationEndpoint || !tokenEndpoint) {
    throw new Error("OIDC discovery document is missing authorization_endpoint or token_endpoint");
  }

  const manageRedirectUri = `https://${options.manageDomain}/oauth2/callback`;
  const proxyRedirectUri = `https://${options.proxyDomain}/oauth2/callback`;
  const lxdRedirectUri = `https://${options.lxdDomain}/oidc/callback`;
  const lxdClientId = options.lxdClientId || options.clientId;
  const lxdClientSecret = options.lxdClientSecret || (lxdClientId === options.clientId ? options.clientSecret : "");

  await verifyAuthorizationProbe(authorizationEndpoint, options.clientId, manageRedirectUri);
  await verifyAuthorizationProbe(authorizationEndpoint, options.clientId, proxyRedirectUri);
  await verifyAuthorizationProbe(authorizationEndpoint, lxdClientId, lxdRedirectUri);
  await verifyConfidentialClientProbe(tokenEndpoint, options.clientId, options.clientSecret, manageRedirectUri);
  if (lxdClientSecret && (lxdClientId !== options.clientId || lxdClientSecret !== options.clientSecret)) {
    await verifyConfidentialClientProbe(tokenEndpoint, lxdClientId, lxdClientSecret, lxdRedirectUri);
  }
  return { issuer: verifiedIssuer };
}
