// The GitHub account the GitHub CLI (gh) is already signed in to on this machine.
// The connector card offers it as one click; it is never adopted without that click.
// Offering it reads only the login gh names in its hosts.yml. The token is read only on
// that click, to hand it to the secret store: it is never returned to a view, logged,
// or put in an error message.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'

const HOST = 'github.com'
const GH_TIMEOUT_MS = 5_000
// Tokens from the environment are not a sign-in on this machine: only gh's stored login counts.
const ENV_TOKENS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']

export function hostsFile(env = process.env, home = homedir(), os = platform()) {
  if (env.GH_CONFIG_DIR) return join(env.GH_CONFIG_DIR, 'hosts.yml')
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, 'gh', 'hosts.yml')
  if (os === 'win32' && env.AppData) return join(env.AppData, 'GitHub CLI', 'hosts.yml')
  return join(home, '.config', 'gh', 'hosts.yml')
}

// Reads `user` and `oauth_token` straight under `github.com:` in gh's hosts.yml (the
// active account; gh's per-account `users:` map sits deeper and is skipped).
// A tiny reader for the one shape gh writes; anything else reads as nothing.
export function parseHosts(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const unquote = value => value.trim().replace(/^(['"])(.*)\1$/, '$2')
  let inside = false
  let indent = -1
  const found = {}
  for (const line of lines) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const depth = line.length - line.trimStart().length
    if (depth === 0) {
      inside = unquote(line.replace(/:\s*$/, '')) === HOST
      indent = -1
      continue
    }
    if (!inside) continue
    if (indent === -1) indent = depth
    if (depth !== indent) continue
    const match = line.trim().match(/^([A-Za-z_]+):\s*(.*)$/)
    if (match === null) continue
    if (match[1] === 'user' && match[2] !== '') found.login = unquote(match[2])
    if (match[1] === 'oauth_token' && match[2] !== '') found.token = unquote(match[2])
  }
  return found
}

const ghCandidates = home => [
  'gh',
  ...(platform() === 'win32' ? [] : ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh', join(home, 'bin', 'gh'), join(home, '.local', 'bin', 'gh')]),
]

// `gh auth token` for when gh keeps the token in the system keyring, not in hosts.yml.
// No shell, no prompt, no environment token: only gh's own stored login can answer.
export function ghToken({ env = process.env, home = homedir(), run = execFile } = {}) {
  const childEnv = { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }
  for (const name of ENV_TOKENS) delete childEnv[name]
  const attempt = (commands) => {
    if (commands.length === 0) return Promise.resolve(undefined)
    const [command, ...rest] = commands
    return new Promise((resolve) => {
      try {
        run(command, ['auth', 'token', '--hostname', HOST], { env: childEnv, timeout: GH_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 16 * 1024, windowsHide: true, shell: false, encoding: 'utf8' }, (error, stdout) => {
          if (error?.code === 'ENOENT') return resolve(attempt(rest))
          const token = error ? '' : String(stdout ?? '').trim()
          resolve(/^\S+$/.test(token) ? token : undefined)
        })
      } catch { resolve(attempt(rest)) }
    })
  }
  return attempt(ghCandidates(home))
}

const readHosts = async (env, home, read) => {
  try { return parseHosts(await read(hostsFile(env, home), 'utf8')) } catch { return {} }
}

// { login } when gh names a github.com account here, else undefined. What the card offers:
// it reads hosts.yml only, never runs gh, and drops the token if the file holds one.
export async function readLocalLogin({ env = process.env, home = homedir(), read = readFile } = {}) {
  const { login } = await readHosts(env, home, read)
  return typeof login === 'string' && login !== '' ? { login } : undefined
}

// { login?, token } when gh is signed in to github.com here, else undefined.
// Read only on the user's click.
export async function readLocalGitHub({ env = process.env, home = homedir(), read = readFile, run = execFile } = {}) {
  const hosts = await readHosts(env, home, read)
  // gh writes the user here even when the token lives in the keyring: no user, no login.
  if (hosts.login === undefined && hosts.token === undefined) return undefined
  const token = hosts.token ?? await ghToken({ env, home, run }).catch(() => undefined)
  if (token === undefined) return undefined
  return { ...(hosts.login ? { login: hosts.login } : {}), token }
}
