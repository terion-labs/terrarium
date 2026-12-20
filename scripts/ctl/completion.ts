import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type CompletionShell = "bash" | "zsh" | "fish";
export type CompletionInstallShell = CompletionShell | "all";

type CompletionInstallResult = {
  shell: CompletionShell;
  installed: boolean;
  path?: string;
  reason?: string;
};

const DEFAULT_BASH_COMPLETION_DIR = "/usr/share/bash-completion/completions";
const DEFAULT_ZSH_COMPLETION_DIR = "/usr/local/share/zsh/site-functions";
const DEFAULT_FISH_COMPLETION_DIR = "/usr/share/fish/vendor_completions.d";
const DEFAULT_PROFILE_D_DIR = "/etc/profile.d";
const DEFAULT_BIN_DIR = "/usr/local/bin";

type Registry = ReadonlyArray<{ name: string; options: ReadonlyArray<{ rawName: string }> }>;

function commandSpec(registry: Registry) {
  const commands = registry.map(command => command.name);
  const optionGroups = registry.map(({ name, options }) => ({
    name, options: [...new Set(options.flatMap(option => option.rawName.match(/(?:^|\s|,)(--?[a-zA-Z][a-zA-Z0-9-]*)/g)?.map(flag => flag.replace(/^[ ,]+/, "")) ?? []))]
  }));
  return { commands, optionGroups };
}
type Spec = ReturnType<typeof commandSpec>;

const actions: Record<string, string[]> = {
  backup: ["list", "coverage", "export", "replicate", "restore", "retained", "retire", "verify", "snapshot"],
  image: ["create", "list", "launch", "delete"],
  config: ["import", "export"],
  cluster: ["status", "init", "invite", "token", "join", "evacuate", "restore", "move", "remove", "ovn"],
  proxy: ["sync"],
  storage: ["plan", "verify"],
  workload: ["renew", "fork", "expire"],
  preview: ["plan", "create", "remove"],
  plan: ["install", "join", "reconfigure", "update", "proxy", "restore"],
  mount: ["add", "attach", "remove", "list"],
  idp: ["sync", "status", "logs", "backup", "restore"],
  set: ["domains", "emails", "idp", "dns", "s3", "syncoid"],
  completion: ["bash", "zsh", "fish", "all"]
};


function words(values: string[]): string {
  return values.join(" ");
}

export function completionScript(shell: CompletionShell, registry: Registry): string {
  const spec = commandSpec(registry);
  if (shell === "bash") {
    return bashCompletion(spec);
  }
  if (shell === "zsh") {
    return zshCompletion(spec);
  }
  return fishCompletion(spec);
}

function pathEnv(): string[] {
  return (process.env.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
    .split(":")
    .filter(Boolean);
}

function executableExists(name: string): boolean {
  return pathEnv().some((directory) => {
    try {
      accessSync(join(directory, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function shellListed(name: string): boolean {
  try {
    return readFileSync("/etc/shells", "utf8")
      .split("\n")
      .map((line) => line.trim())
      .some((line) => line === name || line.endsWith(`/${name}`));
  } catch {
    return false;
  }
}

function forcedCompletionShells(): Set<CompletionShell> | undefined {
  const raw = process.env.TERRARIUM_COMPLETION_SHELLS?.trim();
  if (!raw) {
    return undefined;
  }
  return new Set(
    raw
      .split(/[,\s]+/)
      .map((shell) => shell.trim())
      .filter((shell): shell is CompletionShell => ["bash", "zsh", "fish"].includes(shell))
  );
}

function shellIsAvailable(shell: CompletionShell): boolean {
  const forced = forcedCompletionShells();
  if (forced) {
    return forced.has(shell);
  }
  return executableExists(shell) || shellListed(shell);
}

function bashCompletionDir(): string {
  return process.env.TERRARIUM_BASH_COMPLETION_DIR || DEFAULT_BASH_COMPLETION_DIR;
}

function zshCompletionDir(): string {
  return process.env.TERRARIUM_ZSH_COMPLETION_DIR || DEFAULT_ZSH_COMPLETION_DIR;
}

function fishCompletionDir(): string {
  return process.env.TERRARIUM_FISH_COMPLETION_DIR || DEFAULT_FISH_COMPLETION_DIR;
}

function profileDDir(): string {
  return process.env.TERRARIUM_PROFILE_D_DIR || DEFAULT_PROFILE_D_DIR;
}

function binDir(): string {
  return process.env.TERRARIUM_BIN_DIR || DEFAULT_BIN_DIR;
}

function completionPath(shell: CompletionShell, command: "terrariumctl" | "trm"): string {
  if (shell === "bash") {
    return join(bashCompletionDir(), command);
  }
  if (shell === "zsh") {
    return join(zshCompletionDir(), `_${command}`);
  }
  return join(fishCompletionDir(), `${command}.fish`);
}

function bashProfileLoaderPath(): string {
  return join(profileDDir(), "terrariumctl-completion.sh");
}

function bashProfileLoader(): string {
  return `# Terrarium shell completion bootstrap.

# bash-completion normally lazy-loads /usr/share/bash-completion/completions
# entries, but freshly updated hosts and minimal root shells do not always have
# that machinery active. Load Terrarium completion explicitly for interactive
# Bash shells while keeping non-interactive shell startup untouched.
if [ -n "\${BASH_VERSION:-}" ]; then
  case "$-" in *i*)
    if ! complete -p terrariumctl >/dev/null 2>&1 && [ -r ${completionPath("bash", "terrariumctl")} ]; then
      . ${completionPath("bash", "terrariumctl")}
    fi
  ;; esac
fi
`;
}

function managedTrmAliasExists(): boolean {
  const trmPath = join(binDir(), "trm");
  if (!existsSync(trmPath)) {
    return false;
  }
  try {
    const stat = lstatSync(trmPath);
    if (!stat.isSymbolicLink()) {
      return false;
    }
    const target = readlinkSync(trmPath);
    return target === join(binDir(), "terrariumctl") || target === "/usr/local/bin/terrariumctl";
  } catch {
    return false;
  }
}

function writeFile(path: string, content: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
}

function replaceSymlink(path: string, target: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  rmSync(path, { force: true });
  symlinkSync(target, path);
}

function installCompletionScript(shell: CompletionShell, registry: Registry): CompletionInstallResult {
  const primaryPath = completionPath(shell, "terrariumctl");
  writeFile(primaryPath, completionScript(shell, registry));

  if (managedTrmAliasExists()) {
    replaceSymlink(completionPath(shell, "trm"), primaryPath);
  }

  if (shell === "bash") {
    writeFile(bashProfileLoaderPath(), bashProfileLoader());
  }

  return { shell, installed: true, path: primaryPath };
}

export function installCompletionScripts(shell: CompletionInstallShell, registry: Registry): CompletionInstallResult[] {
  const shells: CompletionShell[] = shell === "all" ? ["bash", "zsh", "fish"] : [shell];
  return shells.map((candidate) => {
    if (shell === "all" && !shellIsAvailable(candidate)) {
      return { shell: candidate, installed: false, reason: `${candidate} is not installed` };
    }
    return installCompletionScript(candidate, registry);
  });
}

function bashCompletion({ commands, optionGroups }: Spec): string {
  return `# terrariumctl bash completion
_terrariumctl_complete() {
  local cur command
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  command="\${COMP_WORDS[1]}"

  if [[ "\${cur}" == -* ]]; then
    case "\${command}" in
${optionGroups.map(({name, options}) => `      ${name}) COMPREPLY=( $(compgen -W "${words(options)} --help" -- "\${cur}") ) ;;`).join("\n")}
      *) COMPREPLY=( $(compgen -W "--help --version" -- "\${cur}") ) ;;
    esac
    return 0
  fi

  case "\${COMP_CWORD}" in
    1)
      COMPREPLY=( $(compgen -W "${words(commands)}" -- "\${cur}") )
      ;;
    2)
      case "\${command}" in
${Object.entries(actions).map(([name, items]) => `        ${name}) COMPREPLY=( $(compgen -W "${words(items)}" -- "\${cur}") ) ;;`).join("\n")}
      esac
      ;;
    3)
      if [[ "\${command}" == "set" && "\${COMP_WORDS[2]}" == "idp" ]]; then
        COMPREPLY=( $(compgen -W "local oidc" -- "\${cur}") )
      elif [[ "\${command}" == "set" && "\${COMP_WORDS[2]}" == "dns" ]]; then
        COMPREPLY=( $(compgen -W "provider" -- "\${cur}") )
      elif [[ "\${command}" == "mount" && "\${COMP_WORDS[2]}" == "add" ]]; then
        COMPREPLY=( $(compgen -W "smb cifs" -- "\${cur}") )
      elif [[ "\${command}" == "cluster" && "\${COMP_WORDS[2]}" == "ovn" ]]; then
        COMPREPLY=( $(compgen -W "configure" -- "\${cur}") )
      elif [[ "\${command}" == "completion" ]]; then
        COMPREPLY=( $(compgen -W "install" -- "\${cur}") )
      fi
      ;;
  esac
}

complete -F _terrariumctl_complete terrariumctl
complete -F _terrariumctl_complete trm
`;
}

function zshCompletion({ commands, optionGroups }: Spec): string {
  return `#compdef terrariumctl trm

_terrariumctl() {
  local -a commands actions opts
  commands=(${words(commands)})

  if (( CURRENT == 2 )); then
    _describe 'command' commands
    return
  fi

  case "$words[2]" in
${optionGroups.map(({name, options}) => `    ${name}) actions=(${words(actions[name] ?? [])}); opts=(${words(options)}) ;;`).join("\n")}
  esac

  if [[ "$PREFIX" == -* ]]; then
    _describe 'option' opts
    return
  fi

  if (( CURRENT == 3 )); then
    _describe 'action' actions
    return
  fi

  if [[ "$words[2]" == "set" && "$words[3]" == "idp" ]]; then
    compadd local oidc
  elif [[ "$words[2]" == "set" && "$words[3]" == "dns" ]]; then
    compadd provider
  elif [[ "$words[2]" == "mount" && "$words[3]" == "add" ]]; then
    compadd smb cifs
  elif [[ "$words[2]" == "cluster" && "$words[3]" == "ovn" ]]; then
    compadd configure
  elif [[ "$words[2]" == "completion" ]]; then
    compadd install
  fi
}

_terrariumctl "$@"
`;
}

function fishCompletion({ commands, optionGroups }: Spec): string {
  const lines = ["# terrariumctl fish completion"];
  for (const command of ["terrariumctl", "trm"]) {
    lines.push(`complete -c ${command} -f -n "__fish_use_subcommand" -a "${words(commands)}"`);
    for (const [rootCommand, rootActions] of Object.entries(actions)) {
      lines.push(`complete -c ${command} -f -n "__fish_seen_subcommand_from ${rootCommand}" -a "${words(rootActions)}"`);
    }
    for (const { name: rootCommand, options } of optionGroups) {
      for (const option of options) {
        if (option.startsWith("--")) {
          lines.push(`complete -c ${command} -f -n "__fish_seen_subcommand_from ${rootCommand}" -l ${option.replace(/^--/, "")}`);
        } else if (option.startsWith("-")) {
          lines.push(`complete -c ${command} -f -n "__fish_seen_subcommand_from ${rootCommand}" -s ${option.replace(/^-/, "")}`);
        }
      }
    }
    lines.push(`complete -c ${command} -f -n "__fish_seen_subcommand_from set; and __fish_seen_subcommand_from idp" -a "local oidc"`);
    lines.push(`complete -c ${command} -f -n "__fish_seen_subcommand_from set; and __fish_seen_subcommand_from dns" -a "provider"`);
    lines.push(`complete -c ${command} -f -n "__fish_seen_subcommand_from mount; and __fish_seen_subcommand_from add" -a "smb cifs"`);
    lines.push(`complete -c ${command} -f -n "__fish_seen_subcommand_from cluster; and __fish_seen_subcommand_from ovn" -a "configure"`);
    lines.push(`complete -c ${command} -f -n "__fish_seen_subcommand_from completion; and __fish_seen_subcommand_from bash zsh fish all" -a "install"`);
  }
  return `${lines.join("\n")}\n`;
}
