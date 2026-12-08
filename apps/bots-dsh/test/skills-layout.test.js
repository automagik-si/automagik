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
    '.bt-skb .bt-app-sub-head h1{font:var(--bt-weight-title,536) clamp(28px,3.4vw,40px)/1.12',
    '.bt-skills .bt-set-card>:is(p,strong,pre){padding:10px 12px}',
    '.bt-skills pre{white-space:pre-wrap;overflow-wrap:anywhere}',
    '.bt-skills .bt-set-hint{overflow-wrap:anywhere}',
    '.bt-skill-source{flex-wrap:wrap}',
    '.bt-skill-source .bt-seg button{flex:auto;padding:0 12px;white-space:nowrap}',
    '.bt-skill-source>.bt-set-hint{min-width:0}',
    '.bt-skill-row .bt-connector-status{font-size:13px;line-height:18px;color:var(--bt-ink-2);white-space:normal;overflow-wrap:anywhere}',
    '.bt-skb{container-type:inline-size;',
    '.bt-skb-layout[data-work]{grid-template-columns:minmax(0,1.02fr) minmax(385px,1fr)}',
    '.bt-skb-work-body{flex:1;min-height:0;overflow:auto;',
    '.bt-skb-work-foot{display:flex;justify-content:space-between;align-items:center;flex:none;',
    '.bt-skb-layout[data-work] .bt-skb-board-content{display:none}',
    '.bt-skb-layout[data-work] .bt-skb-work{grid-row:2;border-inline-start:0}',
    '.bt-skb-table{min-width:380px}',
    '.bt-skb-col-bot{display:grid;justify-items:center;',
    '.bt-skb-primary{background:var(--bt-ink);color:var(--bt-main);',
    '.bt-skb-empty-art{display:grid;place-items:center;',
    '.bt-skb-open{width:100%;min-height:68px;',
    '.bt-skb-assignment-field{width:auto;',
    '.bt-skb-cell[aria-pressed=true]{outline:2px solid var(--st-ring,var(--bt-accent));',
    '.bt-skb-table tr[data-selected]>th,.bt-skb-table tr[data-selected]>td{background:var(--bt-skb-lilac)}',
    '@keyframes bt-skb-in{from{transform:translateY(4px)}to{transform:none}}',
    '.bt-bsk-add .bt-select{width:100%;min-width:0}',
    'html body .bt-bsk [data-mode=automatic] .bt-bsk-ribbon > .bt-thumb,',
    'html body .bt-bsk [data-mode=manual] .bt-bsk-ribbon > .bt-thumb,',
    'html body .bt-bsk .bt-bsk-ribbon button:first-of-type{flex:1.3}',
    'html body .bt-bsk .bt-bsk-ribbon button[aria-pressed=false]{background:var(--st-paper,var(--bt-card));',
  ]
  for (const rule of rules) assert.ok(SHELL_CSS.includes(rule), rule)
  assert.ok(SHELL_CSS.indexOf('.bt-skills :is(p,pre){margin:0}') > SHELL_CSS.indexOf('.bt-mail-rule-name{'))
  assert.ok(SHELL_CSS.includes('.bt-connector-status{font-size:12px;line-height:16px;color:var(--bt-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'))
  assert.ok(SHELL_CSS.includes('.bt-seg button{position:relative;z-index:1;flex:1;height:30px;border:0;border-radius:8px;background:none;font:inherit;font-size:13px;'))
})
