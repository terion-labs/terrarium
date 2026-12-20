import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SshHost } from "./ssh";

// Never copy remote logs to a runner. Send the list of checked-in task names
// and accept only an index into that list. Dynamic names remain unidentified.
function taskLocations() {
  const root = join(import.meta.dir, "../../../ansible");
  const files = ["site.yml", ...new Bun.Glob("roles/*/{tasks,handlers}/*.yml").scanSync({ cwd: root })];
  return files.flatMap(file => {
    const role = file.startsWith("roles/") ? file.split("/")[1] + " : " : "";
    return readFileSync(join(root, file), "utf8").split("\n").flatMap((line, i) => {
      const name = /^\s*- name: (.+?)\s*$/.exec(line)?.[1];
      if (!name || name.includes("{{")) return [];
      const plain = name.replace(/^(['"])(.*)\1$/, "$2");
      return [{ name: role + plain, location: "ansible/" + file + ":" + (i + 1) }];
    });
  });
}

export async function lastTaskLocation(host: Pick<SshHost, "execAllowFailure">, path: string): Promise<string | undefined> {
  if (!/^\/root\/terrarium-[a-zA-Z0-9_-]+\.log$/.test(path)) return;
  const stages = [
    "Checking cluster invitation and local storage", "Registering verified member storage",
    "Configuring member networking and firewall", "Joining the LXD cluster", "Reading shared cluster configuration",
    ...["storage registration", "peer connection", "peer authentication", "network registration", "membership setup"]
      .map(step => "LXD join failed during " + step)
  ];
  const configFailures = [
    "Configuration revision changed during reconciliation", "Configuration store unavailable",
    "Configuration document rejected", "Configuration synchronization failed"
  ];
  const tasks = [...stages, ...configFailures].map(name => ({ name, location: name }));
  tasks.push(...taskLocations());
  const names = JSON.stringify(tasks.map(task => task.name));
  const probe = `python3 - ${path} <<'PY'
import re, sys
tasks = ${names}
stages = tasks[:${stages.length}]
failures = tasks[${stages.length}:${stages.length + configFailures.length}]
last = ""
with open(sys.argv[1], errors="replace") as log:
    for line in log:
        match = re.match(r"^(?:RUNNING HANDLER|TASK) \\[(.+)\\]", re.sub(r"\\x1b\\[[0-9;]*m", "", line))
        if match:
            last = match.group(1)
        elif last == "Report the configuration failure without exposing the document":
            last = next((failure for failure in failures if failure in line), last)
        elif not last or last in stages:
            for stage in stages:
                if stage in line:
                    last = stage
if last in tasks:
    print(tasks.index(last))
PY`;
  const result = await host.execAllowFailure(probe, { timeoutMs: 15000 });
  const index = result.stdout.trim();
  if (result.exitCode === 0 && /^\d{1,5}$/.test(index)) return tasks[Number(index)]?.location;
}
