import { mkdirSync } from "node:fs";
import { join } from "node:path";

/** The child owns the kernel lock until its stdin closes, including abrupt parent exits. */
export async function acquireHostLock(name: "mount" | "backup" | "cluster-invite", waitSeconds: number): Promise<(() => Promise<void>) | undefined> {
  const root = process.env.TERRARIUM_STATE_DIR ?? "/var/lib/terrarium";
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const args = [
    "flock",
    "--conflict-exit-code",
    "75",
    "--wait",
    String(waitSeconds),
    join(root, name + ".lock"),
    "sh",
    "-c",
    "printf 'locked\\n'; cat >/dev/null"
  ];
  // Keep the lock through Ctrl-C while the caller rolls back or releases snapshot holds.
  // Parent exit still closes the private pipe and releases the lock.
  const child = Bun.spawn(args, { detached: true, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader();
  const acquired = await reader.read();
  reader.releaseLock();
  if (acquired.done || new TextDecoder().decode(acquired.value).trim() !== "locked") {
    child.stdin.end();
    if ((await child.exited) === 75) return;
    throw new Error(`Could not acquire ${name} lock: ${(await new Response(child.stderr).text()).trim()}`);
  }
  return async () => {
    child.stdin.end();
    await child.exited;
  };
}
