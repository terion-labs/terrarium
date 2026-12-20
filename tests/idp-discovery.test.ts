import { expect, test } from "bun:test";
import { waitForTrustedHttpsDiscovery } from "../scripts/lib/idp-discovery";
import { resolveLocalIdpOutputsPath } from "../scripts/lib/idp-provider";

for (const provider of ["zitadel", "logto"] as const) {
  test(`${provider} sync waits for the correct local issuer before provisioning`, async () => {
    const base = "https://auth.example.test";
    const issuer = provider === "logto" ? base + "/oidc" : base;
    const stale = provider === "logto" ? base : base + "/oidc";
    const responses = ["not yet JSON", JSON.stringify({ issuer: stale }), JSON.stringify({ issuer: issuer + "/" })];
    const result = await waitForTrustedHttpsDiscovery("auth.example.test", provider, {
      existsSync: () => true,
      sleep: async () => {},
      runAllowFailure: async (cmd) => {
        expect(cmd).toContain("auth.example.test:443:127.0.0.1");
        expect(cmd).toContain("--cacert");
        expect(cmd.at(-1)).toBe(issuer + "/.well-known/openid-configuration");
        return { exitCode: 0, stdout: responses.shift()! };
      }
    });
    expect(result).toBe(issuer);
    expect(responses).toHaveLength(0);
  });
}

test("Logto leaves legacy ZITADEL credentials untouched when switching providers", () => {
  const legacy = { terrarium_zitadel_outputs_path: "/private/zitadel.json" };
  expect(resolveLocalIdpOutputsPath(legacy)).toBe("/private/zitadel.json");
  const logto = { ...legacy, terrarium_idp_provider: "Logto" };
  expect(resolveLocalIdpOutputsPath(logto)).toBe("/etc/terrarium/idp-apps.json");
  expect(resolveLocalIdpOutputsPath({ ...logto, terrarium_local_idp_outputs_path: "/private/logto.json" })).toBe("/private/logto.json");
});
