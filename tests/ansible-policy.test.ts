import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";

const load = (path: string) => YAML.parse(readFileSync(join(import.meta.dir, "../ansible", path), "utf8"));
type Task = Record<string, any>;
const line = "ansible.builtin.lineinfile";
const fact = "ansible.builtin.set_fact";
const assert = (that: string[]) => ({ "ansible.builtin.assert": { that } });

test("renders the SSH and Cockpit policies and applies only their revocation rules to synthetic files", () => {
  const [site] = load("site.yml");
  const hardening = site.roles.find((role: Task) => role.role === "hardening");
  const defaults = load("roles/hardening/defaults/main.yml");
  const ssh: Task[] = load("roles/hardening/tasks/main.yml");
  const cockpit: Task[] = load("roles/cockpit/tasks/main.yml");
  const providerPath = "/etc/ssh/authorized_keys/root";
  const keys = "/root/.ssh/authorized_keys";
  const provider = ssh.find(task => task["ansible.builtin.slurp"]?.path === providerPath)!;
  const keyList = ssh.find(task => task[fact]?.terrarium_hardening_provider_root_authorized_key_lines)!;
  const revoke = ssh.find(task => task[line]?.path === keys)!;
  const policy = ssh.find(task => task["ansible.builtin.include_role"]?.name === "devsec.hardening.ssh_hardening")!;
  const permit = cockpit.find(task => task[line]?.path === "/etc/cockpit/disallowed-users")!;
  const web = cockpit.map(task => task["community.general.ini_file"])
    .filter(file => file?.path === "/etc/cockpit/cockpit.conf" && file.section === "WebService");
  expect(ssh.find(task => task["ansible.builtin.file"]?.path === providerPath)?.["ansible.builtin.file"])
    .toMatchObject({ owner: "root", group: "root", mode: "0600" });

  const dir = mkdtempSync(join(tmpdir(), "terrarium-policy-"));
  try {
    const authorized = join(dir, "fixture-keys");
    const denied = join(dir, "fixture-denied");
    const playbook = join(dir, "policy.json");
    writeFileSync(authorized, "provider-a\noperator\nprovider-b\n");
    writeFileSync(denied, "root\nrootless\nservice\n");
    const stat = (path: string) => ssh.find(task => task["ansible.builtin.stat"]?.path === path)!.register;
    const gate = { [fact]: { applied: true }, when: hardening.when };
    // Execute only builtin fact, assertion and line-edit tasks. Both destinations
    // are fixtures. No role, handler, real key or host configuration is used.
    writeFileSync(playbook, JSON.stringify([{
      hosts: "localhost", gather_facts: false, become: false,
      vars: {
        ...defaults, terrarium_apply_hardening: site.vars.terrarium_apply_hardening,
        terrarium_manage_domain: "manage.example.test",
        [stat(providerPath)]: { stat: { exists: true } },
        [stat(keys)]: { stat: { exists: true } },
        [provider.register]: { content: Buffer.from("provider-a\nprovider-b\nprovider-a\n").toString("base64") }
      },
      tasks: [
        gate,
        assert(["applied"]),
        { [fact]: { applied: false, terrarium_apply_hardening: "false" } },
        gate,
        assert(["not applied"]),
        { [fact]: { ssh_policy: policy.vars, web_policy: Object.fromEntries(web.map(file => [file.option, file.value])) } },
        assert([
          "ssh_policy.ssh_permit_root_login == 'prohibit-password'",
          "not ssh_policy.ssh_server_password_login",
          "'/etc/ssh/authorized_keys/%u' in ssh_policy.ssh_authorized_keys_file.split()",
          "'.ssh/authorized_keys' in ssh_policy.ssh_authorized_keys_file.split()",
          "web_policy.Origins.split() == ['https://manage.example.test', 'wss://manage.example.test']",
          "web_policy.ProtocolHeader == 'X-Forwarded-Proto'"
        ]),
        { [fact]: keyList[fact], when: keyList.when },
        { [line]: { ...revoke[line], path: authorized }, loop: revoke.loop, when: revoke.when },
        { [line]: { ...permit[line], path: denied } }
      ]
    }]));
    const result = Bun.spawnSync(["ansible-playbook", "-i", "localhost,", "-c", "local", playbook],
      { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, LANG: process.env.LANG ?? "en_US.UTF-8" } });
    if (result.exitCode) throw new Error(result.stdout.toString() + result.stderr.toString());
    expect(readFileSync(authorized, "utf8")).toBe("operator\n");
    expect(readFileSync(denied, "utf8")).toBe("rootless\nservice\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
