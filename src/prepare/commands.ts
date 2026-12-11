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

export function miseCommands(project: ProjectSpec): string[][] {
  return [
    ...(project.trusted ? [["mise", "--yes", "trust"]] : []),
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

/**
 * Git and mise steps for a workspace. A clean prepare clones; an incremental one refreshes. A
 * restored sandbox without runtime Git access keeps the commit captured by its snapshot.
 */
export function workspaceCommands(
  project: ProjectSpec,
  source: { clone: true } | { clone: false; ref?: string; refresh?: boolean },
  aliyunCredentials = false,
): Command[] {
  const cwd = project.workspace!;
  const git: Command[] = source.clone
    ? [{ argv: ["mkdir", "-p", posix.dirname(cwd)] }, { argv: cloneCommand(project) }]
    : source.refresh === false
      ? []
      : [{ argv: fetchCommand(), cwd }, { argv: source.ref ? checkoutCommand(source.ref) : resetCommand(project), cwd }];
  const mise = miseCommands(project).map((argv): Command => ({ argv, cwd }));
  if (aliyunCredentials) mise.splice(-1, 0, { argv: aliyunJavaTrust, cwd, label: "trust Aliyun egress CA in project JDK" });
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
