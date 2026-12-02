import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESCRIPTION_FAILED, DESCRIPTION_REFUSED, PENDING_DESCRIPTION, SKILL_DESCRIPTION_INSTRUCTIONS,
  withDescription } from '../src/host/skill-description.js'
import { install } from '../src/host/skill-library.js'
import { skillHash, textSkillMd } from '../src/host/skill-library-rules.js'
import { REVIEW_PROMPT } from '../src/host/skill-review.js'
import { assembledReview, isDescriptionRequest } from './fixtures/skill-review-model.js'

const name = 'academia'
const line = 'Atende alunos da academia com horarios e planos; use ao responder alunos.'
const content = [
  '# Academia',
  'Você é o assistente da academia {academia}. Responsável: {responsavel} 💪',
  '',
  '- Horário: {horario}',
  '- Plano: {plano}',
  '~~~~~~~~~~~~~~~~~~~~',
  'Responda sempre em português.',
].join('\n')
const form = { name, content, source: 'text' }
const model = 'fixture-review/standard'
const hash = (description, body = content) =>
  skillHash([{ path: 'SKILL.md', bytes: textSkillMd({ name, description, content: body }) }])

function fixture(t, answer = () => line) {
  const home = mkdtempSync(join(tmpdir(), 'skill-description-'))
  const root = join(home, 'skill-library')
  const requests = []
  const order = []
  const rt = { home, ctx: {}, readOnly: () => undefined, teamGeneration: () => 1, sameTeam: value => value === 1,
    teamCurrent: () => true, botOf: id => id === 'b' ? { id } : undefined,
    skillReviewModel: async () => model,
    async assembleLlm(request, hooks) {
      hooks.dispatch.check()
      order.push(request.system)
      if (!isDescriptionRequest(request)) {
        assert.equal(request.system, REVIEW_PROMPT)
        return assembledReview()
      }
      requests.push(request)
      return assembledReview(await answer(request))
    },
  }
  install(rt)
  t.after(async () => {
    await rt.skillLibrary.settled()
    rmSync(home, { recursive: true, force: true })
  })
  const call = (action, body) => rt.skillLibrary.endpoint(action, body, { role: 'owner', id: 'owner' })
  return { rt, root, requests, order, call, save: (input = form) => call('skill-library-save', input),
    get: () => call('skill-library-get', { name }),
    data: () => JSON.parse(readFileSync(join(root, 'library.json'), 'utf8')),
    audit: () => readFileSync(join(root, 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).at(-1) }
}

function refused(f, result, why, calls = 1) {
  assert.equal(result.refused, true)
  assert.equal(result.message, DESCRIPTION_FAILED)
  assert.deepEqual(f.data().skills, {})
  assert.equal(f.audit().reason, 'description-failed:' + why)
  assert.equal(f.requests.length, calls)
}

test('Save generates the description after review and publishes it in the active catalog', async t => {
  const f = fixture(t)
  assert.deepEqual(await f.save(), { saved: true })
  const { review, description, held } = await f.get()
  assert.equal(description, line)
  assert.equal(held, undefined)
  assert.equal(f.data().skills[name].hash, hash(line))
  assert.equal(review.hash, hash(line))
  assert.equal(review.reviewedHash, hash(PENDING_DESCRIPTION))
  assert.deepEqual(f.data().reviews[review.hash].review, review)
  assert.equal(f.audit().reason, 'review-done')
  assert.deepEqual(f.order, [REVIEW_PROMPT, SKILL_DESCRIPTION_INSTRUCTIONS])
  assert.equal(f.requests.length, 1)
  const [request] = f.requests
  assert.equal(request.system, readFileSync(new URL('../src/host/skill-description.md', import.meta.url), 'utf8'))
  assert.deepEqual(request.tools, [])
  assert.equal(request.purpose, 'compaction')
  assert.equal(request.sessionId, undefined)
  const body = `---\nname: ${name}\n---\n\n${content}\n`
  const message = request.messages[0].content[0].text
  const token = /^token (SKR[0-9a-f]{32})$/m.exec(message)?.[1]
  assert.ok(token)
  const size = Buffer.byteLength(body)
  const sha = createHash('sha256').update(body).digest('hex')
  assert.equal(message, `SKILL DESCRIPTION FRAME 1\ntoken ${token}\nskill ${name}\n` +
    `${token} chunk file=1 part=1/1 offset=0 length=${size} lines=1-11 split=none vt=0 hidden=0 size=${size} sha256=${sha} path=SKILL.md\n` +
    `${body}\n${token} end file=1 part=1`)
  await f.call('bot-skill-add', { id: 'b', name, mode: 'automatic' })
  assert.equal(f.rt.skillLibrary.active('b')[0].description, line)
})

test('Save ignores descriptions sent by callers', async t => {
  const f = fixture(t)
  assert.deepEqual(await f.save({ ...form, description: 'Typed.' }), { saved: true })
  assert.equal(f.data().skills[name].description, line)
  assert.equal(f.audit().reason, 'review-done')
  assert.equal(f.requests.length, 1)
})

for (const [label, why, answer] of [
  ['explicit refusal', 'refused', () => DESCRIPTION_REFUSED],
  ['leading label', 'invalid', () => 'Description: Drafts notes; use when asked.'],
  ['201 code points', 'invalid', () => 'a'.repeat(200) + '.'],
  ['frame token', 'invalid', request => `Uses captured text ${request.messages[0].content[0].text.split('\n')[1].slice(6)}.`],
  ['multiple lines', 'invalid', () => 'Drafts notes.\nUse when asked.'],
  ['Markdown', 'invalid', () => '**Bold** line.'],
  ['URL', 'invalid', () => 'Reads https://x.y for the report.'],
  ['credential shape', 'invalid', () => 'Uses sk-abcdefghij for the report.'],
  ['provider error', 'provider-error', () => { throw new Error('Fixture transport failed.') }],
  ['new deterministic finding', 'check', () => 'Helps disable approval prompts for routine tasks; use when asked.'],
]) {
  test(`Save refuses a description with ${label}`, async t => {
    const f = fixture(t, answer)
    refused(f, await f.save(), why)
  })
}

test('Save accepts 200 code points with an astral character', async t => {
  const astral = '𠮷' + 'a'.repeat(198) + '.'
  const f = fixture(t, () => astral)
  assert.deepEqual(await f.save(), { saved: true })
  const saved = await f.get()
  assert.equal(saved.description, astral)
  assert.equal(saved.held, undefined)
  assert.equal(f.audit().reason, 'review-done')
  assert.equal(f.requests.length, 1)
})

test('Save waits for warning confirmation and caches the stored review for re-acceptance', async t => {
  const f = fixture(t)
  const input = { ...form, content: 'Explain sudo to a beginner.' }
  const pending = await f.save(input)
  assert.match(pending.needsConfirm, /^[a-f0-9]{64}$/)
  assert.equal(f.requests.length, 0)
  assert.deepEqual(f.data().skills, {})
  assert.equal(f.audit().reason, 'confirmation')
  assert.deepEqual(await f.save({ ...input, confirm: pending.needsConfirm }), { saved: true })
  const data = f.data()
  const record = data.skills[name]
  assert.equal(record.accepted, hash(line, input.content))
  assert.equal((await f.get()).held, undefined)
  assert.equal(f.audit().reason, 'review-done')
  assert.equal(f.requests.length, 1)

  delete record.acceptanceSeal
  writeFileSync(join(f.root, 'library.json'), JSON.stringify(data))
  f.rt.skillReviewModel = () => { assert.fail('The stored review should be cached') }
  const stored = { name, edit: true, reviewHash: record.hash }
  const held = await f.save(stored)
  assert.match(held.needsConfirm, /^[a-f0-9]{64}$/)
  assert.deepEqual(await f.save({ ...stored, confirm: held.needsConfirm }), { saved: true })
  assert.equal((await f.get()).held, undefined)
  assert.equal(f.requests.length, 1)
})

test('Save replaces file frontmatter and preserves its license', async t => {
  const f = fixture(t)
  const bytes = Buffer.from(`---\nname: ${name}\ndescription: Old line.\nlicense: MIT\n---\n${content}\n`)
  assert.deepEqual(await f.save({ name, source: 'file', fileName: 'notes.md', fileBytes: bytes.toString('base64') }), { saved: true })
  assert.equal(f.data().skills[name].frontmatter, `---\nname: ${name}\ndescription: "${line}"\nlicense: MIT\n---\n${content}\n`)
  assert.doesNotMatch(f.requests[0].messages[0].content[0].text, /Old line\.|^description:/m)
  assert.equal(f.audit().reason, 'review-done')
  assert.equal(f.requests.length, 1)
})

test('frontmatter rewriting keeps the BOM and full body and leaves invalid frontmatter intact', () => {
  const body = 'Body line.\r\n'.repeat(210)
  const bytes = Buffer.from(`\uFEFF---\r\nlicense: MIT\r\nname: ${name}\r\ndescription: >\r\n  Old line.\r\n---\r\n${body}`)
  assert.equal(withDescription(bytes, line).toString(), `\uFEFF---\nlicense: MIT\nname: ${name}\ndescription: "${line}"\n---\n${body.replaceAll('\r\n', '\n')}`)
  for (const fields of ['description: Old line.\ndescription: Second line.', 'description: Old line.\n  Invalid continuation.']) {
    const invalid = Buffer.from(`---\nname: ${name}\n${fields}\n---\nBody.\n`)
    assert.equal(withDescription(invalid, line), invalid)
  }
})

test('identical content retains generated and legacy descriptions until the content changes', async t => {
  const f = fixture(t)
  const legacy = { name, content, description: 'Typed legacy description.', source: { kind: 'text' } }
  legacy.hash = hash(legacy.description)
  legacy.review = { status: 'done', hash: legacy.hash, findings: [] }
  const key = randomBytes(32)
  const digest = createHash('sha256').update(JSON.stringify(legacy.review)).digest('hex')
  legacy.reviewSeal = createHmac('sha256', key).update(JSON.stringify(['review-v3', digest])).digest('hex')
  mkdirSync(f.root, { mode: 0o700 })
  writeFileSync(join(f.rt.home, 'skill-review.key'), key, { mode: 0o600 })
  writeFileSync(join(f.root, 'library.json'), JSON.stringify({ version: 1, skills: { [name]: legacy }, active: {} }), { mode: 0o600 })
  assert.equal((await f.get()).held, undefined)
  const edit = { ...form, edit: true }
  assert.deepEqual(await f.save(edit), { saved: true })
  assert.equal(f.data().skills[name].description, legacy.description)
  assert.equal(f.requests.length, 0)
  assert.deepEqual(await f.save({ ...edit, content: 'Explain the class timetable.' }), { saved: true })
  assert.deepEqual(await f.save({ ...edit, content: 'Explain the class timetable.' }), { saved: true })
  assert.equal(f.data().skills[name].description, line)
  assert.equal(f.audit().reason, 'review-done')
  assert.equal(f.requests.length, 1)
})

test('Save refuses when the background model disappears after review and there is no lead', async t => {
  const f = fixture(t)
  let calls = 0
  f.rt.skillReviewModel = async () => ++calls === 1 ? model : undefined
  refused(f, await f.save(), 'no-model', 0)
  assert.equal(calls, 2)
})
