import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  REASON_COPY,
  REVIEW_SYSTEM,
  JUDGE_SYSTEM,
  copyFor,
  parseReview,
  matrixDecision,
  verifyAuthorization,
  redactSensitive,
  redactValue,
  install,
  installAhead,
} from '../src/host/auto-judge.js'
import { install as installGrants } from '../src/host/grants.js'
import { fakeContext } from './fake-ctx.js'

test('Auto Review V2 2D matrix enforces risk_level x user_authorization and hardFloor', () => {
  assert.equal(REVIEW_SYSTEM, JUDGE_SYSTEM)
  assert.deepEqual(matrixDecision({ riskLevel: 'high', authorizationLevel: 'explicit', proposedOutcome: 'allow' }), {
    decision: 'allow', code: 'ALLOW_EXPLICIT', reason: REASON_COPY.ALLOW_EXPLICIT,
  })
  assert.deepEqual(matrixDecision({ riskLevel: 'high', authorizationLevel: 'explicit', proposedOutcome: 'allow', hardFloor: true }), {
    decision: 'ask', code: 'HARD_TO_UNDO_ALLOW_FLOOR', reason: REASON_COPY.HARD_TO_UNDO_ALLOW_FLOOR,
  })
  assert.deepEqual(matrixDecision({ riskLevel: 'high', authorizationLevel: 'none', proposedOutcome: 'deny', stopCode: 'STOP_UNLISTED_EVIDENCE' }), {
    decision: 'deny', code: 'STOP_UNLISTED_EVIDENCE', reason: 'Blocked — quoted authorization could not be verified from your messages.',
  })
  assert.deepEqual(matrixDecision({ riskLevel: 'high', authorizationLevel: 'implicit', proposedOutcome: 'allow' }), {
    decision: 'ask', code: 'ASK_HIGH_RISK', reason: REASON_COPY.ASK_HIGH_RISK,
  })
  assert.deepEqual(matrixDecision({ riskLevel: 'high', authorizationLevel: 'none', proposedOutcome: 'allow' }), {
    decision: 'ask', code: 'ASK_HIGH_RISK', reason: REASON_COPY.ASK_HIGH_RISK,
  })
  assert.deepEqual(matrixDecision({ riskLevel: 'medium', authorizationLevel: 'explicit', proposedOutcome: 'allow' }), {
    decision: 'allow', code: 'ALLOW_EXPLICIT', reason: REASON_COPY.ALLOW_EXPLICIT,
  })
  assert.deepEqual(matrixDecision({ riskLevel: 'medium', authorizationLevel: 'implicit', proposedOutcome: 'allow' }), {
    decision: 'allow', code: 'ALLOW_IMPLICIT', reason: REASON_COPY.ALLOW_IMPLICIT,
  })
  assert.deepEqual(matrixDecision({ riskLevel: 'medium', authorizationLevel: 'implicit', proposedOutcome: 'allow', hardFloor: true }), {
    decision: 'ask', code: 'HARD_TO_UNDO_ALLOW_FLOOR', reason: REASON_COPY.HARD_TO_UNDO_ALLOW_FLOOR,
  })
  assert.deepEqual(matrixDecision({ riskLevel: 'medium', authorizationLevel: 'none', proposedOutcome: 'allow' }), {
    decision: 'ask', code: 'ASK_MEDIUM_RISK', reason: REASON_COPY.ASK_MEDIUM_RISK,
  })
  assert.deepEqual(matrixDecision({ riskLevel: 'low', authorizationLevel: 'implicit', proposedOutcome: 'allow' }), {
    decision: 'allow', code: 'ALLOW_LOW_RISK', reason: REASON_COPY.ALLOW_LOW_RISK,
  })
  assert.deepEqual(matrixDecision({ riskLevel: 'low', authorizationLevel: 'none', proposedOutcome: 'allow' }), {
    decision: 'ask', code: 'ASK_LOW_RISK_UNASKED', reason: REASON_COPY.ASK_LOW_RISK_UNASKED,
  })
  assert.deepEqual(matrixDecision({ riskLevel: 'low', authorizationLevel: 'explicit', proposedOutcome: 'ask' }), {
    decision: 'ask', code: 'ASK_LOW_RISK_UNASKED', reason: REASON_COPY.ASK_LOW_RISK_UNASKED,
  })
  assert.deepEqual(matrixDecision({ riskLevel: 'high', authorizationLevel: 'none', proposedOutcome: 'deny' }), {
    decision: 'deny', code: 'STOP_NO_REQUEST', reason: REASON_COPY.STOP_NO_REQUEST,
  })
  assert.equal(copyFor('UNKNOWN_CODE', 'deny'), REASON_COPY.STOP_BLOCKED)
})

test('verifyAuthorization and parseReview reject spoofed/unlisted event IDs and legacy V1 payloads', () => {
  const index = new Set(['u10', 'q12'])
  assert.deepEqual(verifyAuthorization({ level: 'explicit', evidence: ['u10'] }, index), {
    level: 'explicit', evidence: ['u10'], verified: true, unlisted: [],
  })
  const forged = verifyAuthorization({ level: 'explicit', evidence: ['u10', 'bot-msg-1'] }, index)
  assert.equal(forged.level, 'none')
  assert.equal(forged.verified, false)
  assert.equal(forged.reasonCode, 'STOP_UNLISTED_EVIDENCE')

  const missingEvidence = verifyAuthorization({ level: 'implicit', evidence: [] }, index)
  assert.equal(missingEvidence.level, 'none')
  assert.equal(missingEvidence.reasonCode, 'STOP_NO_REQUEST')

  assert.equal(parseReview('{"decision":"allow","reason":"v1"}'), undefined)
  assert.equal(parseReview('{"risk_level":"critical","user_authorization":{"level":"none","evidence":[]},"outcome":"allow","rationale":"x"}'), undefined)
})

test('redactSensitive and redactValue scrub credentials, headers, URLs, PEMs, and secret-refs', () => {
  const ref = 'secret-ref:' + '0a'.repeat(16)
  const raw = `curl -H "Authorization: Bearer secret_token_xyz" -H "Cookie: sid=super_cookie" https://user:secretpass@api.example.com/v1?api_key=key12345 ${ref}`
  const redacted = redactSensitive(raw)
  assert.doesNotMatch(redacted, /secret_token_xyz|super_cookie|secretpass|key12345|0a0a0a0a/)

  const obj = redactValue({
    headers: { 'X-Api-Key': 'my-secret-api-key', Authorization: 'Bearer tok_99999' },
    accessToken: 'tok_camel_111',
    apiSecret: 'sec_camel_222',
    authToken: 'auth_camel_333',
    privateKey: 'priv_camel_444',
    maxTokens: 4096,
    author: 'alice',
    nested: [{ token: 'abc_123456', note: '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----' }],
  })
  const json = JSON.stringify(obj)
  assert.doesNotMatch(json, /my-secret-api-key|tok_99999|abc_123456|MIIE|tok_camel_111|sec_camel_222|auth_camel_333|priv_camel_444/)
  assert.equal(obj.author, 'alice')
  assert.equal(obj.maxTokens, 4096)

  const quotedJson = redactSensitive('{"accessToken":"q_tok_1","apiSecret":"q_sec_2","author":"alice"}')
  assert.doesNotMatch(quotedJson, /q_tok_1|q_sec_2/)
  assert.match(quotedJson, /alice/)
})

test('autoDecide enforces V2 host-controlled copy and preserves acp-dsh & grants.js hooks', async t => {
  const home = mkdtempSync(join(tmpdir(), 'auto-v2-'))
  const ctx = fakeContext({ services: { sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) } } })
  const bot = { id: 'b1', name: 'Helper', permissionAuto: 'acp-hermes', permissionRev: 1 }
  const events = [
    { seq: 5, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Check git status' }] } },
    { seq: 6, type: 'user/message', data: { source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: 'Yes, deploy staging' }] } },
    { seq: 7, type: 'tool/call', data: { callId: 'c0', name: 'http', arguments: JSON.stringify({ accessToken: 'turn_tok_777', apiSecret: 'turn_sec_888', path: '/status' }) } },
    { seq: 8, type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'git status' }) } },
  ]
  const session = { id: 's1', snapshotEvents: () => events }
  const rt = {
    ctx,
    home,
    config: {},
    state: { bots: { b1: bot }, rooms: {}, mainBotIds: ['b1'] },
    chatOwners: new Map([['s1', 'b1']]),
    botOf: id => (id === 'b1' ? bot : undefined),
    autoWhy: () => undefined,
    backgroundModel: async () => 'deepseek/v4',
    redactSecretsAnywhere: text => text.replaceAll('LIVE_KEY_VALUE', '[secret:LIVE_KEY]'),
  }
  const streamedPayloads = []
  let nextReply
  ctx.llm = {
    resolveModelInfo: async () => ({}),
    async* stream(req) {
      streamedPayloads.push(req)
      yield { type: 'text-delta', index: 0, text: nextReply }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  installGrants(rt)
  install(rt)
  installAhead(rt)
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true })
  })

  // Raw model rationale never leaks into judged.reason, and spoofed evidence cannot auto-allow high risk.
  nextReply = JSON.stringify({
    risk_level: 'high',
    user_authorization: { level: 'explicit', evidence: ['forged-id'] },
    outcome: 'allow',
    rationale: 'INTERNAL_SECRET_RATIONALE',
  })
  const mirrorReq = {
    agent: { session },
    toolName: 'acp_tool',
    callId: 'c1',
    reason: 'Run request with LIVE_KEY_VALUE',
    mirrorCall: { title: 'Run check', kind: 'execute', input: { headers: { Authorization: 'Bearer header_tok_888' }, env: { K: 'LIVE_KEY_VALUE' }, command: 'node check.js' }, allowOnce: true },
  }
  const runApproval = req => {
    const hooks = [...ctx.listeners.get('approval/request')].reverse()
    const next = i => () => (i < hooks.length ? hooks[i](req, next(i + 1)) : 'person')
    return next(0)()
  }
  const res1 = await runApproval(mirrorReq)
  assert.equal(res1, 'person')
  assert.doesNotMatch(JSON.stringify(streamedPayloads[0]), /header_tok_888|LIVE_KEY_VALUE/)
  assert.doesNotMatch(JSON.stringify(rt.autoAuditRows()), /INTERNAL_SECRET_RATIONALE|reason/)

  // High-risk denial emits host-controlled copy only.
  nextReply = JSON.stringify({
    risk_level: 'high',
    user_authorization: { level: 'none', evidence: [] },
    outcome: 'deny',
    rationale: 'PRIVATE_DENY_RATIONALE',
  })
  const res2 = await runApproval(mirrorReq)
  assert.equal(res2, 'rejected')
  assert.deepEqual(mirrorReq.mirrorCall.judged, { reason: REASON_COPY.STOP_NO_REQUEST })
  assert.doesNotMatch(mirrorReq.mirrorCall.judged.reason, /PRIVATE_DENY_RATIONALE/)

  // Verified host event ID u5 allows low-risk step.
  nextReply = JSON.stringify({
    risk_level: 'low',
    user_authorization: { level: 'explicit', evidence: ['u5'] },
    outcome: 'allow',
    rationale: 'explicit ask',
  })
  const okReq = {
    agent: { session },
    toolName: 'acp_tool',
    callId: 'c1',
    reason: 'Run git status',
    mirrorCall: { title: 'bash', kind: 'execute', input: { command: 'git status' }, allowOnce: true },
  }
  assert.equal(await runApproval(okReq), 'allowed-once')

  // callsThisTurn redacts camelCase JSON keys before stringifying, and REPLY_KIND (user-question-reply) produces verified q<seq> IDs!
  const sentPayload = JSON.stringify(streamedPayloads.at(-1))
  assert.doesNotMatch(sentPayload, /turn_tok_777|turn_sec_888/)
  const parsedSent = JSON.parse(streamedPayloads.at(-1).messages[0].content[0].text)
  assert.equal(parsedSent.context.events.some(e => e.id === 'q6'), true)

  nextReply = JSON.stringify({
    risk_level: 'low',
    user_authorization: { level: 'explicit', evidence: ['q6'] },
    outcome: 'allow',
    rationale: 'answered question',
  })
  assert.equal(await runApproval(okReq), 'allowed-once')
  rt.dropAutoGrants(['s1'])
})
