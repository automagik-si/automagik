// Use the sibling Vault package and the same harness search as its source tests.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = new URL('../', import.meta.url).href
const vaultDir = resolve(import.meta.dirname, '../../vault-dsh')
const vaultRoot = pathToFileURL(vaultDir).href + '/'
const vault = new URL('index.js', vaultRoot).href

function checkoutAbove(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    const checkout = join(dir, 'deepseek-harness')
    if (existsSync(checkout)) return checkout
    if (dirname(dir) === dir) return undefined
  }
}

function findHarness() {
  if (process.env.DSH_HARNESS) return process.env.DSH_HARNESS
  const installed = join(vaultDir, 'dev', 'harness')
  if (existsSync(join(installed, 'node_modules'))) return installed
  const apps = dirname(vaultDir)
  const nearby = checkoutAbove(apps)
  if (nearby) return nearby
  const beside = join(apps, 'deepseek-harness')
  try {
    const git = (...args) => execFileSync('git', ['-C', apps, 'rev-parse', ...args], { encoding: 'utf8' }).trim()
    const main = dirname(git('--path-format=absolute', '--git-common-dir'))
    return checkoutAbove(join(main, git('--show-prefix'))) ?? beside
  } catch {
    return beside
  }
}

const harness = findHarness()
const base = resolve(harness, 'packages/bundle/base/package.json')
const anchor = pathToFileURL(existsSync(base) ? base : resolve(harness, 'package.json')).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL
    if (parent && !parent.includes('/node_modules/')) {
      const fromProvider = parent.startsWith(root)
      if (fromProvider && (specifier === '@automagik/vault-dsh' || specifier.startsWith('@automagik/vault-dsh/'))) {
        return nextResolve(specifier, { ...context, parentURL: vault })
      }
      if (specifier.startsWith('@deepseek-ai/') && (fromProvider || parent.startsWith(vaultRoot))) {
        return nextResolve(specifier, { ...context, parentURL: anchor })
      }
    }
    return nextResolve(specifier, context)
  },
})

// Keep tests away from the real Automagik home and its Bot sign-in claim.
const testHome = mkdtempSync(join(tmpdir(), 'onepassword-test-home-'))
process.env.AUTOMAGIK_HOME = testHome
process.on('exit', () => rmSync(testHome, { recursive: true, force: true }))
