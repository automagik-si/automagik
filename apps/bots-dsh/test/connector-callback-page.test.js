import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { sendCallbackPage } from '../src/host/connectors/callback-page.js'

const success = { kind: 'success', title: 'Signed in', message: 'Signed in — you can close this tab and go back to Omni.' }
const mailSuccess = { ...success, message: 'Signed in — you can close this tab.' }
const mailError = { kind: 'error', title: 'Sign-in incomplete', message: 'Google sign-in did not finish — go back to Omni and try again.' }

function render(options = success) {
  const response = {}
  sendCallbackPage({
    writeHead(status, headers) { Object.assign(response, { status, headers }) },
    end(html) { response.html = html },
  }, options)
  return response
}

test('callback pages show the Stage Clay Card and the matching status icon and copy', () => {
  for (const options of [success, mailSuccess, mailError]) {
    const { html, status } = render(options)
    assert.equal(status, 200)
    assert.ok(html.includes(`<title>${options.title}</title>`))
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/)
    assert.match(html, /<main class="card" aria-labelledby="page-title">/)
    assert.match(html, /<p class="eyebrow">Connector sign-in<\/p>/)
    assert.ok(html.includes(`<h1 id="page-title">${options.title}</h1>`))
    const statusPanel = /<div class="status" data-kind="(success|error)">([\s\S]*?)<\/div>/.exec(html)
    assert.ok(statusPanel)
    assert.equal(statusPanel[1], options.kind)
    assert.match(statusPanel[2], /<svg\b[^>]*aria-hidden="true">/)
    assert.ok(statusPanel[2].includes(options.kind === 'success' ? 'd="m8.5 12 2.3 2.4 4.7-4.8"' : 'd="M12 8v4m0 4h.01"'))
    assert.ok(statusPanel[2].includes(`<p>${options.message}</p>`))
    assert.match(html, /background: var\(--st-stage\)/)
    assert.match(html, /background: var\(--st-paper\)/)
    assert.match(html, /@media \(prefers-color-scheme: dark\)/)
    assert.match(html, /\.status\[data-kind="success"\] \{ --status-ink: var\(--st-ok\); \}/)
    assert.match(html, /\.status\[data-kind="error"\] \{ --status-ink: var\(--st-bad\); \}/)
  }
})

test('callback pages use fresh CSP nonces and have no executable or external content', () => {
  const nonces = new Set()
  for (const options of [success, mailSuccess, mailError]) {
    const { headers, html } = render(options)
    const styles = [...html.matchAll(/<style([^>]*)>/g)]
    assert.equal(styles.length, 1)
    const nonce = /^ nonce="([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})"$/.exec(styles[0][1])?.[1]
    assert.ok(nonce)
    nonces.add(nonce)
    assert.deepEqual(headers, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
      'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; frame-ancestors 'none'`,
    })
    assert.doesNotMatch(html, /<script\b|\s(?:style|on\w+)=|@import\b|url\(|https?:\/\/|(?:href|src|srcset|action)="(?!data:)/i)
  }
  assert.equal(nonces.size, 3)
})

test('callback pages embed the verbatim dark and light Automagik brand lockups', () => {
  const { html } = render()
  const lockups = /<picture>\s*<source media="\(prefers-color-scheme: dark\)" srcset="data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)">\s*<img class="lockup" src="data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)" alt="Automagik">\s*<\/picture>/.exec(html)
  assert.ok(lockups)
  for (const [index, theme] of ['cream', 'ink'].entries()) {
    const file = new URL(`../../../docs/brand/logo/lockups/automagik-lockup-three-colours-${theme}-header.svg`, import.meta.url)
    assert.deepEqual(Buffer.from(lockups[index + 1], 'base64'), readFileSync(file))
  }
})

test('callback pages escape title and message text and reject unknown status values', () => {
  const text = `</title><script>alert(1)</script> & "'`
  const escaped = '&#60;/title&#62;&#60;script&#62;alert(1)&#60;/script&#62; &#38; &#34;&#39;'
  const { html } = render({ kind: 'error', title: text, message: text })
  assert.ok(html.includes(`<title>${escaped}</title>`))
  assert.ok(html.includes(`<h1 id="page-title">${escaped}</h1>`))
  assert.ok(html.includes(`<p>${escaped}</p>`))
  assert.doesNotMatch(html, /<script\b/i)
  for (const kind of ['constructor', 'error" onclick="alert(1)', null]) {
    assert.throws(() => render({ ...success, kind }), /Unknown callback status/)
  }
})
