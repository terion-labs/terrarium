import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "../terrariumctl";
import { completionScript, installCompletionScripts } from "./completion";

function withCompletionEnv<T>(callback: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "terrarium-completion-test-"));
  const previous = {
    TERRARIUM_BASH_COMPLETION_DIR: process.env.TERRARIUM_BASH_COMPLETION_DIR,
    TERRARIUM_ZSH_COMPLETION_DIR: process.env.TERRARIUM_ZSH_COMPLETION_DIR,
    TERRARIUM_FISH_COMPLETION_DIR: process.env.TERRARIUM_FISH_COMPLETION_DIR,
    TERRARIUM_PROFILE_D_DIR: process.env.TERRARIUM_PROFILE_D_DIR,
    TERRARIUM_BIN_DIR: process.env.TERRARIUM_BIN_DIR,
    TERRARIUM_COMPLETION_SHELLS: process.env.TERRARIUM_COMPLETION_SHELLS
  };
  try {
    process.env.TERRARIUM_BASH_COMPLETION_DIR = join(dir, "bash");
    process.env.TERRARIUM_ZSH_COMPLETION_DIR = join(dir, "zsh");
    process.env.TERRARIUM_FISH_COMPLETION_DIR = join(dir, "fish");
    process.env.TERRARIUM_PROFILE_D_DIR = join(dir, "profile.d");
    process.env.TERRARIUM_BIN_DIR = join(dir, "bin");
    return callback(dir);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("terrariumctl completion", () => {
  test("bash completes registered flags including the shared provider options", () => {
    const script = completionScript("bash", cli.commands);
    for (const command of cli.commands) {
      const result = Bun.spawnSync(["bash", "-c", script + `
COMP_WORDS=(trm ${command.name} --)
COMP_CWORD=2
_terrariumctl_complete
printf '%s\\n' "\${COMPREPLY[@]}"
`]);
      expect(result.exitCode).toBe(0);
      const suggestions = result.stdout.toString().split("\n");
      for (const flag of command.options.flatMap(option => option.rawName.match(/--[a-z][a-z0-9-]*/g) ?? [])) {
        expect(suggestions).toContain(flag);
      }
    }
  });

  for (const shell of ["zsh", "fish"] as const) {
    test(shell + " accepts the generated script and exposes provider flags", () => {
      const generated = completionScript(shell, cli.commands);
      if (Bun.which(shell)) expect(Bun.spawnSync([shell, "-n"], { stdin: Buffer.from(generated) }).exitCode).toBe(0);
      expect(generated).toContain("lxd-oidc-groups-claim");
      expect(generated).toContain("local-idp-outputs-path");
    });
  }

  test("help COMMAND and unknown inputs return useful outcomes", () => {
    const invoke = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../terrariumctl.ts"), ...args]);
    expect(invoke("help", "backup").stdout.toString()).toContain("--instance");
    for (const value of ["stauts", "--unknown"]) {
      const result = invoke(value);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("--help");
    }
  });

  test("installs completion files for detected shells and managed trm alias", () => {
    withCompletionEnv((dir) => {
      process.env.TERRARIUM_COMPLETION_SHELLS = "bash fish";
      const bin = join(dir, "bin");
      const terrariumctl = join(bin, "terrariumctl");
      const trm = join(bin, "trm");
      mkdirSync(bin, { recursive: true });
      writeFileSync(terrariumctl, "");
      symlinkSync(terrariumctl, trm);

      const results = installCompletionScripts("all", cli.commands);

      expect(results).toEqual([
        expect.objectContaining({ shell: "bash", installed: true }),
        expect.objectContaining({ shell: "zsh", installed: false }),
        expect.objectContaining({ shell: "fish", installed: true })
      ]);
      expect(existsSync(join(dir, "bash", "terrariumctl"))).toBe(true);
      expect(readlinkSync(join(dir, "bash", "trm"))).toBe(join(dir, "bash", "terrariumctl"));
      expect(existsSync(join(dir, "fish", "terrariumctl.fish"))).toBe(true);
      expect(readlinkSync(join(dir, "fish", "trm.fish"))).toBe(join(dir, "fish", "terrariumctl.fish"));
      expect(existsSync(join(dir, "profile.d", "terrariumctl-completion.sh"))).toBe(true);
      expect(existsSync(join(dir, "zsh", "_terrariumctl"))).toBe(false);
    });
  });

  test("explicit shell installation does not require shell detection", () => {
    withCompletionEnv((dir) => {
      process.env.TERRARIUM_COMPLETION_SHELLS = "";
      const results = installCompletionScripts("zsh", cli.commands);

      expect(results).toEqual([expect.objectContaining({ shell: "zsh", installed: true })]);
      expect(existsSync(join(dir, "zsh", "_terrariumctl"))).toBe(true);
    });
  });
});
