import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";

const ansible = join(import.meta.dir, "..", "ansible");
const roles = join(ansible, "roles");
const read = (path: string) => parse(readFileSync(path, "utf8"));
const [site] = read(join(ansible, "site.yml"));
const zitadel = join(roles, "idp_zitadel");
const defaults = read(join(zitadel, "defaults/main.yml"));
const select = join(zitadel, "files/select-version.py");
const postgres = "postgres:17.10-alpine3.22@sha256:b02d9b5bcf608c2719da32cdabee274a33841202487fd5dc9b065b63f886753f";
const logto = "ghcr.io/logto-io/logto:1.47.0@sha256:178f43826ac7fca253e1bb730ad6b18a969bec17894fd462ad655f8de4cd8bbf";
const proxy = "quay.io/oauth2-proxy/oauth2-proxy:v7.15.6@sha256:c3415e8660af553f5e18f5d90db050614c02493c0ac6260ac59442f6d9b12048";
const api = "ghcr.io/zitadel/zitadel:v4.22.1@sha256:51439038cac3dfeaf866581875ef38152538cc9068f66eed8066581f303cb228";
const login = "ghcr.io/zitadel/zitadel-login:v4.22.1@sha256:a2a4cf615afddd950d775678c3dcde034f627ffecbfe325f8c9659972703e209";

describe("local identity image selection", () => {
  test("site and standalone role defaults select the same public fallback images", () => {
    for (const role of ["idp_zitadel", "idp_logto", "oauth2_proxy"]) {
      const images = read(join(roles, role, "defaults/main.yml"));
      const keys = Object.keys(site.vars).filter(key => key.startsWith("terrarium_" + role.replace("idp_", "") + "_") && key.endsWith("_image_fallback"));
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) expect(images[key]).toBe(site.vars[key]);
    }
  });

  test("a migrated database, interrupted setup, operator version and ambiguous stack are distinguished", () => {
    const dir = mkdtempSync(join(ansible, ".fixture-zitadel-"));
    const db = join(dir, "postgres");
    const compose = join(dir, "docker-compose.yml");
    const version = (override = "") => {
      const result = Bun.spawnSync(["python3", select, db, compose, defaults.terrarium_zitadel_fresh_version, defaults.terrarium_zitadel_legacy_version, override]);
      if (result.exitCode) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    try {
      expect(() => version()).toThrow();
      mkdirSync(db);
      expect(version()).toBe("v4.22.1");
      writeFileSync(join(db, "pg_control"), "partial");
      expect(() => version()).toThrow("Unrecognized");
      writeFileSync(join(db, "PG_VERSION"), "17");
      expect(version()).toBe("v4.13.0");
      writeFileSync(compose, `    image: ${api}\n    image: ${login}\n`);
      expect(version()).toBe("v4.22.1");
      writeFileSync(compose, "image: ghcr.io/zitadel/zitadel:v4.14.1\nimage: ghcr.io/zitadel/zitadel-login:v4.14.1\n");
      expect(version()).toBe("v4.14.1");
      writeFileSync(compose, `image: ${api}\nimage: ghcr.io/zitadel/zitadel-login:v4.13.0\n`);
      expect(() => version()).toThrow("Cannot identify");
      expect(version("v4.17.2")).toBe("v4.17.2");
      expect(() => version("bad\nversion")).toThrow("Invalid");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("renders pinned Compose services, including a second reconciliation and explicit operator overrides", () => {
    const dir = mkdtempSync(join(ansible, ".fixture-idp-"));
    try {
      const [role] = read(join(zitadel, "tasks/main.yml"));
      const detect = role.block.find((task: { register: string }) => task.register === "terrarium_zitadel_release");
      const resolve = role.block.find((task: Record<string, any>) => task["ansible.builtin.set_fact"]?.terrarium_zitadel_api_image_effective);
      const persist = role.block.find((task: Record<string, any>) => task["ansible.builtin.copy"]?.dest === "{{ terrarium_config_path }}");
      const images = site.pre_tasks.find((task: { name: string }) => task.name === "Resolve container image defaults")["ansible.builtin.set_fact"];
      const selected = Object.fromEntries(Object.entries(images).filter(([key]) => key.endsWith("_image_effective")));
      const vars = {
        ...defaults, ...site.vars, terrarium_idp_mode: "local", terrarium_auth_domain: "idp.example.test",
        terrarium_docker_hardened_images_effective: false, terrarium_docker_hardened_image_mirrors_effective: false,
        terrarium_zitadel_dir: dir, terrarium_config_path: join(dir, "config.yml"),
        terrarium_config_bundle: { terrarium_zitadel_version: site.vars.terrarium_config_bundle.terrarium_zitadel_version },
        terrarium_oauth2_proxy_gid_effective: "65532", terrarium_oauth2_proxy_dir: dir,
        terrarium_email: "admin@idp.example.test", terrarium_zitadel_masterkey: "fixture", terrarium_zitadel_admin_password: "fixture",
        terrarium_zitadel_postgres_password: "fixture", terrarium_logto_postgres_password: "fixture", terrarium_logto_secret_vault_kek: "fixture"
      };
      mkdirSync(join(dir, "postgres"));
      const render = (role: string, dest: string) => ({ "ansible.builtin.template": {
        src: join(roles, role, "templates/docker-compose.yml.j2"), dest: join(dir, dest)
      } });
      // Execute the actual detection command locally, omitting only the lxc exec prefix.
      const command = detect["ansible.builtin.command"];
      const localDetect = { ...detect, "ansible.builtin.command": {
        argv: command.argv.slice(command.argv.indexOf("python3")), stdin: command.stdin.replace("select-version.py", select)
      } };
      const play = {
        hosts: "localhost", gather_facts: false, become: false, vars,
        tasks: [
          { "ansible.builtin.set_fact": selected },
          localDetect, resolve, persist,
          render("idp_zitadel", "docker-compose.yml"), render("idp_logto", "logto.yml"), render("oauth2_proxy", "proxy.yml"),
          localDetect, resolve, render("idp_zitadel", "repeat.yml"),
          { "ansible.builtin.set_fact": {
            terrarium_zitadel_version: "v4.13.0", terrarium_logto_app_image: "registry.test/logto:custom",
            terrarium_oauth2_proxy_image: "registry.test/proxy:custom", terrarium_zitadel_postgres_image: "registry.test/db:custom"
          } },
          { "ansible.builtin.set_fact": selected }, localDetect, resolve,
          render("idp_zitadel", "operator.yml"), render("idp_logto", "custom-logto.yml"), render("oauth2_proxy", "custom-proxy.yml")
        ]
      };
      const playbook = join(dir, "fixture.yml");
      writeFileSync(playbook, stringify([play]));
      const result = Bun.spawnSync(["ansible-playbook", "-i", "localhost,", "-c", "local", playbook], {
        cwd: ansible, env: { ...process.env, ANSIBLE_FILTER_PLUGINS: join(ansible, "filter_plugins") }
      });
      if (result.exitCode) throw new Error(result.stdout.toString() + result.stderr.toString());
      const services = (file: string) => read(join(dir, file)).services;
      expect(read(join(dir, "config.yml")).terrarium_zitadel_version).toBe("v4.22.1");
      for (const file of ["docker-compose.yml", "repeat.yml"]) {
        const stack = services(file);
        for (const key of ["zitadel-init", "zitadel-setup", "zitadel-api"]) expect(stack[key].image).toBe(api);
        expect(stack["zitadel-login"].image).toBe(login);
        expect(stack.postgres.image).toBe(postgres);
      }
      expect(services("logto.yml").logto.image).toBe(logto);
      expect(services("logto.yml")["logto-seed"].image).toBe(logto);
      expect(services("logto.yml").postgres.image).toBe(postgres);
      expect(services("proxy.yml")["oauth2-proxy"].image).toBe(proxy);
      expect(services("operator.yml")["zitadel-api"].image).toBe("ghcr.io/zitadel/zitadel:v4.13.0");
      expect(services("operator.yml")["zitadel-login"].image).toBe("ghcr.io/zitadel/zitadel-login:v4.13.0");
      expect(services("operator.yml").postgres.image).toBe("registry.test/db:custom");
      expect(services("custom-logto.yml").logto.image).toBe("registry.test/logto:custom");
      expect(services("custom-proxy.yml")["oauth2-proxy"].image).toBe("registry.test/proxy:custom");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
