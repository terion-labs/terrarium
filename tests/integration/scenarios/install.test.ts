import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IntegrationContext } from "../context";
import type { ManagedHost } from "../types";
import { installTerrarium, waitForTerrariumPublicEndpoints } from "./common";

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const primary = {
  label: "primary",
  domains: { manage: "manage.example", lxd: "lxd.example", proxy: "proxy.example", auth: "auth.example" },
  server: { ipv4: "192.0.2.1" }
} as ManagedHost;

test.each(["logto", "zitadel"] as const)("probes %s discovery before management endpoints with TLS verification", async provider => {
  const visited: string[] = [];
  await waitForTerrariumPublicEndpoints(primary, true, provider, async (url, _, options) => {
    visited.push(url);
    expect(options).toMatchObject({ resolveIp: primary.server.ipv4 });
    expect(typeof options === "object" && options.insecure === true).toBeFalse();
    return 200;
  });
  const path = provider === "logto" ? "/oidc" : "";
  expect(visited).toEqual([`https://auth.example${path}/.well-known/openid-configuration`,
    "https://manage.example", "https://proxy.example", "https://lxd.example"]);
});

test("fresh install and previous-release upgrade stage the signed bundle and keep secrets out of commands", async () => {
  const bundleDir = mkdtempSync(join(tmpdir(), "test-install-"));
  temporary.push(bundleDir);
  writeFileSync(join(bundleDir, "install.sh"), "fake installer");
  writeFileSync(join(bundleDir, "SHA256SUMS"), "fake checksums");
  const passwords = new Set<string>();
  const staged: string[] = [];
  const commands: string[] = [];
  const context = {
    candidate: { tag: "1.0.1", previous: "1.0.0", revision: "a".repeat(40) },
    bundleDir,
    bundle: "terrarium-linux-x64.zip",
    config: { hcloudImage: "ubuntu-26.04", slug: "test", ipDnsDomain: "example", idpProvider: "logto" },
    publicDns: { rootDomain: () => "example" },
    ssh: () => ({
      exec: async () => "",
      execAllowFailure: async () => ({ exitCode: 0, stdout: "0", stderr: "" }),
      copyTo: async (source: string, dest: string) => {
        if (dest.endsWith("-root-password")) passwords.add(readFileSync(source, "utf8").trim());
        staged.push(dest);
      },
      execDetached: async (command: string) => commands.push(command)
    })
  } as unknown as IntegrationContext;
  await installTerrarium(context, primary, { idpMode: "oidc", storageMode: "file", oidcClientSecret: "private-marker" });
  await installTerrarium(context, { ...primary, label: "replica" }, { idpMode: "local", storageMode: "file" });
  context.config.hcloudImage = "ubuntu-24.04";
  await installTerrarium(context, { ...primary, label: "replica" }, { idpMode: "local", storageMode: "file" });
  expect(passwords.size).toBe(3);
  for (const password of passwords) {
    expect(password.length).toBeGreaterThan(32);
    expect(commands.join(" ")).not.toContain(password);
  }
  expect(staged.filter(name => name.endsWith(".zip"))).toHaveLength(3);
  expect(staged.filter(name => name.endsWith(".sigstore.json"))).toHaveLength(3);
  expect(commands[0]).toContain("install.sh --ref 1.0.1 --non-interactive --yes");
  expect(commands[0]).toContain("--oidc-secret-file");
  expect(commands[0]).not.toContain("private-marker");
  expect(commands[1]).toMatch(/install\.sh --ref 1\.0\.0 .*install\.sh --ref 1\.0\.1 --update/);
  expect(commands[2]).toMatch(/install\.sh --ref 1\.0\.0 .*gh attestation verify .*sha256sum -c .*unzip .*terrariumctl update --ref 1\.0\.1/);
  expect(commands[2]).toContain("TERRARIUM_BUNDLE_DIR=/root/terrarium-bundle/upgrade");
  expect(commands[2]).not.toContain("install.sh --ref 1.0.1 --update");
  for (const command of commands.slice(0, 2)) {
    expect(command).toContain("--idp-provider 'logto'");
    expect(command).toContain("TERRARIUM_RELEASE_DIR=/root/terrarium-bundle");
  }
});

test("integration diagnostics omit provider data even when command output is multiline", async () => {
  const { failureLocation } = await import("../lifecycle");
  const failed = new Error("HTTP 409: secret-provider-body\nprivate data");
  failed.stack = "Error: private\n    at call (/repo/tests/integration/provider/logto-cloud.ts:99:4)\n    at other (/tmp/secret.ts:7:9)";
  expect(failureLocation(failed)).toBe("status 409 / provider/logto-cloud.ts:99");
});
