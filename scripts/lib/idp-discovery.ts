import { existsSync } from "node:fs";
import { runAllowFailure } from "./common";
import { type PublicIdpProvider, resolveLocalOidcIssuer } from "./idp-provider";

type DiscoveryDependencies = {
  runAllowFailure(cmd: string[]): Promise<{ exitCode: number; stdout: string }>;
  existsSync(path: string): boolean;
  sleep(ms: number): Promise<void>;
};

/** A previous provider may still be serving this domain during a transition.
 * Check the issuer before sending management credentials or updating LXD. */
export async function waitForTrustedHttpsDiscovery(
  authDomain: string,
  provider: PublicIdpProvider,
  deps: DiscoveryDependencies = { runAllowFailure, existsSync, sleep: Bun.sleep }
): Promise<string> {
  const expected = resolveLocalOidcIssuer(authDomain, provider);
  const bundle = "/etc/ssl/certs/ca-certificates.crt";
  const cmd = [
    "curl", "--disable", "-fsS", "--noproxy", "*",
    ...(deps.existsSync(bundle) ? ["--cacert", bundle] : []),
    "--resolve", `${authDomain}:443:127.0.0.1`,
    "--connect-timeout", "10", "--max-time", "20",
    `${expected}/.well-known/openid-configuration`
  ];
  let reason = "";
  for (let attempt = 0; attempt < 36; attempt++) {
    if (attempt) await deps.sleep(5000);
    const result = await deps.runAllowFailure(cmd);
    if (result.exitCode !== 0) {
      reason = `curl exited with status ${result.exitCode}`;
      continue;
    }
    try {
      const issuer = JSON.parse(result.stdout)?.issuer;
      if (typeof issuer === "string" && issuer.trim().replace(/\/+$/, "") === expected) return expected;
      reason = `expected issuer ${expected}`;
    } catch {
      reason = "invalid discovery document";
    }
  }
  throw new Error(`timed out waiting for HTTPS OIDC discovery on ${authDomain}: ${reason}`);
}
