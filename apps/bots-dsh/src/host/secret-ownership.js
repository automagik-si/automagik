import { clientSecretOf, envSecretOf, keySecretOf, refreshSecretOf, tokenSecretOf } from './connectors/catalog.js'
import { GITHUB_SECRET } from './connectors/index.js'
import { mailSecretName } from './connectors/mail/presets.js'

function pendingLegacyConnectorAlias(id, custom, { name, owner }) {
  if (owner !== undefined || custom == null) return false
  return [['headers', 'HEAD_'], ['env', '']].some(([kind, prefix]) =>
    Object.entries(custom[kind] ?? {}).some(([field, expression]) =>
      name === envSecretOf(id, prefix + field) && expression === `$DSH_SECRET_${name}`))
}

export function isFeatureSecret(state, secret) {
  const { name, owner } = secret
  if (name === GITHUB_SECRET) return false
  if (owner === 'feature') return true
  for (const [id, saved] of Object.entries(state.connectors ?? {})) {
    if (saved == null) continue
    if ([tokenSecretOf(id), refreshSecretOf(id), clientSecretOf(id), keySecretOf(id)].includes(name)
      || pendingLegacyConnectorAlias(id, saved.custom, secret)) return true
  }
  for (const account of Object.values(state.connectors?.mail?.accounts ?? {})) {
    if (typeof account?.address === 'string' && ['PASSWORD', 'TOKEN', 'REFRESH'].some(suffix => mailSecretName(account.address, suffix) === name)) return true
  }
  for (const connection of Object.values(state.im?.connections ?? {})) {
    if (Object.values(connection?.secrets ?? {}).includes(name)) return true
  }
  // Keep legacy connection secrets out of the general-purpose secret picker.
  const remote = state.prefs?.hermesRemote
  return remote != null
    && [remote.credentialRef, 'HERMES_REMOTE_CREDENTIAL', 'HERMES_REMOTE_ATTACH_CREDENTIAL'].includes(name)
}
