import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

test('Skills alerts use the danger colour across the shell, Stage and Clay', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { SHELL_CSS } from './src/client/styles.js'
        export { STAGE_CSS } from './src/client/stage.js'
        export { CLAY_CSS } from './src/client/clay.js'
      `,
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
  const { SHELL_CSS, STAGE_CSS, CLAY_CSS } = module.exports
  const danger = 'var(--st-bad-strong,var(--bt-danger))'
  const rule = `.bt-set-hint.bt-danger{color:${danger}}`
  const baseAt = SHELL_CSS.indexOf('.bt-set-hint{')
  const dangerAt = SHELL_CSS.indexOf(rule)
  assert.ok(baseAt >= 0 && dangerAt > baseAt)
  for (const css of [SHELL_CSS.slice(dangerAt + rule.length), STAGE_CSS, CLAY_CSS]) {
    for (const [, selector, declarations] of css.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
      if (!selector.split(',').some(part => part.trim().endsWith('.bt-set-hint'))) continue
      for (const [, color] of declarations.matchAll(/(?:^|;)\s*color\s*:\s*([^;]+)/g)) {
        assert.equal(color.trim(), danger, selector.trim())
      }
    }
  }
})
