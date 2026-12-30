// The agents this plugin offers and where they come from. Each runs the person's own CLI
// or a verified desktop-managed copy, either through its integrated native protocol driver
// (`claude-native` stream-json, `codex-native` app-server) or natively as an ACP server.
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { execFile } from 'node:child_process'
import { delimiter, dirname, join, posix, win32 } from 'node:path'
import { AGY_OFF_NAME } from './agy-off.js'
import { batchSafe } from './batch-spawn.js'
import {
  findExecutable, launchCommand, refreshSearchDirs, searchDirs,
  windowsBundledClis, withProbeEnv,
} from './discover.js'
import { DEFAULT_SCHEMA_BUDGET } from './mcp-schema.js'
import { probeAntigravityQuota } from './quota.js'

// Efforts as DSH lists them, from least to most.
const efforts = (...ids) => Object.freeze({ efforts: Object.freeze(ids.map(id => Object.freeze({ id, name: id.charAt(0).toUpperCase() + id.slice(1) }))) })

const MANAGER_ASK = [
  'bw get*', 'bw list*', 'bw export*', 'bw unlock*', 'bw serve*',
  'bws secret get*', 'bws secret list*', 'bws run*',
  'op read*', 'op run*', 'op inject*', 'op item get*',
  'pass-cli item view*', 'pass-cli item get*', 'pass-cli item run*', 'pass-cli run*',
  'pass-cli item show*', 'pass-cli item totp*', 'pass-cli inject*', 'pass-cli export*',
  'pass-cli item attachment*', 'pass-cli pat create*', 'pass-cli pat renew*', 'pass-cli personal-access-token create*',
  'pass-cli personal-access-token renew*', 'pass-cli agent create*', 'pass-cli agent renew*', 'pass-cli item list *--show-secrets*',
  'keepassxc-cli show*', 'keepassxc-cli export*', 'secret-tool lookup*',
  'vault kv get*', 'vault read*',
]

export const CLAUDE_HARD_ASK = Object.freeze([
  'Bash(rm -r*)',
  'Bash(rm -R*)',
  'Bash(rm -fr*)',
  'Bash(rm -fR*)',
  'Bash(rm --recursive*)',
  'Bash(rm * -r*)',
  'Bash(rm * -R*)',
  'Bash(rm * -fr*)',
  'Bash(rm * -fR*)',
  'Bash(rm * --recursive*)',
  'Bash(find * -delete*)',
  'Bash(git push *--force*)',
  'Bash(git push -f*)',
  'Bash(git push * -f*)',
  'Bash(git push * +*)',
  'Bash(git push *--delete*)',
  'Bash(git push -d*)',
  'Bash(git push * -d*)',
  'Bash(git reset *--hard*)',
  'Bash(git clean *-*f*)',
  'Bash(terraform *destroy*)',
  'Bash(tofu *destroy*)',
  'Bash(pulumi *destroy*)',
  'Bash(cdk *destroy*)',
  'Bash(kubectl *delete*)',
  'Bash(helm *uninstall*)',
  'Bash(helm *delete*)',
  'Bash(docker *prune*)',
  'Bash(docker volume rm*)',
  'Bash(dropdb*)',
  'Bash(*DROP TABLE*)',
  'Bash(*drop table*)',
  'Bash(*DROP DATABASE*)',
  'Bash(*drop database*)',
  'Bash(*DROP SCHEMA*)',
  'Bash(*drop schema*)',
  'Bash(*TRUNCATE TABLE*)',
  'Bash(*truncate table*)',
  'Bash(*FLUSHALL*)',
  'Bash(*flushall*)',
  'Bash(*FLUSHDB*)',
  'Bash(*flushdb*)',
  'Bash(gh auth token*)',
  ...MANAGER_ASK.map(command => `Bash(${command})`),
  'Bash(* .env)',
  'Bash(*/.env)',
  'Bash(*.git-credentials*)',
  'Bash(*/.ssh/id_*)',
  'Bash(*aws/credentials*)',
  'Bash(security find-*-password*)',
  'Bash(printenv)',
  'Bash(printenv *TOKEN*)',
  'Bash(printenv *SECRET*)',
  'Bash(printenv *PASSWORD*)',
  'Bash(printenv *KEY*)',
  'Read(**/.env)',
  'Read(**/.git-credentials)',
  // Wildcards also ask for public id_*.pub keys; acceptable for this session-only rule.
  'Read(~/.ssh/id_*)',
  'Read(~/.ssh/*.pem)',
  'Read(~/.ssh/*.key)',
  'Read(~/.aws/credentials)',
  'Bash(sendmail*)',
  'Bash(mail *)',
  'Bash(gh issue comment*)',
  'Bash(gh pr comment*)',
  'Bash(gh pr create*)',
  'Bash(git push)',
  'Bash(git push origin)',
  'Bash(git push * main)',
  'Bash(git push * master)',
  'Bash(git push * dev)',
  'Bash(git push * develop)',
  'Bash(git push *:main*)',
  'Bash(git push *:master*)',
  'Bash(git push --all*)',
  'Bash(git push --mirror*)',
  ...(process.platform === 'win32' ? [
    'PowerShell(Remove-Item *-Recurse*)', 'PowerShell(git push *--force*)', 'PowerShell(git push * -f*)',
    'PowerShell(git reset *--hard*)', 'PowerShell(git clean *-*f*)',
    ...MANAGER_ASK.map(command => `PowerShell(${command})`),
  ] : []),
])

export const GROK_INCLUDED_MODELS = Object.freeze(['grok-4.7', 'grok-4.6', 'grok-4.5', 'composer-2.5'])

export const AGENTS = Object.freeze({
  'acp-claude': Object.freeze({
    // Explicit ask rules apply even in bypassPermissions, so never write them to a CLI home.
    // The native driver passes this session's settings via `--settings`; lists merge with the
    // person's settings, and Bash rules check subcommands too, including in auto mode.
    hardAsk: () => ({ claudeCode: { options: { settings: { permissions: { ask: [...CLAUDE_HARD_ASK] } } } } }),
    key: 'claude',
    name: 'Claude Code (ACP)',
    // The models and efforts come from the agent itself (catalog.js). Until it has answered once,
    // these stand in: names the CLI accepts and the efforts every one of them takes.
    defaultName: 'Claude Code',
    fallback: Object.freeze(['default', 'opus', 'sonnet', 'haiku'].map(id => Object.freeze({ id, name: id === 'default' ? 'Claude Code' : id.charAt(0).toUpperCase() + id.slice(1), reasoning: efforts('low', 'medium', 'high') }))),
    cli: 'claude',
    cliPackage: '@anthropic-ai/claude-code',
    driver: 'claude-native',
    // Where the person gets the CLI when it is not on this computer.
    installUrl: 'https://code.claude.com/docs/en/setup',
    // `claude auth status --json` answers { loggedIn } (and who: never read past loggedIn).
    signIn: Object.freeze({ args: ['auth', 'status', '--json'], read: ({ stdout }) => { try { const { loggedIn } = JSON.parse(stdout); return typeof loggedIn === 'boolean' ? loggedIn : undefined } catch { return undefined } } }),
    env: cli => ({ CLAUDE_CODE_EXECUTABLE: cli }),
    // DSH's level, as the agent's own permission mode, most wanted first.
    modeFor: level => (level.full ? ['bypassPermissions', 'default'] : level.auto ? ['auto', 'default'] : ['default']),
    // With dshTools on: `_meta.disableBuiltInTools: true` drops the built-in tools (`--tools ""`),
    // so a structured call that is not an MCP name is drift.
    disableBuiltInTools: true,
    // Claude Code reads images DSH's tools return over the bridge (read_image), so DSH must
    // see its models as taking image input.
    imageInput: true,
    drift: true,
    refresh: 'list',
  }),
  'acp-codex': Object.freeze({
    // RFC 0031: asked only through acpAgents.ownMode.
    ownMode: 'agent',
    key: 'codex',
    name: 'Codex (ACP)',
    defaultName: 'Codex',
    fallback: Object.freeze([Object.freeze({ id: 'default', name: 'Codex', reasoning: efforts('low', 'medium', 'high') })]),
    cli: 'codex',
    cliPackage: '@openai/codex',
    driver: 'codex-native',
    installUrl: 'https://developers.openai.com/codex/cli',
    // `codex login status` exits 0 when signed in, 1 when not.
    signIn: Object.freeze({ args: ['login', 'status'], read: ({ code }) => (code === 0 ? true : code === 1 ? false : undefined) }),
    env: cli => ({ CODEX_PATH: cli }),
    // index.js supplies the chat profile modes after writing the isolated home's profiles.
    // DSH's Auto is Codex's auto review. Most wanted first, the strict mode last (see above).
    modeFor: level => (level.full ? ['agent-full-access', 'workspace-write'] : level.auto ? ['agent', 'workspace-write'] : level.sandbox === 'read-only' ? ['read-only'] : ['workspace-write']),
    // Codex keeps its own tools unless the Bot team's switch keeps them off for a Session; then
    // a config checked on every spawn removes all but the bridge's transport, and the spawn is
    // refused otherwise (codex-native.js). A model on `nativeKeptModels` always keeps them.
    refresh: 'fork',
    nativeSwitch: 'config',
    // Models whose tools Codex does not show to `debug prompt-input` (not code mode; measured
    // on codex-cli 0.171.0). The Bot team's switch does not apply to them: they launch as
    // today, with Codex's own tools (RFC 0003, Codex amendment).
    nativeKeptModels: Object.freeze(['gpt-5.5']),
  }),
  // Agents whose CLI is itself an ACP server (#959): `launch` is how it starts (kind `native`,
  // the CLI with these arguments), and there is no adapter package, so nothing is installed for
  // them. With no `cliPackage`, Automagik never installs these CLIs either: one that is not on
  // this computer is shown with its install page. The one exception is a row that names a
  // manual `cliInstall` (Antigravity, #2048): its CLI installs only when the person clicks
  // Install, from its vendor's release manifest (checked against the manifest's sha512; the
  // manifest has no signature, agy-source.js), and then updates itself. Their sign-in is the
  // CLI's own, made in a terminal (`signInHint`, the command a signed-out turn names; for a copy
  // Automagik installed, its absolute path, signInHintOf); whether it holds is what the
  // agent's own ACP session says (catalog.js `signedIn`), since none of the three has a status
  // command that names one sign-in. They are off until the person turns one on, which is their
  // word that Automagik may use the sign-in that CLI has on this computer (index.js).
  //
  // The exception is a native agent with `isolatedHome` (Antigravity): it runs in this
  // installation's own home, as Claude Code and Codex do (cli-homes.js), so the sign-in the
  // person's terminal has never reaches it. It signs in only in the app: Settings asks it over
  // ACP (`authenticate` with its `acpSignIn` method). Its terminal command in that same home
  // (isolatedSignInHintOf) goes only to the log, never to the page or a chat. A Bot never signs
  // it in.
  //
  // Each is put in its own `default` mode, the one that asks, whatever DSH's level: what it asks
  // is answered by DSH's approval under the Session's level. Its own permission settings still
  // decide what it asks about. No bridge: DSH's tools reach none of them, even with `dshTools`
  // on, until that agent's tool naming is proven as Claude Code's was (adapter.js bridgeOn). A
  // row proven so says `bridge: true` (Hermes, below); every other native row keeps none.
  'acp-hermes': Object.freeze({
    key: 'hermes',
    name: 'Hermes (ACP)',
    defaultName: 'Hermes',
    // Hermes names its models `provider:model`, from the providers the person set up: only its
    // own setting can stand in.
    fallback: Object.freeze([Object.freeze({ id: 'default', name: 'Hermes' })]),
    cli: 'hermes',
    installUrl: 'https://hermes-agent.nousresearch.com/docs/getting-started/installation',
    // `hermes acp` (its help: "Run Hermes Agent as an ACP (Agent Client Protocol) server").
    launch: Object.freeze({ kind: 'native', args: Object.freeze(['acp']) }),
    // Its ACP `authMethods` names this terminal step (`hermes-setup`, args `--setup`).
    signInHint: 'hermes acp --setup',
    modeFor: () => ['default'],
    // DSH's tool bridge, proven against Hermes's source (hermes-agent a6d60eda2aa): `hermes acp`
    // hands `session/new`'s `mcpServers` to its gateway as the session's editor servers
    // (acp_adapter/gateway_server.py new_session), which mounts each one under
    // `editor_<name>_<8 hex>` (gateway/session_local_mcp.py _server_names), so the model calls
    // `mcp__editor_dsh_<8 hex>__<tool>` (tools/mcp/schema.py mcp_prefixed_tool_name). Its
    // `tool_call` carries only a title, `<that name>` or `<that name>: <preview>`, and it never
    // asks permission for an MCP call: DSH's approval on the bridge is the call's only gate.
    // Nothing ties that tool_call to its bridge request, so it keeps its own card beside the
    // bridge's row, and its bridge calls take the bridge's own path (adapter.js mintBridge).
    bridge: true,
  }),
  'acp-antigravity': Object.freeze({
    key: 'antigravity',
    name: 'Antigravity (ACP)',
    defaultName: 'Antigravity',
    fallback: Object.freeze([Object.freeze({ id: 'default', name: 'Antigravity', reasoning: efforts('low', 'medium', 'high') })]),
    cli: 'agy',
    // Only the fallback when the app's own install fails: Install is the app's (`cliInstall`).
    installUrl: 'https://antigravity.google/docs/getting-started',
    // Installed on the person's click only, from Google's release manifest (agy-source.js),
    // into acp/clis/agy; never on a timer, a plugin change or a switch. No update: it updates
    // itself.
    cliInstall: Object.freeze({ kind: 'manifest', id: 'agy', manual: true }),
    // `agy acp` (its help: "Start the Agent Client Protocol (ACP) stdio server").
    launch: Object.freeze({ kind: 'native', args: Object.freeze(['acp']) }),
    // First-class agy properties (Phase 1): 13.5 KiB progressive MCP disclosure,
    // `agy models` merge, `--add-dir` extra directories, `agy -p /usage --output-format json` quota probe.
    mcpSchemaBudget: DEFAULT_SCHEMA_BUDGET,
    modelsArgs: Object.freeze(['models']),
    extraDirsFlag: '--add-dir',
    quota: Object.freeze({ minVersion: '1.5.20', probe: probeAntigravityQuota }),
    // The Bot team's native-tools switch (#1564), by launch args as omp's: OFF adds our own main
    // agent with no tools (`--agent`, "Agent for the ACP session") and our own settings folder
    // denying every tool action (`--cli_dir_name`, "Subdirectory under app_data_dir for CLI
    // settings and logs": listed by `agy acp --help` 1.5.15 and 1.5.16, the same text, not on
    // agy's documentation pages).
    // Both files are written at each OFF start (agy-off.js). agy updates itself, so a later agy
    // may drop or ignore either: acp-dsh's own guard (`refuseTools`) stays the last line.
    nativeSwitch: 'args',
    offArgs: Object.freeze(['--agent', AGY_OFF_NAME, '--cli_dir_name', AGY_OFF_NAME]),
    // `agy acp --login`: "Log in with Google interactively, then exit (ACP terminal auth)".
    signInHint: 'agy acp --login',
    // Its own home in this installation (#2048), and its sign-in in the app: ACP `authenticate`
    // with Google's personal sign-in, which opens the browser on this computer.
    isolatedHome: true,
    acpSignIn: 'oauth-personal',
    osAccount: 'win32',
    // Google's own OAuth entry points: a sign-in link agy prints while it signs in is shown as a
    // link only when it is one of these (isSignInUrl).
    signInUrls: Object.freeze([
      'accounts.google.com/o/oauth2/v2/auth',
      'accounts.google.com/o/oauth2/auth',
    ]),
    modeFor: () => ['default'],
  }),
  'acp-omp': Object.freeze({
    key: 'omp',
    name: 'omp (ACP)',
    defaultName: 'omp',
    fallback: Object.freeze([Object.freeze({ id: 'default', name: 'omp' })]),
    cli: 'omp',
    installUrl: 'https://github.com/can1357/oh-my-pi',
    // `omp acp` (its help: "Run omp as an ACP (Agent Client Protocol) server over stdio").
    launch: Object.freeze({ kind: 'native', args: Object.freeze(['acp']) }),
    nativeSwitch: 'args',
    offArgs: Object.freeze(['--no-tools', '--no-extensions', '--no-lsp']),
    // `omp login`: "Log in to a model provider (terminal counterpart of /login)".
    signInHint: 'omp login',
    modeFor: () => ['default'],
  }),
  'acp-grok': Object.freeze({
    key: 'grok',
    name: 'Grok Build (ACP)',
    defaultName: 'Grok Build',
    fallback: Object.freeze([]),
    includedModels: GROK_INCLUDED_MODELS,
    cli: 'grok',
    installUrl: 'https://docs.grok.com/build/overview',
    cliInstall: Object.freeze({ kind: 'manifest', id: 'grok', manual: true, update: true, managedOnly: true }),
    // Image tools run on the sign-in (#2465). No `--allow`: Grok must ask, so DSH's approval answers each call.
    // Never add a tool-wide Edit or Write deny here: on 1.0.104 it also blocks image_gen (LIVE-TEST 2026-12-07).
    launch: Object.freeze({ kind: 'native', args: Object.freeze([
      '--no-auto-update', '--no-subagents', '--permission-mode', 'default',
      '--deny', 'image_to_video', '--deny', 'reference_to_video',
      'agent', '--no-leader', 'stdio',
    ]) }),
    nativeSwitch: 'args',
    offLaunchArgs: Object.freeze(['--no-auto-update', '--no-subagents', '--permission-mode', 'default',
      '--disable-web-search', '--deny', '*', 'agent', '--no-leader', 'stdio']),
    signInHint: 'grok login --device-auth',
    isolatedHome: true,
    cliSignIn: Object.freeze({ args: Object.freeze(['--no-auto-update', 'login', '--device-auth']) }),
    sessionAuth: 'cached_token',
    modeFor: () => ['default'],
  }),
})

export const appSignInOf = spec => typeof spec?.acpSignIn === 'string' || spec?.cliSignIn !== undefined

/** Whether `spec`'s CLI is itself the ACP server: no adapter package, nothing to install. */
export const isNative = spec => spec?.launch?.kind === 'native'

/** Whether `spec` uses an integrated native CLI protocol driver (stream-json / app-server). */
export const hasNativeDriver = spec => spec?.driver === 'claude-native' || spec?.driver === 'codex-native'

/**
 * The id of the CLI Automagik installs for `spec`, or undefined when it installs none: the npm
 * package (`cliPackage`) or a manual install's own id (`cliInstall.id`, `agy`). Both share the
 * `acp/clis` folder names and the CLI store's failure keys, so an id is never also a package.
 */
export const cliIdOf = spec => spec?.cliPackage ?? spec?.cliInstall?.id

const TRAVERSAL = /(^|[\\/])\.\.([\\/]|$)/
// Inside POSIX single quotes everything is literal but the quote itself; a backtick would also
// end the chat's code span (adapter.js). PowerShell also takes the typographic double quotes.
// Line separators and bidi controls are refused too: they make the shown command read
// differently from what it pastes. welcome-dsh's isSignInHint uses the same class.
const POSIX_UNSAFE = /['`\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u
const WIN32_UNSAFE = /["`$\u201C\u201D\u201E\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u

/**
 * The terminal command that signs in to `spec`'s CLI, as shown (never run): for a copy
 * Automagik installed itself (a manual `cliInstall`), which is not on PATH, its absolute path,
 * quoted for the shell the person pastes it into, with the static hint's arguments. Otherwise,
 * or when the path holds what that quoting cannot carry, the static `signInHint`.
 * @param {object} spec an entry of AGENTS
 * @param {{ path?: string, managed?: boolean } | undefined} detail the CLI as discovery found it
 */
export function signInHintOf(spec, detail, platform = process.platform) {
  const hint = spec?.signInHint
  if (typeof hint !== 'string' || spec.cliInstall?.manual !== true) return hint
  const path = detail?.managed === true ? detail.path : undefined
  if (typeof path !== 'string' || path.length > 4000 || TRAVERSAL.test(path)) return hint
  if (!hint.startsWith(`${spec.cli} `)) return hint
  const args = hint.slice(spec.cli.length + 1)
  if (platform === 'win32') {
    return /^[A-Za-z]:\\/.test(path) && !WIN32_UNSAFE.test(path) ? `& "${path}" ${args}` : hint
  }
  return path.startsWith('/') && !POSIX_UNSAFE.test(path) ? `'${path}' ${args}` : hint
}

/**
 * Whether `value` is a sign-in link `spec` may hand the page while it signs in: only one of its
 * own OAuth entry points (`signInUrls`), over https, with no account, port or fragment, asking
 * for a code for a named client, with a loopback return address on port 1024 or above
 * (isLoopbackReturn) and one printable state of 8-512 characters, which a pasted-back address
 * must carry (#2048, sign-in-callback.js). Never an arbitrary URL printed or handed over by a
 * process.
 * @param {object} spec an entry of AGENTS
 * @param {unknown} value
 */
export function isSignInUrl(spec, value) {
  const allowed = spec?.signInUrls
  if (!Array.isArray(allowed) || typeof value !== 'string' || value.length > 8192) return false
  if (/[\p{Cc}\s]/u.test(value)) return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false
    if (!allowed.includes(`${url.hostname}${url.pathname}`)) return false
    return url.searchParams.get('response_type') === 'code'
      && /^[\w.-]{1,256}$/.test(url.searchParams.get('client_id') ?? '')
      && isLoopbackReturn(url.searchParams.get('redirect_uri')) && stateOf(url)
  } catch { return false }
}

// Where Google sends the person back: agy's own listener on this computer, `http:` on a
// loopback host with an explicit port, no account or fragment. The path is not pinned: the
// loopback is the point, and an agy release may move its path.
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
function isLoopbackReturn(value) {
  if (typeof value !== 'string') return false
  try {
    const back = new URL(value)
    return back.protocol === 'http:' && LOOPBACK.has(back.hostname) && /^\d+$/.test(back.port)
      && Number(back.port) >= 1024 && !back.username && !back.password && !back.hash
  } catch { return false }
}

// The state agy waits for back: exactly one, printable, 8-512 characters (#2048, paste-back).
const stateOf = url => {
  const states = url.searchParams.getAll('state')
  return states.length === 1 && /^[^\p{Cc}\s]{8,512}$/u.test(states[0])
}

/**
 * A D-Bus session bus address that can never connect: `/dev/null` is a character device on
 * every Linux and macOS, so no path under it can exist or be made, root included. agy finds the
 * session bus by the user id when the address is unset, so it gets this one instead (#2048).
 */
export const NO_BUS_ADDRESS = 'unix:path=/dev/null/automagik-no-bus'

/** The name agy runs its browser opener by, found on PATH, where Automagik stands in for it. */
export const SIGN_IN_OPENERS = Object.freeze({ linux: 'xdg-open', darwin: 'open' })

/** What the stand-in opener writes in place of an address it does not know (never the address). */
export const UNKNOWN_HANDOVER = 'automagik:unknown-address'

/**
 * The stand-in for agy's browser opener during an in-app sign-in (#2048): it opens nothing and
 * only appends the one https link it is given to `<drop>/links`, for the app to read, check and
 * open itself, or agy's own local sign-in page (agy 1.5.31, agy-onboarding.js), which the app
 * checks again (isAgyOnboardingUrl) and never shows. Anything else is not kept: UNKNOWN_HANDOVER
 * is written in its place, so the app can say so at once. Shell built-ins only, so it execs nothing.
 * Undefined when `drop` is not an absolute path the single quotes can carry.
 * @param {string} drop the attempt's own folder
 */
export function signInOpenerScript(drop) {
  if (typeof drop !== 'string' || !drop.startsWith('/') || drop.length > 4000 || TRAVERSAL.test(drop)
    || POSIX_UNSAFE.test(drop)) return undefined
  return `#!/bin/sh
# Automagik: hands agy's sign-in link to the app. It opens nothing and reads nothing else.
[ "$#" -eq 1 ] || exit 0
case "$1" in
  https://*) ;;
  'http://127.0.0.1:'*'/onboarding?login=true&acpOnboarding=1'*) ;;
  *) set -- '${UNKNOWN_HANDOVER}' ;;
esac
umask 077
printf '%s\\n' "$1" >> '${drop}/links'
exit 0
`
}

/**
 * The terminal command that signs in to an agent with its own home (`isolatedHome`), for the log
 * only (never run, never shown on the page or in a chat): its CLI by its absolute path, in that
 * home and nothing of the person's. On POSIX `env -i` drops every other variable
 * (XDG_RUNTIME_DIR, API keys) and the D-Bus address is one that can never connect
 * (NO_BUS_ADDRESS); on Windows the variables last for that PowerShell window
 * only, so it is run in a new one. Undefined when the home or the path is not absolute or holds
 * what the quoting cannot carry.
 * @param {object} spec an entry of AGENTS
 * @param {{ path?: string } | undefined} detail the CLI as discovery found it
 * @param {string} home the agent's home (CliHomes.home)
 */
export function isolatedSignInHintOf(spec, detail, home, platform = process.platform) {
  const hint = spec?.signInHint
  if (typeof hint !== 'string' || !hint.startsWith(`${spec.cli} `)) return undefined
  const args = hint.slice(spec.cli.length + 1)
  const path = detail?.path
  const fits = value => typeof value === 'string' && value.length <= 4000 && !TRAVERSAL.test(value)
  if (!fits(path) || !fits(home)) return undefined
  if (platform === 'win32') {
    const absolute = value => /^[A-Za-z]:\\/.test(value) && !WIN32_UNSAFE.test(value)
    if (!absolute(home) || !absolute(path) || !path.endsWith(`\\${spec.cli}.exe`)) return undefined
    return `$env:USERPROFILE="${home}"; $env:HOME="${home}"; $env:HOMEPATH="${home}"; `
      + `$env:APPDATA="${home}\\roaming"; $env:LOCALAPPDATA="${home}\\local"; & "${path}" ${args}`
  }
  const absolute = value => value.startsWith('/') && !POSIX_UNSAFE.test(value)
  if (!absolute(home) || !absolute(path) || !path.endsWith(`/${spec.cli}`)) return undefined
  return `env -i DBUS_SESSION_BUS_ADDRESS='${NO_BUS_ADDRESS}' PATH="$PATH" TERM="$TERM" LANG="$LANG" HOME='${home}' XDG_CONFIG_HOME='${home}/config' `
    + `XDG_DATA_HOME='${home}/data' XDG_CACHE_HOME='${home}/cache' XDG_STATE_HOME='${home}/state' '${path}' ${args}`
}

/**
 * How an agent is started, of either kind: { command, args, env, ready, driver?, key }.
 * Native-ACP agents (`isNative`) and integrated native CLI drivers (`hasNativeDriver`) are ready
 * as soon as their CLI is found; `key` names what would run, for the model catalog. Both run the
 * CLI itself, its own folder leading PATH so a CLI that is a script finds the runtime it was
 * installed with. A Windows batch file is handled where it is spawned (acp.js, batchSafe).
 * @param {object} spec an entry of AGENTS
 * @param {string} cli
 * @param {{ cliEnv?: object, env?: NodeJS.ProcessEnv, stamp?: (cli: string) => string }} [options]
 */
export function launchOf(spec, cli, { cliEnv = {}, env = process.env, stamp = value => value } = {}) {
  if (isNative(spec)) {
    // An agent with its own home: the home is in the key, so a catalog kept from another home
    // (or from before a Reset) never answers that it is signed in (catalog.js signedIn).
    return {
      command: cli,
      args: [...spec.launch.args],
      env: {
        ...(spec.env && typeof spec.env === 'object' ? spec.env : {}),
        ...cliEnv,
        PATH: [dirname(cli), env.PATH].filter(Boolean).join(delimiter),
      },
      ready: true,
      key: `native ${stamp(cli)}${cliEnv.HOME ? ` ${cliEnv.HOME}` : ''}`,
    }
  }
  if (hasNativeDriver(spec)) {
    return {
      command: cli,
      args: spec.driver === 'codex-native' ? ['app-server', '--listen', 'stdio://'] : [],
      driver: spec.driver,
      env: {
        ...cliEnv,
        ...(typeof spec.env === 'function' ? spec.env(cli) : {}),
        PATH: [dirname(cli), env.PATH].filter(Boolean).join(delimiter),
      },
      ready: true,
      key: `${spec.driver} ${stamp(cli)}${cliEnv.HOME ? ` ${cliEnv.HOME}` : ''}`,
    }
  }
  return { ready: false }
}

// Where the CLIs' own installers put them, for a DSH started from the desktop with a short PATH.
export function searchPath(env = process.env, home = homedir(), platform = process.platform) {
  const windows = platform === 'win32'
  const path = windows ? win32 : posix
  const inherited = env.PATH ?? (windows ? env.Path : undefined) ?? ''
  const dirs = String(inherited).split(path.delimiter).filter(Boolean)
  const extra = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ]
  if (!windows) return [...new Set([...dirs, ...extra])]

  const { APPDATA, LOCALAPPDATA } = env
  if (typeof APPDATA === 'string' && APPDATA.trim() !== '') extra.push(win32.join(APPDATA, 'npm'))
  if (typeof LOCALAPPDATA === 'string' && LOCALAPPDATA.trim() !== '') extra.push(win32.join(LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'))

  const seen = new Set()
  return [...dirs, ...extra].filter(dir => {
    const normalized = win32.normalize(dir)
    const { root } = win32.parse(normalized)
    const key = (normalized.length > root.length ? normalized.replace(/\\+$/, '') : normalized).toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Whether `path` is a file this user can run. */
export const isExecutable = (path) => {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** The first executable named `name` on the search path (or Windows Desktop bundle), or undefined. */
export function findCommand(name, { env = process.env, home = homedir(), platform = process.platform } = {}) {
  if (typeof name === 'string' && (name.includes('/') || name.includes('\\'))) {
    const path = name.startsWith('~') ? join(home, name.slice(1)) : name
    return isExecutable(path) ? path : undefined
  }
  const pathJoin = platform === 'win32' ? win32.join : join
  const names = platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name] : [name]
  const dirs = [...new Set([...searchPath(env, home, platform), ...searchDirs(env, home, platform)])]
  for (const dir of dirs) {
    for (const file of names) {
      const path = pathJoin(dir, file)
      if (isExecutable(path)) return path
    }
  }
  if (platform === 'win32') return findExecutable(name, { platform, env })
  return undefined
}

export const SIGN_IN_TIMEOUT_MS = 8000

/**
 * Whether the person is signed in to `spec`'s CLI, as the CLI itself says: true, false, or
 * undefined when it cannot tell (an old CLI, a timeout). Runs no agent turn.
 */
export function signedInOf(spec, cli, { env = process.env, run = execFile, onUnknown, platform = process.platform } = {}) {
  if (spec.signIn === undefined || cli === undefined) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const done = (answer, why) => {
      if (answer === undefined) try { onUnknown?.(why) } catch {}
      resolve(answer)
    }
    let child
    try {
      const probeEnvVars = withProbeEnv({
        ...env,
        PATH: [dirname(cli), env.PATH].filter(Boolean).join(delimiter),
        NO_COLOR: '1',
        DISABLE_UPDATES: '1',
      })
      const baseOptions = {
        env: probeEnvVars,
        cwd: env.AUTOMAGIK_BOT_CLI_HOME,
        timeout: SIGN_IN_TIMEOUT_MS,
        maxBuffer: 1 << 20,
        windowsHide: true,
      }
      const launch = platform === 'win32'
        ? launchCommand(cli, spec.signIn.args, { platform })
        : undefined
      const invocation = launch === undefined
        ? [cli, spec.signIn.args, baseOptions]
        : launch.options?.windowsVerbatimArguments
          ? batchSafe(cli, spec.signIn.args, baseOptions, platform)
          : [launch.file, launch.args, baseOptions]
      child = run(...invocation, (error, stdout) => {
        const code = error ? (typeof error.code === 'number' ? error.code : undefined) : 0
        const ended = error ? error.killed === true && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' : child?.killed === true
        const why = ended ? 'timeout' : 'unreadable'
        if (error && code === undefined) return done(undefined, why)
        let answer
        try { answer = spec.signIn.read({ code, stdout: String(stdout ?? '') }) } catch {}
        done(answer, why)
      })
    } catch {
      done(undefined, 'unreadable')
    }
  })
}

const QODER_CN_COMMANDS = Object.freeze(['qoderclicn', 'qodercn', 'qoder-cn'])

function nativeSpec({ id, name, cli, commands, args = ['acp'], signIn, env, mcpSchemaBudget, modelsArgs, extraDirsFlag, quota, modes, installUrl }) {
  return Object.freeze({
    id: `acp-${id}`,
    key: id,
    name: `${name} (ACP)`,
    defaultName: name,
    fallback: Object.freeze([Object.freeze({ id: 'default', name })]),
    cli,
    ...(commands ? { commands: Object.freeze(commands) } : {}),
    launch: Object.freeze({ kind: 'native', args: Object.freeze(args) }),
    ...(signIn ? { signInHint: signIn } : {}),
    ...(env ? { env: Object.freeze(env) } : {}),
    ...(mcpSchemaBudget !== undefined ? { mcpSchemaBudget } : {}),
    ...(modelsArgs ? { modelsArgs: Object.freeze(modelsArgs) } : {}),
    ...(extraDirsFlag ? { extraDirsFlag } : {}),
    ...(quota ? { quota } : {}),
    ...(modes ? { modes } : {}),
    ...(installUrl ? { installUrl } : {}),
    modeFor: () => ['default'],
  })
}

/**
 * Declarative registry of native ACP CLIs supported alongside custom ACP agent definitions.
 */
export const NATIVE_ACP_CLIS = Object.freeze({
  'acp-devin-cli': nativeSpec({ id: 'devin-cli', name: 'Devin CLI', cli: 'devin', args: ['acp'], signIn: 'devin auth login' }),
  'acp-cursor-cli': nativeSpec({ id: 'cursor-cli', name: 'Cursor CLI', cli: 'cursor-agent', args: ['acp'], signIn: 'cursor-agent login' }),
  'acp-copilot-cli': nativeSpec({ id: 'copilot-cli', name: 'GitHub Copilot', cli: 'copilot', args: ['--acp'], signIn: 'copilot' }),
  'acp-gemini-cli': nativeSpec({ id: 'gemini-cli', name: 'Gemini CLI', cli: 'gemini', args: ['--acp'], signIn: 'gemini' }),
  'acp-antigravity': AGENTS['acp-antigravity'],
  'acp-hermes': AGENTS['acp-hermes'],
  'acp-omp': AGENTS['acp-omp'],
  'acp-opencode': nativeSpec({ id: 'opencode', name: 'OpenCode', cli: 'opencode', args: ['acp'], signIn: 'opencode auth login' }),
  'acp-cline': nativeSpec({ id: 'cline', name: 'Cline', cli: 'cline', args: ['--acp'], signIn: 'cline auth', env: { CLINE_SESSION_BACKEND_MODE: 'local' } }),
  'acp-kilo': nativeSpec({ id: 'kilo', name: 'Kilo CLI', cli: 'kilo', commands: ['kilo', 'kilocode'], args: ['acp'], signIn: 'kilo auth' }),
  'acp-goose': nativeSpec({ id: 'goose', name: 'Goose', cli: 'goose', args: ['acp'], signIn: 'goose configure' }),
  'acp-grok-cli': nativeSpec({ id: 'grok-cli', name: 'Grok CLI', cli: 'grok', args: ['agent', 'stdio'], signIn: 'grok' }),
  'acp-kimi-cli': nativeSpec({ id: 'kimi-cli', name: 'Kimi CLI', cli: 'kimi', args: ['acp'], signIn: 'kimi login' }),
  'acp-qwen-code': nativeSpec({ id: 'qwen-code', name: 'Qwen Code', cli: 'qwen', args: ['--acp'], signIn: 'qwen' }),
  'acp-codebuddy': nativeSpec({ id: 'codebuddy', name: 'CodeBuddy Code', cli: 'codebuddy', commands: ['codebuddy', 'codebuddy-code'], args: ['--acp'], signIn: 'codebuddy' }),
  'acp-qoder': nativeSpec({ id: 'qoder', name: 'Qoder CLI', cli: 'qodercli', commands: ['qodercli', 'qoder', ...QODER_CN_COMMANDS], args: ['--acp'], signIn: 'qodercli' }),
  'acp-minimax-code': nativeSpec({ id: 'minimax-code', name: 'MiniMax Code', cli: 'mcode', args: ['acp'], signIn: 'mcode' }),
  'acp-glm-cli': nativeSpec({ id: 'glm-cli', name: 'GLM Agent', cli: 'glm-acp-agent', args: [], signIn: 'glm-acp-agent --setup' }),
  'acp-kiro-cli': nativeSpec({ id: 'kiro-cli', name: 'Kiro CLI', cli: 'kiro-cli', args: ['acp'], signIn: 'kiro-cli login' }),
  'acp-factory-droid': nativeSpec({ id: 'factory-droid', name: 'Factory Droid', cli: 'droid', args: ['exec', '--output-format', 'acp-daemon'], signIn: 'droid' }),
  'acp-auggie': nativeSpec({ id: 'auggie', name: 'Auggie CLI', cli: 'auggie', args: ['--acp'], signIn: 'auggie login' }),
  'acp-mistral-vibe': nativeSpec({ id: 'mistral-vibe', name: 'Mistral Vibe', cli: 'vibe-acp', args: [], signIn: 'vibe' }),
  'acp-junie': nativeSpec({ id: 'junie', name: 'Junie', cli: 'junie', args: ['--acp=true'], signIn: 'junie' }),
  'acp-iflow': nativeSpec({ id: 'iflow', name: 'iFlow CLI', cli: 'iflow', args: ['--experimental-acp'], signIn: 'iflow' }),
})

export const CUSTOM_ACP_PREFIX = 'acp-custom-'
export const customAcpRoute = id => `${CUSTOM_ACP_PREFIX}${id}`
const CUSTOM_ACP_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i

export function validateCustomAcp({ id, name, command, args }) {
  const cleanId = id === undefined ? undefined : String(id).trim()
  if (cleanId !== undefined && !CUSTOM_ACP_ID_RE.test(cleanId)) {
    throw new Error('ID must be 1-64 alphanumeric, dot, underscore, or hyphen characters')
  }
  const clean = {
    ...(cleanId !== undefined ? { id: cleanId } : {}),
    name: String(name ?? '').trim().slice(0, 40),
    command: String(command ?? '').trim(),
    args: (Array.isArray(args) ? args : String(args ?? '').split(' ')).map(arg => String(arg).trim()).filter(Boolean),
  }
  if (clean.name === '') throw new Error('Name is required')
  if (clean.command === '' || /[\s]/.test(clean.command) || !(clean.command.startsWith('/') || clean.command.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(clean.command) || /^[\w.-]+$/.test(clean.command))) {
    throw new Error('Command must be a program name, an absolute path, or a ~/path')
  }
  if (clean.args.some(arg => arg.includes('\0') || /[\r\n]/.test(arg))) throw new Error('Arguments must not contain newlines')
  return clean
}

export function nativeAcpAgentSpec(route, custom = []) {
  if (AGENTS[route] !== undefined) return AGENTS[route]
  if (NATIVE_ACP_CLIS[route] !== undefined) return NATIVE_ACP_CLIS[route]
  if (typeof route === 'string' && route.startsWith(CUSTOM_ACP_PREFIX)) {
    const id = route.slice(CUSTOM_ACP_PREFIX.length)
    if (!CUSTOM_ACP_ID_RE.test(id)) return undefined
    const entry = (Array.isArray(custom) ? custom : []).find(item => typeof item?.id === 'string' && item.id.trim() === id)
    if (entry !== undefined) {
      try {
        const clean = validateCustomAcp({ ...entry, id })
        return nativeSpec({
          id: `custom-${clean.id}`,
          name: clean.name,
          cli: clean.command,
          args: clean.args,
        })
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

export function findNativeAcpCommand(spec, find = findCommand) {
  for (const command of spec?.commands ?? [spec?.cli].filter(Boolean)) {
    const path = find(command)
    if (path !== undefined) return path
  }
  return undefined
}

export { findExecutable, launchCommand, refreshSearchDirs, windowsBundledClis, withProbeEnv }
