import { join } from "node:path";
import { runInteractive, runAllowFailure } from "../lib/common";

const ANSIBLE_GALAXY_ATTEMPTS = 4;

const BLOCKING_STDIO_EXEC = `
import fcntl
import os
import sys

for fd in (0, 1, 2):
    try:
        flags = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, flags & ~os.O_NONBLOCK)
    except OSError:
        pass

os.execvp(sys.argv[1], sys.argv[1:])
`;

export async function runPlaybook(cwd: string, args: string[], prefix: string) {
  await runInteractive(["python3", "-c", BLOCKING_STDIO_EXEC, ...args], prefix, { cwd });
}

export async function installAnsibleCollections(root: string, binary = join(root, "ansible-venv/bin/ansible-galaxy"),
  wait: (ms: number) => Promise<void> = ms => Bun.sleep(ms)): Promise<void> {
  for (let attempt = 1; attempt <= ANSIBLE_GALAXY_ATTEMPTS; attempt += 1) {
    const result = await runAllowFailure(
      [binary, "collection", "install", "-p", ".ansible/collections", "-r", "requirements.yml"],
      { cwd: join(root, "ansible"), timeoutMs: 300_000 }
    );
    if (!result.exitCode) return;
    if (result.exitCode === 130 || result.exitCode === 143) throw new Error("Ansible collection installation interrupted");
    if (attempt < ANSIBLE_GALAXY_ATTEMPTS) {
      console.warn(`ansible-galaxy collection install failed on attempt ${attempt}/${ANSIBLE_GALAXY_ATTEMPTS}; retrying`);
      await wait(attempt * 5000);
    }
  }

  throw new Error(`ansible-galaxy collection install failed after ${ANSIBLE_GALAXY_ATTEMPTS} attempts`);
}
