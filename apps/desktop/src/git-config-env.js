// Command-line Git config inherited from a parent shell breaks child git invocations when
// downstream sanitizers strip GIT_CONFIG_KEY_n while keeping GIT_CONFIG_COUNT and
// GIT_CONFIG_VALUE_n, causing git to exit 128. Drop the whole injected command-line Git
// config group at child-env boundaries while keeping GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM.

export const INJECTED_GIT_CONFIG_ENV_RE = /^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)$/i

export function isInjectedGitConfigEnvKey(key) {
  return INJECTED_GIT_CONFIG_ENV_RE.test(String(key ?? ''))
}

export function hasInjectedGitConfigEnv(env) {
  if (!env || typeof env !== 'object') return false
  return Object.keys(env).some(isInjectedGitConfigEnvKey)
}

export function scrubGitConfigEnv(env) {
  if (!hasInjectedGitConfigEnv(env)) return env
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !isInjectedGitConfigEnvKey(key)),
  )
}
