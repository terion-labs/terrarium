import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, test } from "bun:test";
import { runText, runAllowFailure, writeIfChanged } from "./common";

describe("command runner", () => {
  test("passes stdin to subprocesses", async () => {
    await expect(runText(["cat"], "test", { stdin: "terrarium-stdin" })).resolves.toBe("terrarium-stdin");
  });
  test("bounds probes even when a descendant holds the output pipe", async () => {
    const start = Date.now();
    const result = await runAllowFailure(["sh", "-c", "sleep 30 & wait"], { timeoutMs: 100 });
    expect(result.exitCode).toBe(124);
    expect(Date.now() - start).toBeLessThan(3000);
  });
  test("bounded commands receive stdin and preserve failures without retrying", async () => {
    expect(await runAllowFailure(["sh", "-c", "cat; exit 7"], { stdin: "one execution", timeoutMs: 2000 })).toEqual({
      exitCode: 7,
      stdout: "one execution",
      stderr: ""
    });
  });
});

test("failure unwinds finally without exposing argv or either output stream", async () => {
  let cleaned = false;
  async function attempt() {
    try {
      await runText(["sh", "-c", "echo private; echo private >&2; exit 8", "secret"], "probe");
    } finally {
      cleaned = true;
    }
  }
  await expect(attempt()).rejects.toThrow(/^probe: sh failed \(exit 8\)$/);
  expect(cleaned).toBe(true);
});

test("subprocess output is bounded and a closed input pipe never hangs", async () => {
  expect((await runAllowFailure(["sh", "-c", "printf abcdef"], { maxOutputBytes: 3 })).exitCode).toBe(125);
  expect((await runAllowFailure(["sh", "-c", "exit 9"], { stdin: "x".repeat(500000) })).exitCode).toBe(9);
});

test("unchanged private state preserves its inode and changed state retains private permissions", () => {
  const dir = mkdtempSync(join(tmpdir(), "private-write-"));
  const path = join(dir, "secret");
  try {
    writeFileSync(path, "before", { mode: 0o600 });
    const old = statSync(path);
    expect(writeIfChanged(path, "before")).toBeFalse();
    expect(statSync(path).ino).toBe(old.ino);
    expect(writeIfChanged(path, "after")).toBeTrue();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toBe("after");
    expect(readdirSync(dir)).toEqual(["secret"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an interactive child trapping SIGTERM cannot turn cancellation into success", () => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
    import {runInteractiveChecked} from "./scripts/lib/common.ts";
    setTimeout(()=>process.kill(process.pid,"SIGTERM"),250);
    try {
      await runInteractiveChecked(["sh","-c","trap 'exit 0' TERM; sleep 0.5"]);
    } catch(error) {
      console.log(error.exitCode);
    } finally {
      console.log("finally");
    }
  `
    ],
    { cwd: join(import.meta.dir, "../.."), timeout: 4000 }
  );
  expect(result.stdout.toString().trim()).toBe("143\nfinally");
});
