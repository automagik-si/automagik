import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveBws, runSensitive } from '@automagik/vault-dsh/run'
import { normalizeServer } from '@automagik/vault-dsh/secrets-manager-token'

function configFor(server) {
  const region = server === 'us' ? 'com' : 'eu'
  const settings = server === 'us' || server === 'eu'
    ? `server_api = "https://api.bitwarden.${region}"\nserver_identity = "https://identity.bitwarden.${region}"`
    : `server_base = ${JSON.stringify(server)}`
  return `[profiles.automagik]\n${settings}\nstate_opt_out = "true"\n`
}

export async function runBws(args, { token, server = 'us', launch, ...limits } = {}, options = {}) {
  const version = args.length === 1 && args[0] === '--version'
  if ((!version && token === undefined) || normalizeServer(server) !== server) return { failure: 'refused' }
  let dir
  let result
  try {
    dir = await mkdtemp(join(options.tmpRoot ?? tmpdir(), 'automagik-bws-'))
    const file = join(dir, 'config.toml')
    await writeFile(file, configFor(server), { mode: 0o600, flag: 'wx' })
    result = await runSensitive(['--config-file', file, '--profile', 'automagik',
      ...(version ? args : ['--output', 'json', '--color', 'no', ...args])], {
      ...limits, sensitive: !version, credentials: version ? {} : { BWS_ACCESS_TOKEN: token },
    }, context => {
      launch ??= (options.resolveHelper ?? resolveBws)(context)
      return launch
    }, options)
  } catch {
    result = { failure: 'unavailable' }
  } finally {
    if (dir !== undefined) {
      try { await rm(dir, { recursive: true, force: true }) }
      catch { result = { failure: 'unavailable' } }
    }
  }
  return version && launch !== undefined ? { ...result, launch } : result
}
