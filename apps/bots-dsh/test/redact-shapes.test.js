// #1325: values that look like secrets must not pass the shared redactor or the SSH/Hermes
// one. Every value here is made up from plain words and digits; no real key is used.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CREDENTIALS, redactText } from '../src/host/redact.js'
import { redactSshText } from '../src/host/hermes-redact.js'

// Build every fixture from parts so a scanner sees ordinary words, not a key-shaped literal.
const made = (...parts) => parts.join('')

const secret = made('s3cr3t-', 'value-', 'XYZ987654')

test('provider and code-host keys that use their own prefix are masked', () => {
  const keys = [
    made('sk_live_', 'a1b2c3d4e5f6a7b8c9d0e1f2'),
    made('rk_live_', 'a1b2c3d4e5f6a7b8c9d0e1f2'),
    made('whsec_', 'a1b2c3d4e5f6a7b8'),
    made('hf_', 'Kf9Qz2Lm7Np4Rt8Vw3Xy6Bc1'),
    made('glpat-', 'Kf9Qz2Lm7Np4Rt8Vw3Xy'),
    made('gsk_', 'Kf9Qz2Lm7Np4Rt8Vw3Xy6Bc1'),
    made('SG.', 'Kf9Qz2Lm7Np4Rt8V', '.w3Xy6Bc1Kf9Qz2Lm'),
    made('ya29.', 'Kf9Qz2Lm7Np4Rt8Vw3Xy6Bc1'),
    made('shpat_', 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'),
    made('dop_v1_', 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'),
    made('npm_', 'Kf9Qz2Lm7Np4Rt8Vw3Xy6Bc1'),
  ]
  const out = redactText(keys.join(' '))
  for (const key of keys) assert.ok(!out.includes(key), key)
  assert.match(out, /\[hidden\]/)
})

test('authorization headers and key/value spellings are masked', () => {
  const spellings = [
    'X-Auth-Token: a1b2c3d4e5f6a7b8',
    'x-amz-security-token: a1b2c3d4e5f6a7b8',
    'Proxy-Authorization: Basic Zm9vYmFyYmF6cXV4',
    'client_secret=Kf9Qz2Lm7Np4Rt8Vw3Xy',
    made('passwd', ': ', 'hunter22222'),
    'refresh-token: a1b2c3d4e5f6a7b8',
    made('private_key', ': ', 'a1b2c3d4', 'e5f6a7b8'),
  ]
  for (const spelling of spellings) assert.ok(!redactText(spelling).includes(spelling.split(/[:=]\s*/)[1]), spelling)
})

test('Basic authentication is masked in headers and encoded pairs while prose is preserved', () => {
  const pair = Buffer.from('fixture:fake').toString('base64')
  assert.equal(redactText(`Use Basic ${pair}`), 'Use Basic [hidden]')
  assert.equal(redactText(`Use Basic\n  ${pair}`), 'Use Basic [hidden]')
  assert.equal(redactText('Authorization: Basic truncated'), 'Authorization: Basic [hidden]')
  assert.equal(redactText(`Authorization: Basic\r\n\t${pair}`), 'Authorization: Basic\r\n\t[hidden]')
  assert.equal(redactText('## Basic commands'), '## Basic commands')
})

test('credential names in a URL query are masked whichever spelling they use', () => {
  const urls = [
    'https://example.invalid/x?access-token=a1b2c3d4e5f6',
    'https://example.invalid/x?api-key=a1b2c3d4e5f6',
    'https://example.invalid/x?client_secret=a1b2c3d4e5f6',
    made('https://example.invalid/x?x-api-key', '=', 'a1b2c3d4e5f6'),
    'https://example.invalid/x?signature=a1b2c3d4e5f6',
    'https://example.invalid/x?auth=a1b2c3d4e5f6',
  ]
  for (const url of urls) assert.ok(!redactText(url).includes('a1b2c3d4e5f6'), url)
})

test('a connection’s own secret is masked in its encodings and when broken across lines', () => {
  const forms = [
    secret,
    encodeURIComponent(secret),
    Buffer.from(secret).toString('base64'),
    Buffer.from(secret).toString('base64url'),
    Buffer.from(secret).toString('hex'),
    secret.split('').join('\n'),
    secret.split('').join(' '),
  ]
  for (const form of forms) {
    const out = redactSshText(`the host said: ${form}`, [secret])
    assert.ok(!out.includes(form), form)
    assert.ok(!out.includes(secret), form)
  }
  assert.equal(redactSshText('cannot bind 127.0.0.1:98 (errno 98)', [secret]), 'cannot bind 127.0.0.1:98 (errno 98)')
})

test('an opaque token shorter than the long-run rule is still masked', () => {
  const token = made('Kf9Q', 'z2Lm', '7Np4', 'Rt8V', 'w3Xy', '6Bc1')
  const out = redactSshText(`the remote answered token ${token} once`, [])
  assert.ok(!out.includes(token), out)
  assert.ok(!out.includes(made('Kf9Q', 'z2Lm', '7Np4', 'Rt8V', 'w3Xy', '6Bc1')))
})

test('home folders written in encoded or escaped form, and named by user, are masked', () => {
  const paths = [
    '%2Fhome%2Falice%2F.hermes%2Flogs',
    '%2FUsers%2Falice%2F.hermes',
    '\\/home\\/alice\\/work',
    'C:\\\\Users\\\\alice\\\\work',
    '~alice/work',
    '/export/home/alice/work',
  ]
  for (const path of paths) {
    const out = redactSshText(`read ${path} failed`, [])
    assert.ok(!out.includes('alice'), `${path}: ${out}`)
  }
})

test('ordinary words and prose still read as before', () => {
  assert.equal(redactText('the tokenizer keeps this sentence'), 'the tokenizer keeps this sentence')
  assert.equal(redactText('a password is required here'), 'a password is required here')
  assert.equal(redactSshText('the server is not running yet', []), 'the server is not running yet')
})

test('#2476 a long run with no key name costs what ordinary text of the same length costs', t => {
  const fastest = input => {
    let best = Infinity
    for (let i = 0; i < 5; i++) {
      const start = performance.now()
      redactText(input)
      best = Math.min(best, performance.now() - start)
    }
    return best
  }
  const control = fastest('aB3 '.repeat(7500))
  const unbroken = 'aB3'.repeat(10000)
  const limit = 10 * control + 10
  const timings = [
    ['unbroken alphanumeric run', unbroken],
    ['dotted chain', 'ab.'.repeat(10000)],
    ['mixed-separator chain', 'a-b_c.'.repeat(5000)],
    ['unbroken run ending in a key', unbroken + made('password', '=', '123456'),
      unbroken + made('password', '=', '[hidden]')],
  ].map(([shape, input, expected = input]) => {
    assert.equal(redactText(input), expected, shape)
    const elapsed = fastest(input)
    const timing = `${shape}: ${elapsed.toFixed(3)} ms, control: ${control.toFixed(3)} ms, ` +
      `limit: ${limit.toFixed(3)} ms`
    t.diagnostic(timing)
    return { elapsed, timing }
  })
  for (const { elapsed, timing } of timings) assert.ok(elapsed <= limit, timing)
})

// The original assignment rule is frozen solely for the equivalence proof below.
const BEFORE_2476 = /(["']?(?:(?:[a-z0-9]+[-_.])*(?:api[_-]?key|authorization|x-api-key|x-auth-token|x-amz-security-token|proxy-authorization|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|pwd|secret))["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi

function overlappingAssignmentMask(text, pattern) {
  const overlapping = new RegExp(pattern)
  const ranges = []
  for (let match; (match = overlapping.exec(text)) !== null;) {
    const start = match.index
    const end = start + match[0].length
    const label = match[1] + '[hidden]'
    overlapping.lastIndex = start + (text.codePointAt(start) > 0xFFFF ? 2 : 1)
    if (label === match[0]) continue
    const previous = ranges.at(-1)
    if (previous && start < previous[1]) {
      previous[1] = Math.max(previous[1], end)
      previous[2] = '[hidden]'
    } else ranges.push([start, end, label])
  }
  let cursor = 0
  let masked = ''
  for (const [start, end, label] of ranges) {
    masked += text.slice(cursor, start) + label
    cursor = end
  }
  return masked + text.slice(cursor)
}

test('#2476 the assignment rule masks exactly what it masked before, in one pass and when rescanned', () => {
  const [assignment] = CREDENTIALS.at(-1)
  const compare = line => {
    assert.equal(line.replace(assignment, '$1[hidden]'), line.replace(BEFORE_2476, '$1[hidden]'),
      `replacement for ${JSON.stringify(line)}`)
    assert.equal(overlappingAssignmentMask(line, assignment), overlappingAssignmentMask(line, BEFORE_2476),
      `overlapping scan for ${JSON.stringify(line)}`)
  }
  const keys = [
    'api_key', 'api-key', 'apikey', 'authorization', 'x-api-key', 'x-auth-token',
    'x-amz-security-token', 'proxy-authorization', 'password', 'passwd', 'pwd', 'secret',
    ...['auth', 'access', 'refresh', 'id'].flatMap(stem => ['_', '-', ''].map(join => made(stem, join, 'token'))),
    ...['_', '-', ''].map(join => made('client', join, 'secret')),
    ...['_', '-', ''].map(join => made('private', join, 'key')),
  ]
  const prefixes = [
    '', 'my_', 'MY_', '9_', 'a.b-c_', 'OPENAI_', 'config.payments.stripe.',
    'service_'.repeat(3), 'stage.'.repeat(4), 'a-'.repeat(30), 'my',
    'a__', 'a..b.', 'a.-b_', '-a_', '_', '.', 'a"b_', 'a_b"c_',
    made('password', '=', '123456', '}-a_'), made('password', '=', '123456', '"a_'),
    'password-', 'x-', 'proxy-', 'client_', 'é_', '😀',
  ]
  const quotes = [
    ['', '', '', ''], ['"', '"', '', ''], ["'", "'", '', ''], ['', '', '"', '"'],
    ['', '', "'", "'"], ['"', "'", "'", '"'], ["'", '"', '"', "'"],
    ['"', '"', '"', '"'], ["'", "'", "'", "'"],
  ]
  const joins = ['=', ':', ' = ', ': ', '\t=', '-', '']
  const longValues = ['abcdef', 'abcdefgh', 'abc=def', made('before=', 'secret', '=', 'abcdefgh')]
  const shortValues = ['abcde', 'ab=cd']
  const tails = ['', ',tail', '}tail', '"tail', "'tail", ' tail', made(' ', 'other_password', '=', '123456')]
  let fixture = 0
  for (const key of keys) {
    const mixed = key.replace(/[a-z]/g, (letter, index) => index % 2 === 0 ? letter.toUpperCase() : letter)
    for (const spelling of [key, key.toUpperCase(), mixed]) {
      for (const prefix of prefixes) {
        for (let sample = 0; sample < 5; sample++, fixture++) {
          const [openKey, closeKey, openValue, closeValue] = quotes[fixture % quotes.length]
          const values = fixture % 2 === 0 ? longValues : shortValues
          const value = values[Math.floor(fixture / 2) % values.length]
          compare(made(openKey, prefix, spelling, closeKey, joins[fixture % joins.length],
            openValue, value, closeValue, tails[fixture % tails.length]))
        }
      }
    }
  }

  const pieces = [
    ...prefixes, ...keys, ...joins, ...longValues, ...shortValues, ...tails,
    '"', "'", 'café', '日本語', '😀', made('x-api-key', ': ', '123456'), made('password', '=', '123456'),
    made('client_secret', '=', 'abcdefgh'), made('proxy-authorization', ': ', 'abcdefghijkl'),
  ]
  const separators = ['', ' ', '.', '_', '-']
  let seed = 2476
  const random = size => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return (seed >>> 0) % size
  }
  for (let i = 0; i < 2048; i++) {
    const parts = Array.from({ length: 1 + random(6) }, () => pieces[random(pieces.length)])
    const prefix = (i % 4 === 0 ? 'service_' : 'stage.').repeat(random(24))
    const keyValue = made(prefix, keys[random(keys.length)], '=', longValues[random(longValues.length)])
    const body = i % 2 === 0 ? keyValue : parts.join(separators[random(separators.length)])
    compare(made('before ', body, ' after'))
  }
})

test('#2476 prefixed and quoted assignments keep their labels and mask only long values', () => {
  const cases = [
    ['my_api_key', '=', 'abcdefgh'],
    ['config.payments.stripe.client_secret', '=', 'abcdefghijkl', ' # still visible'],
    ['mysecret', '=', 'abcdefgh'],
    ['"MY_PASSWORD"', ': "', 'hunter2hunter2', '"'],
    ['a__password', '=', 'abcdefgh'],
    ['-a_password', '=', 'abcdefgh'],
    ['password-api_key', '=', 'abcdefgh'],
    ['X-Api-Key', ': ', 'abcdef'],
    ["'id-token'", " : '", 'eyX123456', "'"],
  ]
  for (const [key, join, value, tail = ''] of cases) {
    assert.equal(redactText(made(key, join, value, tail)), made(key, join, '[hidden]', tail))
  }
  const short = made('password', '=', 'abcde')
  assert.equal(redactText(short), short)
})
