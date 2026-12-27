import type { Command } from "../backends/types.js";
import type { Config, EffectiveNetworkProfile, Phase, ProjectSpec } from "../config/schema.js";
import { networkSecretValues, resolveNetworkProfile } from "../network/profiles.js";
import type { SecretEnvironment } from "../network/secrets.js";
import { workspaceCommands, type RefreshSource } from "./commands.js";

/** Use the same validated selection for egress and non-secret variables. */
export function resolvePhase(
  config: Config, project: ProjectSpec, phase: Phase, profile: EffectiveNetworkProfile, secrets?: SecretEnvironment,
) {
  const network = resolveNetworkProfile(profile, secrets);
  const authorizationEnvironments = (profile.authorization ?? []).map(authorization => authorization.env ?? {});
  const env: Record<string, string> = Object.assign(
    {}, config.defaults.env, ...authorizationEnvironments, project[phase].envs,
  );
  const hosts = Object.entries(network.headers).filter(([, headers]) => Object.keys(headers).length > 0).map(([host]) => host);
  const bypass = [...new Set([
    "localhost", "127.0.0.1", ...(env.NO_PROXY ?? "").split(","), ...(env.no_proxy ?? "").split(","), ...hosts,
  ].map((host) => host.trim().toLowerCase()).filter(Boolean))].join(",");
  return { network, env: { ...env, NO_PROXY: bypass, no_proxy: bypass }, secrets: networkSecretValues(network) };
}

/** A prepared restore keeps host rules but uses no build credentials or refresh commands. */
export function planRestore(
  config: Config, project: ProjectSpec, policy: EffectiveNetworkProfile, source: RefreshSource | "prepared",
  env?: SecretEnvironment,
) {
  const profile = source === "prepared" ? { ...policy, authorization: [] } : policy;
  const phase = resolvePhase(config, project, "snapshot", profile, env);
  const refresh = source === "prepared" ? [] : workspaceCommands(project, source, phase.secrets.length > 0)
    .map(command => ({ ...command, env: phase.env }));
  return { ...phase, refresh };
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
