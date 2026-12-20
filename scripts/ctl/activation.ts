import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  chmodSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// Linux swaps a directory and a symlink atomically. A Python venv embeds its
// absolute interpreter path, so the prepared directory must never be renamed.
export function exchangePaths(first: string, second: string): void {
  const result = spawnSync(
    "python3",
    [
      "-c",
      `
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.renameat2(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 2):
    code = ctypes.get_errno()
    raise OSError(code, os.strerror(code))
`,
      first,
      second
    ],
    { encoding: "utf8", timeout: 10000 }
  );
  if (result.status !== 0) throw new Error("Cannot atomically switch Terrarium releases on this filesystem");
}

type Activation = {
  root: string;
  cli: string;
  prepare: (candidate: string) => Promise<void>;
  apply: (candidate: string) => Promise<void>;
  exchange?: typeof exchangePaths;
};

function identity(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return info ? info.dev + ":" + info.ino : null;
}

function isActive(root: string, candidate: string): boolean {
  return !!lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink() && resolve(dirname(root), readlinkSync(root)) === candidate;
}

function installBinary(source: string, cli: string, linkTarget?: string): void {
  const tmp = mkdtempSync(join(dirname(cli), ".trm-"));
  try {
    const file = join(tmp, "cli");
    if (linkTarget) {
      symlinkSync(linkTarget, file);
    } else {
      copyFileSync(source, file);
      chmodSync(file, 0o755);
    }
    renameSync(file, cli);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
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
  root = resolve(root);
  cli = resolve(cli);
  if (!existsSync(join(root, "dist", "terrariumctl")) || !existsSync(cli)) {
    throw new Error("No working Terrarium installation found. Use install.sh for a first installation.");
  }
  const { state, lock } = activationState(root);
  mkdirSync(state, { recursive: true, mode: 0o755 });
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (err) {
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
    const original = identity(root);
    const originalCli = identity(cli);
    if (!original || !originalCli) throw new Error("Installation disappeared during update");
    const cliTarget = lstatSync(cli).isSymbolicLink() ? readlinkSync(cli) : undefined;
    let expectedCli = originalCli;
    const record = { pid: process.pid, root, candidate, previous, cli, savedCli, cliTarget, original };
    const active = () => isActive(root, candidate) && identity(previous) === original;
    const reverted = () => identity(root) === original && isActive(previous, candidate);
    const uncertain = () => new Error("Release ownership changed or rollback failed. Keep both trees and inspect " + journal);
    writeJournal(journal, { ...record, phase: "preparing" });
    await prepare(candidate);
    if (identity(root) !== original || identity(cli) !== originalCli) throw new Error("Installation changed during preparation");
    copyFileSync(cli, savedCli);
    symlinkSync(candidate, previous);
    writeJournal(journal, { ...record, phase: "switching" });
    // A killed exchange helper may have already committed the switch. Inspect
    // the pointer instead of inferring the outcome from its exit status.
    removeLock = false;
    try {
      exchange(root, previous);
      if (!active() || identity(cli) !== expectedCli) throw uncertain();
      writeJournal(journal, { ...record, phase: "reconciling" });
      installBinary(join(candidate, "dist", "terrariumctl"), cli);
      expectedCli = identity(cli) ?? "";
      await apply(candidate);
      if (!active() || identity(cli) !== expectedCli) throw uncertain();
      writeJournal(join(release, "result.json"), { ...record, phase: "applied" });
      removeLock = true;
      return previous;
    } catch (error) {
      if (identity(cli) !== expectedCli) throw uncertain();
      if (active()) {
        try {
          exchange(root, previous);
        } catch {
          // The helper can also die after a successful reverse exchange.
          if (!reverted()) throw uncertain();
        }
        if (!reverted()) throw uncertain();
        try {
          if (expectedCli !== originalCli) installBinary(savedCli, cli, cliTarget);
          writeJournal(join(release, "result.json"), { ...record, phase: "reverted", hostChangesPossible: true });
        } catch {
          throw new Error("Restored the previous tree, but CLI or journal recovery failed. Inspect " + journal);
        }
        console.warn("Restored the previous release and CLI. Inspect host and database changes before retrying.");
      } else if (!reverted() || identity(cli) !== originalCli) {
        // Never delete a release directory that may contain the only copy of the old tree.
        throw uncertain();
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
