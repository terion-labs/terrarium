import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { parse, stringify } from "yaml";

const root = join(import.meta.dir, "..", "ansible");
const [site] = parse(readFileSync(join(root, "site.yml"), "utf8"));
const traefik = parse(readFileSync(join(root, "roles/traefik/tasks/main.yml"), "utf8"));
const task = (tasks: any[], name: string) => tasks.find(item => item.name === name);

test("Ansible resumes temporary trust and validates the expected pinned issuer after an ACME retry", () => {
  const dir = mkdtempSync(join(root, ".fixture-trust-"));
  try {
    const wait = task(site.post_tasks, "Require local discovery with public TLS after removing temporary trust");
    const command = wait.block[0]["ansible.builtin.command"];
    expect(command.argv).toContain("{{ terrarium_local_idp_discovery_url_effective }}");
    expect(command.argv).toContain("{{ terrarium_auth_domain }}:443:127.0.0.1");
    expect(wait.rescue[1]["ansible.builtin.command"]).toEqual(command);
    // Replace network/systemd operations, preserving the production retry conditions.
    const fakeDiscovery = (original: any, body: string) => ({
      ...original, "ansible.builtin.command": { argv: ["echo", body] }, retries: 1, delay: 0
    });
    wait.block = [fakeDiscovery(wait.block[0], '{"issuer":"https://auth.test"}')];
    wait.rescue = [
      { "ansible.builtin.set_fact": { restart_attempted: true } },
      fakeDiscovery(wait.rescue[1], '{"issuer":"https://auth.test/oidc/"}')
    ];
    const play = {
      hosts: "localhost", gather_facts: false, become: false,
      vars: {
        terrarium_idp_mode: "local", terrarium_auth_domain: "auth.test", terrarium_idp_provider: "generic",
        terrarium_oidc_issuer_effective: "https://auth.test/oidc", terrarium_existing_auth_tls: { rc: 0 },
        terrarium_bootstrap_trust: { stat: { exists: true } }, terrarium_docker_hardened_images: "auto",
        terrarium_docker_registry_config: { content: Buffer.from('{"auths":{"registry.test":{"auth":"fixture"}}}').toString("base64") }
      },
      tasks: [
        task(site.pre_tasks, "Resolve IdP provider default"),
        task(site.pre_tasks, "Resolve hardened image preference"),
        task(traefik, "Determine whether bootstrap TLS is required"),
        { "ansible.builtin.assert": { that: [
          "terrarium_bootstrap_tls_enabled", "terrarium_idp_provider_effective == 'zitadel'",
          "not terrarium_docker_hardened_images_effective",
          "({'auths':{'dhi.io':{'auth':'fixture'}}} | to_json | terrarium_has_dhi_credentials)"
        ] } },
        { "ansible.builtin.set_fact": { terrarium_bootstrap_trust: { stat: { exists: false } } } },
        task(traefik, "Determine whether bootstrap TLS is required"),
        wait,
        { "ansible.builtin.assert": { that: [
          "not terrarium_bootstrap_tls_enabled", "restart_attempted", "terrarium_auth_public_tls is succeeded"
        ] } }
      ]
    };
    runFixture(dir, play);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

function runFixture(dir: string, play: unknown) {
  const playbook = join(dir, "fixture.yml");
  writeFileSync(playbook, stringify([play]));
  const result = Bun.spawnSync(["ansible-playbook", "-i", "localhost,", "-c", "local", playbook], {
    cwd: root, env: { ...process.env, ANSIBLE_FILTER_PLUGINS: join(root, "filter_plugins") }
  });
  if (result.exitCode) throw new Error(result.stdout.toString() + result.stderr.toString());
}

test("clustered OAuth groups omit legacy GIDs while standalone explicit GIDs survive a config round trip", () => {
  const [role] = parse(readFileSync(join(root, "roles/oauth2_proxy/tasks/main.yml"), "utf8"));
  // Evaluate only the inputs to the group action, never change a host group.
  const settings = {
    saved: site.vars.terrarium_config_bundle.terrarium_oauth2_proxy_gid,
    group_args: task(role.block, "Ensure oauth2-proxy host group")["ansible.builtin.group"]
  };
  const dir = mkdtempSync(join(root, ".fixture-groups-"));
  try {
    runFixture(dir, {
      hosts: "localhost", gather_facts: false, become: false,
      vars: {
        terrarium_oauth2_proxy_group: "auth-fixture", terrarium_oauth2_proxy_gid: "47201",
        terrarium_oauth2_proxy_gid_effective: "930", terrarium_cluster_enabled: true
      },
      tasks: [
        { "ansible.builtin.set_fact": settings },
        { "ansible.builtin.assert": { that: ["saved == ''", "group_args.gid is not defined", "group_args.name == 'auth-fixture'"] } },
        { "ansible.builtin.set_fact": { terrarium_cluster_enabled: false } },
        { "ansible.builtin.set_fact": settings },
        { "ansible.builtin.assert": { that: ["saved | string == '47201'", "group_args.gid | string == '47201'"] } },
        { "ansible.builtin.set_fact": { terrarium_oauth2_proxy_gid: "" } },
        { "ansible.builtin.set_fact": settings },
        { "ansible.builtin.assert": { that: ["saved == ''", "group_args.gid is not defined"] } }
      ]
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
