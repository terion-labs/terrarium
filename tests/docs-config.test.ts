import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveBase } from "../docs/.vitepress/base";
import { cli } from "../scripts/terrariumctl";
import { validateProxyLabel } from "../scripts/terrarium-traefik-sync";

const docs = (file: string) => readFileSync(join(import.meta.dir, "../docs", file + ".md"), "utf8");

test("base paths stay root-relative for development and GitHub Pages", () => {
  for (const bad of ["https://example.net", "  //example.net", "file:///tmp"]) expect(() => resolveBase(bad)).toThrow();
  expect(resolveBase("")).toBe("/");
  expect(resolveBase("terrarium")).toBe("/terrarium/");
  expect(resolveBase("/nested/docs/")).toBe("/nested/docs/");
});

test("onboarding and recovery examples use registered command options", () => {
  for (const doc of ["getting-started/creating-first-instance", "getting-started/installation", "operations/backups-and-restore"]) {
    const examples = [...docs(doc).replace(/\\\n\s*/g, " ").matchAll(/^(?:terrariumctl|trm) (\S+)(.*)$/gm)];
    expect(examples.length).toBeGreaterThan(0);
    for (const [, name, argumentsText] of examples) {
      const command = cli.commands.find(item => item.name === name);
      expect(command).toBeDefined();
      for (const flag of argumentsText.match(/--[a-z][a-z0-9-]*/g) ?? []) {
        expect(command?.options.some(o => o.rawName.split(/[ ,]/).includes(flag))).toBe(true);
      }
    }
  }
});

test("published route examples parse, and administrative examples require sign-in", () => {
  for (const file of ["guides/vscode", "guides/openclaw", "guides/hermes", "getting-started/domains-and-auth"]) {
    const labels = [...docs(file).matchAll(/^lxc config set \S+ user\.proxy "([^"\n]+)"/gm)].map(m => m[1]);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      validateProxyLabel(label);
      if (file === "guides/vscode" || file === "guides/openclaw") expect(label).toContain("@auth");
    }
  }
});
