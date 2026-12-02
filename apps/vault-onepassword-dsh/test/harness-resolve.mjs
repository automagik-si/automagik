// Resolve this provider's Vault imports to the sibling package in source tests.
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('../', import.meta.url).href
const vault = new URL('../../vault-dsh/index.js', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL
    if ((specifier === '@automagik/vault-dsh' || specifier.startsWith('@automagik/vault-dsh/')) &&
      parent?.startsWith(root) && !parent.includes('/node_modules/')) {
      return nextResolve(specifier, { ...context, parentURL: vault })
    }
    return nextResolve(specifier, context)
  },
})

// Keep tests away from the real Automagik home and its Bot sign-in claim.
const testHome = mkdtempSync(join(tmpdir(), 'onepassword-test-home-'))
process.env.AUTOMAGIK_HOME = testHome
process.on('exit', () => rmSync(testHome, { recursive: true, force: true }))
