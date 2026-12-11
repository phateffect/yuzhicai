import type { Command } from "../backends/types.js";
import type { Config, Phase, ProjectSpec } from "../config/schema.js";
import type { ResolvedNetworkProfile } from "../network/profiles.js";

/** The non-secret variables of a project phase: common values, then each selected authorization's, then the phase's own. */
export function phaseEnvironment(
  config: Config, projectId: string, phase: Phase, network: ResolvedNetworkProfile,
): Record<string, string> {
  const project = config.projects[projectId];
  if (!project) throw new Error(`Unknown project: ${projectId}`);
  const selection = project[phase];
  const authorizationEnvironments = selection.authorizations.map((name) => {
    const authorization = config.authorizations[name];
    if (!authorization) throw new Error(`Project ${projectId} references unknown authorization in its ${phase} phase: ${name}`);
    return authorization.env ?? {};
  });
  const env: Record<string, string> = Object.assign(
    {}, config.defaults.env, ...authorizationEnvironments, selection.envs,
  );
  const hosts = Object.entries(network.headers).filter(([, headers]) => Object.keys(headers).length > 0).map(([host]) => host);
  const bypass = [...new Set([
    "localhost", "127.0.0.1", ...(env.NO_PROXY ?? "").split(","), ...(env.no_proxy ?? "").split(","), ...hosts,
  ].map((host) => host.trim().toLowerCase()).filter(Boolean))].join(",");
  return { ...env, NO_PROXY: bypass, no_proxy: bypass };
}

const shellValue = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

const installShellProfile = `
  mise reshim
  umask 077
  dir="$HOME/.config/yuzhicai"
  mkdir -p "$dir"
  profile=$(mktemp "$dir/.environment.XXXXXX")
  trap 'rm -f "$profile"' EXIT
  printf "%s\\n" "$1" > "$profile"
  mv -f "$profile" "$dir/environment.sh"
  hook='[ ! -r "$HOME/.config/yuzhicai/environment.sh" ] || . "$HOME/.config/yuzhicai/environment.sh"'
  for rc in .profile .bashrc .zprofile .zshrc .bash_profile .bash_login; do
    case "$rc" in .bash_profile|.bash_login) [ -f "$HOME/$rc" ] || continue ;; esac
    if ! grep -Fxq "$hook" "$HOME/$rc" 2>/dev/null; then
      printf "\\n%s\\n" "$hook" >> "$HOME/$rc"
    fi
  done
`;

export function shellInitialization(project: ProjectSpec, env: Record<string, string>): Command {
  const profile = [
    '[ "${_YZC_SHELL_INITIALIZED:-}" != 1 ] || return 0',
    '_YZC_SHELL_INITIALIZED=1',
    ...Object.entries(env).map(([key, value]) => `export ${key}=${shellValue(value)}`),
    `if [ . -ef "$HOME" ] && [ -d ${shellValue(project.workspace!)} ]; then cd ${shellValue(project.workspace!)}; fi`,
    'if command -v mise >/dev/null 2>&1; then',
    '  export PATH="${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/shims:$PATH"',
    '  case "$-" in',
    '    *i*) if [ -n "${BASH_VERSION:-}" ]; then eval "$(mise activate bash)";',
    '         elif [ -n "${ZSH_VERSION:-}" ]; then eval "$(mise activate zsh)"; fi ;;',
    '  esac',
    'fi',
  ].join("\n");
  return { argv: ["sh", "-eu", "-c", installShellProfile, "yuzhicai", profile], cwd: project.workspace!, label: "initialize project shell", env };
}
