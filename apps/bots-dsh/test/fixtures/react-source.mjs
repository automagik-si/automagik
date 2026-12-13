import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Run the shipped chunk factories and resolve the aliases DSH exports to clients.
const dir = join(process.env.DSH_HARNESS, 'node_modules/@deepseek-ai/dsh-client-ui-react/lib')
const assets = join(process.env.DSH_HARNESS, 'node_modules/@deepseek-ai/dsh-web-frontend/dist/assets')
const frontend = readFileSync(join(assets, readdirSync(assets).find(file => /^index-.*\.js$/.test(file))), 'utf8')
const seed = /function (\w+)\(\)\{return Object.values\(\{"@deepseek-ai\/cordis":[^}]+\}\)\}/.exec(frontend)
if (!seed) throw new Error('Missing frontend store seed')
const primitives = readFileSync(join(dir, '../../dsh-client-ui-primitives/lib/client.js'), 'utf8')
const chunks = readdirSync(dir).filter(name => /^client.*\.js$/.test(name))
export const reactSource = `(() => {
  const chunks = new Map(), modules = new Map()
  const base = (() => {
    ${frontend.slice(0, seed.index + seed[0].length)}
    return ${seed[1]}()
  })()
  for (const { id, factory } of base) modules.set(id, factory())
  const previous = window.__ModuleLoader__
  window.__ModuleLoader__ = { load(entry) { chunks.set('./' + entry.chunk, entry) } }
  try {
    ${chunks.map(file => readFileSync(join(dir, file), 'utf8')).join('\n;\n')}
  } finally { window.__ModuleLoader__ = previous }
  function load(key) {
    if (!modules.has(key)) modules.set(key, chunks.get(key).factory(load))
    return modules.get(key)
  }
  const native = Object.fromEntries(modules)
  for (const [name, provide] of Object.entries(chunks.get('./undefined').provides)) {
    native[name] = provide(load)
    modules.set(name, native[name])
  }
  chunks.clear()
  modules.clear()
  for (const [name, value] of Object.entries(native)) modules.set(name, value)
  window.__ModuleLoader__ = { load(entry) { chunks.set('./' + entry.chunk, entry) } }
  try {
    ${primitives}
  } finally { window.__ModuleLoader__ = previous }
  native['@deepseek-ai/dsh-client-ui-primitives'] = load('./undefined')
  native['@deepseek-ai/dsh-client-ui-primitives/client'] = native['@deepseek-ai/dsh-client-ui-primitives']
  return native
})()`
