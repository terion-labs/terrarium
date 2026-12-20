import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TERRARIUM_ANSIBLE_PIP_PACKAGES as packages } from "./ctl/ansible-runtime";
import { runInteractive } from "./lib/common";

// A source build only needs wheels for the current Ubuntu interpreter.
const staging = mkdtempSync(join(tmpdir(), "terrarium-wheelhouse-"));
try {
  mkdirSync("ansible-wheelhouse", { recursive: true });
  await runInteractive(["python3", "-m", "venv", staging], "build");
  await runInteractive([join(staging, "bin/python"), "-m", "pip", "download", "--only-binary=:all:",
    "--dest", "ansible-wheelhouse", ...packages], "build");
  writeFileSync("runtime.json", JSON.stringify({ arch: process.arch, packages }) + "\n");
} finally {
  rmSync(staging, { recursive: true, force: true });
}
