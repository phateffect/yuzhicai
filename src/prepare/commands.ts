import { posix } from "node:path";
import type { Command } from "../backends/types.js";
import type { ProjectSpec } from "../config/schema.js";

export function cloneCommand(project: ProjectSpec): string[] {
  return [
    "git", "clone",
    ...(project.branch ? ["--branch", project.branch] : []),
    "--", project.repository, project.workspace!,
  ];
}

export function fetchCommand(): string[] {
  return ["git", "fetch", "--prune", "origin"];
}

export function resetCommand(project: ProjectSpec): string[] {
  return ["git", "reset", "--hard", project.branch ? `origin/${project.branch}` : "origin/HEAD"];
}

export function checkoutCommand(ref: string): string[] {
  return ["git", "checkout", "--detach", ref];
}

export function miseCommands(_project: ProjectSpec): [trust: string[], install: string[], prepare: string[]] {
  return [
    ["mise", "--yes", "trust"],
    ["mise", "install"],
    ["mise", "run", "prepare"],
  ];
}


const managedHostsBegin = "# BEGIN YUZHICAI HOSTS";
const managedHostsEnd = "# END YUZHICAI HOSTS";

const updateHosts = `
  hosts=$2
  temporary=$(mktemp "$hosts.yuzhicai.XXXXXX")
  trap 'rm -f "$temporary"' EXIT
  awk '
    $0 == "${managedHostsBegin}" { managed = 1; next }
    $0 == "${managedHostsEnd}" && managed { managed = 0; next }
    !managed { print }
  ' "$hosts" > "$temporary"
  if [ -n "$1" ]; then
    printf '%s\\n' "$1" >> "$temporary"
  fi
  chmod 0644 "$temporary"
  mv -f "$temporary" "$hosts"
  trap - EXIT
`;

const updateHostsWithPrivileges = `
  directory=$(dirname "$3")
  if [ -w "$directory" ]; then
    exec sh -eu -c "$1" yuzhicai "$2" "$3"
  fi
  exec sudo -n sh -eu -c "$1" yuzhicai "$2" "$3"
`;

export function hostsInitialization(hosts: Record<string, string[]> | undefined, hostsFile = "/etc/hosts"): Command {
  const entries = Object.entries(hosts ?? {}).map(([address, names]) => [address, ...names].join(" "));
  const block = entries.length ? [managedHostsBegin, ...entries, managedHostsEnd].join("\n") : "";
  return {
    argv: ["sh", "-eu", "-c", updateHostsWithPrivileges, "yuzhicai", updateHosts, block, hostsFile],
    label: "configure default hosts",
  };
}

export type RefreshSource =
  | { refresh: true; ref?: string }
  | { delivery: true; branch?: string; newBranch?: string };

type WorkspaceSource = { build: "clean" | "incremental" } | RefreshSource;

/** Always refresh origin from current configuration. Plain delivery keeps the built commit. */
export function workspaceCommands(
  project: ProjectSpec,
  source: WorkspaceSource,
  aliyunCredentials = false,
): Command[] {
  const cwd = project.workspace!;
  const git: Command[] = [];
  if ("build" in source && source.build === "clean") {
    git.push({ argv: ["mkdir", "-p", posix.dirname(cwd)] }, { argv: cloneCommand(project) });
  } else {
    git.push({ argv: ["git", "remote", "set-url", "origin", project.repository], cwd }, { argv: fetchCommand(), cwd });
    if ("delivery" in source) {
      const { branch, newBranch } = source;
      const base = branch ?? project.branch;
      if (newBranch) {
        git.push({ argv: ["git", "checkout", "-B", newBranch, base ? `origin/${base}` : "origin/HEAD"], cwd });
      } else if (branch) {
        git.push({ argv: ["git", "checkout", "-B", branch, `origin/${branch}`], cwd });
      }
    } else {
      git.push({ argv: "refresh" in source && source.ref ? checkoutCommand(source.ref) : resetCommand(project), cwd });
    }
  }
  const [trust, install, prepare] = miseCommands(project);
  const mise: Command[] = [{ argv: trust, cwd }, { argv: install, cwd }];
  if (aliyunCredentials) mise.push({ argv: aliyunJavaTrust, cwd, label: "trust Aliyun egress CA in project JDK" });
  if ("build" in source) {
    // Project prepare tasks should be idempotent and fast on repeat runs.
    // Reusing the warm workspace lets the second pass stabilize incremental
    // build state at little extra cost before we take the snapshot.
    for (const pass of [1, 2]) {
      mise.push({ argv: prepare, cwd, label: `mise run prepare (${pass}/2)` });
    }
  } else {
    mise.push({ argv: prepare, cwd });
  }
  return [...git, ...mise];
}

const aliyunJavaTrust = ["mise", "exec", "--", "sh", "-eu", "-c", `
  ca=/usr/local/share/ca-certificates/e2b-ca.crt
  [ -r "$ca" ] || exit 0
  keytool=$(command -v keytool) || exit 0
  home=$(dirname "$(dirname "$(readlink -f "$keytool")")")
  [ -w "$home/lib/security/cacerts" ] || exit 0
  if ! "$keytool" -list -cacerts -storepass changeit -alias yuzhicai-aliyun-egress >/dev/null 2>&1; then
    "$keytool" -importcert -cacerts -storepass changeit -alias yuzhicai-aliyun-egress -noprompt -file "$ca"
  fi
`];
