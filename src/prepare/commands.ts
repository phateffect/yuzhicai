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


export function workspaceCommands(
  project: ProjectSpec,
  source: { clone: true } | { clone: false; ref?: string },
  aliyunCredentials = false,
): Command[] {
  const cwd = project.workspace!;
  const git: Command[] = source.clone
    ? [{ argv: ["mkdir", "-p", posix.dirname(cwd)] }, { argv: cloneCommand(project) }]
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
