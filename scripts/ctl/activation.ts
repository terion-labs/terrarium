import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync,
  chmodSync, renameSync, rmSync, symlinkSync, writeFileSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// Linux swaps a directory and a symlink atomically. A Python venv embeds its
// absolute interpreter path, so the prepared directory must never be renamed.
export function exchangePaths(first: string, second: string): void {
  const result = spawnSync("python3", ["-c", `
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.renameat2(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 2):
    code = ctypes.get_errno()
    raise OSError(code, os.strerror(code))
`, first, second], { encoding: "utf8", timeout: 10000 });
  if (result.status !== 0) throw new Error("Cannot atomically switch Terrarium releases on this filesystem");
}

type Activation = {
  root: string;
  cli: string;
  prepare: (candidate: string) => Promise<void>;
  apply: (candidate: string) => Promise<void>;
  exchange?: typeof exchangePaths;
};

function isActive(root: string, candidate: string): boolean {
  return lstatSync(root).isSymbolicLink() && resolve(dirname(root), readlinkSync(root)) === candidate;
}

function installBinary(source: string, cli: string): void {
  const tmp = mkdtempSync(join(dirname(cli), ".trm-"));
  try {
    const file = join(tmp, "cli");
    copyFileSync(source, file);
    chmodSync(file, 0o755);
    renameSync(file, cli);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

export function activationState(root: string) {
  const state = join(dirname(root), "." + basename(root) + "-updates");
  return { state, lock: join(state, "pending") };
}

function writeJournal(path: string, data: object) {
  writeFileSync(path + ".tmp", JSON.stringify(data) + "\n", { mode: 0o600 });
  renameSync(path + ".tmp", path);
}

/** A pending journal blocks further upgrades until interrupted activation is resolved. */
export async function activateRelease({ root, cli, prepare, apply, exchange = exchangePaths }: Activation) {
  if (!existsSync(join(root, "dist", "terrariumctl")) || !existsSync(cli)) {
    throw new Error("No working Terrarium installation found. Use install.sh for a first installation.");
  }
  const { state, lock } = activationState(root);
  mkdirSync(state, { recursive: true, mode: 0o755 });
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    throw new Error(`Update in progress or interrupted. Inspect ${lock} before proceeding.`);
  }

  let release = "";
  let removeLock = true;
  try {
    release = mkdtempSync(join(state, "release-"));
    const candidate = join(release, "tree");
    const previous = join(release, "previous");
    const savedCli = join(release, "previous-cli");
    const journal = join(lock, "activation.json");
    const record = { pid: process.pid, root, candidate, previous, cli, savedCli };
    writeJournal(journal, { ...record, phase: "preparing" });
    await prepare(candidate);
    copyFileSync(cli, savedCli);
    symlinkSync(candidate, previous);
    writeJournal(journal, { ...record, phase: "switching" });
    // A killed exchange helper may have already committed the switch. Inspect
    // the pointer instead of inferring the outcome from its exit status.
    removeLock = false;
    try {
      exchange(root, previous);
      writeJournal(journal, { ...record, phase: "reconciling" });
      installBinary(join(candidate, "dist", "terrariumctl"), cli);
      await apply(candidate);
      writeJournal(join(release, "result.json"), { ...record, phase: "applied" });
      removeLock = true;
      return previous;
    } catch (error) {
      if (isActive(root, candidate)) {
        exchange(root, previous);
        installBinary(savedCli, cli);
        writeJournal(join(release, "result.json"), { ...record, phase: "reverted", hostChangesPossible: true });
        console.warn("Restored the previous release and CLI. Inspect host and database changes before retrying.");
      }
      removeLock = true;
      throw error;
    }
  } finally {
    if (removeLock) {
      if (release && !existsSync(join(release, "result.json")) && !isActive(root, join(release, "tree"))) {
        rmSync(release, { recursive: true, force: true });
      }
      rmSync(lock, { recursive: true, force: true });
    }
  }
}
