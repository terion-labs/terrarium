import { constants, readFileSync } from "node:fs";

// Bun may put a pipe in nonblocking mode on first use. The shell shares
// its open file description and Ansible rejects inherited nonblocking IO.
// Capture the mode before other CLI imports initialize the streams.
function blocking(fd: number): boolean | undefined {
  if (process.platform !== "linux") return;
  try {
    const flags = readFileSync("/proc/self/fdinfo/" + fd, "utf8").match(/^flags:\s*([0-7]+)/m)?.[1];
    if (flags) return (parseInt(flags, 8) & constants.O_NONBLOCK) === 0;
  } catch { /* Closed descriptor or unavailable procfs. */ }
}

const initial = [0, 1, 2].map(blocking);

export function restoreStreamModes() {
  if (process.platform !== "linux") return;
  const streams = [process.stdin, process.stdout, process.stderr];
  for (const [fd, stream] of streams.entries()) {
    const expected = initial[fd];
    if (expected === undefined || expected === blocking(fd)) continue;
    const handle = (stream as { _handle?: { setBlocking?: (mode: boolean) => void } })._handle;
    handle?.setBlocking?.(expected);
  }
}
