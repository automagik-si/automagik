// Verifies that wslc/Dockerfile and wslc/Dockerfile.dockerignore copy every local src/
// module transitively reachable from the Linux guest launcher (bin/ and lib/).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const WSLC = fileURLToPath(new URL('..', import.meta.url))
const DESKTOP = resolve(WSLC, '..')

function dockerfileSrcFiles(dockerfilePath) {
  const joined = readFileSync(dockerfilePath, 'utf8').replace(/\\\r?\n/g, ' ')
  const found = new Set()
  for (const line of joined.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('COPY ')) continue
    const tokens = trimmed.slice('COPY '.length).trim().split(/\s+/)
    const dest = tokens.pop()
    if (dest !== '/opt/automagik/desktop/src/') continue
    for (const token of tokens) {
      if (token.startsWith('src/')) found.add(token)
    }
  }
  return [...found].sort()
}

function dockerignoreSrcFiles(dockerignorePath) {
  const found = new Set()
  for (const line of readFileSync(dockerignorePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('!src/')) found.add(trimmed.slice(1))
  }
  return [...found].sort()
}

function relativeImportsOf(file) {
  const text = readFileSync(file, 'utf8')
  const specifiers = new Set()
  for (const match of text.matchAll(/\bimport\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g)) {
    specifiers.add(match[1])
  }
  for (const match of text.matchAll(/\brequire\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
    specifiers.add(match[1])
  }
  // close-inherited-preload.cjs is loaded via --require CLOSE_INHERITED in child-paths.js.
  if (file === join(DESKTOP, 'src', 'child-paths.js')) {
    for (const match of text.matchAll(/new URL\(\s*['"](\.\/close-inherited[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g)) {
      specifiers.add(match[1])
    }
  }
  return [...specifiers]
}

function reachableSrcFiles() {
  const seeds = []
  for (const dir of ['bin', 'lib']) {
    for (const entry of readdirSync(join(WSLC, dir))) {
      if (entry.endsWith('.mjs')) seeds.push(join(WSLC, dir, entry))
    }
  }
  const visited = new Set()
  const queue = [...seeds]
  const srcFiles = new Set()
  while (queue.length > 0) {
    const current = queue.shift()
    if (visited.has(current)) continue
    visited.add(current)
    const relFromDesktop = relative(DESKTOP, current).replaceAll('\\', '/')
    if (relFromDesktop.startsWith('src/')) srcFiles.add(relFromDesktop)
    for (const spec of relativeImportsOf(current)) {
      const target = resolve(dirname(current), spec)
      assert.ok(existsSync(target), `${relFromDesktop} imports missing file ${spec}`)
      queue.push(target)
    }
  }
  return [...srcFiles].sort()
}

test('Dockerfile and Dockerfile.dockerignore carry the exact transitive src/ closure', () => {
  const fromDockerfile = dockerfileSrcFiles(join(WSLC, 'Dockerfile'))
  const fromIgnore = dockerignoreSrcFiles(join(WSLC, 'Dockerfile.dockerignore'))
  const reachable = reachableSrcFiles()

  assert.deepEqual(fromIgnore, fromDockerfile, 'Dockerfile.dockerignore and Dockerfile src/ lists must match')
  const missingFromDocker = reachable.filter(file => !fromDockerfile.includes(file))
  assert.deepEqual(missingFromDocker, [], `Dockerfile is missing reachable src/ modules: ${missingFromDocker.join(', ')}`)
})

test('staged Linux image desktop layout imports launcher, xdg-open, and preload cleanly', () => {
  const files = dockerfileSrcFiles(join(WSLC, 'Dockerfile'))
  const stage = mkdtempSync(join(tmpdir(), 'wslc-image-closure-'))
  try {
    copyFileSync(join(DESKTOP, 'package.json'), join(stage, 'package.json'))
    mkdirSync(join(stage, 'src'), { recursive: true })
    for (const rel of files) {
      const dest = join(stage, rel)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(join(DESKTOP, rel), dest)
    }
    cpSync(join(WSLC, 'bin'), join(stage, 'wslc', 'bin'), { recursive: true })
    cpSync(join(WSLC, 'lib'), join(stage, 'wslc', 'lib'), { recursive: true })

    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', "await import('./wslc/lib/launcher.mjs'); await import('./wslc/lib/lane.mjs')"],
      { cwd: stage, stdio: 'pipe', encoding: 'utf8' },
    )
    const help = execFileSync(process.execPath, [join(stage, 'wslc', 'bin', 'xdg-open.mjs'), '--help'], {
      cwd: stage, stdio: 'pipe', encoding: 'utf8',
    })
    assert.match(help, /xdg-open \(Automagik Linux image\)/)
    const preload = execFileSync(
      process.execPath,
      ['--require', join(stage, 'src', 'close-inherited-preload.cjs'), '-e', "console.log('preload-ok')"],
      { cwd: stage, stdio: 'pipe', encoding: 'utf8' },
    )
    assert.equal(preload.trim(), 'preload-ok')
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
})
