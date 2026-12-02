import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { build } from 'esbuild'

const plugin = resolve(import.meta.dirname, '../..')
const harness = join(process.env.DSH_HARNESS, 'node_modules/@deepseek-ai')
const assets = join(harness, 'dsh-web-frontend/dist/assets')
const frontend = readFileSync(join(assets, readdirSync(assets).find(name => /^index-.*\.js$/.test(name))), 'utf8')
const seedFactory = /function (\w+)\(\)\{return\{react:[\s\S]*?\}\}/.exec(frontend)
assert.ok(seedFactory, 'pinned DSH supplies the React seed factory')
const seeds = await build({ stdin: { contents: `${frontend.slice(0, seedFactory.index + seedFactory[0].length)}; window.nativeSeeds = ${seedFactory[1]}();`, resolveDir: assets }, bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent' })
const app = await build({
  entryPoints: [join(plugin, 'test/fixtures/code-side-pane-browser-app.js')],
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  loader: { '.css': 'text', '.svg': 'dataurl' },
})

const ATLAS = 'b-aaaaaaaaaa'
const BUILDER = 'b-bbbbbbbbbb'

const LIVE_TREE = {
  v: 1,
  machine: { name: 'This computer', core: 'fake-core' },
  projects: [{ folder: '/atlas', name: 'Atlas', bots: [
    { id: 'b-aaaaaaaaaa', name: 'Atlas', status: 'idle', terminal: { id: 't1', cols: 80, rows: 24 }, workers: [] },
  ] }],
}

function barTree() {
  const tree = structuredClone(LIVE_TREE)
  tree.projects[0].bots[0].workers = [
    { terminal: 't2', role: 'Reviewer', status: 'idle' },
    { terminal: 't3', role: 'Tester', status: 'idle' },
  ]
  tree.projects[0].bots.push({ id: BUILDER, name: 'Builder', status: 'idle', terminal: { id: 't4', cols: 80, rows: 24 }, workers: [] })
  return tree
}

export { app, seeds, ATLAS, BUILDER, LIVE_TREE, barTree }
