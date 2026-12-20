import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checksumForReleaseAsset, prepareCandidate } from "../scripts/ctl/update";
import { activateRelease, activationState, exchangePaths } from "../scripts/ctl/activation";

const paths: string[] = [];
afterEach(() => { for (const p of paths.splice(0)) rmSync(p, { recursive: true, force: true }); });

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "update-test-")));
  paths.push(dir);
  const root = join(dir, "installed");
  const cli = join(dir, "cli");
  const source = join(dir, "bundle");
  for (const path of [root, source]) {
    mkdirSync(join(path, "dist"), { recursive: true });
    mkdirSync(join(path, "ansible"));
    writeFileSync(join(path, "ansible/site.yml"), "---");
    writeFileSync(join(path, "dist/terrariumctl"), path === root ? "old" : "new");
  }
  writeFileSync(cli, "old");
  const commands: string[][] = [];
  const run = async (cmd: string[]) => { commands.push(cmd); return ""; };
  const prepare = (candidate: string) => prepareCandidate(source, candidate, "version: 1", run, async () => {});
  const apply = async () => {};
  const exchange = process.platform === "linux" ? exchangePaths : (a: string, b: string) => {
    renameSync(a, a + ".tmp");
    renameSync(b, a);
    renameSync(a + ".tmp", b);
  };
  const wheels = () => {
    mkdirSync(join(source, "ansible-wheelhouse"));
    writeFileSync(join(source, "ansible-wheelhouse/fixture.whl"), "fixture");
  };
  return { root, cli, source, commands, run, wheels, prepare, apply, exchange };
}

describe("terrarium update command", () => {
  for (const stage of ["missing wheels", "Galaxy unavailable", "disk full", "failed reconcile", "interrupted switch"]) {
    test(stage + " leaves old installation usable", async () => {
      const f = fixture();
      if (stage !== "missing wheels") f.wheels();
      await expect(activateRelease({
        ...f,
        prepare: candidate => prepareCandidate(f.source, candidate, "version: 1", f.run, async () => {
          if (stage === "disk full" || stage === "Galaxy unavailable") throw new Error(stage);
        }),
        exchange: (a, b) => {
          f.exchange(a, b);
          if (stage === "interrupted switch" && realpathSync(a) !== a) throw new Error(stage);
        },
        apply: async () => { throw new Error(stage); }
      })).rejects.toThrow(stage === "missing wheels" ? "wheelhouse" : stage);
      expect(readFileSync(f.cli, "utf8")).toBe("old");
      expect(readFileSync(join(f.root, "dist/terrariumctl"), "utf8")).toBe("old");
      expect(existsSync(activationState(f.root).lock)).toBe(false);
    });
  }

  test("incoming runtime metadata selects the Python pin and activation retains the previous tree", async () => {
    const f = fixture();
    f.wheels();
    writeFileSync(join(f.source, "runtime.json"), JSON.stringify({ arch: process.arch, packages: ["ansible==13.8.0", "passlib==1.7.4"] }));
    const previous = await activateRelease(f);
    expect(f.commands.flat()).toContain("ansible==13.8.0");
    expect(f.commands.flat()).toContain("--no-index");
    expect(f.commands.flat()).toContain("--syntax-check");
    expect(readFileSync(f.cli, "utf8")).toBe("new");
    expect(existsSync(join(f.root, ".saved-vars.yaml"))).toBe(false);
    expect(readFileSync(join(previous, "dist/terrariumctl"), "utf8")).toBe("old");
    const first = realpathSync(f.root);
    const second = await activateRelease(f);
    expect(realpathSync(second)).toBe(first);
    expect(realpathSync(f.root)).not.toBe(first);
  });

  test("concurrent activation is blocked before touching the running tree", async () => {
    const f = fixture();
    f.wheels();
    await activateRelease({ ...f, apply: async () => {
      await expect(activateRelease(f)).rejects.toThrow("in progress");
    }});
  });

  test("parses release checksum lines for the selected asset only", () => {
    const checksums = [
      "f".repeat(64) + "  install.sh",
      "a".repeat(64) + "  *terrarium-linux-x64.zip",
      "b".repeat(64) + "  terrarium-linux-arm64.zip"
    ].join("\n");

    expect(checksumForReleaseAsset(checksums, "terrarium-linux-x64.zip")).toBe("a".repeat(64));
    expect(() => checksumForReleaseAsset(checksums, "terrarium-linux-riscv64.zip")).toThrow("missing checksum");
  });
});
