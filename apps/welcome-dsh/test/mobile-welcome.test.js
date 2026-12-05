import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { STAGE_CSS } from '../src/client/octopus.js'
import { ONBOARD_CSS } from '../src/client/onboard-css.js'

function rulesFor(css, query) {
  const start = css.indexOf(query + '{')
  assert.ok(start >= 0, query)
  const body = css.slice(start + query.length + 1)
  return body.slice(0, body.indexOf('\n}'))
}

test('Welcome at 520px keeps the safe areas clear and wraps the controls', () => {
  const css = rulesFor(STAGE_CSS, '@media (max-width:520px)')
  for (const edge of ['top', 'right', 'bottom', 'left']) assert.ok(css.includes('env(safe-area-inset-' + edge + ',0px)'))
  assert.match(css, /\.oai-card\{padding:18px 16px\}/)
  assert.match(css, /\.oai-actions,\.oai-code\{flex-wrap:wrap\}/)
  assert.match(css, /\.oai-code code\{[^}]*font-size:clamp\(16px,5vw,24px\);overflow-wrap:anywhere/)
  const onboarding = rulesFor(ONBOARD_CSS, '@media (max-width:520px)')
  assert.match(onboarding, /\.oai-remote-row\{flex-direction:column\}/)
  assert.match(onboarding, /\.oai-seg\{max-width:100%;flex-wrap:wrap\}/)
  assert.match(onboarding, /\.oai-box\{min-height:340px;height:auto;[^}]*overflow:visible\}/)
  assert.match(onboarding, /\.oai-inside\{[^}]*overflow:visible\}/)
  assert.match(ONBOARD_CSS, /\.oai-box\{position:relative;height:340px;[^}]*overflow:hidden/)
  assert.match(STAGE_CSS, /\.oai-card\{width:100%;[^}]*padding:26px/)
})

test('only a coarse pointer at 640px or less gets the 16px input override', () => {
  const css = rulesFor(STAGE_CSS, '@media (max-width:640px) and (pointer:coarse)')
  assert.match(css, /\.oai-card :is\(input,textarea\)\{font-size:16px!important\}/)
  assert.equal((STAGE_CSS.match(/font-size:16px!important/g) ?? []).length, 1)
  assert.match(STAGE_CSS, /\.oai-card input\{[^}]*font:15px/)
  assert.match(ONBOARD_CSS, /\.oai-remote input\{[^}]*font:15px/)
})

const { outputFiles: [bundle] } = await build({
  entryPoints: [new URL('../src/client/terminal.js', import.meta.url).pathname],
  bundle: true, format: 'cjs', platform: 'browser', write: false, external: ['react'], loader: { '.css': 'text' },
  plugins: [{
    name: 'fake-xterm',
    setup(build) {
      build.onResolve({ filter: /^@xterm\/xterm$/ }, () => ({ path: 'terminal', namespace: 'fake-xterm' }))
      build.onLoad({ filter: /.*/, namespace: 'fake-xterm' }, () => ({ contents: 'export const Terminal = globalThis.TestTerminal' }))
    },
  }],
})

function installLog({ withObserver = true } = {}) {
  const screen = { clientWidth: 480 }
  const log = []
  const effects = []
  const refs = []
  let refIndex = 0
  let terminal
  let observer
  class TestTerminal {
    constructor({ cols, rows }) {
      this.cols = cols
      terminal = this
      log.push(['open', cols, rows])
    }

    open(element) { assert.equal(element, screen) }
    write(value) { log.push(['write', value]) }
    resize(cols, rows) {
      this.cols = cols
      log.push(['resize', cols, rows])
    }
    dispose() { log.push(['dispose']) }
  }
  const react = {
    createElement: (_tag, props) => { if (props.ref) props.ref.current = screen },
    useEffect: effect => effects.push(effect),
    useRef: current => (refs[refIndex++] ??= { current }),
  }
  const module = { exports: {} }
  runInNewContext(bundle.text, {
    module, exports: module.exports, require: () => react, TestTerminal,
    document: { createElement: () => ({ getContext: () => ({ measureText: () => ({ width: 8 }) }) }) },
    ...(withObserver ? { ResizeObserver: class {
      constructor(resize) { observer = resize }
      observe(element) { assert.equal(element, screen) }
      disconnect() { log.push(['disconnect']) }
    } } : {}),
  })
  const { InstallLog, columnsFor } = module.exports
  const widthOf = width => columnsFor(width, 8 * 11.5 / 13)
  function render(text) {
    effects.length = 0
    refIndex = 0
    InstallLog({ text, label: 'Install log' })
    return effects.slice()
  }
  return { log, render, widthOf, opened: () => Boolean(terminal), resize: width => { screen.clientWidth = width; observer() } }
}

test('InstallLog refits columns when its container narrows or widens and disconnects on unmount', async () => {
  const { render, log, widthOf, resize } = installLog()
  const [mount, write] = render('Starting')
  const unmount = mount()
  write()
  // The log can grow before the async terminal import resolves.
  render('Starting\nUpdating')[1]()
  await new Promise(resolve => setImmediate(resolve))
  resize(200)
  resize(200)
  resize(0)
  resize(600)
  unmount()
  resize(300)
  assert.deepEqual(log, [
    ['open', widthOf(480), 7], ['write', 'Starting\nUpdating'],
    ['resize', widthOf(200), 7], ['resize', widthOf(600), 7], ['disconnect'], ['dispose'],
  ])
  assert.ok(widthOf(200) < 30, 'the old column floor does not fit a narrow card')
})

test('InstallLog can mount without ResizeObserver and can unmount before the import settles', async () => {
  const noObserver = installLog({ withObserver: false })
  const unmount = noObserver.render('Starting')[0]()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(noObserver.opened())
  unmount()
  const cancelled = installLog()
  cancelled.render('Starting')[0]()()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(cancelled.log, [])
})
