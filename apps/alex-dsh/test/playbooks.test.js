import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildLaunchSpec,
  getApiSnippets,
  getCyberCatalog,
  getCyberPlaybook,
  listCyberPlaybooks,
  SUPPORTED_HARNESSES,
} from '../src/playbooks.js'

const EXPECTED_PLAYBOOK_IDS = [
  'find-vulnerabilities',
  'security-pr-review',
  'fix-and-verify',
  'map-attack-surface',
  'triage-dependency',
  'test-security-boundaries',
]

test('bundles all 6 Alex Cyber playbooks in EN and PT-BR with store:false default', () => {
  const en = listCyberPlaybooks({ lang: 'en' })
  const pt = listCyberPlaybooks({ lang: 'pt-BR' })
  const ptShort = listCyberPlaybooks({ lang: 'pt' })

  assert.equal(en.length, 6)
  assert.deepEqual(en.map(p => p.id), EXPECTED_PLAYBOOK_IDS)
  assert.deepEqual(pt.map(p => p.id), EXPECTED_PLAYBOOK_IDS)
  assert.equal(pt[0].title, ptShort[0].title)
  assert.notEqual(en[0].title, pt[0].title)

  for (const playbook of en) {
    assert.equal(playbook.store, false)
    assert.ok(['alex-cyber-blue', 'alex-cyber-red'].includes(playbook.model))
    assert.ok(playbook.prompt.length > 40)
    assert.deepEqual(Object.keys(playbook.targets), [...SUPPORTED_HARNESSES])
    assert.ok(playbook.targets.automagik.deeplink.startsWith('https://automagik.si/app/new?'))
    assert.equal(playbook.targets.omp.deeplink, undefined)
  }

  assert.equal(getCyberPlaybook('map-attack-surface')?.model, 'alex-cyber-red')
  assert.equal(getCyberPlaybook('unknown-playbook'), undefined)
})

test('buildLaunchSpec returns safe structured argv, display command, prompt, and deeplink', () => {
  const spec = buildLaunchSpec('find-vulnerabilities', { harness: 'automagik', lang: 'en' })
  assert.equal(spec.playbookId, 'find-vulnerabilities')
  assert.equal(spec.harness, 'automagik')
  assert.equal(spec.model, 'alex-cyber-blue')
  assert.equal(spec.store, false)
  assert.deepEqual(spec.argv, ['alex', 'cyber', 'run', 'find-vulnerabilities', '-H', 'automagik'])
  assert.equal(spec.command, 'alex cyber run find-vulnerabilities -H automagik')
  assert.equal(
    spec.deeplink,
    'https://automagik.si/app/new?provider=alex&model=alex-cyber-blue&playbook=find-vulnerabilities',
  )
  assert.ok(spec.prompt.includes('security vulnerabilities'))

  // Alternate model override appends --model flag safely as discrete argv items.
  const redOverride = buildLaunchSpec('find-vulnerabilities', {
    harness: 'claude',
    lang: 'pt-BR',
    model: 'alex-cyber-red',
  })
  assert.equal(redOverride.title, 'Encontre vulnerabilidades no seu código')
  assert.deepEqual(redOverride.argv, ['alex', 'cyber', 'run', 'find-vulnerabilities', '-H', 'claude', '--model', 'alex-cyber-red'])
  assert.equal(redOverride.command, 'alex cyber run find-vulnerabilities -H claude --model alex-cyber-red')
  assert.equal(redOverride.deeplink, undefined)

  // omp and dsh targets
  assert.deepEqual(buildLaunchSpec('security-pr-review', { harness: 'omp' }).argv, ['alex', 'cyber', 'run', 'security-pr-review', '-H', 'omp'])
  assert.deepEqual(buildLaunchSpec('fix-and-verify', { harness: 'dsh' }).argv, ['alex', 'cyber', 'run', 'fix-and-verify', '-H', 'dsh'])
})

test('buildLaunchSpec rejects untrusted or shell-injection inputs strictly', () => {
  assert.throws(() => buildLaunchSpec('find-vulnerabilities; rm -rf /'), { code: 'alex/unknown-playbook' })
  assert.throws(() => buildLaunchSpec('find-vulnerabilities', { harness: 'omp && id' }), { code: 'alex/unknown-harness' })
  assert.throws(() => buildLaunchSpec('find-vulnerabilities', { model: 'alex-cyber-blue $(whoami)' }), { code: 'alex/unknown-model' })
  assert.throws(() => buildLaunchSpec('find-vulnerabilities', { model: 'not-an-alex-model' }), { code: 'alex/unknown-model' })
})

test('getApiSnippets and getCyberCatalog provide store:false quickstarts for cURL, Python, and JavaScript', () => {
  const snippets = getApiSnippets()
  assert.ok(snippets.curl.includes('"store": false'))
  assert.ok(snippets.curl.includes('https://llm.automagik.si/v1/chat/completions'))
  assert.ok(snippets.python.includes('"store": False'))
  assert.ok(snippets.javascript.includes('store: false'))

  const redSnippets = getApiSnippets({ model: 'alex-cyber-red' })
  assert.ok(redSnippets.curl.includes('"model": "alex-cyber-red"'))
  assert.ok(redSnippets.python.includes('model="alex-cyber-red"'))
  assert.ok(redSnippets.javascript.includes('model: "alex-cyber-red"'))

  assert.throws(() => getApiSnippets({ model: 'bad"; rm -rf /' }), { code: 'alex/unknown-model' })
  assert.throws(() => getApiSnippets({ baseURL: 'https://llm.automagik.si/v1;id' }), { code: 'alex/invalid-base-url' })

  const catalogPt = getCyberCatalog({ lang: 'pt-BR' })
  assert.equal(catalogPt.gateway.storeDefault, false)
  assert.equal(catalogPt.onboarding.steps.length, 3)
  assert.equal(catalogPt.playbooks.length, 6)
  assert.ok(catalogPt.onboarding.title.includes('cibernéticas'))
})
