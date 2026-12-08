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
      contents: "export { SHELL_CSS } from './src/client/styles.js'; export { SECRET_CSS } from './src/client/secret-card.js'; export { SHEET_CSS } from './src/client/sheet.js'",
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
  const { SHELL_CSS, SECRET_CSS, SHEET_CSS } = module.exports
  return SHELL_CSS + SECRET_CSS + SHEET_CSS
}

async function keyListCss() {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { SHELL_CSS } from './src/client/styles.js'; export { SECRET_CSS } from './src/client/secret-card.js'; export { SHEET_CSS } from './src/client/sheet.js'; export { BOT_SETTINGS_CSS } from './src/client/bot-settings.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true, format: 'cjs', platform: 'browser', write: false,
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports,
    require: name => name === 'react' ? {} : name === 'react-dom' ? { createPortal: node => node } : {},
    document: { activeElement: null, querySelector: () => null, addEventListener() {}, removeEventListener() {} },
    location: { hostname: 'localhost', protocol: 'http:' }, URL, URLSearchParams, AbortController,
  })
  const { SHELL_CSS, SECRET_CSS, SHEET_CSS, BOT_SETTINGS_CSS } = module.exports
  return SHELL_CSS + SECRET_CSS + SHEET_CSS + BOT_SETTINGS_CSS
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
    const heading = title ? `<h3>${toHtml(title)}</h3>` : ''
    return `<section class="bt-set-section ${escapeHtml(props.className ?? '')}">${heading}<div class="bt-set-card">${toHtml(children)}</div></section>`
  }
  const attributes = [
    ['class', props.className], ['role', props.role], ['type', props.type],
    ['placeholder', props.placeholder], ['aria-label', props['aria-label']],
    ['aria-checked', props['aria-checked']], ['title', props.title],
    ['width', props.width], ['height', props.height], ['viewBox', props.viewBox],
  ].filter(([, value]) => value !== undefined)
    .map(([name, value]) => ` ${name}="${escapeHtml(value)}"`).join('')
  const selected = type === 'option' && selectedValue !== undefined && props.value === selectedValue ? ' selected' : ''
  const open = type === 'dialog' ? ' open' : ''
  const opening = `<${type}${attributes}${selected}${open}>`
  if (type === 'input') return opening
  return opening + toHtml(props.children, type === 'select' ? props.value : selectedValue) + `</${type}>`
}

async function openConnectForm(provider, title) {
  const h = renderVaultSettings({
    roster: { byId: {}, bots: [], secretSourcesPresent: true, secretSources: { providers: [provider], rows: [] } },
    async call(endpoint) {
      assert.equal(endpoint, 'vault-status')
      return { provider, state: 'unauthenticated', connected: false }
    },
    run: promise => promise,
  })
  await h.openProvider(title)
  h.button('Connect').props.onClick()
  return toHtml(h.render())
}

async function measure(page, credentialLabel) {
  return page.evaluate(label => {
    const box = node => node.getBoundingClientRect().toJSON()
    const form = document.querySelector('.bt-sheet .bt-set-card form')
    const card = form.closest('.bt-set-card')
    const bounds = box(card.closest('dialog'))
    const credentialField = form.querySelector(`input[aria-label="${label}"]`)
    const credential = box(credentialField.closest('.bt-q-field') ?? credentialField)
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
      bounds, credential, cancel, connect, contentLeft, outOfBounds, overlaps,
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

  for (const [provider, title, credentialLabel] of [
    ['bitwarden-secrets', 'Bitwarden Secrets Manager', 'Bitwarden Secrets Manager access token'],
    ['bitwarden', 'Bitwarden', 'Bitwarden master password'],
  ]) {
    const html = await openConnectForm(provider, title)
    for (const [width, height, cardWidth] of [[1000, 800, 640], [1000, 800, 355], [390, 844, 350]]) {
      await t.test(`${provider} at ${cardWidth}px in a ${width}px viewport`, async () => {
        await page.setViewportSize({ width, height })
        await page.setContent(`<!doctype html><style>${css}html,body{margin:0}.bt-sheet{max-width:${cardWidth}px}</style><body data-bt-motion="quiet">${html}</body>`)
        const seen = await measure(page, credentialLabel)
        const { bounds, credential, cancel, connect } = seen
        assert.ok(seen.fits, 'the card has no horizontal overflow')
        assert.deepEqual(seen.outOfBounds, [], 'every rendered descendant fits inside the card')
        assert.ok(seen.statusInset >= 12, 'status text is inset')
        assert.ok(credential.left - bounds.left >= 12, 'the credential field is inset')
        assert.equal(seen.overlaps, false, 'the credential field sits on its own row')
        assert.ok(credential.width >= seen.contentWidth - 1, 'the credential field fills the form')
        assert.ok(seen.regionWidth >= seen.contentWidth - 1, 'the Region select fills its own row')
        assert.equal(cancel.height, connect.height)
        assert.ok(cancel.width < bounds.width / 2 && connect.width < bounds.width / 2, 'buttons stay compact')
        const sameLine = Math.abs(cancel.top - connect.top) <= 0.5
        assert.ok(sameLine ? cancel.right <= connect.left : cancel.top < connect.top, 'Cancel precedes Connect')
        assert.ok(Math.abs(cancel.left - seen.contentLeft) <= 0.5, 'the buttons start at the left inset')
      })
    }
  }
  assert.deepEqual(errors, [])
})

async function openManagerKeys(longName) {
  const provider = 'bitwarden-secrets'
  const proof = { identity: 'bws:fixture', registration: 'fixture', generation: 1 }
  const projects = [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }]
  const items = {
    alpha: [{ id: 'copied', name: 'copied', copies: ['COPIED'] }, { id: 'long', name: longName },
      { id: 'edit', name: 'editing' }, { id: 'taken', name: 'taken' }],
    beta: [{ id: 'other', name: 'other' }],
  }
  const h = renderVaultSettings({
    roster: { byId: {}, bots: [], secretSourcesPresent: true,
      secrets: [{ name: 'COPIED', purpose: 'Saved purpose', importedFrom: 'source' }, { name: 'TAKEN' }],
      secretSources: { providers: [provider], rows: [],
        store: { teamTag: 'team', storeId: 'store', storeRev: 'revision',
          sources: [{ id: 'source', provider: 'bitwarden-secrets', count: 1, updatedAt: 1 }] } } },
    async call(endpoint, payload) {
      if (endpoint === 'vault-status') return { ...proof, provider, state: 'unlocked', connected: true, connection: proof.identity }
      assert.equal(endpoint, 'vault-items')
      return payload.project === undefined ? { ...proof, projects, items: [] } : { ...proof, items: items[payload.project] }
    },
    run: promise => promise,
  })
  await h.openProvider('Bitwarden Secrets Manager')
  h.button('Import from Bitwarden Secrets Manager').props.onClick()
  await h.ready()
  const taken = h.find(node => node.type === 'button' && node.props.role === 'switch' && node.props['aria-label'] === 'TAKEN')
  await taken.props.onClick()
  h.input('Rename EDITING').props.onClick()
  assert.equal(h.find(node => node.props.role === 'group' && node.props['aria-label'] === 'COPIED'), undefined, 'the imported key is not listed')
  return toHtml(h.render())
}

async function measureManagerKeys(page, longName) {
  return page.evaluate(name => {
    const box = node => node.getBoundingClientRect().toJSON()
    const textBox = node => {
      const range = document.createRange()
      range.selectNodeContents(node)
      return box(range)
    }
    const rows = [...document.querySelectorAll('.bt-connector')]
    const card = rows[0].closest('.bt-set-card')
    const bounds = box(card)
    const descendants = [...card.querySelectorAll('*')].filter(node => node.getClientRects().length)
    return {
      bounds,
      fits: card.scrollWidth <= card.clientWidth,
      overflow: descendants.filter(node => {
        const rect = box(node)
        return rect.left < bounds.left - 0.5 || rect.right > bounds.right + 0.5
      }).map(node => node.outerHTML),
      rows: rows.map(row => {
        const title = row.querySelector('.bt-connector-name, input[aria-label="Key name"]')
        const description = row.querySelector('input[aria-label="What it is for"]')
        const toggle = row.querySelector('[role="switch"]')
        const alert = row.querySelector('[role="alert"]')
        return {
          row: box(row), head: box(row.querySelector('.bt-connector-head')), tile: box(row.querySelector('.bt-connector-mark')),
          column: box(row.querySelector('.bt-connector-text')), title: box(title), description: box(description), toggle: box(toggle),
          on: toggle.getAttribute('aria-checked') === 'true',
          editing: title.tagName === 'INPUT', long: toggle.getAttribute('aria-label') === name,
          alert: alert && textBox(alert),
        }
      }),
    }
  }, longName)
}

test('Secrets Manager key rows keep their switch and fields inside wide, narrow and phone panes', async t => {
  const guard = await browserGuard()
  if (guard.skip) return t.skip(guard.skip)
  const css = await keyListCss()
  const longName = 'A_'.repeat(32)
  const html = await openManagerKeys(longName)
  const browser = await guard.chromium.launch({ executablePath: guard.executablePath, headless: true, args: ['--no-sandbox'] })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))

  for (const [width, height, cardWidth] of [[1000, 800, 640], [1000, 800, 355], [390, 844, 350]]) {
    await t.test(cardWidth + 'px card in a ' + width + 'px viewport', async () => {
      await page.setViewportSize({ width, height })
      await page.setContent('<!doctype html><style>' + css + 'html,body{margin:0}.bt-sheet{max-width:' + cardWidth + 'px}</style><body data-bt-motion="quiet">' + html + '</body>')
      const seen = await measureManagerKeys(page, longName)
      assert.equal(seen.rows.length, 4)
      assert.ok(seen.fits, 'the card has no horizontal overflow')
      assert.deepEqual(seen.overflow, [], 'every descendant fits inside the card')
      assert.equal(seen.rows.filter(row => row.on).length, 0)
      assert.equal(seen.rows.filter(row => row.editing).length, 1)
      assert.equal(seen.rows.filter(row => row.long).length, 1)
      assert.equal(seen.rows.filter(row => row.alert).length, 1)
      for (const { row, head, tile, column, title, description, toggle, long, alert } of seen.rows) {
        assert.ok(tile.left >= seen.bounds.left + 12)
        assert.ok(Math.abs(toggle.right - (row.right - 12)) <= 0.5)
        assert.equal(toggle.width, 36)
        const centre = (toggle.top + toggle.bottom) / 2
        assert.ok(centre >= head.top && centre <= head.bottom)
        assert.ok(title.bottom <= description.top + 0.5)
        assert.ok(Math.abs(title.left - description.left) <= 0.5)
        assert.ok(description.width >= column.width - 1)
        if (long) {
          assert.ok(title.left >= column.left - 0.5 && title.right <= column.right + 0.5)
          if (cardWidth < 400) assert.ok(title.height > 20, 'the long key wraps in narrow panes')
        }
        if (alert) assert.ok(alert.left >= column.left - 0.5, 'the alert text starts inside the text column')
      }
    })
  }
  assert.deepEqual(errors, [])
})
