import { describe, expect, test } from "bun:test";
import { cac } from "cac";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { installAnsibleCollections } from "./ctl/ansible";
import { join } from "node:path";
import { parse } from "yaml";
import {
  buildConfig,
  handleExistingInstall,
  syncInstallBundle,
  defaultOptions,
  externalOidcSetupInstructions,
  externalZitadelGroupsClaimActionScript,
  generateRootPassword,
  installReviewSummary,
  normalizeOidcIssuer,
  requireStorageApproval,
  readCliOption,
  registerInstallCommand
} from "./terrarium-install";

const repoRoot = join(import.meta.dir, "..");

describe("terrarium install CLI parsing", () => {
  test("an empty joiner stages no local identity or backup configuration", () => {
    const options = { ...defaultOptions(), joiner: true, oidcClientSecret: "local-oidc", rootPassword: "local-root" };
    const config = parse(buildConfig(options));
    expect(config.terrarium_config_bundle).toEqual({ terrarium_joiner: true });
    expect(JSON.stringify(config)).not.toContain("local-");
    expect(config.terrarium_idp_mode).toBeUndefined();
    expect(config.terrarium_enable_s3).toBeUndefined();
  });

  test("recovers exact numeric-looking OIDC client IDs from argv when cac coerces them", () => {
    const cli = cac("terrariumctl");
    const managementClientId = "370342054720506035";
    const lxdClientId = "370342055777410480";
    const originalArgv = process.argv;
    process.argv = [
      "node",
      "terrariumctl",
      "install",
      "--oidc-client",
      managementClientId,
      "--lxd-oidc-client",
      lxdClientId
    ];

    try {
      registerInstallCommand(cli);
      const parsed = cli.parse(process.argv, { run: false });

      expect(readCliOption(parsed.options, "oidcClient", ["oidc-client"])).toBe(managementClientId);
      expect(readCliOption(parsed.options, "lxdOidcClient", ["lxd-oidc-client"])).toBe(lxdClientId);
    } finally {
      process.argv = originalArgv;
    }
  });

  test("maps IDP provider/default flags from CLI options", () => {
    const cli = cac("terrariumctl");
    const originalArgv = process.argv;
    process.argv = [
      "node",
      "terrariumctl",
      "install",
      "--idp-provider",
      "logto",
      "--oidc-groups-claim",
      "roles",
      "--oidc-scopes",
      "openid profile email roles",
      "--lxd-oidc-groups-claim",
      "lxd_roles",
      "--lxd-oidc-scopes",
      "openid profile email lxd",
      "--local-idp-outputs-path",
      "/etc/terrarium/idp-apps.json",
      "--logto-admin-email",
      "owner@example.test",
      "--logto-admin-username",
      "owner_admin"
    ];

    try {
      registerInstallCommand(cli);
      const parsed = cli.parse(process.argv, { run: false });

      expect(readCliOption(parsed.options, "idpProvider", ["idp-provider"])).toBe("logto");
      expect(readCliOption(parsed.options, "oidcGroupsClaim", ["oidc-groups-claim"])).toBe("roles");
      expect(readCliOption(parsed.options, "oidcScopes", ["oidc-scopes"])).toBe("openid profile email roles");
      expect(readCliOption(parsed.options, "lxdOidcGroupsClaim", ["lxd-oidc-groups-claim"])).toBe("lxd_roles");
      expect(readCliOption(parsed.options, "lxdOidcScopes", ["lxd-oidc-scopes"])).toBe("openid profile email lxd");
      expect(readCliOption(parsed.options, "localIdpOutputsPath", ["local-idp-outputs-path"])).toBe("/etc/terrarium/idp-apps.json");
      expect(readCliOption(parsed.options, "logtoAdminEmail", ["logto-admin-email"])).toBe("owner@example.test");
      expect(readCliOption(parsed.options, "logtoAdminUsername", ["logto-admin-username"])).toBe("owner_admin");
    } finally {
      process.argv = originalArgv;
    }
  });

  test("non-interactive block-device installs require explicit approval", () => {
    for (const storageMode of ["disk", "partition"]) {
      expect(() => requireStorageApproval({ mode: "non-interactive", storageMode, assumeYes: false })).toThrow("--yes");
      requireStorageApproval({ mode: "non-interactive", storageMode, assumeYes: true });
    }
    requireStorageApproval({ mode: "non-interactive", storageMode: "file", assumeYes: false });
  });

  test("preserves explicit OIDC issuer root trailing slash", () => {
    expect(normalizeOidcIssuer("https://issuer.example.test", "--oidc")).toBe("https://issuer.example.test");
    expect(normalizeOidcIssuer("https://issuer.example.test/", "--oidc")).toBe("https://issuer.example.test/");
    expect(normalizeOidcIssuer("https://issuer.example.test/tenant/", "--oidc")).toBe("https://issuer.example.test/tenant/");
  });

  test("omits IDP provider/default config keys when installer options are empty", () => {
    const config = parse(buildConfig(defaultOptions())) as Record<string, unknown>;

    expect(config.terrarium_idp_mode).toBe("");
    expect(config).not.toHaveProperty("terrarium_idp_provider");
    expect(config).not.toHaveProperty("terrarium_oidc_groups_claim");
    expect(config).not.toHaveProperty("terrarium_oidc_scopes");
    expect(config).not.toHaveProperty("terrarium_lxd_oidc_groups_claim");
    expect(config).not.toHaveProperty("terrarium_lxd_oidc_scopes");
    expect(config).not.toHaveProperty("terrarium_local_idp_outputs_path");
  });

  test("adds trimmed IDP provider/default config keys when installer options are set", () => {
    const options = defaultOptions();
    options.idpProvider = " logto ";
    options.oidcGroupsClaim = " roles ";
    options.oidcScopes = " openid profile email roles ";
    options.lxdOidcGroupsClaim = " lxd_roles ";
    options.lxdOidcScopes = " openid profile email lxd ";
    options.localIdpOutputsPath = " /etc/terrarium/idp-apps.json ";

    const config = parse(buildConfig(options)) as Record<string, unknown>;

    expect(config.terrarium_idp_provider).toBe("logto");
    expect(config.terrarium_oidc_groups_claim).toBe("roles");
    expect(config.terrarium_oidc_scopes).toBe("openid profile email roles");
    expect(config.terrarium_lxd_oidc_groups_claim).toBe("lxd_roles");
    expect(config.terrarium_lxd_oidc_scopes).toBe("openid profile email lxd");
    expect(config.terrarium_local_idp_outputs_path).toBe("/etc/terrarium/idp-apps.json");
  });

  test("adds Logto admin config keys when installer options are set", () => {
    const options = defaultOptions();
    options.logtoAdminEmail = " logto-admin@example.test ";
    options.logtoAdminUsername = " logto_admin ";

    const config = parse(buildConfig(options)) as Record<string, unknown>;

    expect(config.terrarium_logto_admin_email).toBe(" logto-admin@example.test ");
    expect(config.terrarium_logto_admin_username).toBe(" logto_admin ");
  });

  test("wires local Logto admin defaults and provider-aware bootstrap output through installer source", () => {
    const source = readFileSync(join(repoRoot, "scripts/terrarium-install.ts"), "utf8");

    expect(source).toContain('const DEFAULT_LOGTO_ADMIN_USERNAME = "terrarium_admin"');
    expect(source).toContain('options.logtoAdminEmail = options.logtoAdminEmail || options.email');
    expect(source).toContain('options.logtoAdminUsername || DEFAULT_LOGTO_ADMIN_USERNAME');
    expect(source).toContain('.option("--logto-admin-email <email>"');
    expect(source).toContain('.option("--logto-admin-username <username>"');
    expect(source).toContain('LOGTO_ADMIN_PASSWORD_PATH');
  });

  test("uses provider-aware local issuer shape for local installs", () => {
    const source = readFileSync(join(repoRoot, "scripts/terrarium-install.ts"), "utf8");

    expect(source).toContain("resolveLocalOidcIssuer(options.authDomain, localProvider)");
    expect(source).not.toContain('normalizeOidcIssuer(`https://${options.authDomain}/`, "--oidc")');
  });

  test("does not expose the Cockpit root password as an argv option", () => {
    const source = readFileSync(join(repoRoot, "scripts/terrarium-install.ts"), "utf8");

    expect(source).not.toContain('.option("--root-pwd <password>"');
    expect(source).not.toContain('readSecretCliOption(cliOptions, "rootPwd", "rootPwdFile"');
    expect(source).toContain('.option("--generate-root-pwd"');
    expect(source).toContain('readSecretFileCliOption(cliOptions, "rootPwdFile", ["root-pwd-file"])');
    expect(source).toContain('const GENERATED_ROOT_PASSWORD_PATH = "/etc/terrarium/secrets/cockpit_root_password"');
    expect(source).toContain("mode: 0o600");
  });

  test("generates a strong root password without shell-sensitive whitespace", () => {
    const generated = generateRootPassword();

    expect(generated.startsWith("trm-")).toBe(true);
    expect(generated.length).toBeGreaterThanOrEqual(40);
    expect(generated).toMatch(/^trm-[A-Za-z0-9_-]+$/);
  });

  test("collection installation retries transient failures and stops at the retry limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "terrarium-galaxy-"));
    try {
      mkdirSync(join(root, "ansible"));
      const fixture = join(root, "galaxy");
      const delays: number[] = [];
      const wait = async (ms: number) => { delays.push(ms); };
      writeFileSync(fixture, '#!/bin/sh\n[ "$*" = "collection install -p .ansible/collections -r requirements.yml" ] || exit 130\n[ -f retry ] && exit 0\ntouch retry; exit 1\n', { mode: 0o700 });
      await installAnsibleCollections(root, fixture, wait);
      expect(delays).toEqual([5000]);
      delays.length = 0;
      writeFileSync(fixture, "#!/bin/sh\necho secret >&2; exit 1\n");
      await expect(installAnsibleCollections(root, fixture, wait)).rejects.toThrow(/^ansible-galaxy collection install failed after 4 attempts$/);
      expect(delays).toEqual([5000, 10000, 15000]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("an incomplete install bundle leaves the previous tree unchanged", () => {
    const root = mkdtempSync(join(tmpdir(), "install-tree-"));
    try {
      const source = join(root, "incoming"), target = join(root, "current");
      for (const path of ["dist", "ansible", "ansible-wheelhouse"]) mkdirSync(join(source, path), { recursive: true });
      mkdirSync(target);
      writeFileSync(join(target, "original"), "working");
      writeFileSync(join(source, "ansible/site.yml"), "[]");
      writeFileSync(join(source, "dist/terrariumctl"), "candidate");
      expect(() => syncInstallBundle(source, target)).toThrow("Incomplete");
      expect(readFileSync(join(target, "original"), "utf8")).toBe("working");
      writeFileSync(join(source, "ansible-wheelhouse/ansible.whl"), "fixture");
      syncInstallBundle(source, target);
      expect(readFileSync(join(target, "dist/terrariumctl"), "utf8")).toBe("candidate");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("unattended installation refuses to replace configured hosts even with storage approval", async () => {
    const options = { ...defaultOptions(), mode: "non-interactive" as const, assumeYes: true };
    expect(await handleExistingInstall(options, false)).toBeFalse();
    await expect(handleExistingInstall(options, true)).rejects.toThrow("trm update");
    await expect(handleExistingInstall({ ...options, joiner: true }, true)).rejects.toThrow("unconfigured");
  });

  test("shows concrete external OIDC setup requirements before provider prompts", () => {
    const instructions = externalOidcSetupInstructions({
      adminGroup: "admin",
      idpProvider: "zitadel",
      lxdDomain: "lxd.example.test",
      manageDomain: "manage.example.test",
      oidcIssuer: "https://issuer.example.test",
      proxyDomain: "proxy.example.test"
    });

    expect(instructions).toContain("https://manage.example.test/oauth2/callback");
    expect(instructions).toContain("https://proxy.example.test/oauth2/callback");
    expect(instructions).toContain("https://lxd.example.test/oidc/callback");
    expect(instructions).toContain("openid profile email");
    expect(instructions).toContain('groups must be a JSON string array containing "admin"');
    expect(instructions).toContain("Project role assignments are not emitted as a flat groups claim by default.");
    expect(instructions).toContain("Copy the Project ID from the ZITADEL project that contains your Terrarium app.");
    expect(instructions).toContain("Create an Action named groupsClaim");
    expect(instructions).toContain("function groupsClaim(ctx, api)");
    expect(instructions).toContain("replace-with-your-terrarium-project-id");
    expect(instructions).toContain("grantProjectId !== terrariumProjectId");
    expect(instructions).toContain("Pre Userinfo creation");
    expect(instructions).toContain("Pre access token creation");
    expect(instructions).toContain("https://<route-host>/oauth2/callback");
    expect(instructions).toContain("https://<route-host>/oauth2/<path>/callback");
    expect(instructions).not.toContain("/oauth2/route/.../callback");
  });

  test("external OIDC instructions default to generic provider guidance when provider is omitted", () => {
    const instructions = externalOidcSetupInstructions({
      adminGroup: "admin",
      lxdDomain: "lxd.example.test",
      manageDomain: "manage.example.test",
      oidcIssuer: "https://tenant.us1.zitadel.cloud",
      proxyDomain: "proxy.example.test"
    });

    expect(instructions).toContain("Scopes:     openid profile email");
    expect(instructions).toContain('Claim:      groups must be a JSON string array containing "admin"');
    expect(instructions).toContain("LXD scopes: openid profile email");
    expect(instructions).toContain('LXD claim:  groups must be a JSON string array containing "admin"');
    expect(instructions).not.toContain("ZITADEL Cloud note:");
  });

  test("external OIDC instructions use Logto defaults for explicit Logto provider", () => {
    const instructions = externalOidcSetupInstructions({
      adminGroup: "admin",
      idpProvider: "logto",
      lxdDomain: "lxd.example.test",
      manageDomain: "manage.example.test",
      oidcIssuer: "https://auth.example.test",
      proxyDomain: "proxy.example.test"
    });

    expect(instructions).toContain("Scopes:     openid profile email roles");
    expect(instructions).toContain('Claim:      roles must be a JSON string array containing "admin"');
    expect(instructions).toContain("LXD scopes: openid profile email roles");
    expect(instructions).toContain('LXD claim:  roles must be a JSON string array containing "admin"');
    expect(instructions).not.toContain("ZITADEL Cloud note:");
  });

  test("external OIDC instructions reject generic as an explicit public provider", () => {
    expect(() =>
      externalOidcSetupInstructions({
        adminGroup: "admin",
        idpProvider: "generic",
        lxdDomain: "lxd.example.test",
        manageDomain: "manage.example.test",
        oidcIssuer: "https://issuer.example.test",
        proxyDomain: "proxy.example.test"
      })
    ).toThrow('invalid IDP provider "generic"; expected one of: zitadel, logto');
  });

  test("ZITADEL Cloud groups action ignores roles from unrelated projects", () => {
    const script = externalZitadelGroupsClaimActionScript("project-terrarium");
    const groupsClaim = new Function(`${script}; return groupsClaim;`)() as (ctx: unknown, api: unknown) => void;
    let emittedGroups: string[] = [];

    groupsClaim(
      {
        v1: {
          user: {
            grants: {
              grants: [
                { projectId: "project-unrelated", roles: ["admin", "ops"] },
                { projectID: "project-terrarium", roles: ["viewer"] },
                { project_id: "project-terrarium", roles: ["admin"] }
              ]
            }
          }
        }
      },
      {
        v1: {
          claims: {
            setClaim(name: string, value: string[]) {
              if (name === "groups") {
                emittedGroups = value;
              }
            }
          }
        }
      }
    );

    expect(emittedGroups).toEqual(["viewer", "admin"]);
  });

  test("summarizes optional integrations so accidental choices can be corrected before install", () => {
    const summary = installReviewSummary({
      enableS3: false,
      enableSyncoid: true,
      s3Bucket: "",
      s3Endpoint: "",
      s3Prefix: "terrarium",
      syncoidTarget: "backup@example.test",
      syncoidTargetDataset: "backup/terrarium"
    });

    expect(summary).toContain("S3 archive backups: disabled");
    expect(summary).toContain("syncoid replication: enabled (backup@example.test:backup/terrarium)");
  });
});
