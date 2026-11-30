import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { browserGuard } from './browser-guard.js'
import { renderVaultSettings } from './fixtures/vault-settings-render.mjs'

async function layoutCss() {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { SHELL_CSS } from './src/client/styles.js'; export { SECRET_CSS } from './src/client/secret-card.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true, format: 'cjs', platform: 'browser', write: false,
    external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports,
    require: name => name === 'react' ? {} : { MarkdownText: ({ text }) => text },
    document: { activeElement: null, querySelector: () => null, addEventListener() {}, removeEventListener() {} },
    location: { hostname: 'localhost', protocol: 'http:' }, URL, URLSearchParams, AbortController,
  })
  const { SHELL_CSS, SECRET_CSS } = module.exports
  return SHELL_CSS + SECRET_CSS
}

const htmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => htmlEntities[char])

function toHtml(node, selectedValue) {
  if (Array.isArray(node)) return node.map(child => toHtml(child, selectedValue)).join('')
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node !== 'object') return escapeHtml(node)
  const { type, props } = node
  if (type === 'section') {
    // The fixture supplies the title as its first child. Recreate SetSection's card.
    const [title, ...children] = props.children
    return `<section class="bt-set-section"><h3>${toHtml(title)}</h3><div class="bt-set-card">${toHtml(children)}</div></section>`
  }
  const attributes = [
    ['class', props.className], ['role', props.role], ['type', props.type],
    ['placeholder', props.placeholder], ['aria-label', props['aria-label']],
  ].filter(([, value]) => value !== undefined)
    .map(([name, value]) => ` ${name}="${escapeHtml(value)}"`).join('')
  const selected = type === 'option' && selectedValue !== undefined && props.value === selectedValue ? ' selected' : ''
  const opening = `<${type}${attributes}${selected}>`
  if (type === 'input') return opening
  return opening + toHtml(props.children, type === 'select' ? props.value : selectedValue) + `</${type}>`
}

async function openConnectForm(provider, entry) {
  const h = renderVaultSettings({
    roster: { byId: {}, bots: [], secretSourcesPresent: true, secretSources: { providers: [provider], rows: [] } },
    async call(endpoint) {
      assert.equal(endpoint, 'vault-status')
      return { provider, state: 'unauthenticated', connected: false }
    },
    run: promise => promise,
  })
  await h.ready()
  h.button(entry).props.onClick()
  return toHtml(h.render())
}

async function measure(page, credentialLabel) {
  return page.evaluate(label => {
    const box = node => node.getBoundingClientRect().toJSON()
    const form = document.querySelector('.bt-set-card form')
    const card = form.closest('.bt-set-card')
    const bounds = box(card)
    const credentialField = form.querySelector(`input[aria-label="${label}"]`)
    const credential = box(credentialField)
    const [cancel, connect] = ['Cancel', 'Connect'].map(text =>
      box([...form.querySelectorAll('button')].find(button => button.textContent === text)))
    const formStyle = getComputedStyle(form)
    const formBox = box(form)
    const contentLeft = formBox.left + parseFloat(formStyle.borderLeftWidth) + parseFloat(formStyle.paddingLeft)
    const contentRight = formBox.right - parseFloat(formStyle.borderRightWidth) - parseFloat(formStyle.paddingRight)
    const outOfBounds = [...card.querySelectorAll('*')].filter(node => {
      if (!node.getClientRects().length) return false
      const rect = box(node)
      return rect.left < bounds.left - 0.5 || rect.right > bounds.right + 0.5
    }).map(node => node.outerHTML)
    const overlaps = [...card.querySelectorAll('input, select, button')].some(node => {
      if (node === credentialField) return false
      const rect = box(node)
      return rect.top < credential.bottom && rect.bottom > credential.top
    })
    return {
      bounds, credential, cancel, connect, contentRight, outOfBounds, overlaps,
      contentWidth: contentRight - contentLeft,
      fits: card.scrollWidth <= card.clientWidth,
      statusInset: box(card.querySelector('[role="status"]')).left - bounds.left,
      regionWidth: box(form.querySelector('select[aria-label="Region"]')).width,
    }
  }, credentialLabel)
}

test('the Bitwarden connect forms fit wide, narrow and phone Settings panes', async t => {
  const guard = await browserGuard()
  if (guard.skip) return t.skip(guard.skip)
  const css = await layoutCss()
  const browser = await guard.chromium.launch({ executablePath: guard.executablePath, headless: true, args: ['--no-sandbox'] })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))

  for (const [provider, entry, credentialLabel] of [
    ['bitwarden-secrets', 'Import from Bitwarden Secrets Manager', 'Bitwarden Secrets Manager access token'],
    ['bitwarden', 'Import from Bitwarden', 'Bitwarden master password'],
  ]) {
    const html = await openConnectForm(provider, entry)
    for (const [width, height, cardWidth] of [[1000, 800, 640], [1000, 800, 355], [390, 844, 350]]) {
      await t.test(`${provider} at ${cardWidth}px in a ${width}px viewport`, async () => {
        await page.setViewportSize({ width, height })
        await page.setContent(`<!doctype html><style>${css}html,body{margin:0}</style><div style="width:${cardWidth}px">${html}</div>`)
        const seen = await measure(page, credentialLabel)
        const { bounds, credential, cancel, connect } = seen
        assert.ok(seen.fits, 'the card has no horizontal overflow')
        assert.deepEqual(seen.outOfBounds, [], 'every rendered descendant fits inside the card')
        assert.ok(seen.statusInset >= 12, 'status text is inset')
        assert.ok(credential.left - bounds.left >= 12, 'the credential field is inset')
        assert.equal(seen.overlaps, false, 'the credential field sits on its own row')
        assert.ok(credential.width >= seen.contentWidth - 1, 'the credential field fills the form')
        assert.ok(seen.regionWidth < credential.width / 2, 'the Region select stays compact')
        assert.equal(cancel.height, connect.height)
        assert.ok(cancel.width < bounds.width / 2 && connect.width < bounds.width / 2, 'buttons stay compact')
        const sameLine = Math.abs(cancel.top - connect.top) <= 0.5
        assert.ok(sameLine ? cancel.right <= connect.left : cancel.top < connect.top, 'Cancel precedes Connect')
        assert.ok(Math.abs(connect.right - seen.contentRight) <= 0.5, 'Connect is right-aligned')
      })
    }
  }
  assert.deepEqual(errors, [])
})
