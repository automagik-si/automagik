import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

test('the Password vaults tab opens the four installed packages through the Plugins page', () => {
  let entry, tab
  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load(module) { entry = module } } },
  })
  assert.equal(entry.id, '@automagik/vault-dsh')
  const plugin = entry.factory(name => {
    assert.equal(name, 'react')
    return { createElement: (type, props, ...children) => ({ type, props, children }) }
  })
  plugin.apply({ slots: {
    inject(name, mount) { assert.equal(name, 'plugins.tab'); mount() },
    register(config, component) {
      assert.equal(config.name, 'plugins.tab')
      assert.equal(config.label(), 'Password vaults')
      tab = component
    },
  } })
  const opened = []
  for (const row of tab({ openPackage: name => opened.push(name) }).children) row.children[0].props.onClick()
  assert.deepEqual(opened, ['@automagik/vault-dsh', '@automagik/vault-bitwarden-dsh',
    '@automagik/vault-bitwarden-secrets-dsh', '@automagik/vault-onepassword-dsh'])
})
