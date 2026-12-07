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
): Command[] {
  const cwd = project.workspace!;
  const git: Command[] = source.clone
    ? [{ argv: ["mkdir", "-p", posix.dirname(cwd)] }, { argv: cloneCommand(project) }]
    : [{ argv: fetchCommand(), cwd }, { argv: source.ref ? checkoutCommand(source.ref) : resetCommand(project), cwd }];
  return [...git, ...miseCommands(project).map((argv) => ({ argv, cwd }))];
}
