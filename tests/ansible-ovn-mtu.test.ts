import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

test("each WireGuard member only lowers the shared OVN MTU to fit its own link", () => {
  const tasks = parse(readFileSync(join(import.meta.dir, "../ansible/roles/lxd/tasks/main.yml"), "utf8"));
  const mtu = tasks.find((task: { name: string }) => task.name === "Fit OVN traffic inside the WireGuard tunnel");
  const dir = mkdtempSync(join(tmpdir(), "terrarium-ovn-"));
  try {
    const lxc = join(dir, "lxc");
    // Redirect the actual Ansible block into a disposable network and fake sysfs.
    for (const task of mtu.block) {
      const slurp = task["ansible.builtin.slurp"];
      if (slurp) slurp.src = slurp.src.replace("/sys/class/net", dir);
      const command = task["ansible.builtin.command"];
      if (command) {
        expect(command.argv[0]).toBe("/snap/bin/lxc");
        command.argv[0] = lxc;
      }
    }
    const record = join(dir, "history");
    writeFileSync(lxc, `#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "$*" in
  "query /1.0/networks/test-ovn?project=default")
    printf '{"type":"ovn","config":{"bridge.mtu":"%s","ipv6.address":"fd00::1/64"}}\\n' "$(cat bridge)"
    ;;
  "--project default network set test-ovn bridge.mtu="*)
    echo "$6" | cut -d= -f2 | tee bridge >>history
    ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
    writeFileSync(join(dir, "bridge"), "1500\n");
    const member = (name: string, tunnel: number, enabled = true) => {
      if (enabled) {
        mkdirSync(join(dir, name));
        writeFileSync(join(dir, name, "mtu"), tunnel + "\n");
      }
      return { ...mtu, vars: { ...mtu.vars, terrarium_cluster_wireguard_interface: name, terrarium_cluster_wireguard_enabled: enabled } };
    };
    const playbook = join(dir, "check.json");
    const run = (scenarios: unknown[]) => {
      writeFileSync(playbook, JSON.stringify([{
        hosts: "localhost", gather_facts: false, become: false,
        vars: { terrarium_cluster_enabled: true, terrarium_lxd_network_name: "test-ovn" },
        tasks: scenarios
      }]));
      return Bun.spawnSync(["ansible-playbook", "-i", "localhost,", "-c", "local", playbook], {
        cwd: dir, env: { HOME: dir, PATH: process.env.PATH, LANG: process.env.LANG ?? "en_US.UTF-8" }
      });
    };
    const result = run([
      member("disabled", 0, false),
      member("seed", 1420),
      member("joiner", 1400),
      member("reconfigure", 1420),
      member("repeat", 1400),
      { "ansible.builtin.copy": { content: "1300\n", dest: join(dir, "bridge") } },
      member("operator", 1400)
    ]);
    if (result.exitCode) throw new Error(result.stdout.toString() + result.stderr.toString());
    expect(readFileSync(record, "utf8")).toBe("1362\n1342\n");
    expect(readFileSync(join(dir, "bridge"), "utf8")).toBe("1300\n");

    const small = run([member("undersized", 1300)]);
    expect(small.exitCode).not.toBe(0);
    expect(small.stdout.toString()).toContain("IPv6 needs at least 1338");
    expect(readFileSync(join(dir, "bridge"), "utf8")).toBe("1300\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
