// Test-only. The provider packages import Vault by its package name. In this repository they are source folders
// beside apps/vault-dsh with no node_modules, so `@automagik/vault-dsh` or `@automagik/vault-dsh/…` imported from
// apps/vault-bitwarden-dsh/ or apps/vault-bitwarden-secrets-dsh/ resolves as Vault's own self-reference, to the same
// file URLs Vault's relative imports load. Packed copies under a profile's node_modules are never rewritten.
import { registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const apps = resolve(import.meta.dirname, '../../..')
const providers = ['vault-bitwarden-dsh', 'vault-bitwarden-secrets-dsh'].map(name => pathToFileURL(resolve(apps, name)).href + '/')
const vault = pathToFileURL(resolve(apps, 'vault-dsh', 'index.js')).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL
    if ((specifier === '@automagik/vault-dsh' || specifier.startsWith('@automagik/vault-dsh/')) && parent !== undefined
      && !parent.includes('/node_modules/') && providers.some(root => parent.startsWith(root))) {
      return nextResolve(specifier, { ...context, parentURL: vault })
    }
    return nextResolve(specifier, context)
  },
})
