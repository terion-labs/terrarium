import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fchownSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { FSTAB_PATH, MOUNT_MARKER_PREFIX, MOUNTS_DIR, type ManagedMount } from "./context";
import { runAllowFailure } from "../lib/common";
import { acquireHostLock } from "../lib/host-lock";

export async function withMountLock<T>(work: () => Promise<T>, lock = acquireHostLock) {
  const release = await lock("mount", 0);
  if (!release) throw new Error("Another Terrarium mount operation is running");
  try {
    return await work();
  } finally {
    await release();
  }
}

/** Path owns the mount point even if an operator later changes its share address. */
export function mountId(hostPath: string) {
  return "v2-" + createHash("sha256").update(resolve(hostPath)).digest("hex");
}

function escapeField(value: string) {
  if (/[\x00-\x1f\\#]/.test(value)) throw new Error("Invalid fstab field. Control characters, backslashes and # are unsupported");
  return value.replaceAll(" ", "\\040");
}

function decodeField(value: string) {
  return value.replaceAll("\\040", " ");
}

type Entry = ManagedMount & { line: number };
type Change = { address: string; options: string[]; credentials?: string; attach?: () => Promise<void> };

export function parseManagedMounts(content: string): Entry[] {
  const lines = content.split("\n");
  const mounts: Entry[] = [];
  const prefix = "# BEGIN " + MOUNT_MARKER_PREFIX;
  for (let line = 0; line < lines.length; line++) {
    const start = lines[line]!.trimEnd();
    if (!start.startsWith(prefix)) continue;
    const marker = start.slice("# BEGIN ".length);
    const [address, hostPath, protocol, rawOptions] = lines[line + 1]?.trim().split(/\s+/) ?? [];
    if (
      !/^[a-z0-9-]+$/.test(start.slice(prefix.length)) ||
      lines[line + 2]?.trimEnd() !== "# END " + marker ||
      !address?.startsWith("//") ||
      !hostPath?.startsWith("/") ||
      protocol !== "cifs" ||
      !rawOptions
    ) {
      throw new Error("Invalid Terrarium mount block on fstab line " + (line + 1) + ". Inspect it before editing");
    }
    const options = rawOptions.split(",");
    const credentialsPath = options.find((option) => option.startsWith("credentials="))?.slice("credentials=".length) ?? "";
    mounts.push({
      marker,
      address: decodeField(address),
      hostPath: resolve(decodeField(hostPath)),
      protocol,
      options,
      credentialsPath,
      line
    });
    line += 2;
  }
  return mounts;
}

function regularFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Refusing to replace non-regular file " + path);
  return stat;
}

/** Keep the previous file intact until all replacement bytes have reached the filesystem. */
export function atomicMountFile(path: string, content: string | Buffer, secret = false) {
  const previous = regularFile(path);
  const temporary = join(dirname(path), ".terrarium-" + randomUUID());
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content);
      if (!secret && previous) fchownSync(fd, previous.uid, previous.gid);
      fchmodSync(fd, secret ? 0o600 : previous ? previous.mode & 0o777 : 0o644);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Construct under the host lock. Replace precisely one block by line, never all blocks with the same legacy slug. */
export class MountTable {
  readonly content: string;
  readonly mounts: Entry[];
  constructor(
    private fstab = FSTAB_PATH,
    private directory = MOUNTS_DIR,
    private run = runAllowFailure,
    private write = atomicMountFile
  ) {
    if (!regularFile(fstab)) throw new Error("Missing fstab at " + fstab);
    this.content = readFileSync(fstab, "utf8");
    this.mounts = parseManagedMounts(this.content);
  }

  async mounted(hostPath: string) {
    const result = await this.run(["mountpoint", "-q", hostPath], { timeoutMs: 15_000 });
    if (result.exitCode === 32) return false;
    if (result.exitCode !== 0) throw new Error("Cannot inspect mount point " + hostPath);
    return true;
  }

  /** A configured path may have been overmounted, including below a managed share. */
  async assertShare({ hostPath, address }: Pick<ManagedMount, "hostPath" | "address">, path = hostPath) {
    const actual = await this.run(["findmnt", "--json", "--output", "SOURCE,FSTYPE,TARGET", "--target", path], {
      timeoutMs: 15_000
    });
    const rows = actual.exitCode ? [] : JSON.parse(actual.stdout).filesystems;
    const source = rows?.[0]?.source?.replace(/\[(\/.*)\]$/, "$1").replace(/\/+$/, "");
    if (rows?.length !== 1 || rows[0].target !== hostPath || rows[0].fstype !== "cifs" || source !== address.replace(/\/+$/, "")) {
      throw new Error("Mounted filesystem does not match the managed share at " + path);
    }
  }

  private async command(action: "mount" | "umount", hostPath: string) {
    const result = await this.run([action, hostPath], { timeoutMs: 60_000 });
    if (result.exitCode) throw new Error(action + " failed for " + hostPath + ": " + (result.stderr.trim() || result.stdout.trim()));
  }

  private replace(expected: string, next: string) {
    if (readFileSync(this.fstab, "utf8") !== expected) throw new Error("fstab changed outside Terrarium. Inspect it and retry");
    this.write(this.fstab, next);
  }

  async change(hostPath: string, change?: Change) {
    const lines = this.content.split("\n");
    const previous = this.mounts.find((item) => item.hostPath === hostPath);
    if (!previous && !change) throw new Error("No managed mount at " + hostPath);
    for (const [line, text] of lines.entries()) {
      if (text.trimStart().startsWith("#") || (previous && line === previous.line + 1)) continue;
      const destination = text.trim().split(/\s+/)[1];
      if (destination?.startsWith("/") && resolve(decodeField(destination)) === hostPath) {
        throw new Error("Another fstab entry already owns " + hostPath);
      }
    }
    const id = mountId(hostPath);
    const marker = MOUNT_MARKER_PREFIX + id;
    const credentialsPath = join(this.directory, id + ".credentials");
    const previousPath = previous?.credentialsPath;
    const ownsPrevious =
      previous && previousPath === join(this.directory, previous.marker.slice(MOUNT_MARKER_PREFIX.length) + ".credentials");
    const nextBlock: string[] = [];
    if (change) {
      const options = change.options.filter((item) => !item.startsWith("credentials="));
      options.push("credentials=" + credentialsPath);
      nextBlock.push(
        "# BEGIN " + marker,
        [escapeField(change.address), escapeField(hostPath), "cifs", options.join(","), "0", "0"].join(" "),
        "# END " + marker
      );
    }
    if (previous) lines.splice(previous.line, 3, ...nextBlock);
    else lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, ...nextBlock);
    const next = lines.join("\n") + (lines.at(-1) === "" ? "" : "\n");
    const mounted = await this.mounted(hostPath);
    if (mounted && !previous) throw new Error(hostPath + " is already mounted outside Terrarium");
    if (mounted && previous) await this.assertShare(previous);
    const previousSecret = change && regularFile(credentialsPath) ? readFileSync(credentialsPath) : undefined;
    let secret: string | Buffer | undefined = change?.credentials;
    if (change) {
      if (previousSecret && previousPath !== credentialsPath)
        throw new Error("Unmanaged credential file already exists at " + credentialsPath);
      if (secret === undefined && previousPath !== credentialsPath) {
        if (!ownsPrevious || !previousPath || !regularFile(previousPath))
          throw new Error("Cannot migrate unmanaged mount credentials");
        secret = readFileSync(previousPath);
      }
      if (secret === undefined && !previousSecret) throw new Error("Missing managed credentials at " + credentialsPath);
    }

    if (readFileSync(this.fstab, "utf8") !== this.content) throw new Error("fstab changed outside Terrarium. Inspect it and retry");
    let attempted = false,
      changed = false,
      wroteCredentials = false;
    try {
      if (mounted) {
        await this.command("umount", hostPath);
      }
      if (secret !== undefined) {
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        this.write(credentialsPath, secret, true);
        wroteCredentials = true;
      }
      this.replace(this.content, next);
      changed = true;
      if (change) {
        attempted = true;
        await this.command("mount", hostPath);
        await this.assertShare({ hostPath, address: change.address });
        await change.attach?.();
      }
    } catch (error) {
      const errors: string[] = [];
      const rollback = async (action: () => void | Promise<void>) => {
        try {
          await action();
        } catch (failure) {
          errors.push(String(failure));
        }
      };
      if (attempted && change)
        await rollback(async () => {
          if (await this.mounted(hostPath)) {
            await this.assertShare({ hostPath, address: change.address });
            await this.command("umount", hostPath);
          }
        });
      if (changed) await rollback(() => this.replace(next, this.content));
      if (wroteCredentials)
        await rollback(() => {
          if (previousSecret) this.write(credentialsPath, previousSecret, true);
          else unlinkSync(credentialsPath);
        });
      if (mounted && previous && !errors.length)
        await rollback(async () => {
          // A timeout can arrive after a successful unmount.
          if (!(await this.mounted(hostPath))) await this.command("mount", hostPath);
          await this.assertShare(previous);
        });
      if (errors.length) throw new Error(String(error) + ". Rollback needs attention at " + hostPath + ". " + errors.join(". "));
      throw error;
    }
    // A stale credential file must never cause a successful guest attachment to lose its mount.
    if (ownsPrevious && previousPath && (!change || previousPath !== credentialsPath) && !next.includes(previousPath)) {
      try {
        if (regularFile(previousPath)) unlinkSync(previousPath);
      } catch {
        console.warn("Mount change succeeded. Inspect the unused credentials at " + previousPath);
      }
    }
    return { marker, credentialsPath };
  }
}
