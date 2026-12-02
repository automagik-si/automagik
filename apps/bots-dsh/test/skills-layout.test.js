import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

test('Settings Skills uses scoped layout rules', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { SHELL_CSS } from './src/client/styles.js'",
      resolveDir: new URL('..', import.meta.url).pathname,
    },
    format: 'cjs', platform: 'browser', bundle: true, write: false,
    plugins: [{ name: 'stub', setup(build) {
      build.onResolve({ filter: /^(react|react-dom|@deepseek-ai\/dsh-client-ui-primitives)(\/.*)?$/ },
        ({ path }) => ({ path, namespace: 'stub' }))
      build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: 'module.exports = new Proxy({}, { get: (_, key) => key === "__esModule" ? false : function () {} })',
        loader: 'js',
      }))
    } }],
  })
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, { module, exports: module.exports, window: {}, navigator: {}, console })
  const { SHELL_CSS } = module.exports
  const rules = [
    '.bt-skills :is(p,pre){margin:0}',
    '.bt-skills .bt-app-sub-head h1{margin:0;font-size:14px;line-height:20px;font-weight:600}',
    '.bt-skills .bt-set-card>:is(p,strong,pre){padding:10px 12px}',
    '.bt-skills pre{white-space:pre-wrap;overflow-wrap:anywhere}',
    '.bt-skills .bt-set-hint{overflow-wrap:anywhere}',
    '.bt-skill-source{flex-wrap:wrap}',
    '.bt-skill-source .bt-seg button{flex:auto;padding:0 12px;white-space:nowrap}',
    '.bt-skill-source>.bt-set-hint{min-width:0}',
    '.bt-skill-row .bt-connector-status{font-size:13px;line-height:18px;color:var(--bt-ink-2);white-space:normal;overflow-wrap:anywhere}',
  ]
  for (const rule of rules) assert.ok(SHELL_CSS.includes(rule), rule)
  assert.ok(SHELL_CSS.indexOf('.bt-skills :is(p,pre){margin:0}') > SHELL_CSS.indexOf('.bt-mail-rule-name{'))
  assert.ok(SHELL_CSS.includes('.bt-connector-status{font-size:12px;line-height:16px;color:var(--bt-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'))
  assert.ok(SHELL_CSS.includes('.bt-seg button{position:relative;z-index:1;flex:1;height:30px;border:0;border-radius:8px;background:none;font:inherit;font-size:13px;'))
})
