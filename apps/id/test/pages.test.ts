// The owner's pages (pages/sign-in.html, pages/consent.html) against PAGES-CONTRACT.md.
//
// Three layers:
//  1. Files: same-origin only, no inline code, only the contract's endpoints, nothing stored
//     or logged. Always runs.
//  2. A real Chromium on the real Worker (Miniflare, D1, the pages as its static assets) with
//     a virtual authenticator: create a passkey, sign in, allow, cancel, and the WhatsApp
//     message, sent to the service as its own receiver gets it.
//  3. Every state of both pages with the service's answers scripted, each checked for its
//     words, console errors, the calls it made and sideways overflow at 390 and 320 wide.
//
// Layers 2 and 3 need playwright-core (a dev dependency here) and a Chromium
// (`node node_modules/playwright-core/cli.js install chromium`); without one they are skipped,
// unless ID_PAGES_BROWSER=required, as CI sets it. ID_PAGES_CHROME names another Chromium.
// ID_PAGES_SHOTS=<folder> also writes a picture of every state at 1440 and 390, light and
// dark (and at 320, light), with an INDEX.md and a recording of the WhatsApp flow at phone
// width; ID_PAGES_ONLY=<text,text> keeps the states whose name holds one.
import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import type { Response as BrowserResponse, Route } from 'playwright-core';
import { migrate } from './migrations';
import { clientSeedSQL } from '../scripts/client-seed';
import { FRESH_SIGN_IN_MS } from '../src/passkeys';
import { admissions, TEST_ISSUER } from './admission';
import { avatarUploads } from './avatar-fixtures';
import { googleAuthorization, googleConfig, googleProvider } from './google-provider';

const CONTRACT = [
  '/api/id/config', '/api/auth/get-session', '/api/auth/sign-out',
  '/api/auth/oauth2/public-client-prelogin', '/api/auth/oauth2/continue', '/api/auth/oauth2/consent',
  '/api/auth/passkey/generate-authenticate-options', '/api/auth/passkey/verify-authentication',
  '/api/auth/passkey/generate-register-options', '/api/auth/passkey/verify-registration',
  '/api/auth/passkey/recover/generate-register-options', '/api/auth/passkey/recover/verify-registration',
  '/api/auth/whatsapp/start', '/api/auth/whatsapp/status', '/api/auth/sign-in/social',
  '/api/id/device/claim', '/api/id/device/approve', '/api/id/device/deny', '/api/id/app',
];
const GOOGLE_ACCOUNT_ROUTES = [
  '/api/auth/callback/google', '/api/auth/google/link', '/api/auth/google/unlink',
  '/api/auth/passkey/add/generate-register-options', '/api/auth/passkey/add/verify-registration',
  '/api/auth/passkey/account/list',
  '/api/id/account/methods', '/api/id/locale',
];
const PAGES = ['sign-in', 'consent', 'device', 'signed-in'] as const;
const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
const read = (name: string) => readFile(resolve('pages', name), 'utf8');

describe('pages: files', () => {
  test('the page script calls only endpoints the page contract names', async () => {
    const contract = await readFile('PAGES-CONTRACT.md', 'utf8');
    for (const path of CONTRACT) expect(contract, path).toContain(path);
    const script = await read('id.js');
    const called = [...script.matchAll(/['"`](\/api\/[^'"`?]*)/g)].map(match => match[1]);
    expect(called.length).toBeGreaterThan(8);
    for (const path of called) expect(CONTRACT, path).toContain(path);
    // Google uses one checked endpoint. Keep the local navigation allowlist literal.
    const others = [...script.matchAll(/['"`](\/[a-z][^'"`\s]*)/g)].map(match => match[1])
      .filter(path => !path.startsWith('/api/'));
    expect([...new Set(others)].sort()).toEqual([
      '/account', '/device', '/device?user_code=${encodeURIComponent(code)}', '/o/oauth2/v2/auth',
      '/sign-in?${oauthQuery}', '/sign-in?return_to=${encodeURIComponent(here)}',
    ]);
    // The exact device return still carries at most one code.
    expect(script).toContain(String.raw`/^\/device(?:\?user_code=[A-Za-z0-9-]{1,32})?$/.test(back)`);
  });

  test.each(['id.js', 'i18n.js'])('the page script %s stores nothing, logs nothing and writes no markup', async file => {
    const script = await read(file);
    for (const banned of ['localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'console.',
      'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function',
      'redirect_uri', 'http://', 'https://']) {
      expect(script.includes(banned), banned).toBe(false);
    }
  });

  test('pages load only files of their own, with no inline script or style', async () => {
    const css = await read('id.css');
    const loaded = new Set<string>();
    for (const match of css.matchAll(/url\(\s*["']?([^"')]+)/g)) loaded.add(match[1]);
    expect(css.includes('@import')).toBe(false);
    for (const page of PAGES) {
      const html = await read(`${page}.html`);
      expect(html, page).toContain(`<body data-page="${page}">`);
      expect(html, page).toMatch(/Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'/);
      expect(html.match(/<script\b[^>]*>/g), page).toEqual(['<script src="/i18n.js" defer>', '<script src="/id.js" defer>']);
      expect(/<style\b|\sstyle=|\son[a-z]+=|javascript:/i.test(html), page).toBe(false);
      expect(/type="(email|password)"|autocomplete="[^"]*(email|password)/i.test(html), page).toBe(false);
      // Nothing is typed on these pages, no phone number and no sign-in code: only the device page
      // has one field, for the code a terminal shows, and no form to submit it anywhere.
      expect(html.match(/<(input|textarea|select|form)\b[^>]*>/gi) ?? [], page).toEqual(page === 'device' ?
        ['<input class="code-field" id="user-code" type="text" inputmode="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="40" placeholder="XXXX-XXXX">'] : []);
      for (const match of html.matchAll(/\s(?:src|href)="([^"]+)"/g)) loaded.add(match[1]);
    }
    expect(loaded.size).toBeGreaterThan(5);
    for (const path of loaded) {
      expect(path.startsWith('/') && !path.startsWith('//'), path).toBe(true);
      expect(existsSync(resolve('pages', path === '/account#ways-in' ? 'account.html' : path.slice(1))), path).toBe(true);
    }
  });

  // Without this the browser layers below skip in CI and nobody notices.
  test('Genie is the approved whole figure, and no head-only Genie file is left', async () => {
    const strip = await readFile(resolve('pages/assets/genie-faces.webp'));
    const approved = '9df7083cca4a14afc804875b87d9f9cdd18c032f725084f2424434e502bac926';
    expect(createHash('sha256').update(strip).digest('hex')).toBe(approved);
    // Seven cells of 192 x 208 side by side; a lossless WebP holds its size in its header.
    expect(strip.toString('latin1', 0, 4) + strip.toString('latin1', 8, 16)).toBe('RIFFWEBPVP8L');
    const bits = strip.readUInt32LE(21);
    expect([(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1]).toEqual([7 * 192, 208]);
    // The folder holds this one Genie file and nothing else that could be an older one.
    expect((await readdir(resolve('pages/assets'))).sort()).toEqual([
      'LICENSES.md', 'OFL-DMSans.txt', 'OFL-Manrope.txt', 'automagik-lockup-three-colours-cream-header.svg',
      'automagik-lockup-three-colours-ink-header.svg', 'dm-sans-latin.woff2', 'genie-faces.webp', 'icon.png',
      'manrope-latin.woff2', 'omni-faces.webp',
    ]);
    const notes = await read('assets/LICENSES.md');
    expect(notes).toContain(`SHA-256 \`${approved}\``);
    expect(notes).toContain('The earlier head-only Genie is retired and no file of it is left here.');
    const css = await read('id.css');
    expect(css).toContain('[data-who="genie"] .pet,[data-who="omni"] .pal{aspect-ratio:192/208;background-image:url("/assets/genie-faces.webp")}');
    expect([...css.matchAll(/genie[\w-]*\.(?:webp|png|svg)/g)].map(match => match[0])).toEqual(['genie-faces.webp']);
  });

  test('the logo is the approved set\'s lockup, unchanged, on both pages, and the old capitals are gone', async () => {
    const notes = await read('assets/LICENSES.md');
    const files = ['automagik-lockup-three-colours-ink-header.svg', 'automagik-lockup-three-colours-cream-header.svg'];
    // Each file is the set's, byte for byte: its digest is the one recorded beside its source.
    const pinned = new Map([...notes.matchAll(/^\| `([^`]+)` \| `([^`]+)` \| `([0-9a-f]{64})` \|$/gm)].map(match => [match[1], match[3]]));
    expect([...pinned.keys()]).toEqual(files);
    for (const [file, colour] of [[files[0], '#3c3049'], [files[1], '#f3e9dd']]) {
      const svg = await readFile(resolve('pages/assets', file));
      expect(createHash('sha256').update(svg).digest('hex'), file).toBe(pinned.get(file));
      // One box for both, the letters' tone in the file's colour, and nothing that could load
      // or run. What the file draws is pinned only by its digest, so a newer set is a file swap.
      const text = svg.toString('utf8');
      expect(text.startsWith(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -186 1632.34 264" role="img" aria-label="Automagik" color="${colour}">`), file).toBe(true);
      expect(/<script|<foreignObject|<image|<text|href=|url\((?!#)/i.test(text), file).toBe(false);
    }
    // One picture on each page: ink letters on the light page, cream on the dark one.
    const logo = '<header class="brand"><picture><source media="(prefers-color-scheme: dark)" srcset="/assets/automagik-lockup-three-colours-cream-header.svg">'
      + '<img src="/assets/automagik-lockup-three-colours-ink-header.svg" width="1632" height="264" alt="Automagik"></picture></header>';
    for (const page of PAGES) {
      const html = await read(`${page}.html`);
      expect(html.split(logo).length, page).toBe(2);
      expect(html.match(/<(?:img|source|picture)\b/g), page).toEqual(['<picture', '<source', '<img']);
      expect(/wordmark/i.test(html), page).toBe(false);
    }
    expect(existsSync(resolve('pages/assets/wordmark.webp'))).toBe(false);
    // Sized by the triskle's height as on the site (32 px in a wide window, 26 on a phone,
    // 23 under 360 px), and no rule draws on the logo.
    const css = await read('id.css');
    expect(css).toContain('.brand{--mark:26px;order:-1;display:flex;justify-content:center}\n.brand picture{display:contents}\n.brand img{display:block;width:auto;height:calc(var(--mark)*264/222)}\n');
    expect([...css.matchAll(/\n\s*\.brand\{--mark:(\d+)px/g)].map(match => Number(match[1]))).toEqual([26, 23, 32]);
    for (const [rule] of css.matchAll(/[^{}]*\.brand[^{}]*\{[^}]*\}/g)) expect(/filter|shadow|stroke|opacity|transform|scale|rotate|animation|transition|background|object-/.test(rule), rule).toBe(false);
    expect(/wordmark/i.test(css)).toBe(false);
  });

  test('the CI job runs the browser tests', async () => {
    const workflow = await readFile(resolve('..', '..', '.github', 'workflows', 'ci.yml'), 'utf8');
    const job = workflow.slice(workflow.indexOf('\n  id:\n'), workflow.indexOf('\n  privacy:\n'));
    expect(job).toContain('working-directory: apps/id');
    expect(job).toMatch(/\n {6}ID_PAGES_BROWSER: required\n/);
    expect(job).toMatch(/playwright-core\/cli\.js install --with-deps chromium/);
    expect(job.indexOf('install --with-deps chromium')).toBeLessThan(job.indexOf('bun run test'));
  });

  test('the account page keeps the approved lockup and loads only its own external code', async () => {
    const [html, js, css, signIn] = await Promise.all([
      read('account.html'), read('account.js'), read('account.css'), read('sign-in.html'),
    ]);
    const meta = /<meta http-equiv="Content-Security-Policy"[^>]+>/;
    const brand = /<header class="brand">.*?<\/header>/;
    expect(html.match(meta)?.[0]).toBe(signIn.match(meta)?.[0].replace("img-src 'self';", "img-src 'self' data:;"));
    expect(html.match(brand)?.[0]).toBe(signIn.match(brand)?.[0]);
    expect(html.match(/<script\b[^>]*>/g)).toEqual(['<script src="/i18n.js" defer>', '<script src="/account.js" defer>']);
    expect(html.match(/<input\b[^>]*>/g)).toEqual([
      '<input type="file" id="avatar-file" accept="image/png,image/jpeg,image/webp" hidden>',
    ]);
    expect(html.match(/<link rel="stylesheet"[^>]*>/g)).toEqual([
      '<link rel="stylesheet" href="/id.css">', '<link rel="stylesheet" href="/account.css">',
    ]);
    expect(html).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=|javascript:/i);
    expect(css).not.toMatch(/@import|url\s*\(/i);
    expect(css).not.toMatch(/\.brand\b/);
    expect([...html.matchAll(/(?:src|href|srcset)="([^"]+)"/g)].map(match => match[1]))
      .toEqual(['/assets/icon.png', '/id.css', '/account.css', '/i18n.js', '/account.js',
        '/assets/automagik-lockup-three-colours-cream-header.svg',
        '/assets/automagik-lockup-three-colours-ink-header.svg', '/sign-in?return_to=/account']);
    expect(html + js + css).not.toMatch(
      /localStorage|sessionStorage|indexedDB|document\.cookie|console\.|innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|https?:\/\//);
    expect([...new Set([...js.matchAll(/['"](\/api\/[^'"]+)['"]/g)].map(match => match[1]))].sort())
      .toEqual(['/api/auth/get-session', '/api/auth/google/link', '/api/auth/google/unlink',
        '/api/auth/passkey/account/list',
        '/api/auth/passkey/add/generate-register-options',
        '/api/auth/passkey/add/verify-registration',
        '/api/auth/passkey/generate-authenticate-options',
        '/api/auth/passkey/verify-authentication',
        '/api/auth/sign-out', '/api/id/account/methods', '/api/id/avatar', '/api/id/config', '/api/id/locale']);
  });

  // Run the shipped declarations in isolation and give them a controlled clock and timezone.
  async function calculation(file: string, name: string, context = {}) {
    const script = ts.createSourceFile(file, await read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    let declaration: ts.FunctionDeclaration | undefined;
    function visit(node: ts.Node) {
      if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node;
      ts.forEachChild(node, visit);
    }
    visit(script);
    expect(declaration, name).toBeDefined();
    return runInNewContext(`(${declaration!.getText(script)})`, context);
  }

  const ast = async (file: string) =>
    ts.createSourceFile(file, await read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const everyNode = (node: ts.Node, visit: (node: ts.Node) => void) => {
    visit(node);
    ts.forEachChild(node, child => everyNode(child, visit));
  };
  const dictionary = async () => {
    let table: ts.ObjectLiteralExpression | undefined;
    everyNode(await ast('i18n.js'), node => {
      if (ts.isVariableDeclaration(node) && node.name.getText() === 'PHRASES') table = node.initializer as ts.ObjectLiteralExpression;
    });
    const keys = table!.properties.map(entry => (entry.name as ts.StringLiteral).text);
    return { keys, phrases: runInNewContext(`(${table!.getText()})`) as Record<string, string[]> };
  };

  test('every phrase on the pages has a Portuguese and a Spanish translation, and none is left over', async () => {
    const { keys, phrases } = await dictionary();
    expect(new Set(keys).size, 'a phrase listed twice').toBe(keys.length);
    const holes = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
    for (const [phrase, translations] of Object.entries(phrases)) {
      expect(translations, phrase).toHaveLength(2);
      for (const text of translations) {
        expect(text.trim(), phrase).toBe(text);
        expect(text, phrase).not.toBe('');
        expect(holes(text), `${phrase} -> ${text}`).toEqual(holes(phrase));
      }
    }
    const used = new Set<string>();
    // What the HTML says itself. Names stay as they are, and each language is called by its own name.
    const names = ['Automagik', 'Automagik ID', 'English', 'Português', 'Español'];
    for (const page of [...PAGES, 'account']) {
      const html = (await read(`${page}.html`)).replace(/<!--[^]*?-->|<noscript>[^]*?<\/noscript>/g, '');
      const texts = [...html.matchAll(/>([^<>]+)</g), ...html.matchAll(/\s(?:aria-label|alt|title)="([^"]*)"/g)]
        .map(match => match[1].trim()).filter(text => /\p{L}/u.test(text));
      expect(texts.length, page).toBeGreaterThan(5);
      for (const text of texts.filter(text => !names.includes(text))) {
        expect(keys, `${page}.html`).toContain(text);
        used.add(text);
      }
      // Without JavaScript the pages still say so in the three languages.
      expect([...(await read(`${page}.html`)).matchAll(/<p lang="([^"]+)">[^<]+<\/p>/g)].map(match => match[1]), page)
        .toEqual(['en', 'pt-BR', 'es']);
    }
    // What the scripts say: always a whole phrase given to `t`, and no prose outside it.
    // Compared or stored in English: the first name of an account and a passkey's own name.
    // The rest are browsers, systems and a key on the keyboard.
    const kept = ['Automagik user', 'Security key or phone', ...names,
      'Edge', 'Firefox', 'Chrome', 'Safari', 'Android', 'Mac', 'Windows', 'Linux', 'Enter'];
    for (const file of ['id.js', 'account.js']) {
      everyNode(await ast(file), node => {
        if (ts.isCallExpression(node) && node.expression.getText() === 't') {
          expect(ts.isStringLiteral(node.arguments[0]), `${file}: ${node.getText()}`).toBe(true);
          const phrase = (node.arguments[0] as ts.StringLiteral).text;
          expect(keys, file).toContain(phrase);
          used.add(phrase);
          return;
        }
        const text = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) ? node.text : '';
        const spoken = ts.isCallExpression(node.parent ?? node) && (node.parent as ts.CallExpression).expression.getText() === 't';
        // An Error's own message is for the code that catches it; the pages never show one.
        if (!spoken && !ts.isNewExpression(node.parent ?? node) && /^[A-Z][a-z’]+(?:[ .…!?]|$)|[’…]/.test(text)) {
          expect(kept, `${file}: prose outside t()`).toContain(text);
        }
      });
    }
    expect(keys.filter(key => !used.has(key)), 'a phrase no page says').toEqual([]);
  });

  test('first-key guidance uses only the browser backup state', async () => {
    const savedLocation = await calculation('id.js', 'savedLocation');
    const data = new Uint8Array(37);
    const credential = (length = 37) => ({ response: { getAuthenticatorData: () => data.slice(0, length).buffer } });
    data[32] = 0x08;
    expect(savedLocation(credential())).toBe('device');
    data[32] = 0x18;
    expect(savedLocation(credential())).toBe('synced');
    expect(savedLocation(credential(36))).toBe('unknown');
    expect(savedLocation({ response: {} })).toBe('unknown');
    expect(savedLocation({ response: { getAuthenticatorData() { throw new Error(); } } })).toBe('unknown');
  });

  test('Ways in uses original session time and the correct prompt margin', async () => {
    const freshSession = await calculation('account.js', 'freshSession');
    const now = Date.parse('2026-12-09T12:00:00Z');
    const atAge = (age: number) => new Date(now - age).toISOString();
    expect(freshSession(atAge(279999), 20000, now)).toBe(true);
    expect(freshSession(atAge(280000), 20000, now)).toBe(false);
    expect(freshSession(atAge(290000), 0, now)).toBe(true);
    expect(freshSession(atAge(300000), 0, now)).toBe(false);
    expect(freshSession(atAge(-1), 0, now)).toBe(false);
    for (const timestamp of [null, '', 'invalid', {}]) expect(freshSession(timestamp, 0, now)).toBe(null);
  });

  test('passkey rows use a local date in the page\'s language and optional device name', async () => {
    const passkeyDate = await calculation('account.js', 'passkeyDate', { Intl: {
      // A plain function, like the real one: callable with `new` (the page's way) and without.
      DateTimeFormat: function (locale: string, options: Intl.DateTimeFormatOptions) {
        return new Intl.DateTimeFormat(locale, { ...options, timeZone: 'America/Sao_Paulo' });
      },
    } });
    const passkeyName = await calculation('account.js', 'passkeyName');
    expect(passkeyDate('2026-12-10T00:30:00Z')).toBe('9 Dec 2026');
    expect(passkeyDate('2026-12-10T00:30:00Z', 'pt-BR')).toMatch(/^9 .*dez.* 2026$/);
    expect(passkeyDate(null)).toBe('');
    expect(passkeyDate('never')).toBe('');
    expect(passkeyName('cross-platform', 'unknown')).toBe('Security key or phone');
    expect(passkeyName('platform', 'Mozilla/5.0 (Macintosh) Chrome/143.0 Safari/537.36')).toBe('Chrome on Mac');
    expect(passkeyName('platform', 'Unknown Browser')).toBe(undefined);
  });

  test('the approved Ways and saved rules follow the shared cascade', async () => {
    const css = await read('id.css');
    for (const [first, last] of [['.asks li:nth-child', '.keys li:nth-child'], ['.key-mark{', '.key-plus span,.key-empty{'],
      ['.key-sky{', '.saved-mini{']]) {
      expect(css.indexOf(first), first).toBeGreaterThan(-1);
      expect(css.indexOf(last), last).toBeGreaterThan(css.lastIndexOf(first));
    }
    expect(css).toContain('--saved-pause:4000ms');
    expect(css).toContain('.saved-progress{display:none}');
  });
});

// ---- A browser and a local service ---------------------------------------------------
const required = process.env.ID_PAGES_BROWSER === 'required';
const shots = process.env.ID_PAGES_SHOTS ? resolve(process.env.ID_PAGES_SHOTS) : '';
const only = (process.env.ID_PAGES_ONLY ?? '').split(',').filter(Boolean);
let browser: any;
let browserTried = false;
let browserError: unknown;
let root = '';
let bundle = '';
const worlds: Miniflare[] = [];

async function chromium(): Promise<any> {
  if (browserTried) {
    if (required && browserError) throw browserError;
    return browser;
  }
  browserTried = true;
  try {
    const library = 'playwright-core';
    const { chromium: engine } = await import(/* @vite-ignore */ library);
    browser = await engine.launch({
      executablePath: process.env.ID_PAGES_CHROME || process.env.LANDING_CHROME || undefined,
      args: ['--no-sandbox'],
    });
  } catch (error) {
    browserError = error;
    if (required) throw error;
    browser = null;
  }
  return browser;
}

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}

// The real Worker with the real pages as its static assets, on a local port. `localhost` is
// a secure context, so passkeys work as they do on the deployed origin.
async function world(options: {
  whatsapp?: boolean; google?: Awaited<ReturnType<typeof googleProvider>>;
} = {}) {
  if (!bundle) {
    await mkdir('.wrangler', { recursive: true });
    root = await mkdtemp('.wrangler/test-pages-');
    bundle = resolve(root, 'worker.mjs');
    await build({
      entryPoints: ['src/index.ts'], outfile: bundle, bundle: true, format: 'esm',
      platform: 'browser', target: 'es2022', conditions: ['workerd', 'worker'],
      external: ['node:*', 'cloudflare:*'], logLevel: 'silent',
    });
  }
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  // Sign-up is by invitation: tickets for this world, signed with a key made for it.
  const tickets = await admissions(origin);
  const mf = new Miniflare({
    modules: [{ type: 'ESModule', path: bundle }],
    compatibilityDate: '2025-11-18', compatibilityFlags: ['nodejs_compat'],
    host: '127.0.0.1', port,
    d1Databases: { DB: 'pages-test-identity' }, d1Persist: resolve(await mkdtemp(`${root}/db-`)),
    assets: {
      directory: resolve('pages'), binding: 'PAGES',
      routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: true },
      assetConfig: { html_handling: 'none' },
    },
    outboundService: options.google?.outbound ?? (async () => {
      throw new Error('Unexpected outbound network request');
    }),
    bindings: {
      BETTER_AUTH_URL: origin,
      // Local runs only: a passkey for localhost works on localhost and nowhere else.
      PASSKEY_RP_ID: 'localhost',
      BETTER_AUTH_SECRET: 'test-only-auth-secret-placeholder-never-deployed',
      ADMISSION_KEYS: tickets.keys,
      ADMISSION_ISSUER: TEST_ISSUER,
      // The service's own test values: with both set, it offers WhatsApp.
      ...(options.google ? {
        ...googleConfig, WORKSPACE_CONNECTIONS_URL: 'https://connections.example/',
      } : {}),
      ...(options.whatsapp ? { WHATSAPP_RECEIVING_NUMBER: RECEIVING, OMNI_INBOUND_TOKEN: INBOUND_TOKEN } : {}),
    },
  });
  worlds.push(mf);
  await mf.ready;
  const db = await mf.getD1Database('DB');
  await migrate(db);
  const seed = clientSeedSQL(digest('test-only-cloud-client-secret-never-deployed')).split(';').filter(Boolean);
  const thirdParty = db.prepare(`INSERT INTO oauthClient
    (id, clientId, name, applicationType, tokenEndpointAuthMethod, redirectUris,
     scopes, grantTypes, responseTypes, skipConsent, requirePKCE)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
    'test-third-party', 'test-third-party', 'Example third party', 'web', 'none',
    JSON.stringify(['https://third.example.com/callback']),
    JSON.stringify(['openid', 'profile']), JSON.stringify(['authorization_code']),
    JSON.stringify(['code']), 0, 1,
  );
  await db.batch([...seed.map(sql => db.prepare(sql)), thirdParty]);
  // A message as the service's receiver gets it from WhatsApp: server to server, never from
  // a page. The answer is the reply the sender gets, or null when the service stays silent.
  const send = async (from: string, text: string): Promise<string | null> => {
    const response = await fetch(`${origin}/api/omni/inbound`, {
      method: 'POST',
      headers: { authorization: `Bearer ${INBOUND_TOKEN}`, 'x-omni-event-id': randomUUID(), 'content-type': 'application/json' },
      body: JSON.stringify({ timestamp: Date.now(), payload: { from, externalId: randomUUID(), content: { text } } }),
    });
    return response.status === 200 ? ((await response.json()) as { reply: string }).reply : null;
  };
  // An invitation link: the address with a fresh admission ticket in its fragment.
  const invite = async (address: string) => `${address}#ticket=${await tickets.mint()}`;
  const recover = async (sub: string) => `${origin}/sign-in#recover=${await tickets.mint({ use: 'recover', sub })}`;
  return { origin, db, send, invite, recover };
}
// The local workerd closes an idle connection after about 5 s. A GET that reuses it at that moment
// fails with ECONNRESET ("socket hang up"), the one error Playwright's maxRetries retries.
const RETRY_RESET = { maxRetries: 1 };
const RECEIVING = '15555550100';
const INBOUND_TOKEN = 'test-only-inbound-token-placeholder-not-deployed';

afterEach(async () => {
  await Promise.all(worlds.splice(0).map(mf => mf.dispose()));
});

afterAll(async () => {
  await browser?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

// What a page did: console errors, script errors and every request it made.
function watch(page: any) {
  const seen = { errors: [] as string[], requests: [] as string[] };
  page.on('console', (message: any) => {
    if (message.type() === 'error') seen.errors.push(`${message.text()} ${message.location()?.url ?? ''}`);
  });
  page.on('pageerror', (error: Error) => seen.errors.push(`pageerror ${error.message}`));
  page.on('request', (request: any) => seen.requests.push(`${request.method()} ${request.url()}`));
  return seen;
}
// Every request stays on the service's origin and is a page, one of its files or a contract
// endpoint. `exits` are the addresses the service itself sent the browser to.
function expectOnlyContract(seen: { requests: string[] }, origin: string, exits: string[] = []) {
  for (const entry of seen.requests) {
    const raw = entry.slice(entry.indexOf(' ') + 1);
    if (exits.some(exit => raw.startsWith(exit))) continue;
    const url = new URL(raw);
    expect(url.origin, entry).toBe(origin);
    const fine = PAGES.some(page => url.pathname === `/${page}`) || url.pathname === '/id.css' ||
      url.pathname === '/id.js' || url.pathname === '/i18n.js' || url.pathname.startsWith('/assets/') ||
      /^\/avatars\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(url.pathname) ||
      CONTRACT.includes(url.pathname) ||
      ['/account', '/account.js', '/account.css', ...GOOGLE_ACCOUNT_ROUTES].includes(url.pathname);
    expect(fine, entry).toBe(true);
  }
}
// The browser reports a refused call as a console error; nothing else may be one.
function expectErrors(seen: { errors: string[] }, refusedCalls = 0) {
  const other = seen.errors.filter(error => !/^Failed to load resource/.test(error));
  expect(other).toEqual([]);
  expect(seen.errors.length, seen.errors.join('\n')).toBe(refusedCalls);
}
const heading = (page: any) => page.locator('#title').innerText().then((text: string) => text.replace(/\s+/g, ' ').trim());
const said = (page: any) => page.locator('#say').innerText().then((text: string) => text.replace(/\u00a0/g, ' '));
// The Google-only screen is no part of the card: the page hides every [data-view] part and leaves
// the Google offer after its slot. So `google` is the view with no part shown and that offer shown.
const shownPart = '#card [data-view]:not([hidden])';
const googleOnly = '#card:not(:has([data-view]:not([hidden]))) #google-offer:not([hidden])';
const viewAt = (page: any, name: string) =>
  page.locator(name === 'google' ? googleOnly : `#card [data-view="${name}"]:not([hidden])`);
const view = (page: any): Promise<string> => page.locator(`${shownPart}, ${googleOnly}`)
  .evaluate((node: HTMLElement) => node.dataset.view ?? 'google');
const onPhone = (page: any): Promise<boolean> => page.evaluate(`matchMedia('(hover: none) and (pointer: coarse)').matches`);

// ---- The QR code, read back the way a phone's camera would ---------------------------
// From the module grid to the text: the format word, the fixed marks, the mask, the block
// layout and every check word are verified against the standard, not against the page.
function readCode(grid: boolean[][]): { text: string; version: number; mask: number } {
  const size = grid.length;
  const version = (size - 17) / 4;
  if (!Number.isInteger(version) || version < 1 || version > 10) throw new Error(`QR size ${size}`);
  const at = (x: number, y: number) => (grid[y][x] ? 1 : 0);
  const first = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  const second: number[][] = [];
  for (let i = 0; i < 8; i++) second.push([size - 1 - i, 8]);
  for (let i = 0; i < 7; i++) second.push([8, size - 7 + i]);
  const word = (spots: number[][]) => spots.reduce((value, [x, y], i) => value | at(x, y) << i, 0);
  const format = word(first) ^ 0x5412;
  if (format !== (word(second) ^ 0x5412)) throw new Error('QR format copies differ');
  let rest = format;
  for (let i = 14; i >= 10; i--) if (rest >> i & 1) rest ^= 0x537 << (i - 10);
  if (rest !== 0) throw new Error('QR format check');
  if (!at(8, size - 8)) throw new Error('QR dark module');
  if (format >> 13 !== 0) throw new Error('QR level is not M');
  const mask = format >> 10 & 7;
  const fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if ((x < 9 && y < 9) || (x >= size - 8 && y < 9) || (x < 9 && y >= size - 8) || x === 6 || y === 6) fixed[y][x] = true;
    if (version >= 7 && ((x >= size - 11 && y < 6) || (y >= size - 11 && x < 6))) fixed[y][x] = true;
  }
  if (version >= 2) {
    const count = Math.floor(version / 7) + 2;
    const step = Math.ceil((size - 13) / (count * 2 - 2)) * 2;
    const centres = [6];
    for (let i = count - 2; i >= 0; i--) centres.push(size - 7 - i * step);
    for (const cy of centres) for (const cx of centres) {
      if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        fixed[cy + dy][cx + dx] = true;
        if (grid[cy + dy][cx + dx] !== (Math.max(Math.abs(dx), Math.abs(dy)) !== 1)) throw new Error('QR alignment mark');
      }
    }
  }
  for (let i = 8; i < size - 8; i++) {
    if (grid[6][i] !== (i % 2 === 0) || grid[i][6] !== (i % 2 === 0)) throw new Error('QR timing');
  }
  for (const [fx, fy] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
    for (let dy = 0; dy < 7; dy++) for (let dx = 0; dx < 7; dx++) {
      if (grid[fy + dy][fx + dx] !== (Math.max(Math.abs(dx - 3), Math.abs(dy - 3)) !== 2)) throw new Error('QR finder');
    }
  }
  if (version >= 7) {
    let value = 0;
    for (let i = 0; i < 18; i++) {
      const bit = at(size - 11 + i % 3, Math.floor(i / 3));
      if (bit !== at(Math.floor(i / 3), size - 11 + i % 3)) throw new Error('QR version copies differ');
      value |= bit << i;
    }
    let left = value;
    for (let i = 17; i >= 12; i--) if (left >> i & 1) left ^= 0x1f25 << (i - 12);
    if (value >> 12 !== version || left !== 0) throw new Error('QR version word');
  }
  // The standard's masks, by row i and column j.
  const masked = [
    (i: number, j: number) => (i + j) % 2 === 0, (i: number) => i % 2 === 0, (_: number, j: number) => j % 3 === 0,
    (i: number, j: number) => (i + j) % 3 === 0, (i: number, j: number) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
    (i: number, j: number) => (i * j) % 2 + (i * j) % 3 === 0, (i: number, j: number) => ((i * j) % 2 + (i * j) % 3) % 2 === 0,
    (i: number, j: number) => ((i + j) % 2 + (i * j) % 3) % 2 === 0,
  ][mask];
  const bits: number[] = [];
  let up = true;
  for (let column = size - 1; column > 0; column -= 2) {
    if (column === 6) column--;
    for (let n = 0; n < size; n++) {
      const y = up ? size - 1 - n : n;
      for (const x of [column, column - 1]) if (!fixed[y][x]) bits.push(at(x, y) ^ (masked(y, x) ? 1 : 0));
    }
    up = !up;
  }
  const words: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) words.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  // Level M: the data words of each block, and the check words every block carries.
  const layout: [number[], number][] = [[[], 0], [[16], 10], [[28], 16], [[44], 26], [[32, 32], 18], [[43, 43], 24],
    [[27, 27, 27, 27], 16], [[31, 31, 31, 31], 18], [[38, 38, 39, 39], 22], [[36, 36, 36, 37, 37], 22], [[43, 43, 43, 43, 44], 26]];
  const [sizes, checks] = layout[version];
  if (words.length !== sizes.reduce((sum, n) => sum + n + checks, 0)) throw new Error(`QR has ${words.length} words`);
  const blocks: number[][] = sizes.map(() => []);
  let next = 0;
  for (let i = 0; i < Math.max(...sizes); i++) sizes.forEach((n, b) => { if (i < n) blocks[b].push(words[next++]); });
  for (let i = 0; i < checks; i++) blocks.forEach(block => block.push(words[next++]));
  // Every block is a multiple of the generator: all its syndromes are zero.
  const exp: number[] = [];
  const log: number[] = [];
  for (let i = 0, x = 1; i < 255; i++) { exp[i] = x; log[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
  for (const block of blocks) {
    for (let k = 0; k < checks; k++) {
      let sum = 0;
      block.forEach((value, j) => { if (value) sum ^= exp[(log[value] + k * (block.length - 1 - j)) % 255]; });
      if (sum !== 0) throw new Error('QR check words');
    }
  }
  const stream = blocks.flatMap((block, b) => block.slice(0, sizes[b])).map(value => value.toString(2).padStart(8, '0')).join('');
  if (stream.slice(0, 4) !== '0100') throw new Error('QR mode');
  const wide = version < 10 ? 8 : 16;
  const length = parseInt(stream.slice(4, 4 + wide), 2);
  const bytes: number[] = [];
  for (let i = 0; i < length; i++) bytes.push(parseInt(stream.slice(4 + wide + i * 8, 12 + wide + i * 8), 2));
  return { text: new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes)), version, mask };
}
// The picture of the code on the page, pixel by pixel: dark modules on a light ground, in
// either colour scheme, or a camera would not read it.
async function scanned(page: any): Promise<string> {
  const picture: Buffer = await page.locator('#qr-code').screenshot();
  const reader = await page.context().newPage();
  const rows: string[] = await reader.evaluate(`(async () => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(picture.toString('base64'))}), c => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const pen = new OffscreenCanvas(image.width, image.height).getContext('2d');
    pen.drawImage(image, 0, 0);
    const { data, width, height } = pen.getImageData(0, 0, image.width, image.height);
    const rows = [];
    for (let y = 0; y < height; y++) {
      let row = '';
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * 4;
        row += (data[at] * 299 + data[at + 1] * 587 + data[at + 2] * 114) / 1000 < 128 ? '1' : '0';
      }
      rows.push(row);
    }
    return rows;
  })()`);
  await reader.close();
  const inked = rows.map((row, y) => ({ y, from: row.indexOf('1'), to: row.lastIndexOf('1') })).filter(row => row.from >= 0);
  expect(inked.length, 'the code is drawn').toBeGreaterThan(20);
  const top = inked[0].y;
  const bottom = inked[inked.length - 1].y;
  const left = Math.min(...inked.map(row => row.from));
  const right = Math.max(...inked.map(row => row.to));
  // The first dark run of the top row is the corner mark's edge, seven modules: the code's
  // size is the one a QR code can have (21, 25, ... 57) that fits that best.
  const module = rows[top].slice(left).indexOf('0') / 7;
  const size = [21, 25, 29, 33, 37, 41, 45, 49, 53, 57]
    .reduce((best, n) => (Math.abs((right - left + 1) / n - module) < Math.abs((right - left + 1) / best - module) ? n : best));
  expect(Math.abs((bottom - top) - (right - left)), 'the code is square').toBeLessThanOrEqual(1);
  // Light all round it, at least two modules, inside the picture.
  expect(Math.min(top, left, rows.length - 1 - bottom, rows[0].length - 1 - right), 'quiet zone').toBeGreaterThanOrEqual(Math.floor(module * 2) - 1);
  const pitch = (right - left + 1) / size;
  const grid = Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) =>
    rows[Math.floor(top + (y + 0.5) * pitch)][Math.floor(left + (x + 0.5) * pitch)] === '1'));
  return readCode(grid).text;
}

describe('pages: the real Worker and its static files', () => {
  test('a page answers only at its own address; its .html file is never served directly', async () => {
    const { origin } = await world();
    for (const page of [...PAGES, 'account']) {
      const served = await fetch(`${origin}/${page}?state=opaque`);
      expect(served.status, page).toBe(200);
      expect(await served.text(), page).toBe(await read(`${page}.html`));
      expect(served.headers.get('x-frame-options'), page).toBe('DENY');
      expect(served.headers.get('referrer-policy'), page).toBe('no-referrer');
      expect(served.headers.get('cache-control'), page).toBe('no-store');
      for (const direct of [`/${page}.html`, `/${page}.html?state=opaque`, `/${page}%2Ehtml`,
        `/${page}.HTML`, `/${page}.html/`]) {
        const response = await fetch(`${origin}${direct}`, { redirect: 'manual' });
        expect(response.status, direct).toBe(404);
        expect(await response.text(), direct).toBe('Not found');
      }
    }
    for (const file of ['/id.css', '/id.js', '/i18n.js', '/account.css', '/account.js', '/assets/genie-faces.webp',
      '/assets/omni-faces.webp', '/assets/manrope-latin.woff2']) {
      expect((await fetch(`${origin}${file}`)).status, file).toBe(200);
    }
    for (const method of ['GET', 'HEAD']) {
      const entry = await fetch(origin, { method, redirect: 'manual' });
      expect(entry.status).toBe(302);
      expect(entry.headers.get('location')).toBe('/account');
      expect(entry.headers.get('cache-control')).toBe('no-store');
    }
  });
});

// The exact policy PAGES-CONTRACT.md names; every answer carries it and the others.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
  "font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; " +
  "base-uri 'none'; object-src 'none'";
function secured(response: Response, label: string) {
  expect(response.headers.get('x-content-type-options'), label).toBe('nosniff');
  expect(response.headers.get('strict-transport-security'), label).toBe('max-age=31536000; includeSubDomains');
  expect(response.headers.get('referrer-policy'), label).toBe('no-referrer');
  expect(response.headers.get('x-frame-options'), label).toBe('DENY');
  const csp = response.headers.get('content-security-policy');
  expect(csp, label).toBe(CSP);
  expect(/unsafe-/i.test(csp ?? ''), label).toBe(false);
}

describe('security headers', () => {
  test('security headers on every answer: pages, files, .html, API, well-known, unknown', async () => {
    const { origin } = await world();
    const routes: [string, RequestInit, number][] = [
      ['/sign-in?state=opaque', {}, 200], ['/consent', {}, 200], ['/account', {}, 200],
      ['/robots.txt', {}, 200],
      ['/account.html', {}, 404],
      ['/device?user_code=ABCD-EFGH', {}, 200], ['/signed-in?app=alex-cli', {}, 200],
      ['/device.html', {}, 404], ['/signed-in.html', {}, 404],
      ['/api/id/app?client_id=alex-cli', {}, 200], ['/api/id/app?client_id=FakeBank', {}, 404],
      ['/api/auth/device?user_code=ABCDEFGH', {}, 404], ['/api/id/device/claim', { method: 'POST' }, 403],
      ['/api/auth/device/token', { method: 'POST' }, 404],
      ['/id.css', {}, 200], ['/id.js', {}, 200], ['/i18n.js', {}, 200], ['/assets/genie-faces.webp', {}, 200],
      ['/assets/manrope-latin.woff2', {}, 200], ['/assets/automagik-lockup-three-colours-ink-header.svg', {}, 200],
      ['/sign-in.html', {}, 404], ['/consent.html', {}, 404], ['/assets/missing.png', {}, 404],
      ['/api/auth/get-session', {}, 200], ['/api/auth/jwks', {}, 200], ['/api/id/config', {}, 200],
      ['/api/auth/list-sessions', {}, 401],
      ['/api/auth/revoke-session', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'unknown' }) }, 401],
      ['/api/auth/revoke-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: '{}' }, 401],
      ['/api/auth/oauth2/register', { method: 'POST' }, 404],
      ['/.well-known/openid-configuration', {}, 200],
      ['/.well-known/oauth-authorization-server/api/auth', {}, 200],
      ['/no-such-page', {}, 404], ['/api/no-such-route', {}, 404],
    ];
    for (const [path, init, status] of routes) {
      // HEAD as well where the static files answer it; Better Auth answers HEAD with 404.
      const head = !init.method && !path.startsWith('/api/') && !path.startsWith('/.well-known/');
      for (const method of [init.method ?? 'GET', ...(head ? ['HEAD'] : [])]) {
        const response = await fetch(`${origin}${path}`, { ...init, method, redirect: 'manual' });
        await response.arrayBuffer();
        expect(response.status, `${method} ${path}`).toBe(status);
        secured(response, `${method} ${path}`);
      }
    }
    // The pages keep their own no-store and their HTML type.
    for (const page of PAGES) {
      const response = await fetch(`${origin}/${page}`);
      expect(response.headers.get('content-type'), page).toMatch(/^text\/html/);
      expect(response.headers.get('cache-control'), page).toBe('no-store');
      expect(await response.text(), page).toBe(await read(`${page}.html`));
    }
  });

  test('robots.txt serves crawler directives with security headers and sign-in has meta description', async () => {
    const { origin } = await world();
    const expected = [
      'User-agent: *',
      'Disallow: /api/',
      'Disallow: /oauth2/',
      'Disallow: /consent',
      'Disallow: /device',
      'Disallow: /account',
      'Disallow: /signed-in',
      'Disallow: /avatars/',
      'Allow: /sign-in',
      '',
    ].join('\n');

    const getResponse = await fetch(`${origin}/robots.txt`, { redirect: 'manual' });
    expect(getResponse.status).toBe(200);
    expect(getResponse.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    secured(getResponse, 'GET /robots.txt');
    expect(await getResponse.text()).toBe(expected);

    const headResponse = await fetch(`${origin}/robots.txt`, { method: 'HEAD', redirect: 'manual' });
    expect(headResponse.status).toBe(200);
    expect(headResponse.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    secured(headResponse, 'HEAD /robots.txt');
    expect(await headResponse.text()).toBe('');

    for (const method of ['POST', 'PUT', 'DELETE']) {
      const rejected = await fetch(`${origin}/robots.txt`, { method, redirect: 'manual' });
      expect(rejected.status, `${method} /robots.txt`).toBe(405);
      expect(rejected.headers.get('allow'), `${method} /robots.txt`).toBe('GET, HEAD');
      expect(rejected.headers.get('cache-control'), `${method} /robots.txt`).toBe('no-store');
      secured(rejected, `${method} /robots.txt`);
      await rejected.arrayBuffer();
    }

    const signIn = await fetch(`${origin}/sign-in`, { redirect: 'manual' });
    expect(signIn.status).toBe(200);
    secured(signIn, 'GET /sign-in');
    const html = await signIn.text();
    expect(html).toContain(
      '<meta name="description" content="Sign in to Automagik ID with a passkey or verified account across Automagik and Arca services.">',
    );
    expect(html).toContain('<meta name="robots" content="noindex,nofollow">');
  });

  test('security headers keep Better Auth redirects and cookies as they were', async () => {
    const { origin } = await world();
    const query = new URLSearchParams({
      client_id: 'automagik-desktop', redirect_uri: 'http://127.0.0.1:53001/callback', response_type: 'code',
      scope: 'openid profile', state: 'test-state', nonce: 'test-nonce',
      code_challenge: digest('a'.repeat(64)), code_challenge_method: 'S256',
    });
    const response = await fetch(`${origin}/api/auth/oauth2/authorize?${query}`, { redirect: 'manual' });
    // Better Auth answers with a Location or with {redirect, url}; either still points at the page.
    const body = await response.text();
    const target = response.headers.get('location') ?? JSON.parse(body).url;
    expect([200, 302]).toContain(response.status);
    expect(new URL(target, origin).pathname).toBe('/sign-in');
    expect(new URL(target, origin).searchParams.get('state')).toBe('test-state');
    secured(response, 'authorize');
    // A passkey ceremony sets its challenge cookie; it arrives intact beside the headers.
    const options = await fetch(`${origin}/api/auth/passkey/generate-authenticate-options`, {
      headers: { origin },
    });
    expect(options.status).toBe(200);
    expect(options.headers.getSetCookie().length).toBeGreaterThan(0);
    expect(options.headers.getSetCookie().join('\n')).toMatch(/HttpOnly/i);
    secured(options, 'passkey options');
  });

  test('the pages\' own meta policy is no looser than the header policy', async () => {
    for (const page of PAGES) {
      const html = await read(`${page}.html`);
      const meta = html.match(/Content-Security-Policy" content="([^"]+)"/)?.[1] ?? '';
      expect(/unsafe-/i.test(meta), page).toBe(false);
      for (const directive of ["script-src 'self'", "style-src 'self'", "default-src 'none'"]) {
        expect(meta, page).toContain(directive);
      }
    }
  });
});

describe('pages: a real browser on the real Worker', () => {
  const authorize = (origin: string, overrides: Record<string, string> = {}) => `${origin}/api/auth/oauth2/authorize?` +
    new URLSearchParams({
      client_id: 'automagik-desktop', redirect_uri: 'http://127.0.0.1:53001/callback', response_type: 'code',
      scope: 'openid profile', state: 'test-state', nonce: 'test-nonce',
      code_challenge: digest('a'.repeat(64)), code_challenge_method: 'S256', ...overrides,
    });
  const third = { client_id: 'test-third-party', redirect_uri: 'https://third.example.com/callback' };
  const exits = ['http://127.0.0.1:53001/callback', 'https://third.example.com/callback'];

  async function visitor(origin: string, address: string, device: Record<string, unknown> = {}, pause = 0) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, extraHTTPHeaders: { 'cf-connecting-ip': address }, ...device,
    });
    const page = await context.newPage();
    // The products' own callbacks are not part of this service: answer them here.
    for (const exit of exits) {
      await page.route(`${exit}**`, async (route: any) => {
        if (pause) await new Promise(done => setTimeout(done, pause));
        await route.fulfill({ contentType: 'text/plain', body: 'product' });
      });
    }
    const devtools = await context.newCDPSession(page);
    await devtools.send('WebAuthn.enable');
    const addAuthenticator = async () => (await devtools.send('WebAuthn.addVirtualAuthenticator', { options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true,
    } })).authenticatorId as string;
    const authenticatorId = await addAuthenticator();
    const seen = watch(page);
    const enter = [`GET ${origin}/api/auth/oauth2/authorize`];
    const check = (refusedCalls = 0, extraExits: string[] = []) => {
      const requests = seen.requests.filter(entry => !enter.some(start => entry.startsWith(start)));
      expectOnlyContract({ requests }, origin, [...exits, ...extraExits]);
      expectErrors(seen, refusedCalls);
      seen.errors.length = 0;
      seen.requests.length = 0;
    };
    const landed = async (exit: string) => {
      await page.waitForURL((url: URL) => url.href.startsWith(exit));
      return new URL(page.url()).searchParams;
    };
    return { context, page, check, landed, devtools, authenticatorId, addAuthenticator };
  }

  test('Google sign-in and account controls follow configuration in Chromium', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const disabled = await world();
    const off = await visitor(disabled.origin, '192.0.2.70');
    try {
      await off.page.goto(`${disabled.origin}/sign-in`);
      await off.page.getByRole('button', { name: 'Continue with a passkey' }).waitFor();
      expect(await off.page.locator('#use-google').isHidden()).toBe(true);
    } finally {
      await off.context.close();
    }
    const google = await googleProvider();
    const { origin, db, invite } = await world({ google });
    await db.prepare(`INSERT INTO enterprise_domain (domain, createdAt, updatedAt)
      VALUES ('northwind.example', 0, 0)`).run();
    const { context, page, check } = await visitor(origin, '192.0.2.71');
    try {
      await page.route(googleAuthorization + '?*', async (route: Route) => {
        const callback = await google.callback(new URL(route.request().url()));
        await route.fulfill({ status: 302, headers: { location: callback.href } });
      });
      await page.goto(await invite(`${origin}/sign-in`));
      const signIn = page.getByRole('button', { name: 'Continue with Google' });
      await signIn.waitFor();
      expect(await signIn.isVisible()).toBe(true);
      // Create the passkey account first, then link Google through the real callback and D1.
      await page.locator('#create-passkey').click();
      await page.locator('#sign-out').waitFor();
      await page.goto(`${origin}/account`);
      const workspace = page.getByRole('link', { name: 'Connect Workspace apps' });
      await workspace.waitFor();
      expect(await workspace.getAttribute('href')).toBe('https://connections.example/');
      expect(await workspace.getAttribute('rel')).toBe('noopener noreferrer');
      expect(await workspace.getAttribute('target')).toBe('_blank');
      const connect = page.getByRole('button', { name: 'Connect Google' });
      const disconnect = page.getByRole('button', { name: 'Disconnect Google' });
      const createdAt = await db.prepare('SELECT createdAt FROM session')
        .first<string | number>('createdAt');
      const setCreatedAt = db.prepare('UPDATE session SET createdAt = ?');
      await setCreatedAt.bind(Date.now() - FRESH_SIGN_IN_MS).run();
      await connect.click();
      await page.getByText('Sign in again with a passkey before connecting Google.').waitFor();
      await setCreatedAt.bind(createdAt).run();
      await connect.click();
      await page.getByText('Google connected.').waitFor();
      expect(await page.locator('#say').innerText()).toBe('Google connected.');
      const linked = await db.prepare('SELECT userId FROM account WHERE providerId = ?')
        .bind('google').first<string>('userId');
      expect(linked === await db.prepare('SELECT userId FROM session').first('userId')).toBe(true);
      expect(await page.locator('#connect-google').isHidden()).toBe(true);
      const googleStatus = page.locator('#google-status');
      await expect.poll(() => googleStatus.innerText()).toBe('Google connected · northwind.example');
      const setEnabled = db.prepare('UPDATE enterprise_domain SET enabled = ?');
      await setEnabled.bind(0).run();
      await page.reload();
      await expect.poll(() => googleStatus.innerText()).toBe('Google connected');
      await setEnabled.bind(1).run();
      await db.prepare("UPDATE account SET domainVerifiedAt = 0 WHERE providerId = 'google'").run();
      await page.reload();
      await expect.poll(() => googleStatus.innerText()).toBe('Google connected');
      await setCreatedAt.bind(Date.now() - FRESH_SIGN_IN_MS).run();
      await disconnect.click();
      await page.getByText('Sign in again before disconnecting Google.').waitFor();
      await setCreatedAt.bind(createdAt).run();
      await disconnect.click();
      await page.getByText('Google disconnected.').waitFor();
      expect(await connect.isVisible()).toBe(true);
      check(2, [googleAuthorization]);
    } finally {
      await context.close();
    }
  });

  test('a Google-only user enrolls a passkey on the account page in Chromium', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const google = await googleProvider();
    const { origin, db } = await world({ google });
    await db.prepare(`INSERT INTO enterprise_domain (domain, createdAt, updatedAt)
      VALUES ('northwind.example', 0, 0)`).run();
    const { context, page, check } = await visitor(origin, '192.0.2.72');
    try {
      await page.route(googleAuthorization + '?*', async (route: Route) => {
        const callback = await google.callback(new URL(route.request().url()));
        await route.fulfill({ status: 302, headers: { location: callback.href } });
      });
      await page.goto(`${origin}/sign-in`);
      await page.getByRole('button', { name: 'Continue with Google' }).click();
      await page.getByText('Google connected · northwind.example').waitFor();
      await page.getByText('0 passkeys', { exact: true }).waitFor();
      const sql = 'SELECT id, userId, signInMethod FROM session';
      const original = await db.prepare(sql).first();
      expect(original).toMatchObject({ signInMethod: 'google' });
      await page.locator('#disconnect-google').click();
      await page.getByText('Add a passkey before disconnecting Google.').waitFor();
      await page.locator('#add-key').click();
      await page.getByText('Passkey added.', { exact: false }).waitFor();
      expect(await page.getByText('1 passkey', { exact: true }).isVisible()).toBe(true);
      expect(await db.prepare(sql).first()).toEqual(original);
      await page.getByRole('button', { name: 'Disconnect Google' }).click();
      await page.getByText('Google disconnected.').waitFor();
      expect(await page.locator('#connect-google').isHidden()).toBe(true);
      check(1, [googleAuthorization]);
    } finally {
      await context.close();
    }
  });

  test('fresh backup and stale confirmation add passkeys for the same account in Chromium', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin, db, invite } = await world();
    const { context, page, check, devtools, authenticatorId, addAuthenticator } = await visitor(origin, '192.0.2.73');
    const get = (path: string) => page.request.get(origin + path, RETRY_RESET).then((response: BrowserResponse) => response.json());
    const credentials = (id: string) => devtools.send('WebAuthn.getCredentials', { authenticatorId: id });
    const removeAuthenticator = (id: string) => devtools.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: id });
    try {
      await page.goto(await invite(`${origin}/sign-in`));
      await page.locator('#create-passkey').click();
      await page.locator('#backup-link').click();
      await page.waitForURL(`${origin}/account#ways-in`);
      await page.getByText('You just made your passkey, so this takes one step.').waitFor();
      const original = await get(SESSION);
      expect(Number.isFinite(Date.parse(original.session.createdAt))).toBe(true);
      const enrolled = await credentials(authenticatorId);
      expect(enrolled.credentials.length).toBe(1);

      // The current authenticator is excluded. Registration succeeds on a distinct one.
      await page.locator('#key-plus').click();
      await page.getByText('This device already has your passkey.', { exact: false }).waitFor();
      await removeAuthenticator(authenticatorId);
      const backupId = await addAuthenticator();
      await page.locator('#key-plus').click();
      await page.getByText('Backup saved. You have 2 ways in now!').waitFor();
      expect(await get(SESSION)).toMatchObject({ session: { id: original.session.id }, user: { id: original.user.id } });
      expect(await get(LIST)).toHaveLength(2);
      expect((await credentials(backupId)).credentials.length).toBe(1);

      await db.prepare('UPDATE session SET createdAt = ? WHERE id = ?')
        .bind(Date.now() - FRESH_SIGN_IN_MS - 1000, original.session.id).run();
      await page.reload();
      await page.locator('#add-key').click();
      await page.getByText('First, confirm it’s you with a passkey you already have.').waitFor();
      await page.route(origin + AUTH_VERIFY, async (route: Route) => {
        await removeAuthenticator(backupId);
        await addAuthenticator();
        await route.continue();
      }, { times: 1 });
      const scoped = page.waitForResponse(origin + AUTH_OPTIONS);
      await page.locator('#add-key').click();
      const request = await (await scoped).json();
      // The service spells an id in base64url, DevTools in padded base64: compare the bytes.
      const bytes = (id: string) => Buffer.from(id, 'base64url').toString('hex');
      const first = bytes(enrolled.credentials[0].credentialId);
      expect(first).not.toBe('');
      expect(Array.isArray(request.allowCredentials) && request.allowCredentials.length === 2 &&
        request.allowCredentials.some((entry: { id: string }) => bytes(entry.id) === first)).toBe(true);
      await page.getByText('Passkey saved. You have 3 ways in now!').waitFor();
      const renewed = await get(SESSION);
      expect(renewed.user.id === original.user.id && renewed.session.id !== original.session.id).toBe(true);
      expect(await get(LIST)).toHaveLength(3);
      expect(await db.prepare('SELECT count(*) AS n FROM passkey WHERE userId = ?')
        .bind(original.user.id).first('n')).toBe(3);
      check();
    } finally {
      await context.close();
    }
  }, 60000);

  test('the account page signs in with a real passkey, uploads and removes a profile picture', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin, invite } = await world();
    const { context, page, check } = await visitor(origin, '192.0.2.29', { locale: 'en-GB' });
    // Enroll locally through the invitation flow, then start as a returning visitor.
    const accountUrl = `${origin}/account`;
    try {
      await page.goto(await invite(`${origin}/sign-in`));
      await page.locator('#create-passkey').click();
      await page.locator('#sign-out').waitFor();
      await context.clearCookies();
      check();

      const seen = watch(page);
      const checkLayout = async () => {
        for (const colorScheme of ['light', 'dark']) {
          await page.emulateMedia({ colorScheme });
          for (const width of [1440, 390, 320]) {
            await page.setViewportSize({ width, height: 844 });
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
              `${colorScheme} at ${width}px`).toBe(true);
          }
        }
      };
      await page.goto(accountUrl);
      const signIn = page.getByRole('link', { name: 'Sign in' });
      await signIn.waitFor();
      await checkLayout();
      await signIn.click();
      await page.locator('#use-passkey').click();
      await page.waitForURL(accountUrl);

      const choose = page.getByRole('button', { name: 'Choose photo' });
      const file = page.locator('#avatar-file');
      await choose.waitFor();
      expect(await page.locator('#account-name').innerText()).toBe('Automagik user');
      expect(await page.locator('#avatar-monogram').innerText()).toBe('A');
      expect(await page.locator('#avatar-image').isHidden()).toBe(true);
      await checkLayout();
      const chooser = page.waitForEvent('filechooser');
      const endpoint = `${origin}/api/id/avatar`;
      const uploaded = page.waitForResponse((response: BrowserResponse) =>
        response.url() === endpoint && response.request().method() === 'PUT');
      await choose.click();
      await (await chooser).setFiles('test/fixtures/avatar.png');
      const response = await uploaded;
      expect(response.status()).toBe(200);
      expect(response.request().headers()['content-type']).toBe('image/png');
      expect(response.request().postDataBuffer()).toEqual(await readFile('test/fixtures/avatar.png'));
      await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#avatar-image')!.naturalWidth > 0);
      const imagePath = await page.locator('#avatar-image').getAttribute('src');
      expect(imagePath).toMatch(/^\/avatars\/[0-9a-f-]{36}$/);
      expect(await page.locator('#account-status').innerText()).toBe('Profile picture updated.');
      expect(await page.locator('#avatar-monogram').isHidden()).toBe(true);
      await checkLayout();

      const svg = '<svg onload="alert(1)"></svg>';
      const writes = () => seen.requests.filter(entry => entry === `PUT ${endpoint}`);
      const uploads = writes().length;
      await file.setInputFiles({ name: 'bad.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(svg) });
      await page.getByText('Choose a valid PNG, JPEG or WebP image.').waitFor();
      expect(writes()).toHaveLength(uploads);
      // Bypass the client file check with the signed-in browser's real cookie jar.
      const invalid = await context.request.put(endpoint, { data: svg, headers: {
        origin, 'content-type': 'image/png',
      } });
      expect(invalid.status()).toBe(400);
      expect((await invalid.json()).code).toBe('INVALID_AVATAR');

      await page.reload();
      await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#avatar-image')!.naturalWidth > 0);
      expect(await page.locator('#avatar-image').getAttribute('src')).toBe(imagePath);
      for (const { name, type, image, privateBytes } of await avatarUploads()) {
        if (!privateBytes.length) continue;
        const uploaded = page.waitForResponse((response: { url(): string; request(): { method(): string } }) =>
          response.url() === endpoint && response.request().method() === 'PUT');
        await file.setInputFiles({ name, mimeType: type, buffer: image });
        const response = await uploaded;
        expect(response.status(), name).toBe(200);
        const { picture } = await response.json();
        await page.waitForFunction((url: string) =>
          document.querySelector<HTMLImageElement>('#avatar-image')?.src === url, picture);
        const dimensions: number[] = await page.locator('#avatar-image').evaluate(
          async (avatar: HTMLImageElement) => {
            await avatar.decode();
            return [avatar.naturalWidth, avatar.naturalHeight];
          });
        // Chromium may report the raw WebP dimensions even when EXIF is present.
        if (type === 'image/webp') dimensions.sort((a, b) => a - b);
        expect(dimensions, name).toEqual([2, 3]);
      }
      // The browser's own language was noted at sign-in; the choice is kept across a reload.
      await page.getByRole('button', { name: 'Automatic (English)', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Português', exact: true }).click();
      // The page speaks it at once, and the next page arrives in it whatever the browser asks for.
      await page.getByText('Idioma definido: Português.').waitFor();
      expect(await heading(page)).toBe('Sua conta');
      expect(await page.locator('#account-name').innerText()).toBe('Usuário Automagik');
      expect(await page.title()).toBe('Conta · Automagik ID');
      await checkLayout();
      const served = await page.reload();
      expect(await served!.text()).toContain('<html lang="pt-BR">');
      await page.locator('#language [data-locale="pt-BR"][aria-pressed=true]').waitFor();
      expect(await page.locator('html').getAttribute('lang')).toBe('pt-BR');
      expect(await page.locator('#language-help').innerText()).toContain('Os apps usam isto');
      await page.locator('#language-auto').click();
      await page.getByText('Language set to Automatic (English).').waitFor();
      await page.getByRole('button', { name: 'Remove photo' }).click();
      await page.getByText('Profile picture removed.').waitFor();
      expect(await page.locator('#avatar-image').isHidden()).toBe(true);
      expect(await page.locator('#avatar-monogram').isVisible()).toBe(true);
      expect(await page.getByRole('button', { name: 'Remove photo' }).isHidden()).toBe(true);
      await page.getByRole('button', { name: 'Sign out' }).click();
      await signIn.waitFor();
      expect(await page.locator('#account-status').innerText()).toBe('Signed out.');
      expect(seen.errors).toEqual([]);
      for (const entry of seen.requests) {
        expect(new URL(entry.split(' ')[1]).origin, entry).toBe(origin);
      }
    } finally {
      await context.close();
    }
  }, 60000);

  test.for(['bitmap', 'data URL'])('the account page shrinks an oversized PNG using %s',
    { timeout: 60000 }, async (decoder, { skip }) => {
    if (!(await chromium())) return skip();
    const { origin, db, invite } = await world();
    const { context, page } = await visitor(origin, '192.0.2.30');
    try {
      await page.goto(await invite(`${origin}/sign-in`));
      await page.locator('#create-passkey').click();
      await page.locator('#sign-out').waitFor();
      const png = Buffer.from(await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 1024;
        canvas.height = 640;
        const context = canvas.getContext('2d')!;
        const pixels = context.createImageData(canvas.width, canvas.height);
        let state = 1;
        for (let offset = 0; offset < pixels.data.length; offset += 4) {
          state ^= state << 13;
          state ^= state >>> 17;
          state ^= state << 5;
          pixels.data[offset] = state & 255;
          pixels.data[offset + 1] = (state >>> 8) & 255;
          pixels.data[offset + 2] = (state >>> 16) & 255;
          pixels.data[offset + 3] = offset < 64 * canvas.width * 4 ? 0 : 255;
        }
        context.putImageData(pixels, 0, 0);
        return canvas.toDataURL('image/png').split(',')[1];
      }), 'base64');
      expect(png.length).toBeGreaterThan(300 * 1024);

      if (decoder === 'data URL') {
        await page.addInitScript(() => { Reflect.deleteProperty(window, 'createImageBitmap'); });
      }
      const documentResponse = await page.goto(`${origin}/account`);
      expect(documentResponse.headers()['content-security-policy']).toContain("img-src 'self' data:;");
      expect(await page.evaluate(() => typeof createImageBitmap)).toBe(decoder === 'bitmap' ? 'function' : 'undefined');
      await page.locator('#choose-photo').waitFor();
      const seen = watch(page);
      const endpoint = `${origin}/api/id/avatar`;
      const file = page.locator('#avatar-file');
      const photo = { name: 'large.png', mimeType: 'image/png', buffer: png };
      const uploads: BrowserResponse[] = [];
      page.on('response', (response: BrowserResponse) => {
        if (response.url() === endpoint && response.request().method() === 'PUT') uploads.push(response);
      });
      await file.setInputFiles(photo);
      await page.waitForFunction(() => {
        const status = document.querySelector('#account-status');
        return status?.hasAttribute('data-error') || status?.textContent === 'Profile picture updated.';
      });
      expect(await page.locator('#account-status').innerText()).toBe('Profile picture updated.');
      expect(uploads).toHaveLength(1);
      const [response] = uploads;
      expect(response.status()).toBe(200);
      expect(response.request().headers()['content-type']).toBe('image/webp');
      const sent = response.request().postDataBuffer()!;
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.length).toBeLessThanOrEqual(256 * 1024);

      const { picture } = await response.json();
      const stored = await db.prepare(`SELECT "contentType", length("data") AS bytes
        FROM "user_avatar" WHERE "id" = ?`).bind(picture.split('/').at(-1))
        .first<{ contentType: string; bytes: number }>();
      expect(stored?.contentType).toBe('image/webp');
      expect(stored?.bytes).toBeGreaterThan(0);
      expect(stored?.bytes).toBeLessThanOrEqual(256 * 1024);

      const avatar = page.locator('#avatar-image');
      expect(await avatar.isVisible()).toBe(true);
      expect(await avatar.evaluate(async (image: HTMLImageElement) => {
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0);
        return [image.src, image.naturalWidth, image.naturalHeight, context.getImageData(0, 0, 1, 1).data[3]];
      })).toEqual([picture, 512, 320, 0]);

      const writes = () => seen.requests.filter(entry => entry === `PUT ${endpoint}`);
      expect(writes()).toHaveLength(1);
      await file.setInputFiles({ ...photo, buffer: Buffer.alloc(300 * 1024, 0x41) });
      await page.getByText('Choose a valid PNG, JPEG or WebP image.', { exact: true }).waitFor();
      expect(writes()).toHaveLength(1);
      expect(await page.locator('#choose-photo').isEnabled()).toBe(true);
      expect(seen.errors).toEqual([]);

      // Send an oversized body to the real Worker to exercise the page's HTTP 413 handling.
      await page.route(endpoint, (route: Route) => route.continue({ postData: png }), { times: 1 });
      await file.setInputFiles('test/fixtures/avatar.png');
      await page.getByText('Choose a photo no larger than 256 KiB.', { exact: true }).waitFor();
      expect(uploads.map(upload => upload.status())).toEqual([200, 413]);
      expect(writes()).toHaveLength(2);
      expect(await avatar.getAttribute('src')).toBe(new URL(picture).pathname);
      expectErrors(seen, 1);
    } finally {
      await context.close();
    }
  });

  test('signed-in Create a passkey creates a fresh account and revokes the original session', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin, invite } = await world();
    const { context, page, check, landed } = await visitor(origin, '192.0.2.25');
    try {
      await page.goto(await invite(`${origin}/sign-in`));
      await page.locator('#create-passkey').click();
      await page.locator('#sign-out').waitFor();
      const original = await (await context.request.get(`${origin}/api/auth/get-session`, RETRY_RESET)).json();
      expect(original.user.id).toBeTruthy();
      const originalCookie = (await context.cookies(origin))
        .map((cookie: { name: string; value: string }) => `${cookie.name}=${cookie.value}`).join('; ');
      const readOriginal = () => fetch(`${origin}/api/auth/get-session`, { headers: { cookie: originalCookie } });
      expect((await (await readOriginal()).json() as any).user.id).toBe(original.user.id);
      check();

      await page.goto(await invite(authorize(origin, { prompt: 'login' })));
      await page.locator('#create-passkey').click();
      expect((await landed(exits[0])).get('code')).toBeTruthy();
      const current = await (await context.request.get(`${origin}/api/auth/get-session`, RETRY_RESET)).json();
      expect(current.user.id).not.toBe(original.user.id);
      // A replacement cookie alone would leave the original session replayable.
      expect((await (await readOriginal()).json()) === null).toBe(true);
      check();
    } finally {
      await context.close();
    }
  }, 60000);

  test('passkey account, sign-in, allow, cancel and the ways back in', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin, invite } = await world();
    const { context, page, check, landed } = await visitor(origin, '192.0.2.21');

    // New here: the product's name is the verified one, and one tap makes the account. The
    // invitation's ticket rides the fragment through the provider's redirect.
    await page.goto(await invite(authorize(origin)));
    await page.locator('#create-passkey').waitFor();
    expect(new URL(page.url()).pathname).toBe('/sign-in');
    expect(await heading(page)).toBe('Sign in to Automagik desktop');
    expect(await page.locator('#whatsapp-offer').isHidden()).toBe(true);
    await page.locator('#create-passkey').click();
    let back = await landed(exits[0]);
    expect(back.get('code')).toBeTruthy();
    expect(back.get('state')).toBe('test-state');
    check();

    // Back another day: the same passkey signs in.
    await context.clearCookies();
    await page.goto(authorize(origin));
    await page.locator('#use-passkey').click();
    back = await landed(exits[0]);
    expect(back.get('code')).toBeTruthy();
    check();

    // A product that is not ours asks first: its verified name, what it will see, Allow.
    await page.goto(authorize(origin, third));
    await page.locator('#allow').waitFor();
    expect(new URL(page.url()).pathname).toBe('/consent');
    expect(await heading(page)).toBe('Allow Example third party?');
    expect(await page.locator('#asks strong').allInnerTexts()).toEqual(['Know it’s you', 'See your profile']);
    await page.locator('#allow').click();
    back = await landed(exits[1]);
    expect(back.get('code')).toBeTruthy();
    check();

    // Cancel sends the product a refusal, never a code.
    await page.goto(authorize(origin, { ...third, prompt: 'consent' }));
    await page.locator('#deny').click();
    back = await landed(exits[1]);
    expect(back.get('error')).toBe('access_denied');
    expect(back.has('code')).toBe(false);
    check();

    // The sign-in ran out while the question was open: nothing is sent, sign in again, answer.
    await page.goto(authorize(origin, { ...third, prompt: 'consent' }));
    await page.locator('#allow').waitFor();
    await context.clearCookies();
    await page.reload();
    await page.locator('#sign-in-again').waitFor();
    expect(await heading(page)).toBe('Sign in again');
    await page.locator('#sign-in-again').click();
    await page.locator('#use-passkey').click();
    await page.locator('#allow').click();
    back = await landed(exits[1]);
    expect(back.get('code')).toBeTruthy();
    check();

    // Asked for a fresh sign-in: the passkey is asked again even though a session exists.
    await page.goto(authorize(origin, { prompt: 'login' }));
    await page.locator('#use-passkey').waitFor();
    expect(await view(page)).toBe('passkey');
    await page.locator('#use-passkey').click();
    expect((await landed(exits[0])).get('code')).toBeTruthy();
    check();

    // Asked to create: the new account comes first and resumes with `created`.
    await page.goto(await invite(authorize(origin, { prompt: 'create' })));
    await page.locator('#create-passkey').waitFor();
    expect(await heading(page)).toBe('Create your account for Automagik desktop');
    expect(await page.locator('#card .button.primary:visible').innerText()).toBe('Create a passkey');
    await page.locator('#create-passkey').click();
    expect((await landed(exits[0])).get('code')).toBeTruthy();
    check();

    // Signed in elsewhere meanwhile: carry on with one tap, or pick another account.
    await context.clearCookies();
    await page.goto(authorize(origin));
    await page.locator('#use-passkey').waitFor();
    const request = page.url();
    await page.goto(`${origin}/sign-in`);
    await page.locator('#use-passkey').click();
    await page.locator('#sign-out').waitFor();
    expect(await heading(page)).toBe('You’re signed in');
    await page.goto(request);
    await page.locator('#continue').waitFor();
    expect(await heading(page)).toBe('Continue to Automagik desktop');
    await page.locator('#continue').click();
    expect((await landed(exits[0])).get('code')).toBeTruthy();
    await page.goto(request);
    await page.locator('#switch').click();
    await page.locator('#use-passkey').waitFor();
    expect(await heading(page)).toBe('Sign in to Automagik desktop');
    await page.locator('#use-passkey').click();
    expect((await landed(exits[0])).get('code')).toBeTruthy();
    check();

    // No product asked: signed in, nowhere invented to go, and a way out.
    await page.goto(`${origin}/sign-in`);
    await page.locator('#sign-out').click();
    await page.locator('#use-passkey').waitFor();
    expect(await said(page)).toBe('Signed out.');
    expect(await heading(page)).toBe('Sign in to Automagik');
    check();

    // A changed request is refused by the service; the page says so and offers no way on.
    await page.goto(request.replace('test-state', 'changed-state'));
    await page.locator('[data-view="stop"]:not([hidden])').waitFor();
    expect(await heading(page)).toBe('This link has expired');
    expect(await page.locator('#card button:visible').count()).toBe(0);
    check(1);
    await context.close();
  }, 120000);

  test('a staff recovery link saves a passkey on a new device and signs the account out', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin, invite, recover } = await world();
    const first = await visitor(origin, '192.0.2.41');
    const second = await visitor(origin, '192.0.2.42');
    const other = await visitor(origin, '192.0.2.43');
    const session = async (page: any) => (await page.request.get(`${origin}/api/auth/get-session`, RETRY_RESET)).json();
    try {
      await first.page.goto(await invite(`${origin}/sign-in`));
      await first.page.locator('#create-passkey').click();
      await first.page.locator('#sign-out').waitFor();
      const before = await session(first.page);
      expect(before?.user.id).toBeTruthy();

      await other.page.goto(await invite(`${origin}/sign-in`));
      await other.page.locator('#create-passkey').click();
      await other.page.locator('#sign-out').waitFor();
      const unrelated = await session(other.page);
      expect(unrelated?.user.id).not.toBe(before.user.id);
      await second.context.addCookies(await other.context.cookies());

      await second.page.goto(await recover(before.user.id));
      await second.page.locator('#recover-passkey').waitFor();
      expect(new URL(second.page.url()).hash).toBe('');
      expect(await heading(second.page)).toBe('Recover your account');
      await second.page.locator('#recover-passkey').click();
      await second.page.locator('#use-passkey').waitFor();
      expect(await said(second.page)).toBe('New passkey saved. Use it to sign in again.');
      expect(await session(first.page)).toBeNull();
      expect((await session(second.page)).user.id).toBe(unrelated.user.id);

      const options = second.page.waitForResponse((response: any) =>
        new URL(response.url()).pathname === '/api/auth/passkey/generate-authenticate-options');
      await second.page.locator('#use-passkey').click();
      expect((await (await options).json()).allowCredentials ?? []).toHaveLength(0);
      await second.page.locator('#sign-out').waitFor();
      expect((await session(second.page)).user.id).toBe(before.user.id);
      first.check();
      second.check();
      other.check();
    } finally {
      await first.context.close();
      await second.context.close();
      await other.context.close();
    }
  }, 60000);

  // The WhatsApp way in, with the service's own test settings: the page shows the message,
  // the person sends it from their phone, and only then does the page sign in.
  const begin = async (page: any) => {
    await page.locator('#use-whatsapp').click();
    await page.locator('[data-view="whatsapp"]:not([hidden])').waitFor();
    const code: string = await page.locator('#wa-code').innerText();
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    const link: string = await page.locator('#open-whatsapp').getAttribute('href');
    expect(link).toBe(`https://wa.me/${RECEIVING}?text=Sign%20in%20to%20Automagik%3A%20${code}`);
    expect(await page.locator('#card input').count()).toBe(0);
    return { code, link, message: new URL(link).searchParams.get('text') ?? '' };
  };

  test('WhatsApp: the person sends the message, the page waits and signs in', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin, send, invite } = await world({ whatsapp: true });
    const { context, page, check, landed } = await visitor(origin, '192.0.2.31');

    // Offered under the passkey, which stays the main action. A new number needs an invitation.
    await page.goto(await invite(authorize(origin)));
    await page.locator('#use-whatsapp').waitFor();
    expect(await page.locator('#card .button.primary:visible').innerText()).toBe('Continue with a passkey');
    let { code, link, message } = await begin(page);
    expect(message).toBe(`Sign in to Automagik: ${code}`);
    // On a desk the phone scans the very link the button holds.
    expect(await onPhone(page)).toBe(false);
    expect(await scanned(page)).toBe(link);

    // Opening or scanning proves nothing, and neither does someone else's code.
    await page.waitForTimeout(2600);
    const other = (code[0] === 'A' ? 'B' : 'A') + code.slice(1);
    expect(await send('15555550127', `Sign in to Automagik: ${other}`)).toBe(null);
    await page.waitForTimeout(2600);
    expect(await view(page)).toBe('whatsapp');
    expect(await heading(page)).toBe('Sign in to Automagik desktop');

    // The message, sent: the page signs in by itself and goes back to the product.
    expect(await send('15555550127', message)).toBe('Done. Go back to your browser to finish signing in to Automagik desktop.');
    let back = await landed(exits[0]);
    expect(back.get('code')).toBeTruthy();
    expect(back.get('state')).toBe('test-state');
    check();

    // No product asked: the same proof signs in and stays, with a way out.
    await context.clearCookies();
    await page.goto(`${origin}/sign-in`);
    ({ code, link, message } = await begin(page));
    expect(await send('15555550127', message)).toBe('Done. Go back to your browser to finish signing in to Automagik.');
    await page.locator('#sign-out').waitFor();
    expect(await heading(page)).toBe('You’re signed in');
    // A used message is worth nothing a second time.
    expect(await send('15555550127', message)).toBe(null);
    check();

    // Asked to create: a new sender with an invitation gets a new account and resumes with `created`.
    await page.goto(await invite(authorize(origin, { prompt: 'create' })));
    await page.locator('#use-whatsapp').waitFor();
    expect(await heading(page)).toBe('Create your account for Automagik desktop');
    ({ message } = await begin(page));
    expect(await send('15555550128', message)).toBeTruthy();
    expect((await landed(exits[0])).get('code')).toBeTruthy();
    check();
    await context.close();
  }, 120000);

  test('WhatsApp on a phone: a button opens it, and there is no code to scan', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin, send, invite } = await world({ whatsapp: true });
    const { context, page, check, landed } = await visitor(origin, '192.0.2.32', { hasTouch: true, isMobile: true });
    await page.goto(await invite(authorize(origin)));
    await page.locator('#use-whatsapp').waitFor();
    const { message } = await begin(page);
    expect(await onPhone(page)).toBe(true);
    expect(await page.locator('#qr').isHidden()).toBe(true);
    expect(await page.locator('#card .button.primary:visible').innerText()).toBe('Open WhatsApp');
    expect(await send('15555550129', message)).toBeTruthy();
    expect((await landed(exits[0])).get('code')).toBeTruthy();
    check();
    await context.close();
  }, 60000);

  test.runIf(shots)('a recording of the WhatsApp flow at phone width', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin, send, invite } = await world({ whatsapp: true });
    await mkdir(shots, { recursive: true });
    const { context, page, landed } = await visitor(origin, '192.0.2.33', {
      hasTouch: true, isMobile: true, deviceScaleFactor: 2,
      recordVideo: { dir: await mkdtemp(`${root}/video-`), size: { width: 390, height: 844 } },
    }, 2200);
    await page.goto(await invite(authorize(origin)));
    await page.locator('#use-whatsapp').waitFor();
    await page.waitForTimeout(2200);
    const { message } = await begin(page);
    // The person is in WhatsApp now, pressing send; the page waits.
    await page.waitForTimeout(5200);
    expect(await send('15555550130', message)).toBeTruthy();
    await landed(exits[0]);
    await page.waitForTimeout(600);
    await context.close();
    await page.video().saveAs(resolve(shots, 'whatsapp-flow-390.webm'));
  }, 120000);
});

// ---- Every state, with the service's answers scripted -------------------------------
// `json` may be a function, called when the answer is made; a list of replies is given in
// turn, the last one again for every call after it.
type Reply = { status?: number; json?: unknown; body?: string; headers?: Record<string, string>; hang?: true; drop?: true };
type Prompt = 'pending' | 'cancel' | 'abort' | 'duplicate' | 'ok' | 'none';
interface Scene {
  name: string;
  page: typeof PAGES[number] | 'account';
  destination?: 'account';
  localAvatar?: boolean;
  query?: string;
  /** The address's fragment, such as an invitation's `ticket=…`. */
  hash?: string;
  api?: Record<string, Reply | Reply[]>;
  passkey?: Prompt | { get: Prompt; create: Prompt; flags?: number };
  ways?: { count?: number; skeletons?: number; mood?: string; label?: string; note?: string; status?: string };
  act?: (page: any, calls: Call[]) => Promise<void>;
  title: string;
  say: string;
  /** What the host says instead where the device is a phone. */
  sayOnPhone?: string;
  view: string;
  refused?: number;
  more?: (page: any, calls: Call[]) => Promise<void>;
}
interface Call { path: string; method: string; search: string; body: string; ticket?: string }
const request = (scope: string, extra = '') => `client_id=automagik-cloud&redirect_uri=https%3A%2F%2Fcloud.example.com` +
  `%2Fauth%2Fcallback&response_type=code&scope=${scope}&state=opaque&code_challenge=stub&code_challenge_method=S256` +
  `${extra}&exp=1893456000&ba_iat=1&ba_param=client_id&ba_param=scope&sig=stub`;
const cloud = request('openid+profile');
const account = { session: { id: 'session', userId: 'user' }, user: { id: 'user', name: 'Automagik user' } };
const options = { challenge: 'c3R1Yg', rpId: 'localhost', userVerification: 'required' };
const makeOptions = {
  challenge: 'c3R1Yg', rp: { id: 'localhost', name: 'Automagik ID' },
  user: { id: 'dXNlcg', name: 'Automagik user', displayName: 'Automagik user' },
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
  authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
};
const whatsappOn = { '/api/id/config': { json: { phoneEnabled: false, whatsappEnabled: true } } };
const link = (code: string) => `https://wa.me/15555550100?text=Sign%20in%20to%20Automagik%3A%20${code}`;
const message = (code: string): Reply => ({ json: () => ({ url: link(code), code, expiresAt: Date.now() + 300000 }) });
const pending: Reply = { json: { status: 'pending' } };
const START = '/api/auth/whatsapp/start';
const STATUS = '/api/auth/whatsapp/status';
const waiting = { ...whatsappOn, [START]: message('K7M2QX'), [STATUS]: pending };
const toWaiting = async (page: any, button = '#use-whatsapp') => {
  await page.locator(button).click();
  await page.locator('[data-view="whatsapp"]:not([hidden])').waitFor();
};
const made = (calls: Call[], path: string) => calls.filter(call => call.path === path);
const scanLine = 'Scan the code with your phone, then press send in WhatsApp. I’ll wait right here.';
const openLine = 'Open WhatsApp and press send. I’ll wait right here.';
const ranOut = 'That code ran out. Start again for a new one.';
const passkeyLine = 'A passkey is your fingerprint, face or screen lock. No password.';
const invited = 'ticket=stub.ticket.value';
const recovery = 'recover=stub.recovery.value';
const RECOVERY_OPTIONS = '/api/auth/passkey/recover/generate-register-options';
const RECOVERY_VERIFY = '/api/auth/passkey/recover/verify-registration';
const recoverClick = (page: any) => page.locator('#recover-passkey').click();
// Connect a device: a passkey session, the code's request as the service names it.
const passkeyAccount = { session: { id: 'session', userId: 'user', signInMethod: 'passkey' }, user: { id: 'user', name: 'Automagik user' } };
const namedAccount = { ...passkeyAccount, user: { id: 'user', name: 'Ada Lovelace' } };
const DEVICE = '/api/id/device/claim';
const APPROVE = '/api/id/device/approve';
const DENY = '/api/id/device/deny';
const alexAsks = { json: {
  user_code: 'ABCDEFGH', account: { name: 'Automagik user' }, client_id: 'alex-cli', client_name: 'Alex CLI',
  scope: 'openid profile offline_access', resource: 'https://llm.automagik.si', resource_names: ['Automagik LLM Gateway'],
} };
// The claim names the account that claimed the code.
const alexAsksOf = (name: string) => ({ json: { ...alexAsks.json, account: { name } } });
const deviceSignedIn = { '/api/auth/get-session': { json: passkeyAccount } };
const checkCode = (page: any) => page.locator('#check').click();
const allowDevice = async (page: any) => { await checkCode(page); await page.locator('[data-view="ask"]:not([hidden])').waitFor(); await page.locator('#approve').click(); };
const backToDevice = 'return_to=%2Fdevice%3Fuser_code%3DABCD-EFGH';
const signedOutOfDevice = 'Use your passkey to connect the device.';
const alexDone = 'You’re signed in to Alex CLI — you can close this tab and return to your terminal.';
const closeTab = 'You can close this tab and return to your terminal.';

const SESSION = '/api/auth/get-session';
const LIST = '/api/auth/passkey/account/list';
const AUTH_OPTIONS = '/api/auth/passkey/generate-authenticate-options';
const AUTH_VERIFY = '/api/auth/passkey/verify-authentication';
const ADD_OPTIONS = '/api/auth/passkey/add/generate-register-options';
const ADD_VERIFY = '/api/auth/passkey/add/verify-registration';
const CREATE_OPTIONS = '/api/auth/passkey/generate-register-options';
const CREATE_VERIFY = '/api/auth/passkey/verify-registration';
const CONTINUE = '/api/auth/oauth2/continue';
const METHODS = '/api/id/account/methods';
const CONFIG = '/api/id/config';
const SOCIAL = '/api/auth/sign-in/social';
const retryRefused = (status: number, code?: string): Reply => ({ status, json: { code } });
const expiredProof = retryRefused(403, 'SESSION_NOT_FRESH');
const spentInvitation = retryRefused(403, 'INVITATION_USED');
const signingIn = { [AUTH_OPTIONS]: { json: options }, [AUTH_VERIFY]: { json: account } };
const row = (id: number, backedUp = id > 1, name: string | null = id === 1 ? null : `Key ${id}`) => ({
  id: `row-${id}`, name, createdAt: id === 1 ? '2026-12-09T12:00:00' : null,
  deviceType: backedUp ? 'multiDevice' : 'singleDevice', backedUp,
});
const rows = (count: number) => Array.from({ length: count }, (_, index) => row(index + 1));
const sessionReply = (age = 0, method = 'passkey', user = passkeyAccount.user): Reply => ({
  json: () => ({ session: { id: 'session', userId: user.id, signInMethod: method,
    createdAt: new Date(Date.now() - age).toISOString() }, user }),
});
const addKey = (page: any) => page.locator('#add-key').click();
const confirmKey = async (page: any) => {
  await addKey(page);
  await page.locator('#not-now:visible').waitFor();
  await addKey(page);
};
const standby = { [ADD_OPTIONS]: { json: makeOptions }, [ADD_VERIFY]: { json: row(2) } };
const confirmApi = { [AUTH_OPTIONS]: { json: { ...options, allowCredentials: [] } }, [AUTH_VERIFY]: sessionReply() };
const oneWay = 'One passkey is one way in. Let’s add a backup.';
const oldProof = 'It’s been a few minutes. Confirm it’s you first.';
const startConfirm = 'Quick check first: use a passkey you already have.';
const confirmLabel = 'Confirm with a passkey';
const googleOld = 'Sign in again before adding a passkey.';
const googleAdded = 'Passkey added. Sign in with it when a device or app asks for a passkey.';
const endedAccount = 'Your session ended. Sign in again.';
const workspace = 'https://connections.example/';
const alternatePhoto = '/avatars/1ebd875d-7e20-4bc5-ab0a-dfa105ce1350';
const googleOn = { [CONFIG]: { json: { googleEnabled: true } } };
const linked = { [METHODS]: { json: { googleLinked: true, verifiedDomain: 'northwind.example' } } };
const LANGUAGE = '/api/id/locale';
const spoken = (locale: string | null, detectedLocale: string | null) =>
  sessionReply(0, 'passkey', { ...passkeyAccount.user, locale, detectedLocale } as typeof passkeyAccount.user);
const pickLanguage = (name: string) => (page: any) => page.getByRole('button', { name, exact: true }).click();
const expectLanguage = async (page: any, chosen: string, automatic = 'Automatic', name = 'Language') => {
  const group = page.getByRole('group', { name, exact: true });
  await expect.poll(() => group.locator('[aria-pressed=true]').allInnerTexts()).toEqual([chosen]);
  expect(await group.getByRole('button').allInnerTexts()).toEqual([automatic, 'English', 'Português', 'Español']);
};
const languageStatus = async (page: any, text: string, error = false) => {
  await expect.poll(() => textAt(page, '#account-status')).toBe(text);
  expect(await page.locator('#account-status').getAttribute('data-error')).toBe(error ? '' : null);
};
const accountScene = (name: string, say: string, ways: NonNullable<Scene['ways']>, scene: Partial<Scene> = {}): Scene => ({
  name: `account-${name}`, page: 'account', title: 'Your account', view: 'profile', say, ways, passkey: 'ok',
  ...scene,
  api: { [SESSION]: sessionReply(), [LIST]: { json: rows(ways.count ?? 1) }, ...scene.api },
});
const textAt = (page: any, selector: string) => page.locator(selector).innerText();
const focused = (page: any) => page.evaluate('document.activeElement.id');
const shownHelp = async (page: any, open: boolean) => {
  expect(await page.locator('#stuck-toggle').getAttribute('aria-expanded')).toBe(String(open));
  expect(await page.locator('#stuck-steps').isVisible()).toBe(open);
};
const helpSteps = [
  'Try the device, browser profile or password manager where you made it.',
  'Made it on your phone? In the browser’s prompt, choose to use a phone or tablet and scan the code.',
  'Still stuck? Ask the person who invited you, or Automagik support, for a one-time recovery link.',
];
const showHelp = async (page: any) => {
  const tops = () => page.locator('[data-view=passkey] .button:visible').evaluateAll(
    (buttons: Element[]) => buttons.map(button => button.getBoundingClientRect().top),
  );
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate('document.fonts.ready.then(() => true)');
  const before = await tops();
  const toggle = page.locator('#stuck-toggle');
  await toggle.click();
  await shownHelp(page, true);
  const steps = await page.locator('#stuck-steps li').allInnerTexts();
  if (await page.locator('html').getAttribute('lang') === 'en') expect(steps).toEqual(helpSteps);
  else expect(steps).toHaveLength(3);
  expect(await tops()).toEqual(before);
  await toggle.press('Space');
  await shownHelp(page, false);
  await toggle.press('Enter');
  expect(await tops()).toEqual(before);
};
const firstKey = {
  [CREATE_OPTIONS]: { json: makeOptions },
  [CREATE_VERIFY]: { json: { id: 'passkey', ...account } },
};
// Playwright's clock belongs to the browser context and cannot be taken out of it again: a paused
// one would stop the timers of every later state staged there. So a context is marked when a state
// pauses it, stage() refuses a marked one, and the loops over the states replace it (unpaused).
const stopped = new WeakSet<object>();
const unpaused = async (context: any, options: object) => {
  if (!stopped.has(context)) return context;
  await context.close();
  return browser.newContext(options);
};
const paused = async (page: any) => {
  stopped.add(page.context());
  const now = new Date();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(new Date(+now + 1000));
};
const pressCreate = (page: any) => page.locator('#create-passkey').click();
const savedGoing = [
  'Add a backup passkey any time in your account:',
  'Synced to your other devices. Add a backup any time in your account:',
  'Saved on this device only. Add a backup soon in your account:',
];
const savedDone = [
  'Your browser or password manager keeps this passkey. Add a backup so losing one device never locks you out.',
  'Your password manager keeps this passkey and syncs it to your other devices. A backup somewhere else keeps you in if you ever lose access to it.',
  'This passkey is saved on this device only. If the device is lost or reset, you can’t sign in. Add a backup now, while you’re here.',
];
const expectSavedGoing = async (page: any, index: number) => {
  expect(await textAt(page, '#going-note')).toBe(savedGoing[index]);
  expect(await textAt(page, '#account-address')).toBe(new URL(page.url()).host + '/account');
  expect(await page.locator('#saved-progress').isVisible()).toBe(index !== 2);
  expect(await page.locator('#card > #saved-progress').count()).toBe(1);
};
const expectSavedDone = async (page: any, index: number) => {
  expect(await textAt(page, '#done-note')).toBe(savedDone[index]);
  expect(await page.locator('#saved-mini .node-cyan').getAttribute('r')).toBe('8');
  expect(await page.locator('#saved-mini .open-line').count()).toBe(1);
  expect(await page.locator('#saved-mini .key-empty').count()).toBe(1);
  expect(await page.locator('#backup-link').getAttribute('href')).toBe('/account#ways-in');
  expect(await page.locator('#sign-out').isVisible()).toBe(true);
};
const returnAccount = 'return_to=/account';

const scenes: Scene[] = [
  { name: 'sign-in-01-loading', page: 'sign-in', query: cloud,
    api: { '/api/auth/oauth2/public-client-prelogin': { hang: true } },
    title: 'Sign in', say: 'One moment…', view: 'loading' },
  { name: 'sign-in-02-passkey', page: 'sign-in', query: cloud,
    title: 'Sign in to Automagik Cloud', say: passkeyLine, view: 'passkey',
    more: async (page) => {
      expect(await page.locator('#whatsapp-offer').isHidden()).toBe(true);
      await shownHelp(page, false);
    } },
  { name: 'sign-in-03-passkey-with-whatsapp-on', page: 'sign-in', query: cloud, api: whatsappOn,
    title: 'Sign in to Automagik Cloud', say: passkeyLine, view: 'passkey',
    more: async (page) => {
      // Offered, under the passkey: the passkey stays the main action.
      expect(await page.locator('#card .button:visible').allInnerTexts()).toEqual(['Continue with a passkey', 'New here? Create a passkey', 'Use WhatsApp']);
      expect(await page.locator('#card .button.primary:visible').allInnerTexts()).toEqual(['Continue with a passkey']);
    } },
  { name: 'sign-in-04-passkey-prompt-open', page: 'sign-in', query: cloud, passkey: 'pending',
    api: { '/api/auth/passkey/generate-authenticate-options': { json: options } },
    act: page => page.locator('#use-passkey').click(),
    title: 'Sign in to Automagik Cloud', say: 'Follow the prompt on your device.', view: 'passkey',
    more: async (page) => {
      expect(await page.locator('#use-passkey').innerText()).toBe('Waiting for your passkey…');
      expect(await page.locator('#create-passkey').isDisabled()).toBe(true);
    } },
  { name: 'sign-in-05-passkey-cancelled', page: 'sign-in', query: cloud, passkey: 'cancel',
    api: { '/api/auth/passkey/generate-authenticate-options': { json: options } },
    act: page => page.locator('#use-passkey').click(),
    title: 'Sign in to Automagik Cloud', say: 'Cancelled. Try again whenever you’re ready.', view: 'passkey',
    more: async (page, calls) => {
      expect(await page.locator('#use-passkey').isEnabled()).toBe(true);
      await shownHelp(page, true);
      expect(await focused(page)).toBe('use-passkey');
      expect(calls.map(call => call.path).slice(-1)).toEqual([AUTH_OPTIONS]);
      expect(made(calls, AUTH_VERIFY)).toEqual([]);
    } },
  { name: 'sign-in-06-passkey-failed', page: 'sign-in', query: cloud, passkey: 'ok', refused: 1,
    api: {
      '/api/auth/passkey/generate-authenticate-options': { json: options },
      '/api/auth/passkey/verify-authentication': { status: 401, json: { code: 'AUTHENTICATION_FAILED', message: '<b>raw</b>' } },
    },
    act: page => page.locator('#use-passkey').click(),
    title: 'Sign in to Automagik Cloud', say: 'That passkey didn’t work here. Try again, or create a new one.', view: 'passkey' },
  { name: 'sign-in-07-passkey-not-saved', page: 'sign-in', query: cloud, hash: invited, passkey: 'ok', refused: 1,
    api: {
      '/api/auth/passkey/generate-register-options': { json: makeOptions },
      '/api/auth/passkey/verify-registration': { status: 400, json: { code: 'FAILED_TO_VERIFY_REGISTRATION' } },
    },
    act: pressCreate,
    title: 'Sign in to Automagik Cloud', say: 'The passkey wasn’t saved. Try again.', view: 'passkey' },
  { name: 'sign-in-08-no-passkeys-in-this-browser', page: 'sign-in', query: cloud, passkey: 'none',
    title: 'Sign in to Automagik Cloud', say: 'This browser can’t use passkeys.', view: 'stop',
    more: async (page) => { expect(await page.locator('#card button:visible').count()).toBe(0); } },
  { name: 'sign-in-09-account-created', page: 'sign-in', query: cloud, hash: invited, passkey: 'ok',
    api: {
      '/api/auth/passkey/generate-register-options': { json: makeOptions },
      '/api/auth/passkey/verify-registration': { json: { id: 'passkey', ...account } },
      '/api/auth/oauth2/continue': { hang: true },
    },
    act: async page => { await paused(page); await pressCreate(page); },
    title: 'You’re signed in', say: 'Passkey saved. You’re in!', view: 'going',
    more: async (page, calls) => {
      await expectSavedGoing(page, 0);
      expect(await textAt(page, '#going-text')).toBe('Taking you back to Automagik Cloud…');
      await page.clock.runFor(3999);
      // The route hears of a call only a moment after the page makes it, so "no call yet" is read
      // from the page first: the bar is hidden when the pause ends, before the call. Then a request
      // made after it is answered, so an earlier call would be in the list by now.
      expect(await page.locator('#saved-progress').isVisible()).toBe(true);
      await page.evaluate(() => fetch('/api/id/config').then(reply => reply.text()));
      expect(made(calls, CONTINUE)).toEqual([]);
      await page.clock.runFor(1);
      await expect.poll(() => made(calls, CONTINUE).length).toBe(1);
      expect(await page.locator('#saved-progress').isHidden()).toBe(true);
    } },
  { name: 'sign-in-10-going-back-to-the-product', page: 'sign-in', query: cloud, passkey: 'ok',
    api: {
      '/api/auth/passkey/generate-authenticate-options': { json: options },
      '/api/auth/passkey/verify-authentication': { json: account },
      '/api/auth/oauth2/continue': { hang: true },
    },
    act: async page => { await paused(page); await page.locator('#use-passkey').click(); },
    title: 'You’re signed in', say: 'You’re in!', view: 'going',
    more: async (page, calls) => {
      await expect.poll(() => made(calls, CONTINUE).length).toBe(1);
      for (const id of ['going-note', 'saved-progress', 'saved-chip']) expect(await page.locator(`#${id}`).isHidden()).toBe(true);
    } },
  { name: 'sign-in-11-signed-in-no-product', page: 'sign-in', passkey: 'ok',
    api: {
      '/api/auth/passkey/generate-authenticate-options': { json: options },
      '/api/auth/passkey/verify-authentication': { json: account },
    },
    act: page => page.locator('#use-passkey').click(),
    title: 'You’re signed in', say: 'You’re in!', view: 'done',
    more: async page => {
      expect(await textAt(page, '#done-note')).toBe('You can close this page.');
      expect(await page.locator('#backup-link').isHidden()).toBe(true);
    } },
  { name: 'sign-in-12-already-signed-in', page: 'sign-in', query: cloud,
    api: { '/api/auth/get-session': { json: account } },
    title: 'Continue to Automagik Cloud', say: 'You’re already signed in on this browser.', view: 'session' },
  { name: 'sign-in-13-asked-to-create', page: 'sign-in', query: request('openid+profile', '&prompt=create'),
    title: 'Create your account for Automagik Cloud', say: passkeyLine, view: 'passkey',
    more: async (page) => {
      expect(await page.locator('#card .button:visible').allInnerTexts()).toEqual(['Create a passkey', 'I have a passkey']);
    } },
  { name: 'sign-in-14-too-many-tries', page: 'sign-in', query: cloud, passkey: 'ok',
    api: { '/api/auth/passkey/generate-authenticate-options': { status: 429, json: { message: 'slow down' }, headers: { 'X-Retry-After': '42' } } },
    act: page => page.locator('#use-passkey').click(), refused: 1,
    title: 'Sign in to Automagik Cloud', say: 'Too many tries. Take a short break.', view: 'passkey',
    more: async (page) => {
      expect(await page.locator('#passkey-wait').innerText()).toMatch(/^Try again in 4[12] s$/);
      expect(await page.locator('#use-passkey').isDisabled()).toBe(true);
    } },
  { name: 'sign-in-15-no-connection-on-a-tap', page: 'sign-in', query: cloud, passkey: 'ok',
    api: { '/api/auth/passkey/generate-authenticate-options': { drop: true } },
    act: page => page.locator('#use-passkey').click(), refused: 1,
    title: 'Sign in to Automagik Cloud', say: 'Can’t reach Automagik. Check your connection.', view: 'passkey',
    more: async (page) => { expect(await page.locator('#use-passkey').isEnabled()).toBe(true); } },
  { name: 'sign-in-16-no-connection-on-load', page: 'sign-in', query: cloud, refused: 1,
    api: { '/api/auth/oauth2/public-client-prelogin': { drop: true } },
    title: 'Sign in', say: 'Can’t reach Automagik. Check your connection.', view: 'retry' },
  { name: 'sign-in-17-service-error', page: 'sign-in', query: cloud, refused: 1,
    api: { '/api/auth/oauth2/public-client-prelogin': { status: 500, body: '<h1>raw error page</h1>' } },
    title: 'Sign in', say: 'Something went wrong on our side.', view: 'retry',
    more: async (page) => { expect(await page.locator('body').innerText()).not.toContain('raw error page'); } },
  { name: 'sign-in-18-request-expired-or-changed', page: 'sign-in', query: cloud, refused: 1,
    api: { '/api/auth/oauth2/public-client-prelogin': { status: 400, json: { error: 'invalid_request', error_description: '<i>raw</i>' } } },
    title: 'This link has expired', say: 'Let’s start over.', view: 'stop',
    more: async (page) => { expect(await page.locator('#card button:visible').count()).toBe(0); } },
  { name: 'sign-in-19-whatsapp-starting', page: 'sign-in', query: cloud,
    api: { ...whatsappOn, [START]: { hang: true } },
    act: page => page.locator('#use-whatsapp').click(),
    title: 'Sign in to Automagik Cloud', say: 'Getting your message ready…', view: 'passkey',
    more: async (page) => {
      expect(await page.locator('#use-whatsapp').innerText()).toBe('Starting…');
      expect(await page.locator('#use-passkey').isDisabled()).toBe(true);
    } },
  { name: 'sign-in-20-whatsapp-waiting-for-the-message', page: 'sign-in', query: cloud, api: waiting,
    act: page => toWaiting(page),
    title: 'Sign in to Automagik Cloud', say: scanLine, sayOnPhone: openLine, view: 'whatsapp',
    more: async (page, calls) => {
      // The message and its code are shown; nothing is typed here and nothing is sent for them.
      expect(await page.locator('#wa-words').innerText()).toBe('Sign in to Automagik:');
      expect(await page.locator('#wa-code').innerText()).toBe('K7M2QX');
      expect(await page.locator('#card input').count()).toBe(0);
      expect(await page.locator('.steps li').allInnerTexts()).toContain('Press send. Nothing is sent for you.');
      expect(await page.locator('#wa-left').innerText()).toMatch(/^Waiting for your message · [45]:\d\d$/);
      const open = page.locator('#open-whatsapp');
      expect(await open.getAttribute('href')).toBe(link('K7M2QX'));
      expect(await open.getAttribute('rel')).toBe('noopener noreferrer');
      if (await onPhone(page)) {
        // On a phone: a button, and no code to scan with the phone it is on.
        expect(await page.locator('#qr').isHidden()).toBe(true);
        expect(await page.locator('#card .button.primary:visible').allInnerTexts()).toEqual(['Open WhatsApp']);
        expect(await page.locator('#wa-step-open').innerText()).toBe('Open WhatsApp with the button below.');
      } else {
        // On a desk: the code the phone scans is the same link, in either colour scheme.
        expect(await scanned(page)).toBe(link('K7M2QX'));
        await page.emulateMedia({ colorScheme: 'dark' });
        expect(await scanned(page)).toBe(link('K7M2QX'));
        await page.emulateMedia({ colorScheme: 'light' });
        expect(await page.locator('#card .button:visible').allInnerTexts()).toEqual(['Open WhatsApp on this computer']);
        expect(await page.locator('#wa-step-open').innerText()).toBe('Scan the code with your phone’s camera.');
      }
      // The request goes with the start; the asking is a bare GET, again and again.
      expect(made(calls, START).map(call => call.body)).toEqual([JSON.stringify({ oauth_query: cloud })]);
      await expect.poll(() => made(calls, STATUS).length, { timeout: 8000 }).toBeGreaterThanOrEqual(2);
      expect(made(calls, STATUS).every(call => call.method === 'GET' && call.search === '' && call.body === '')).toBe(true);
    } },
  { name: 'sign-in-21-whatsapp-code-ran-out', page: 'sign-in', query: cloud,
    api: { ...waiting, [STATUS]: [pending, { json: { status: 'expired' } }] },
    act: page => toWaiting(page),
    title: 'Sign in to Automagik Cloud', say: ranOut, view: 'offer',
    more: async (page, calls) => {
      expect(await page.locator('#card .button:visible').allInnerTexts()).toEqual(['Start again']);
      expect(await page.evaluate('document.activeElement.id')).toBe('start-whatsapp');
      expect(await page.locator('#offer-passkey').isVisible()).toBe(true);
      expect(await page.locator('body').innerText()).not.toContain('K7M2QX');
      // It stops asking once the code is gone.
      const asked = made(calls, STATUS).length;
      await page.waitForTimeout(2600);
      expect(made(calls, STATUS).length).toBe(asked);
    } },
  { name: 'sign-in-22-whatsapp-started-again', page: 'sign-in', query: cloud,
    api: { ...whatsappOn, [START]: [message('K7M2QX'), message('R4T9WB')], [STATUS]: [pending, { json: { status: 'expired' } }, pending] },
    act: async (page) => {
      await toWaiting(page);
      await page.locator('[data-view="offer"]:not([hidden])').waitFor();
      await toWaiting(page, '#start-whatsapp');
    },
    title: 'Sign in to Automagik Cloud', say: scanLine, sayOnPhone: openLine, view: 'whatsapp',
    more: async (page, calls) => {
      // A new start, a new message: the old link and code are never used again.
      expect(made(calls, START)).toHaveLength(2);
      expect(await page.locator('#wa-code').innerText()).toBe('R4T9WB');
      expect(await page.locator('#open-whatsapp').getAttribute('href')).toBe(link('R4T9WB'));
      if (!(await onPhone(page))) expect(await scanned(page)).toBe(link('R4T9WB'));
    } },
  { name: 'sign-in-23-whatsapp-signed-in-going-back', page: 'sign-in', query: cloud,
    api: { ...waiting, [STATUS]: [pending, { json: { redirect: true, url: 'https://cloud.example.com/auth/callback?code=stub&state=opaque' } }] },
    act: page => toWaiting(page),
    title: 'You’re signed in', say: 'You’re in!', view: 'going',
    more: async (page, calls) => {
      expect(await page.locator('#going-text').innerText()).toBe('Taking you back to Automagik Cloud…');
      const asked = made(calls, STATUS).length;
      await page.waitForTimeout(2600);
      expect(made(calls, STATUS).length).toBe(asked);
    } },
  { name: 'sign-in-24-whatsapp-signed-in-no-product', page: 'sign-in',
    api: { ...waiting, [STATUS]: [pending, { json: { status: 'verified', user: { id: 'user', name: 'Automagik user' } } }] },
    act: page => toWaiting(page),
    title: 'You’re signed in', say: 'You’re in!', view: 'done',
    more: async (page, calls) => { expect(made(calls, START).map(call => call.body)).toEqual(['{}']); } },
  { name: 'sign-in-25-whatsapp-asked-to-create', page: 'sign-in', query: request('openid+profile', '&prompt=create'),
    api: { ...waiting, [STATUS]: { json: { status: 'verified', user: { id: 'user', name: 'Automagik user' } } },
      '/api/auth/oauth2/continue': { hang: true } },
    act: page => page.locator('#use-whatsapp').click(),
    title: 'You’re signed in', say: 'You’re in!', view: 'going',
    more: async (page, calls) => {
      // The request stays out of the start and comes back with `created`.
      expect(made(calls, START).map(call => call.body)).toEqual(['{}']);
      expect(made(calls, '/api/auth/oauth2/continue').map(call => call.body))
        .toEqual([JSON.stringify({ oauth_query: request('openid+profile', '&prompt=create'), created: true })]);
    } },
  { name: 'sign-in-26-whatsapp-too-many-starts', page: 'sign-in', query: cloud, refused: 1,
    api: { ...whatsappOn, [START]: { status: 429, json: {}, headers: { 'X-Retry-After': '42' } } },
    act: page => page.locator('#use-whatsapp').click(),
    title: 'Sign in to Automagik Cloud', say: 'Too many tries. Take a short break.', view: 'passkey',
    more: async (page) => {
      expect(await page.locator('#passkey-wait').innerText()).toMatch(/^Try again in 4[12] s$/);
      expect(await page.locator('#use-whatsapp').isDisabled()).toBe(true);
    } },
  { name: 'sign-in-27-whatsapp-asked-to-slow-down', page: 'sign-in', query: cloud, refused: 1,
    api: { ...waiting, [STATUS]: [{ status: 429, json: {}, headers: { 'X-Retry-After': '30' } }, pending] },
    act: page => toWaiting(page),
    title: 'Sign in to Automagik Cloud', say: 'Checking a little slower for a moment.', view: 'whatsapp',
    more: async (page, calls) => {
      // The message is still good; the page waits out the pause before it asks again.
      expect(await page.locator('#wa-code').innerText()).toBe('K7M2QX');
      await page.waitForTimeout(2600);
      expect(made(calls, STATUS)).toHaveLength(1);
    } },
  { name: 'sign-in-28-whatsapp-no-connection-while-waiting', page: 'sign-in', query: cloud, refused: 1,
    api: { ...waiting, [STATUS]: [{ drop: true }, pending] },
    act: page => toWaiting(page),
    title: 'Sign in to Automagik Cloud', say: 'Can’t reach Automagik. Check your connection.', view: 'whatsapp',
    more: async (page) => {
      // It keeps trying, and says so when the service answers again.
      await expect.poll(() => said(page), { timeout: 8000 }).toBe(await onPhone(page) ? openLine : scanLine);
      expect(await page.locator('#wa-code').innerText()).toBe('K7M2QX');
    } },
  { name: 'sign-in-29-whatsapp-request-refused', page: 'sign-in', query: cloud, refused: 1,
    api: { ...waiting, [STATUS]: { status: 403, body: 'Forbidden' } },
    act: page => page.locator('#use-whatsapp').click(),
    title: 'This link has expired', say: 'Let’s start over.', view: 'stop',
    more: async (page) => { expect(await page.locator('#card .button:visible').count()).toBe(0); } },
  { name: 'sign-in-30-whatsapp-request-expired-or-changed', page: 'sign-in', query: cloud, refused: 2,
    api: { ...whatsappOn, [START]: { status: 400, json: { code: 'INVALID_REQUEST', message: '<b>raw</b>' } },
      '/api/auth/oauth2/public-client-prelogin': [
        { json: { client_id: 'automagik-cloud', client_name: 'Automagik Cloud' } },
        { status: 400, json: { error: 'invalid_request' } }] },
    act: page => page.locator('#use-whatsapp').click(),
    title: 'This link has expired', say: 'Let’s start over.', view: 'stop' },
  { name: 'sign-in-31-whatsapp-answer-not-a-link', page: 'sign-in', query: cloud,
    api: { ...whatsappOn, [START]: { json: { url: 'javascript:alert(1)', code: 'K7M2QX', expiresAt: 1893456000000 } } },
    act: page => page.locator('#use-whatsapp').click(),
    title: 'Sign in to Automagik Cloud', say: 'Something went wrong on our side.', view: 'passkey',
    more: async (page, calls) => {
      // Only a secure web link is ever put behind the button or in the code.
      expect(await page.locator('#open-whatsapp').getAttribute('href')).toBe(null);
      expect(await page.locator('#qr-code path').count()).toBe(0);
      expect(made(calls, STATUS)).toHaveLength(0);
    } },
  { name: 'sign-in-32-whatsapp-back-to-the-passkey', page: 'sign-in', query: cloud, api: waiting,
    act: async (page) => { await toWaiting(page); await page.locator('#leave-whatsapp').click(); },
    title: 'Sign in to Automagik Cloud', say: passkeyLine, view: 'passkey',
    more: async (page, calls) => {
      // Leaving stops the asking.
      await shownHelp(page, false);
      await page.waitForTimeout(300);
      const asked = made(calls, STATUS).length;
      await page.waitForTimeout(2600);
      expect(made(calls, STATUS).length).toBe(asked);
      expect(await page.locator('#use-whatsapp').isEnabled()).toBe(true);
    } },
  { name: 'sign-in-33-whatsapp-only-browser', page: 'sign-in', query: cloud, passkey: 'none', api: whatsappOn,
    title: 'Sign in to Automagik Cloud', say: 'This browser can’t use passkeys. Use WhatsApp.', view: 'offer',
    more: async (page) => {
      expect(await page.locator('#card .button:visible').allInnerTexts()).toEqual(['Use WhatsApp']);
      expect(await page.locator('#offer-passkey').isHidden()).toBe(true);
    } },
  { name: 'sign-in-34-whatsapp-only-browser-waiting', page: 'sign-in', query: cloud, passkey: 'none', api: waiting,
    act: page => toWaiting(page, '#start-whatsapp'),
    title: 'Sign in to Automagik Cloud', say: scanLine, sayOnPhone: openLine, view: 'whatsapp',
    more: async (page) => { expect(await page.locator('#leave-whatsapp').isHidden()).toBe(true); } },
  { name: 'sign-in-35-create-needs-an-invitation', page: 'sign-in', query: cloud, passkey: 'ok',
    act: page => page.locator('#create-passkey').click(),
    title: 'Sign in to Automagik Cloud', say: 'New accounts need an invitation. Open the link from yours.', view: 'passkey',
    more: async (page, calls) => {
      // Nothing is asked of the service or the device without one.
      expect(made(calls, '/api/auth/passkey/generate-register-options')).toHaveLength(0);
      expect(await page.locator('#create-passkey').isEnabled()).toBe(true);
    } },
  { name: 'sign-in-36-invitation-ticket-in-its-header', page: 'sign-in', query: cloud, hash: invited, passkey: 'ok',
    api: {
      '/api/auth/passkey/generate-register-options': { json: makeOptions },
      '/api/auth/passkey/verify-registration': { json: { id: 'passkey', ...account } },
      '/api/auth/oauth2/continue': { hang: true },
    },
    act: page => page.locator('#create-passkey').click(),
    title: 'You’re signed in', say: 'Passkey saved. You’re in!', view: 'going',
    more: async (page, calls) => {
      // The ticket left the address bar at once and went only in its header, never a query.
      expect(new URL(page.url()).hash).toBe('');
      expect(new URL(page.url()).search).toBe(`?${cloud}`);
      const [options] = made(calls, '/api/auth/passkey/generate-register-options');
      expect(options.ticket).toBe('stub.ticket.value');
      expect(options.search).toBe('');
      for (const call of calls) expect(call.search + call.body, call.path).not.toContain('stub.ticket');
    } },
  { name: 'sign-in-37-invitation-already-used', page: 'sign-in', query: cloud, hash: invited, passkey: 'ok', refused: 1,
    api: { '/api/auth/passkey/generate-register-options': { status: 403, json: { code: 'INVITATION_USED', message: '<b>raw</b>' } } },
    act: page => page.locator('#create-passkey').click(),
    title: 'Sign in to Automagik Cloud', say: 'That invitation was already used. Sign in instead.', view: 'passkey',
    more: async page => shownHelp(page, true) },
  { name: 'sign-in-38-invitation-not-valid', page: 'sign-in', query: cloud, hash: invited, passkey: 'ok', refused: 1,
    api: { '/api/auth/passkey/generate-register-options': { status: 403, json: { code: 'INVITATION_INVALID' } } },
    act: page => page.locator('#create-passkey').click(),
    title: 'Sign in to Automagik Cloud', say: 'That invitation isn’t valid or has run out. Ask for a new one.', view: 'passkey',
    more: async page => shownHelp(page, false) },
  { name: 'sign-in-39-whatsapp-new-number-needs-an-invitation', page: 'sign-in', query: cloud,
    api: { ...waiting, [STATUS]: { json: { status: 'invitation_required' } } },
    act: page => page.locator('#use-whatsapp').click(),
    title: 'Sign in to Automagik Cloud', say: 'This number has no account yet. New accounts need an invitation.', view: 'offer',
    more: async (page, calls) => {
      expect(await page.locator('#start-whatsapp').innerText()).toBe('Start again');
      expect(made(calls, START)[0].ticket).toBeUndefined();
    } },
  { name: 'sign-in-40-whatsapp-invitation-sent-with-the-start', page: 'sign-in', query: cloud, hash: invited,
    api: { ...waiting, [START]: { status: 403, json: { code: 'INVITATION_USED' } } }, refused: 1,
    act: page => page.locator('#use-whatsapp').click(),
    title: 'Sign in to Automagik Cloud', say: 'That invitation was already used. Sign in instead.', view: 'passkey',
    more: async (page, calls) => {
      expect(made(calls, START)[0].ticket).toBe('stub.ticket.value');
      await shownHelp(page, true);
    } },

  { name: 'recovery-ready', page: 'sign-in', hash: recovery,
    title: 'Recover your account', say: 'Save a new passkey. This signs your account out on all devices.', view: 'recovery',
    more: async (page, calls) => {
      expect(calls).toEqual([]);
      expect(new URL(page.url()).hash).toBe('');
      expect(await page.locator('#card .button:visible').count()).toBe(1);
    } },
  { name: 'recovery-prompt', page: 'sign-in', hash: recovery, passkey: 'pending',
    api: { [RECOVERY_OPTIONS]: { json: makeOptions } }, act: recoverClick,
    title: 'Recover your account', say: 'Follow the prompt to save your passkey.', view: 'recovery',
    more: async (page) => { expect(await page.locator('#recover-passkey').isDisabled()).toBe(true); } },
  { name: 'recovery-cancelled', page: 'sign-in', hash: recovery, passkey: 'cancel',
    api: { [RECOVERY_OPTIONS]: { json: makeOptions } }, act: recoverClick,
    title: 'Recover your account', say: 'Cancelled. Try again whenever you’re ready.', view: 'recovery',
    more: async (page, calls) => {
      expect(await page.locator('#recover-passkey').isEnabled()).toBe(true);
      expect(made(calls, RECOVERY_VERIFY)).toHaveLength(0);
      expect(await page.locator('#stuck-steps').isHidden()).toBe(true);
    } },
  { name: 'recovery-saved', page: 'sign-in', hash: recovery, passkey: 'ok', act: recoverClick,
    api: { [RECOVERY_OPTIONS]: { json: makeOptions }, [RECOVERY_VERIFY]: { json: { status: true } } },
    title: 'Sign in to Automagik', say: 'New passkey saved. Use it to sign in again.', view: 'passkey',
    more: async (page, calls) => {
      expect(await page.locator('#card .button:visible').count()).toBe(1);
      await shownHelp(page, false);
      expect(calls.map(call => [call.path, call.method, call.ticket])).toEqual([
        [RECOVERY_OPTIONS, 'GET', 'stub.recovery.value'], [RECOVERY_VERIFY, 'POST', 'stub.recovery.value'],
      ]);
      for (const call of calls) expect(call.search + call.body).not.toContain('stub.recovery.value');
      expect(JSON.parse(calls[1].body)).toEqual({ response: expect.any(Object) });
    } },
  { name: 'recovery-invalid', page: 'sign-in', hash: 'recover=',
    title: 'Recover your account', say: 'This recovery link isn’t valid or has expired.', view: 'stop',
    more: async (_page, calls) => { expect(calls).toEqual([]); } },
  { name: 'recovery-expired', page: 'sign-in', hash: recovery, act: recoverClick, refused: 1,
    api: { [RECOVERY_OPTIONS]: { status: 403, json: { code: 'RECOVERY_INVALID' } } },
    title: 'Recover your account', say: 'This recovery link isn’t valid or has expired.', view: 'stop' },
  { name: 'recovery-used', page: 'sign-in', hash: recovery, passkey: 'ok', act: recoverClick, refused: 1,
    api: { [RECOVERY_OPTIONS]: { json: makeOptions }, [RECOVERY_VERIFY]: { status: 403, json: { code: 'RECOVERY_USED' } } },
    title: 'Recover your account', say: 'This recovery link was already used.', view: 'stop' },
  { name: 'recovery-unsupported', page: 'sign-in', hash: recovery, passkey: 'none',
    title: 'Recover your account', say: 'This browser can’t use passkeys.', view: 'stop' },
  { name: 'recovery-rate-limited', page: 'sign-in', hash: recovery, act: recoverClick, refused: 1,
    api: { [RECOVERY_OPTIONS]: { status: 429, json: {}, headers: { 'Retry-After': '30' } } },
    title: 'Recover your account', say: 'Too many tries. Take a short break.', view: 'recovery',
    more: async (page) => { expect(await page.locator('#recovery-wait').innerText()).toMatch(/^Try again in (30|29) s$/); } },
  { name: 'recovery-network', page: 'sign-in', hash: recovery, act: recoverClick, refused: 1,
    api: { [RECOVERY_OPTIONS]: { drop: true } },
    title: 'Recover your account', say: 'Can’t reach Automagik. Check your connection.', view: 'recovery' },

  { name: 'consent-01-checking', page: 'consent', query: request('openid+profile+offline_access'),
    api: { '/api/auth/oauth2/public-client-prelogin': { hang: true }, '/api/auth/get-session': { json: account } },
    title: 'Allow access', say: 'One moment…', view: 'loading' },
  { name: 'consent-02-ask', page: 'consent', query: request('openid+profile+offline_access'),
    api: { '/api/auth/get-session': { json: account } },
    title: 'Allow Automagik Cloud?', say: 'Automagik Cloud never sees your passkey.', view: 'ask',
    more: async (page) => {
      expect(await page.locator('#asks strong').allInnerTexts()).toEqual(['Know it’s you', 'See your profile', 'Stay connected']);
    } },
  { name: 'consent-03-ask-other-scopes-and-claims', page: 'consent',
    query: request('openid+files.read', `&claims=${encodeURIComponent('{"userinfo":{"name":null,"picture":null}}')}`),
    api: {
      '/api/auth/get-session': { json: account },
      '/api/auth/oauth2/public-client-prelogin': { json: { client_id: 'automagik-cloud', client_name: 'Example third party' } },
    },
    title: 'Allow Example third party?', say: 'Example third party never sees your passkey.', view: 'ask',
    more: async (page) => {
      expect(await page.locator('#asks li').allInnerTexts().then((rows: string[]) => rows.map(row => row.replace(/\s+/g, ' ').trim())))
        .toEqual(['Know it’s you Your Automagik ID', 'files.read Other access this app asks for', 'Extra details name, picture']);
    } },
  { name: 'consent-04-allowing', page: 'consent', query: request('openid+profile'),
    api: { '/api/auth/get-session': { json: account }, '/api/auth/oauth2/consent': { hang: true } },
    act: page => page.locator('#allow').click(),
    title: 'Allow Automagik Cloud?', say: 'Automagik Cloud never sees your passkey.', view: 'ask',
    more: async (page) => {
      expect(await page.locator('#allow').innerText()).toBe('Allowing…');
      expect(await page.locator('#deny').isDisabled()).toBe(true);
    } },
  { name: 'consent-05-going-back-to-the-product', page: 'consent', query: request('openid+profile'),
    api: { '/api/auth/get-session': { json: account },
      '/api/auth/oauth2/consent': { json: { redirect: true, url: 'https://cloud.example.com/auth/callback?code=stub&state=opaque' } } },
    act: page => page.locator('#allow').click(),
    title: 'Allowed', say: 'Done!', view: 'going',
    more: async (page) => { expect(await page.locator('#going-text').innerText()).toBe('Taking you back to Automagik Cloud…'); } },
  { name: 'consent-06-sign-in-ran-out', page: 'consent', query: request('openid+profile'),
    title: 'Sign in again', say: 'Your sign-in timed out.', view: 'expired',
    more: async (page) => { expect(await page.locator('#card button:visible').allInnerTexts()).toEqual(['Sign in']); } },
  { name: 'consent-07-request-expired-or-changed', page: 'consent', query: request('openid+profile'), refused: 1,
    api: { '/api/auth/get-session': { json: account },
      '/api/auth/oauth2/public-client-prelogin': { status: 400, json: { error: 'invalid_signature' } } },
    title: 'This link has expired', say: 'Let’s start over.', view: 'stop' },
  { name: 'consent-08-not-allowed', page: 'consent', query: request('openid+profile'), refused: 1,
    api: { '/api/auth/get-session': { json: account },
      '/api/auth/oauth2/consent': { status: 403, json: { error: 'access_denied', error_description: '<i>raw</i>' } } },
    act: page => page.locator('#allow').click(),
    title: 'Not allowed', say: 'This account can’t allow that.', view: 'stop' },
  { name: 'consent-09-too-many-tries', page: 'consent', query: request('openid+profile'), refused: 1,
    api: { '/api/auth/get-session': { json: account },
      '/api/auth/oauth2/consent': { status: 429, json: {}, headers: { 'X-Retry-After': '30' } } },
    act: page => page.locator('#allow').click(),
    title: 'Allow Automagik Cloud?', say: 'Too many tries. Take a short break.', view: 'ask',
    more: async (page) => {
      expect(await page.locator('#ask-wait').innerText()).toMatch(/^Try again in (30|29) s$/);
      expect(await page.locator('#allow').isDisabled()).toBe(true);
    } },
  { name: 'consent-10-no-connection', page: 'consent', query: request('openid+profile'), refused: 1,
    api: { '/api/auth/get-session': { json: account }, '/api/auth/oauth2/consent': { drop: true } },
    act: page => page.locator('#deny').click(),
    title: 'Allow Automagik Cloud?', say: 'Can’t reach Automagik. Check your connection.', view: 'ask',
    more: async (page) => { expect(await page.locator('#allow').isEnabled()).toBe(true); } },
  { name: 'consent-11-no-connection-on-load', page: 'consent', query: request('openid+profile'), refused: 2,
    api: { '/api/auth/get-session': { drop: true }, '/api/auth/oauth2/public-client-prelogin': { drop: true } },
    title: 'Allow access', say: 'Can’t reach Automagik. Check your connection.', view: 'retry' },

  { name: 'device-01-loading', page: 'device', query: 'user_code=ABCD-EFGH', api: { '/api/auth/get-session': { hang: true } },
    title: 'Connect a device', say: 'One moment…', view: 'loading' },
  { name: 'device-02-signed-out-signs-in-with-a-passkey-first', page: 'device', query: 'user_code=abcd-efgh',
    api: { ...whatsappOn, '/api/auth/get-session': { json: null } },
    title: 'Sign in to Automagik', say: signedOutOfDevice, view: 'passkey',
    more: async (page, calls) => {
      expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(`/sign-in?${backToDevice}`);
      // A device needs a passkey: WhatsApp is not offered for it, and nothing was asked of the code.
      expect(await page.locator('#whatsapp-offer').isHidden()).toBe(true);
      expect(made(calls, DEVICE)).toEqual([]);
    } },
  { name: 'device-03-a-whatsapp-session-signs-in-with-a-passkey-first', page: 'device', query: 'user_code=ABCDEFGH',
    api: { '/api/auth/get-session': { json: { ...passkeyAccount, session: { ...passkeyAccount.session, signInMethod: 'whatsapp' } } } },
    title: 'Sign in to Automagik', say: signedOutOfDevice, view: 'passkey',
    more: async (page) => { expect(new URL(page.url()).search).toBe(`?${backToDevice}`); } },
  { name: 'device-04-code', page: 'device', query: 'user_code=abcdefgh', api: deviceSignedIn,
    title: 'Connect a device', say: 'Enter the code your terminal shows.', view: 'code',
    more: async (page, calls) => {
      expect(await page.locator('#user-code').inputValue()).toBe('ABCD-EFGH');
      // Never on load: the person checks the code first.
      expect(made(calls, DEVICE)).toEqual([]);
      expect(made(calls, APPROVE)).toEqual([]);
    } },
  { name: 'device-05-code-too-short', page: 'device', api: deviceSignedIn,
    act: async (page) => { await page.locator('#user-code').fill('ab'); await checkCode(page); },
    title: 'Connect a device', say: 'Type the code from your terminal, like ABCD-EFGH.', view: 'code',
    more: async (page, calls) => {
      expect(await page.locator('#user-code').getAttribute('aria-invalid')).toBe('true');
      expect(made(calls, DEVICE)).toEqual([]);
    } },
  { name: 'device-06-ask', page: 'device', query: 'user_code=ABCD-EFGH', api: { ...deviceSignedIn, [DEVICE]: alexAsks },
    act: checkCode,
    title: 'Allow Alex CLI?', say: 'Allow Alex CLI only if you started it and the code matches.', view: 'ask',
    more: async (page, calls) => {
      // Continue claims the code: a POST with the code, never a read on load.
      expect(made(calls, DEVICE).map(call => [call.method, call.body])).toEqual([['POST', '{"user_code":"ABCDEFGH"}']]);
      expect(await page.locator('#who').innerText()).toBe('Signed in with Automagik ID');
      expect(await page.locator('#ask-code').innerText()).toBe('Code ABCD-EFGH');
      expect(await page.locator('#asks strong').allInnerTexts()).toEqual(['Know it’s you', 'See your profile', 'Stay connected', 'Use Automagik LLM Gateway']);
      expect(made(calls, APPROVE)).toEqual([]);
    } },
  { name: 'device-07-ask-named-account', page: 'device', query: 'user_code=ABCD-EFGH',
    api: { '/api/auth/get-session': { json: namedAccount }, [DEVICE]: alexAsksOf('Ada Lovelace') }, act: checkCode,
    title: 'Allow Alex CLI?', say: 'Allow Alex CLI only if you started it and the code matches.', view: 'ask',
    more: async (page) => { expect(await page.locator('#who').innerText()).toBe('Signed in as Ada Lovelace'); } },
  { name: 'device-08-allowed', page: 'device', query: 'user_code=ABCD-EFGH',
    api: { ...deviceSignedIn, [DEVICE]: alexAsks, [APPROVE]: { json: { success: true } } }, act: allowDevice,
    title: 'You’re signed in to Alex CLI', say: 'All set!', view: 'done',
    more: async (page, calls) => {
      expect(await page.locator('#done-text').innerText()).toBe(alexDone);
      expect(made(calls, APPROVE).map(call => [call.method, call.body])).toEqual([['POST', '{"user_code":"ABCDEFGH"}']]);
      expect(made(calls, DENY)).toEqual([]);
    } },
  { name: 'device-09-cancelled', page: 'device', query: 'user_code=ABCD-EFGH',
    api: { ...deviceSignedIn, [DEVICE]: alexAsks, [DENY]: { json: { success: true } } },
    act: async (page) => { await checkCode(page); await page.locator('[data-view="ask"]:not([hidden])').waitFor(); await page.locator('#refuse').click(); },
    title: 'Cancelled', say: 'No problem.', view: 'done',
    more: async (page, calls) => {
      expect(await page.locator('#done-text').innerText()).toBe('Nothing was connected. You can close this tab.');
      expect(made(calls, DENY).map(call => [call.method, call.body])).toEqual([['POST', '{"user_code":"ABCDEFGH"}']]);
      expect(made(calls, APPROVE)).toEqual([]);
    } },
  { name: 'device-10-wrong-code', page: 'device', query: 'user_code=ABCD-EFGH', refused: 1,
    api: { ...deviceSignedIn, [DEVICE]: { status: 400, json: { error: 'invalid_grant', error_description: '<b>raw</b>' } } },
    act: checkCode,
    title: 'Connect a device', say: 'That code isn’t right. Check your terminal and try again.', view: 'code' },
  { name: 'device-11-expired-code', page: 'device', query: 'user_code=ABCD-EFGH', refused: 1,
    api: { ...deviceSignedIn, [DEVICE]: { status: 400, json: { error: 'expired_token' } } }, act: checkCode,
    title: 'This code has expired', say: 'That code ran out.', view: 'stop',
    more: async (page) => { expect(await page.locator('#stop-text').innerText()).toBe('Start the sign-in again in your terminal for a new code.'); } },
  { name: 'device-12-code-already-answered', page: 'device', query: 'user_code=ABCD-EFGH', refused: 1,
    api: { ...deviceSignedIn, [DEVICE]: { status: 409, json: { error: 'invalid_grant' } } }, act: checkCode,
    title: 'This code was used', say: 'That code was already answered.', view: 'stop' },
  { name: 'device-13-another-account', page: 'device', query: 'user_code=ABCD-EFGH', refused: 1,
    api: { ...deviceSignedIn, [DEVICE]: { status: 409, json: { error: 'access_denied' } } }, act: checkCode,
    title: 'Not allowed', say: 'That code belongs to another account.', view: 'stop' },
  { name: 'device-14-no-connection-on-allow', page: 'device', query: 'user_code=ABCD-EFGH', refused: 1,
    api: { ...deviceSignedIn, [DEVICE]: alexAsks, [APPROVE]: { drop: true } }, act: allowDevice,
    title: 'Allow Alex CLI?', say: 'Can’t reach Automagik. Check your connection.', view: 'ask',
    more: async (page) => { expect(await page.locator('#approve').isEnabled()).toBe(true); } },
  { name: 'device-15-answered-elsewhere-first', page: 'device', query: 'user_code=ABCD-EFGH', refused: 1,
    api: { ...deviceSignedIn, [DEVICE]: alexAsks, [APPROVE]: { status: 409, json: { error: 'invalid_grant' } } },
    act: allowDevice,
    title: 'This code was used', say: 'That code was already answered.', view: 'stop',
    more: async (page) => { expect(await page.locator('#done-text').isVisible()).toBe(false); } },
  // Loaded as Ada; another tab switched the browser to Grace before Continue, so Grace claimed it.
  { name: 'device-16-ask-names-the-account-that-claimed', page: 'device', query: 'user_code=ABCD-EFGH',
    api: { '/api/auth/get-session': { json: namedAccount }, [DEVICE]: alexAsksOf('Grace Hopper') }, act: checkCode,
    title: 'Allow Alex CLI?', say: 'Allow Alex CLI only if you started it and the code matches.', view: 'ask',
    more: async (page) => {
      expect(await page.locator('#who').innerText()).toBe('Signed in as Grace Hopper');
      expect(await page.locator('#approve').isVisible()).toBe(true);
    } },

  { name: 'signed-in-01-alex', page: 'signed-in', query: 'app=alex-cli',
    api: { '/api/id/app': { json: { client_id: 'alex-cli', client_name: 'Alex CLI' } } },
    title: 'You’re signed in to Alex CLI', say: 'All set!', view: 'done',
    more: async (page) => {
      expect(await page.locator('#done-text').innerText()).toBe(closeTab);
      expect(await page.locator('#who').isHidden()).toBe(true);
    } },
  { name: 'signed-in-02-named-account', page: 'signed-in', query: 'app=alex-cli',
    api: { '/api/id/app': { json: { client_id: 'alex-cli', client_name: 'Alex CLI' } }, '/api/auth/get-session': { json: namedAccount } },
    title: 'You’re signed in to Alex CLI', say: 'All set!', view: 'done',
    more: async (page) => { expect(await page.locator('#who').innerText()).toBe('Signed in as Ada Lovelace'); } },
  { name: 'signed-in-03-placeholder-name-not-shown', page: 'signed-in', query: 'app=alex-cli',
    api: { '/api/id/app': { json: { client_id: 'alex-cli', client_name: 'Alex CLI' } }, '/api/auth/get-session': { json: passkeyAccount } },
    title: 'You’re signed in to Alex CLI', say: 'All set!', view: 'done',
    more: async (page) => { expect(await page.locator('#who').isHidden()).toBe(true); } },
  { name: 'signed-in-04-an-unknown-app-is-not-named', page: 'signed-in', query: 'app=fake-bank', refused: 1,
    api: { '/api/id/app': { status: 404, body: 'Not found' } },
    title: 'You’re signed in', say: 'All set!', view: 'done',
    more: async (page) => { expect(await page.locator('body').innerText()).not.toMatch(/fake-bank/i); } },
  { name: 'signed-in-05-text-in-the-address-is-never-shown', page: 'signed-in',
    query: 'app=%3Cscript%3EFakeBank%3C%2Fscript%3E',
    title: 'You’re signed in', say: 'All set!', view: 'done',
    more: async (page, calls) => {
      expect(made(calls, '/api/id/app')).toEqual([]);
      expect(await page.locator('body').innerText()).not.toMatch(/FakeBank|script/i);
      expect(await page.locator('script').count()).toBe(2);
    } },

  { name: 'sign-in-42-back-to-the-device-with-a-passkey-session', page: 'sign-in', query: backToDevice, api: deviceSignedIn,
    title: 'Connect a device', say: 'Enter the code your terminal shows.', view: 'code',
    more: async (page) => {
      expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe('/device?user_code=ABCD-EFGH');
      expect(await page.locator('#user-code').inputValue()).toBe('ABCD-EFGH');
    } },
  // A same-origin page the rule refuses comes first: following it would show that page's own words.
  { name: 'sign-in-43-return-to-elsewhere-is-never-followed', page: 'sign-in', query: 'return_to=%2Fsigned-in', api: deviceSignedIn,
    title: 'You’re signed in', say: 'You’re in!', view: 'done',
    more: async (page) => {
      const signIn = new URL('/sign-in', page.url()).href;
      const invalid = ['//evil.example/', 'https://evil.example/', '/\\evil.example', '/device/../consent', '/devices',
        '/device?user_code=AB&next=%2F%2Fevil', '/device?user_code=<b>', 'javascript:alert(1)', '/device#x',
        '/account/', '/account?x=1', '/account#ways-in', '/accounts', '/account%2F'];
      for (const query of [...invalid.map(return_to => new URLSearchParams({ return_to }).toString()),
        `${backToDevice}&return_to=%2Fdevice`, `${returnAccount}&return_to=%2Faccount`, `${returnAccount}&${cloud}`]) {
        await page.goto(`${signIn}?${query}`);
        await expect.poll(async () => {
          const path = new URL(page.url()).pathname;
          if (path !== '/sign-in') return path;
          const screen = await view(page).catch(() => '');
          return screen === 'loading' ? 'loading' : (screen === 'going' ? 'redirecting' : '/sign-in');
        }, { message: query }).toBe('/sign-in');
        expect(new URL(page.url()).pathname, query).toBe('/sign-in');
      }
    } },
  { name: 'sign-in-44-back-to-account-existing', page: 'sign-in', destination: 'account', query: returnAccount,
    api: { [SESSION]: sessionReply(), [LIST]: { json: rows(1) } },
    title: 'Your account', say: oneWay, view: 'profile', ways: { count: 1 } },
  { name: 'sign-in-44-back-to-account-interactive', page: 'sign-in', destination: 'account', query: returnAccount, passkey: 'ok',
    api: { ...signingIn, [SESSION]: [{ json: null }, sessionReply()], [LIST]: { json: rows(1) } },
    act: page => page.locator('#use-passkey').click(),
    title: 'Your account', say: oneWay, view: 'profile', ways: { count: 1 } },
  ...[1, 2].map((index): Scene => ({
    name: index === 1 ? 'sign-in-45-saved-going-synced' : 'sign-in-46-saved-going-device',
    page: 'sign-in', query: cloud, hash: invited,
    passkey: { get: 'ok', create: 'ok', flags: index === 1 ? 0x18 : 0x08 },
    api: { ...firstKey, [CREATE_VERIFY]: { json: { ...account, redirect: true, url: 'https://cloud.example.com/auth/callback' } } },
    act: async page => {
      if (index === 2) await page.emulateMedia({ reducedMotion: 'reduce' });
      await paused(page);
      await pressCreate(page);
    },
    title: 'You’re signed in', say: 'Passkey saved. You’re in!', view: 'going',
    more: async (page, calls) => {
      await expectSavedGoing(page, index);
      let redirects = 0;
      await page.route('https://cloud.example.com/**', (route: Route) => {
        redirects++;
        return route.fulfill({ status: 204 });
      });
      await page.clock.runFor(3999);
      expect(redirects).toBe(0);
      await page.clock.runFor(1);
      await expect.poll(() => redirects).toBe(1);
      expect(made(calls, CONTINUE)).toEqual([]);
    },
  })),
  ...[1, 2, 0].map((index, order): Scene => ({
    name: `sign-in-${47 + order}-saved-done-${['unknown', 'synced', 'device'][index]}`, page: 'sign-in',
    query: returnAccount, hash: invited, passkey: { get: 'ok', create: 'ok', flags: [undefined, 0x18, 0x08][index] },
    api: firstKey, act: async page => { await paused(page); await pressCreate(page); },
    title: 'You’re signed in', say: 'Passkey saved. You’re in!', view: 'done',
    more: async page => {
      expect(new URL(page.url()).pathname).toBe('/sign-in');
      await expectSavedDone(page, index);
    },
  })),
  { name: 'sign-in-50-help-open', page: 'sign-in', query: cloud, act: showHelp,
    title: 'Sign in to Automagik Cloud', say: passkeyLine, view: 'passkey' },
  { name: 'sign-in-51-help-open-whatsapp', page: 'sign-in', query: cloud, api: whatsappOn, act: showHelp,
    title: 'Sign in to Automagik Cloud', say: passkeyLine, view: 'passkey' },
  { name: 'sign-in-52-passkey-aborted', page: 'sign-in', query: cloud, hash: invited,
    passkey: { get: 'ok', create: 'abort' }, api: firstKey, act: pressCreate,
    title: 'Sign in to Automagik Cloud', say: 'Cancelled. Try again whenever you’re ready.', view: 'passkey',
    more: async (page, calls) => {
      await shownHelp(page, true);
      expect(await focused(page)).toBe('create-passkey');
      expect(made(calls, CREATE_VERIFY)).toEqual([]);
    } },
  { name: 'sign-in-53-signed-out', page: 'sign-in', api: { [SESSION]: sessionReply(), '/api/auth/sign-out': { json: {} } },
    act: page => page.locator('#sign-out').click(), title: 'Sign in to Automagik', say: 'Signed out.', view: 'passkey',
    more: async page => shownHelp(page, false) },
  { name: 'sign-in-saved-returned', page: 'sign-in', query: cloud, hash: invited, passkey: 'ok',
    api: { ...firstKey, [CONTINUE]: { json: { redirect: true, url: 'https://cloud.example.com/auth/callback' } } },
    act: async page => {
      const target = page.waitForRequest('https://cloud.example.com/auth/callback');
      await paused(page);
      await pressCreate(page);
      await page.locator('#saved-progress:visible').waitFor();
      await page.clock.runFor(4000);
      await target;
      await page.clock.runFor(6000);
    },
    title: 'You’re signed in', say: 'All set. You can go back to Automagik Cloud.', view: 'going',
    more: async page => {
      for (const id of ['going-note', 'saved-chip', 'saved-progress']) expect(await page.locator(`#${id}`).isHidden()).toBe(true);
    } },
  { name: 'sign-in-help-used-at-verification', page: 'sign-in', query: cloud, hash: invited, passkey: 'ok',
    api: { ...firstKey, [CREATE_VERIFY]: spentInvitation }, refused: 1, act: pressCreate,
    title: 'Sign in to Automagik Cloud', say: 'That invitation was already used. Sign in instead.', view: 'passkey',
    more: async page => shownHelp(page, true) },
  { name: 'sign-in-help-stays-open-on-other-refusal', page: 'sign-in', query: cloud, hash: invited, refused: 1,
    api: { [CREATE_OPTIONS]: retryRefused(403, 'INVITATION_INVALID') },
    act: async page => { await page.locator('#stuck-toggle').click(); await pressCreate(page); },
    title: 'Sign in to Automagik Cloud', say: 'That invitation isn’t valid or has run out. Ask for a new one.', view: 'passkey',
    more: async page => shownHelp(page, true) },
  { name: 'sign-in-help-google-open', page: 'sign-in', query: cloud, hash: invited, refused: 1,
    api: { ...googleOn, [SOCIAL]: spentInvitation }, act: async page => {
      await showHelp(page);
      await page.locator('#stuck-toggle').click();
      await page.locator('#use-google').click();
    },
    title: 'Sign in to Automagik Cloud', say: 'That invitation was already used. Sign in instead.', view: 'passkey',
    more: async page => {
      await shownHelp(page, true);
      expect(await page.locator('[data-view=passkey] #use-google').count()).toBe(1);
      expect(await page.locator('#use-google').count()).toBe(1);
    } },
  { name: 'sign-in-help-google-only', page: 'sign-in', query: cloud, hash: invited, refused: 1, passkey: 'none',
    api: { ...googleOn, [SOCIAL]: spentInvitation }, act: page => page.locator('#use-google').click(),
    title: 'Sign in to Automagik Cloud', say: 'That invitation was already used. Sign in instead.', view: 'google',
    more: async (page, calls) => {
      expect(await page.locator('#stuck-toggle').isHidden()).toBe(true);
      expect(made(calls, SOCIAL)).toHaveLength(1);
    } },
  accountScene('01-loading', '', { skeletons: 2, mood: 'work' },
    { api: { [LIST]: { hang: true } } }),
  accountScene('02-one', oneWay, { count: 1, label: 'Add a backup passkey', mood: 'wave' }, {
    more: async page => {
      expect(await textAt(page, '#keys strong')).toBe('Passkey');
      expect(await textAt(page, '#keys .ask > span')).toBe('On one device · Added 9 Dec 2026');
      expect(await textAt(page, '#ways-callout strong')).toBe('Only one way in');
      expect(await textAt(page, '#ways-warning')).toBe('It lives on one device. If that device is lost or reset, you can’t sign in. Add a backup on another device.');
      expect(await page.locator('#key-plus').isEnabled()).toBe(true);
    },
  }),
  accountScene('language-01-automatic', oneWay, { count: 1 }, {
    more: async (page, calls) => {
      await expectLanguage(page, 'Automatic');
      const help = await page.locator('#language').getAttribute('aria-describedby');
      expect(await textAt(page, `#${help}`))
        .toBe('Apps use this the next time you sign in to them. Automatic follows your browser.');
      expect(await page.locator('#language button').evaluateAll((buttons: HTMLElement[]) => buttons.map(button => button.lang)))
        .toEqual(['', 'en', 'pt-BR', 'es']);
      // The pressed choice is already set: nothing to save.
      await pickLanguage('Automatic')(page);
      expect(made(calls, LANGUAGE)).toEqual([]);
    },
  }),
  accountScene('language-02-automatic-names-what-it-means', oneWay, { count: 1 }, {
    api: { [SESSION]: spoken(null, 'pt-BR') },
    more: page => expectLanguage(page, 'Automatic (Português)', 'Automatic (Português)'),
  }),
  accountScene('language-03-saving', oneWay, { count: 1 }, {
    api: { [SESSION]: spoken('en', 'es'), [LANGUAGE]: { hang: true } }, act: pickLanguage('Português'),
    more: async (page, calls) => {
      await languageStatus(page, 'Saving language…');
      expect(await page.locator('#language').getAttribute('aria-busy')).toBe('true');
      expect(await page.locator('#language button:enabled').count()).toBe(0);
      // Not claimed before the service has it.
      await expectLanguage(page, 'English', 'Automatic (Español)');
      expect(made(calls, LANGUAGE)).toHaveLength(1);
    },
  }),
  accountScene('language-04-saved', 'Uma chave de acesso é uma forma de entrar. Vamos adicionar uma reserva.', {}, {
    title: 'Sua conta',
    api: { [LANGUAGE]: [{ json: { locale: 'pt-BR' } }, { json: { locale: null } }], [SESSION]: spoken(null, 'es') },
    act: async page => {
      // By keyboard: the control keeps its place through the save.
      await page.locator('#language-auto').focus();
      for (const key of ['Tab', 'Tab', 'Enter']) await page.keyboard.press(key);
    },
    more: async (page, calls) => {
      await languageStatus(page, 'Idioma definido: Português.');
      await expectLanguage(page, 'Português', 'Automático (Español)', 'Idioma');
      expect(await page.locator('html').getAttribute('lang')).toBe('pt-BR');
      expect(await textAt(page, '#keys-count')).toBe('1 chave de acesso');
      expect(await page.locator('#language').getAttribute('aria-busy')).toBe(null);
      expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Português');
      await pickLanguage('Automático (Español)')(page);
      // Nobody's choice: the page is the browser's again, here English.
      await languageStatus(page, 'Language set to Automatic (Español).');
      await expectLanguage(page, 'Automatic (Español)', 'Automatic (Español)');
      expect(made(calls, LANGUAGE).map(call => [call.method, call.body]))
        .toEqual([['PUT', '{"locale":"pt-BR"}'], ['PUT', '{"locale":null}']]);
    },
  }),
  accountScene('language-05-not-saved', oneWay, { count: 1 }, {
    api: { [SESSION]: spoken('en', null), [LANGUAGE]: [{ status: 500, body: '<b>raw</b>' }, { json: { locale: 'en' } },
      { status: 429, headers: { 'X-Retry-After': '9' }, json: { code: 'RATE_LIMITED' } }] },
    act: pickLanguage('Español'), refused: 2,
    more: async page => {
      for (const text of ['Could not save your language. Try again.', 'Could not save your language. Try again.',
        'Too many language changes. Try again in 9 seconds.']) {
        await languageStatus(page, text, true);
        await expectLanguage(page, 'English');
        expect(await page.locator('#language button:enabled').count()).toBe(4);
        if (text.startsWith('Could')) await pickLanguage('Español')(page);
      }
    },
  }),
  accountScene('language-06-session-ended', '', { status: endedAccount }, {
    api: { [LANGUAGE]: { status: 401, json: { code: 'UNAUTHORIZED' } } }, act: pickLanguage('Español'),
    view: 'signed-out', refused: 1,
  }),
  // Nobody is signed in any more: the page and its message are the browser's language again.
  { name: 'account-language-07-signed-out-of-another-language', page: 'account', title: 'Your account',
    say: '', view: 'signed-out', ways: { status: 'Signed out.' },
    api: { [SESSION]: spoken('es', null), [LIST]: { json: rows(1) }, '/api/auth/sign-out': { json: { success: true } } },
    act: async page => {
      expect(await heading(page)).toBe('Tu cuenta');
      await page.getByRole('button', { name: 'Cerrar sesión' }).click();
    },
    more: async page => {
      expect(await page.locator('html').getAttribute('lang')).toBe('en');
      expect(await textAt(page, '#account-sign-in')).toBe('Sign in');
    } },
  accountScene('03-two', 'You have 2 ways in.', { count: 2, label: 'Add a passkey', mood: 'wave' }, {
    more: async page => {
      expect(await page.locator('#key-plus').isEnabled()).toBe(true);
      expect(await page.locator('#ways-callout').isHidden()).toBe(true);
    },
  }),
  accountScene('04-fresh', 'You just made your passkey, so this takes one step.', { count: 1, label: 'Add a backup passkey' },
    { hash: 'ways-in', more: async page => { expect(await focused(page)).toBe('ways-in'); } }),
  accountScene('05-confirm', startConfirm, { count: 1, label: confirmLabel,
    note: 'First, confirm it’s you with a passkey you already have.' }, {
    api: { [SESSION]: sessionReply(280000) }, act: addKey,
    more: async (page, calls) => {
      expect(await focused(page)).toBe('add-key');
      expect(await page.locator('#key-plus').isDisabled()).toBe(true);
      expect(made(calls, ADD_OPTIONS)).toEqual([]);
      await page.locator('#not-now').click();
      expect(await page.locator('#not-now').isHidden()).toBe(true);
      expect(await focused(page)).toBe('add-key');
    },
  }),
  accountScene('06-confirming', 'Follow the prompt on your device.', { count: 1, label: 'Waiting for your passkey…', mood: 'work' }, {
    api: { [SESSION]: sessionReply(300000), ...confirmApi }, passkey: { get: 'pending', create: 'ok' }, act: confirmKey,
    more: async (page, calls) => {
      expect(await page.locator('#add-key').isDisabled()).toBe(true);
      expect(made(calls, ADD_OPTIONS)).toEqual([]);
    },
  }),
  accountScene('07-creating', 'Follow the prompt to save your new passkey.', { count: 1, label: 'Follow the prompt…', mood: 'work' }, {
    api: standby, passkey: { get: 'ok', create: 'pending' },
    act: async page => {
      await page.evaluate(`document.getElementById('key-plus').click(); document.getElementById('add-key').click();`);
    },
    more: async (page, calls) => {
      expect(await textAt(page, '#create-hint')).toBe('Save it somewhere new: another device, a security key or a different password manager.');
      expect(made(calls, ADD_OPTIONS)).toHaveLength(1);
      expect(made(calls, ADD_VERIFY)).toEqual([]);
    },
  }),
  accountScene('08-saving', 'Checking…', { count: 1, label: 'Saving…', mood: 'work' },
    { api: { ...standby, [ADD_VERIFY]: { hang: true } }, act: addKey }),
  accountScene('09-added', 'Backup saved. You have 2 ways in now!', { count: 2, label: 'Add a passkey', mood: 'jump' }, {
    api: { ...standby, [LIST]: { json: rows(1) } }, act: addKey,
    more: async (page, calls) => {
      // The label as the page wrote it: the approved style shows it in capitals (innerText gives NEW).
      expect(await page.locator('#keys .key-row-new .new-key').textContent()).toBe('New');
      expect(await page.locator('#key-sky .key-star-new').count()).toBe(1);
      expect(await page.locator('#key-sky .key-line-new').count()).toBe(1);
      const [add] = made(calls, ADD_VERIFY);
      expect(add.method).toBe('POST');
      expect(add.search).toBe('');
      expect(Object.keys(JSON.parse(add.body)).every(key => ['response', 'name'].includes(key))).toBe(true);
    },
  }),
  accountScene('10-cancelled', 'Cancelled. Nothing was added.', { count: 1, label: 'Add a backup passkey', mood: 'hmm' }, {
    api: standby, passkey: 'cancel', act: addKey, more: async (page, calls) => {
      expect(await page.locator('#add-key').isEnabled()).toBe(true);
      expect(made(calls, ADD_VERIFY)).toEqual([]);
    },
  }),
  accountScene('10-cancelled-confirmation', 'Cancelled. Nothing was added.', { count: 1, label: 'Add a backup passkey' },
    { api: { ...confirmApi, [SESSION]: sessionReply(300000) }, passkey: 'abort', act: confirmKey,
      more: async (_page, calls) => { expect(made(calls, ADD_OPTIONS)).toEqual([]); } }),
  accountScene('11-duplicate', 'This device already has your passkey. Save the backup somewhere else.', { count: 1, mood: 'fail' }, {
    api: standby, passkey: 'duplicate', act: addKey,
    more: async page => { expect(await page.locator('#say').getAttribute('data-tone')).toBe('oops'); },
  }),
  accountScene('12-expired', oldProof, { count: 1, label: confirmLabel },
    { api: { [ADD_OPTIONS]: expiredProof }, act: addKey, refused: 1 }),
  accountScene('12-expired-verification', oldProof, { count: 1, label: confirmLabel },
    { api: { ...standby, [ADD_VERIFY]: expiredProof }, act: addKey, refused: 1 }),
  accountScene('13-switched', 'That passkey is for another account. You’re signed in to it now.', { count: 2, mood: 'hmm' }, {
    localAvatar: true,
    api: { ...standby, [SESSION]: [sessionReply(300000), { json: (origin: string) => {
      const details = sessionReply(0, 'passkey', { id: 'ada', name: 'Ada Lovelace' }).json as () => object;
      return { ...details(), user: { id: 'ada', name: 'Ada Lovelace', image: origin + alternatePhoto } };
    } }],
      [LIST]: [{ json: rows(1) }, { json: [row(4), row(5)] }], ...confirmApi,
      [AUTH_VERIFY]: sessionReply(0, 'passkey', { id: 'ada', name: 'Ada Lovelace' }) },
    act: async (page, calls) => {
      await confirmKey(page);
      await expect.poll(() => made(calls, ADD_OPTIONS).length > 0 || made(calls, SESSION).length > 1).toBe(true);
      expect(made(calls, ADD_OPTIONS)).toEqual([]);
    },
    more: async (page, calls) => {
      expect(await textAt(page, '#account-name')).toBe('Ada Lovelace');
      expect(await page.locator('#avatar-image').getAttribute('src')).toBe(alternatePhoto);
      expect(await page.locator('#keys strong').allInnerTexts()).toEqual(['Key 4', 'Key 5']);
      expect(await page.locator('#keys .new-key').count()).toBe(0);
      expect(await focused(page)).toBe('title');
      expect(made(calls, METHODS)).toHaveLength(2);
      expect(made(calls, ADD_OPTIONS)).toEqual([]);
    },
  }),
  accountScene('14-failed', 'The passkey wasn’t saved. Try again.', { count: 1, label: 'Add a backup passkey', mood: 'fail' },
    { api: { ...standby, [ADD_VERIFY]: retryRefused(403, 'OTHER') }, act: addKey, refused: 1 }),
  accountScene('15-rate', 'Too many tries. Take a short break.', { count: 1, mood: 'fail' }, {
    api: { [ADD_OPTIONS]: [{ status: 429, headers: { 'X-Retry-After': '42' } }, { json: makeOptions }] },
    act: async page => { await paused(page); await addKey(page); }, refused: 1,
    more: async page => {
      expect(await textAt(page, '#add-wait')).toBe('Try again in 42 s');
      expect(await page.locator('#key-plus').isDisabled()).toBe(true);
      await page.clock.runFor(41000);
      expect(await textAt(page, '#add-wait')).toBe('Try again in 1 s');
      expect(await page.locator('#add-key').isDisabled()).toBe(true);
      await page.clock.runFor(1000);
      expect(await page.locator('#key-plus').isEnabled()).toBe(true);
      expect(await page.locator('#add-key').isEnabled()).toBe(true);
    },
  }),
  accountScene('16-offline', 'Can’t reach Automagik. Check your connection.', { count: 1, mood: 'fail' },
    { api: { [ADD_OPTIONS]: { drop: true } }, act: addKey, refused: 1 }),
  accountScene('17-ended', '', { status: endedAccount },
    { view: 'signed-out', api: { [ADD_OPTIONS]: retryRefused(401) }, act: addKey, refused: 1 }),
  accountScene('18-unsupported', 'This browser can’t use passkeys.', { count: 1, mood: 'hmm',
    note: 'Open this page in an up-to-date Safari, Chrome, Edge or Firefox to add a passkey.' },
    { passkey: 'none', more: async page => {
      expect(await page.locator('#key-plus').count()).toBe(0);
      expect(await page.locator('#key-sky .key-empty').count()).toBe(1);
      expect(await page.locator('#add-key').isHidden()).toBe(true);
    } }),
  accountScene('19-list-failed', '', { mood: 'hmm', note: 'Couldn’t load your passkeys.' }, {
    api: { [LIST]: [retryRefused(500), { json: rows(1) }] }, refused: 1,
    more: async (page, calls) => {
      expect(await page.locator('#key-sky').isHidden()).toBe(true);
      expect(await textAt(page, '#keys-count')).toBe('');
      await page.locator('#retry-list').click();
      await expect.poll(() => textAt(page, '#keys-count')).toBe('1 passkey');
      expect(await focused(page)).toBe('ways-in');
      expect(made(calls, LIST)).toHaveLength(2);
    },
  }),
  accountScene('20-empty', '', { count: 0, note: 'No passkeys yet. You sign in with WhatsApp.' }, {
    api: { [SESSION]: sessionReply(0, 'whatsapp') },
    more: async page => {
      expect(await page.locator('#key-sky .key-empty').count()).toBe(1);
      expect(await page.locator('#ways-actions').isHidden()).toBe(true);
    },
  }),
  accountScene('legacy-empty', '', { count: 0, note: 'No passkeys yet.' }, {
    api: { [SESSION]: { json: account } },
    more: async page => { expect(await page.locator('#ways-actions').isHidden()).toBe(true); },
  }),
  accountScene('legacy-confirm', startConfirm, { count: 1, label: confirmLabel }, {
    api: { [SESSION]: { json: account } }, act: addKey,
    more: async (_page, calls) => { expect(made(calls, ADD_OPTIONS)).toEqual([]); },
  }),
  accountScene('malformed-confirmation', 'That passkey didn’t work here. Try again.', { count: 1 }, {
    api: { [SESSION]: sessionReply(300000), ...confirmApi, [AUTH_VERIFY]: { json: { user: { id: '' } } } },
    act: confirmKey, more: async (_page, calls) => { expect(made(calls, ADD_OPTIONS)).toEqual([]); },
  }),
  accountScene('rejected-confirmation', 'That passkey didn’t work here. Try again.', { count: 1 }, {
    api: { [SESSION]: sessionReply(300000), ...confirmApi, [AUTH_VERIFY]: retryRefused(401, 'AUTHENTICATION_FAILED') },
    act: confirmKey, refused: 1,
    more: async (page, calls) => {
      expect(made(calls, SESSION)).toHaveLength(2);
      expect(made(calls, ADD_OPTIONS)).toEqual([]);
      expect(await page.locator('#add-key').isEnabled()).toBe(true);
    },
  }),
  accountScene('21-synced', oneWay, { count: 1, mood: 'wave' }, {
    api: { [LIST]: { json: [row(1, true)] } },
    more: async page => {
      expect(await page.locator('#keys .key-status.synced').count()).toBe(1);
      expect(await textAt(page, '#ways-warning')).toBe('It’s synced to your other devices. Add a backup somewhere else in case you lose access to your password manager.');
    },
  }),
  accountScene('22-added-more', 'Passkey saved. You have 3 ways in now!', { count: 3, label: 'Add a passkey', mood: 'jump' },
    { api: { ...standby, [LIST]: { json: rows(2) }, [ADD_VERIFY]: { json: row(3) } }, act: addKey }),
  accountScene('23-three', 'You have 3 ways in.', { count: 3, label: 'Add a passkey' }, {
    more: async page => {
      expect(await page.locator('#key-sky svg.key-mark').count()).toBe(3);
      expect(await page.locator('#key-plus').count()).toBe(0);
    },
  }),
  accountScene('24-many', 'You have 8 ways in.', { count: 8, label: 'Add a passkey' }, {
    more: async page => {
      expect(await page.locator('#key-sky svg.key-mark').count()).toBe(6);
      expect(await textAt(page, '.key-overflow')).toBe('+2');
    },
  }),
  accountScene('25-signed-out', '', { status: 'Signed out.' }, {
    view: 'signed-out', act: page => page.locator('#account-sign-out').click(), api: { '/api/auth/sign-out': { json: {} } },
  }),
  accountScene('26-google-connected', oneWay, { count: 1 }, {
    api: { ...linked, [CONFIG]: { json: { googleEnabled: true, workspaceConnectionsUrl: workspace } } },
    more: async page => {
      expect(await textAt(page, '#ways-in #google-status')).toBe('Google connected · northwind.example');
      expect(await page.locator('#ways-in #disconnect-google').isVisible()).toBe(true);
      expect(await page.locator('#account-sign-out + #workspace-link').getAttribute('href')).toBe(workspace);
    },
  }),
  accountScene('27-google-first-passkey', '', { count: 0, label: 'Add a passkey', note: 'No passkeys yet. You sign in with Google.' }, {
    api: { ...googleOn, ...linked, [SESSION]: sessionReply(290000, 'google') },
    more: async (page, calls) => {
      expect(await page.locator('#key-plus').isEnabled()).toBe(true);
      // The page set its five-minute timer while loading, before any test clock could be put in
      // (a clock installed now cannot fire it): the last ten seconds are waited for real.
      await expect.poll(() => said(page), { timeout: 15000 }).toBe(googleOld);
      expect(await page.locator('#ways-actions').isHidden()).toBe(true);
      expect(made(calls, AUTH_OPTIONS)).toEqual([]);
    },
  }),
  accountScene('28-google-first-stale', googleOld, { count: 0, note: 'No passkeys yet. You sign in with Google.' }, {
    api: { ...googleOn, ...linked, [SESSION]: sessionReply(300000, 'google') },
    more: async (page, calls) => {
      expect(await page.locator('#ways-actions').isHidden()).toBe(true);
      expect(await page.locator('#key-plus').count()).toBe(0);
      expect(made(calls, AUTH_OPTIONS)).toEqual([]);
    },
  }),
  ...[ADD_OPTIONS, ADD_VERIFY].map((path, index) => accountScene(`28-google-first-refused-${index}`, googleOld, { count: 0 }, {
    api: { ...googleOn, ...linked, ...standby, [SESSION]: sessionReply(0, 'google'), [LIST]: { json: [] }, [path]: expiredProof },
    act: addKey, refused: 1,
    more: async (page, calls) => {
      expect(await page.locator('#ways-actions').isHidden()).toBe(true);
      expect(made(calls, AUTH_OPTIONS)).toEqual([]);
    },
  })),
  accountScene('29-google-first-added', googleAdded, { count: 1, label: 'Add a backup passkey' }, {
    api: { ...googleOn, ...linked, ...standby, [LIST]: { json: [] }, [SESSION]: sessionReply(0, 'google') }, act: addKey,
    more: async (page, calls) => {
      expect(await page.locator('.new-key').count()).toBe(1);
      expect(made(calls, AUTH_OPTIONS)).toEqual([]);
      await addKey(page);
      await expect.poll(() => textAt(page, '#add-label')).toBe(confirmLabel);
      expect(made(calls, ADD_OPTIONS)).toHaveLength(1);
    },
  }),
  accountScene('30-google-available', oneWay, { count: 1 }, {
    api: { ...googleOn, [METHODS]: { json: { googleLinked: false } } },
    more: async page => {
      expect(await textAt(page, '#google-status')).toBe('Google available');
      expect(await page.locator('#connect-google').isVisible()).toBe(true);
      expect(await page.locator('#workspace-link').isHidden()).toBe(true);
    },
  }),
  accountScene('31-workspace-only', oneWay, { count: 1 }, {
    api: { [CONFIG]: { json: { googleEnabled: false, workspaceConnectionsUrl: workspace } } },
    more: async page => {
      expect(await page.locator('#workspace-link').getAttribute('target')).toBe('_blank');
      expect(await page.locator('#google-status').isHidden()).toBe(true);
      expect(await page.locator('#connect-google').isHidden()).toBe(true);
    },
  }),
  ...[
    ['connected', 'Google connected.'], ['conflict', 'That Google account could not be linked.'],
    ['failed', 'Could not connect Google. Try again.'],
  ].map(([state, message]) => accountScene(`google-result-${state}`, message, { count: 1 }, {
    query: `google=${state}`, api: { ...googleOn, ...linked },
    more: async page => { expect(new URL(page.url()).search).toBe(''); },
  })),
  ...[
    ['disconnected', 'unlink', 200, 'Google disconnected.'],
    ['connect-stale', 'link', 403, 'Sign in again with a passkey before connecting Google.'],
    ['disconnect-stale', 'unlink', 403, 'Sign in again before disconnecting Google.'],
    ['last-method', 'unlink', 409, 'Add a passkey before disconnecting Google.'],
  ].map(([name, operation, status, message]) => accountScene(`google-${name}`, String(message), { count: 1 }, {
    api: { ...googleOn, ...linked, [METHODS]: status === 200
      ? [{ json: { googleLinked: true } }, { json: { googleLinked: false } }]
      : { json: { googleLinked: operation === 'unlink' } },
      [`/api/auth/google/${operation}`]: status === 200 ? { json: {} } : retryRefused(Number(status)) },
    act: page => page.locator(operation === 'link' ? '#connect-google' : '#disconnect-google').click(),
    refused: status === 200 ? 0 : 1,
  })),
  accountScene('google-linked-no-domain-list-error', '', { note: 'Couldn’t load your passkeys.' }, {
    api: { [CONFIG]: { json: { googleEnabled: true, workspaceConnectionsUrl: 'https://user@connections.example/' } },
      [METHODS]: { json: { googleLinked: true } }, [LIST]: retryRefused(500) }, refused: 1,
    more: async page => {
      await expect.poll(() => textAt(page, '#google-status')).toBe('Google connected');
      expect(await page.locator('#disconnect-google').isVisible()).toBe(true);
      expect(await page.locator('#workspace-link').isHidden()).toBe(true);
    },
  }),
  accountScene('google-methods-error', oneWay, { count: 1 }, {
    api: { [METHODS]: retryRefused(500), [CONFIG]: { json: { googleEnabled: true, workspaceConnectionsUrl: workspace } } },
    refused: 1, more: async page => {
      expect(await page.locator('#workspace-link').isVisible()).toBe(true);
      expect(await page.locator('#connect-google').locator('..').isHidden()).toBe(true);
    },
  }),
  accountScene('google-config-error', oneWay, { count: 1 },
    { api: { ...linked, [CONFIG]: retryRefused(500) }, refused: 1 }),
];

// The browser's own passkey prompt cannot be pictured, so each state scripts its outcome.
const authenticator = (mode: Scene['passkey']) => `(() => {
  const fixture = ${JSON.stringify(typeof mode === 'object' ? mode : { get: mode, create: mode })};
  if (fixture.get === 'none') { delete window.PublicKeyCredential; return; }
  const credential = {
    response: fixture.flags === undefined ? {} : { getAuthenticatorData: () => {
      const data = new Uint8Array(37);
      data[32] = fixture.flags;
      return data.buffer;
    } },
    toJSON: () => ({ id: 'stub', rawId: 'stub', type: 'public-key', response: {}, clientExtensionResults: {} })
  };
  const errors = { cancel: 'NotAllowedError', abort: 'AbortError', duplicate: 'InvalidStateError' };
  const answer = mode => () => mode === 'pending' ? new Promise(() => {}) :
    errors[mode] ? Promise.reject(new DOMException('Test prompt result', errors[mode])) : Promise.resolve(credential);
  Object.defineProperty(navigator, 'credentials', {
    configurable: true, value: { get: answer(fixture.get), create: answer(fixture.create) }
  });
})()`;

// `mute`: in another language, where the English `say` is not what the host says.
async function stage(context: any, origin: string, scene: Scene, phone = false, mute = false) {
  if (stopped.has(context)) throw new Error(`${scene.name}: staged in a context whose clock an earlier state paused`);
  const page = await context.newPage();
  const calls: Call[] = [];
  const turns: Record<string, number> = {};
  await page.addInitScript(authenticator(scene.passkey ?? 'pending'));
  const healthy: Record<string, Reply> = {
    '/api/id/config': { json: { phoneEnabled: false, whatsappEnabled: false } },
    '/api/auth/get-session': { json: null },
    [METHODS]: { json: { hasPasskey: false, passkeyCount: 0, googleLinked: false, verifiedDomain: null } },
    '/api/auth/oauth2/public-client-prelogin': { json: { client_id: 'automagik-cloud', client_name: 'Automagik Cloud' } },
  };
  await page.route(`${origin}/api/**`, (route: any) => {
    const { pathname: path, search } = new URL(route.request().url());
    calls.push({ path, method: route.request().method(), search, body: route.request().postData() ?? '',
      ticket: route.request().headers()['x-automagik-admission'] });
    const scripted = scene.api?.[path] ?? healthy[path] ?? { status: 500, body: 'not scripted' };
    const turn = turns[path] = (turns[path] ?? 0) + 1;
    const reply = Array.isArray(scripted) ? scripted[Math.min(turn, scripted.length) - 1] : scripted;
    if (reply.hang) return undefined;
    if (reply.drop) return route.abort('failed');
    const json = typeof reply.json === 'function' ? reply.json(origin) : reply.json;
    return route.fulfill({
      status: reply.status ?? 200, headers: reply.headers,
      contentType: reply.body === undefined ? 'application/json' : 'text/html',
      body: reply.body ?? JSON.stringify(json ?? null),
    });
  });
  if (scene.localAvatar) {
    await page.route(origin + alternatePhoto,
      (route: Route) => route.fulfill({ path: resolve('pages/assets/icon.png'), contentType: 'image/png' }));
  }
  // The product's callback is not this service: answer with no content, so the browser
  // stays on the page and its last state can be seen.
  await page.route('https://cloud.example.com/**', (route: any) => route.fulfill({ status: 204 }));
  const seen = watch(page);
  await page.goto(`${origin}/${scene.page}${scene.query ? `?${scene.query}` : ''}${scene.hash ? `#${scene.hash}` : ''}`);
  if (scene.view !== 'loading') {
    await page.locator('#card[aria-busy="false"]').waitFor().catch((error: Error) => {
      throw new Error(`${scene.name}: ${error.message}\n${seen.errors.join('\n')}`);
    });
  }
  if (scene.page === 'account' && scene.act) {
    await page.locator('#ways-in[aria-busy=false]:visible').waitFor();
  }
  await scene.act?.(page, calls);
  if (scene.destination) await page.waitForURL(`${origin}/${scene.destination}`);
  // The pointer leaves the card, so no button is pictured or measured under it.
  await page.mouse.move(1, 1);
  await viewAt(page, scene.view).waitFor();
  if (!mute) await expect.poll(() => said(page), { timeout: 10000, message: scene.name }).toBe((phone && scene.sayOnPhone) || scene.say);
  if (scene.ways) {
    const { count, skeletons, status, mood, label, note } = scene.ways;
    if (status) {
      await expect.poll(() => textAt(page, '#account-status')).toBe(status);
      for (const id of ['host', 'ways-in', 'account-session', 'workspace-link']) {
        expect(await page.locator(`#${id}`).isHidden()).toBe(true);
      }
      expect(await page.locator('#account-sign-in').getAttribute('href')).toBe('/sign-in?return_to=/account');
    } else {
      const loading = skeletons !== undefined;
      await page.locator(`#ways-in[aria-busy=${loading}]:visible`).waitFor();
      if (skeletons !== undefined) {
        expect(await page.locator('#keys .key-skeleton').count()).toBe(skeletons);
        expect(await page.locator('#key-sky').isHidden()).toBe(true);
        expect(await page.locator('#ways-actions').isHidden()).toBe(true);
      }
      if (count !== undefined) {
        expect(await textAt(page, '#keys-count')).toBe(`${count} ${count === 1 ? 'passkey' : 'passkeys'}`);
        expect(await page.locator('#keys .key-name').count()).toBe(count);
      }
      if (mood) expect(await page.locator('#scene').getAttribute('data-mood')).toBe(mood);
      if (label) await expect.poll(() => textAt(page, '#add-label')).toBe(label);
      if (note) await expect.poll(() => textAt(page, '#ways-note')).toBe(note);
      if (!scene.say) expect(await page.locator('#say').isHidden()).toBe(true);
    }
  }
  await page.evaluate('document.fonts.ready.then(() => true)');
  return { page, seen, calls };
}

describe('pages: every state', () => {
  const chosen = scenes.filter(scene => !only.length || only.some(part => scene.name.includes(part)));

  test('each state says what it should, with no console error and only contract calls', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin } = await world();
    // Every state in a desk browser's narrow window; the WhatsApp states again on a phone,
    // where a button takes the place of the code to scan.
    for (const phone of [false, true]) {
      const options = { viewport: { width: 390, height: 844 }, ...(phone ? { hasTouch: true, isMobile: true } : {}) };
      let context = await browser.newContext(options);
      for (const scene of chosen.filter(scene => !phone || scene.name.includes('whatsapp'))) {
        const label = `${scene.name}${phone ? ' on a phone' : ''}`;
        const { page, seen, calls } = await stage(context, origin, scene, phone);
        expect(await onPhone(page), label).toBe(phone);
        expect(await heading(page), label).toBe(scene.title);
        expect(await view(page), label).toBe(scene.view);
        await scene.more?.(page, calls);
        for (const width of [390, 320]) {
          await page.setViewportSize({ width, height: 700 });
          const overflow = await page.evaluate('document.documentElement.scrollWidth - window.innerWidth');
          expect(overflow, `${label} at ${width}`).toBeLessThanOrEqual(0);
          const clipped = await page.evaluate(`[...document.querySelectorAll(
            '#card .button, #card .link, #card h1, #say, #wa-code, #ways-in .button, #ways-in .link, #account-session .link')]
            .filter(node => node.offsetParent && node.scrollWidth > node.clientWidth + 1).map(node => node.id)`);
          expect(clipped, `${label} at ${width}`).toEqual([]);
        }
        expectOnlyContract(seen, origin, ['https://cloud.example.com/auth/callback']);
        expectErrors(seen, scene.refused ?? 0);
        await page.close();
        context = await unpaused(context, options);
      }
      await context.close();
    }
  }, 600000);

  test('layout: the letter\'s label on one line beside the code, a fixed step under the logo on a phone, the whole Genie in front of the card', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin } = await world();
    const named = (name: string) => scenes.find(scene => scene.name === name)!;
    const host = `(() => {
      const logo = document.querySelector('.brand').getBoundingClientRect(), scene = document.querySelector('#scene');
      const pet = document.querySelector('#pet').getBoundingClientRect(), card = document.querySelector('#card').getBoundingClientRect();
      const front = document.elementFromPoint(pet.left + pet.width / 2, card.top + 2);
      return {
        step: scene.getBoundingClientRect().top - logo.bottom, who: scene.dataset.who, art: getComputedStyle(document.querySelector('#pet')).backgroundImage,
        pet: [Math.round(pet.width), Math.round(pet.height)], over: pet.bottom - card.top, clear: pet.top >= logo.bottom, front: front ? front.id : '',
      };
    })()`;
    // A desk browser: the code to scan with the letter beside it, the label on one line; in
    // a window too narrow for the pair, the letter goes under the code.
    // No motion here: the host's breathing would change the sizes measured.
    const desk = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const waiting = await stage(desk, origin, named('sign-in-20-whatsapp-waiting-for-the-message'));
    for (const [width, beside] of [[1440, true], [700, true], [480, true], [479, false], [390, false]] as const) {
      await waiting.page.setViewportSize({ width, height: 900 });
      const letter = await waiting.page.evaluate(`(() => {
        const label = document.querySelector('.letter-label'), range = document.createRange(); range.selectNodeContents(label);
        const code = document.querySelector('#qr').getBoundingClientRect(), box = document.querySelector('.letter').getBoundingClientRect();
        return {
          lines: new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size, shown: code.width >= 148,
          beside: box.left >= code.right && box.top < code.bottom && box.bottom > code.top, under: box.top >= code.bottom,
        };
      })()`);
      expect(letter, `the letter at ${width}`).toEqual({ lines: 1, shown: true, beside, under: !beside });
    }
    await waiting.page.close();
    // There Genie is centred with the card; it is the whole figure, in front of the card.
    const wide = await stage(desk, origin, named('sign-in-02-passkey'));
    const centred = await wide.page.evaluate(host) as any;
    expect([centred.who, centred.pet, centred.front, centred.clear]).toEqual(['genie', [150, 163], 'pet', true]);
    expect(centred.art).toContain('/assets/genie-faces.webp');
    expect(centred.step).toBeGreaterThan(44);
    await wide.page.close();
    await desk.close();
    // A phone: the host and the card start the same short step under the logo in every
    // state that fits the screen, and Genie's tail ends over the card's edge, in front.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce' });
    const steps: number[] = [];
    for (const name of ['sign-in-01-loading', 'sign-in-02-passkey', 'sign-in-06-passkey-failed', 'consent-02-ask']) {
      const { page } = await stage(phone, origin, named(name), true);
      const place = await page.evaluate(host) as any;
      expect([place.who, place.pet, place.front, place.clear], name).toEqual(['genie', [132, 143], 'pet', true]);
      expect(place.art, name).toContain('/assets/genie-faces.webp');
      expect(place.over, name).toBeGreaterThan(0);
      expect(place.over, name).toBeLessThanOrEqual(14);
      expect(place.step, name).toBeGreaterThanOrEqual(12);
      expect(place.step, name).toBeLessThanOrEqual(44);
      steps.push(place.step);
      await page.close();
    }
    for (const step of steps) expect(step).toBeCloseTo(steps[0], 1);
    await phone.close();
  }, 120000);

  test('the logo: the set\'s file for the theme, drawn unstretched at the site\'s sizes, centred, on both pages', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin } = await world();
    const named = (name: string) => scenes.find(scene => scene.name === name)!;
    const measure = `(async () => {
      const image = document.querySelector('.brand img'); await image.decode();
      const box = image.getBoundingClientRect(), style = getComputedStyle(image);
      return {
        file: image.currentSrc.split('/').pop(), drawn: image.naturalWidth > 0, name: image.alt, size: [box.width, box.height],
        off: box.left + box.width / 2 - innerWidth / 2, top: box.top, over: document.documentElement.scrollWidth - innerWidth,
        effects: [style.filter, style.opacity, style.transform].join(' '), pictures: document.images.length,
      };
    })()`;
    for (const colorScheme of ['light', 'dark'] as const) {
      for (const [width, height, mark] of [[1440, 900, 32], [390, 844, 26], [320, 700, 23]] as const) {
        const context = await browser.newContext({ viewport: { width, height }, colorScheme, reducedMotion: 'reduce' });
        for (const name of ['sign-in-02-passkey', 'consent-02-ask']) {
          const label = `${name} ${colorScheme} ${width}`;
          const { page } = await stage(context, origin, named(name));
          const logo = await page.evaluate(measure) as any;
          expect([logo.file, logo.drawn, logo.name, logo.pictures], label).toEqual([`automagik-lockup-three-colours-${colorScheme === 'dark' ? 'cream' : 'ink'}-header.svg`, true, 'Automagik', 1]);
          expect(Math.abs(logo.size[1] - mark * 264 / 222), label).toBeLessThanOrEqual(0.6);
          expect(Math.abs(logo.size[0] - mark * 1632.34 / 222), label).toBeLessThanOrEqual(0.6);
          expect(Math.abs(logo.off), label).toBeLessThanOrEqual(1);
          expect(logo.top, label).toBeGreaterThanOrEqual(0);
          expect(logo.over, label).toBeLessThanOrEqual(0);
          expect(logo.effects, label).toBe('none 1 none');
          await page.close();
        }
        await context.close();
      }
    }
  }, 180000);

  test('connect a device and signed in: 1440 and 390, light and dark, nothing overflows or errs', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin } = await world();
    const named = (name: string) => scenes.find(scene => scene.name === name)!;
    const check = `(() => {
      const image = document.querySelector('.brand img'), card = document.querySelector('#card').getBoundingClientRect();
      const pet = document.querySelector('#pet').getBoundingClientRect();
      return {
        over: document.documentElement.scrollWidth - innerWidth, logo: image.currentSrc.split('/').pop(), drawn: image.naturalWidth > 0,
        clipped: [...document.querySelectorAll('#card .button, #card h1, #say, #user-code, #who, #ask-code, #done-text')]
          .filter(node => node.offsetParent && node.scrollWidth > node.clientWidth + 1).map(node => node.id || node.className),
        inside: card.left >= 0 && card.right <= innerWidth, genie: getComputedStyle(document.querySelector('#pet')).backgroundImage,
        front: document.elementFromPoint(pet.left + pet.width / 2, card.top + 2)?.id ?? '',
      };
    })()`;
    for (const colorScheme of ['light', 'dark'] as const) {
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        const context = await browser.newContext({ viewport: { width, height }, colorScheme, reducedMotion: 'reduce',
          ...(width < 700 ? { hasTouch: true, isMobile: true } : {}) });
        for (const name of ['device-04-code', 'device-06-ask', 'device-08-allowed', 'device-11-expired-code', 'signed-in-01-alex', 'signed-in-02-named-account']) {
          const label = `${name} ${colorScheme} ${width}`;
          const scene = named(name);
          const { page, seen } = await stage(context, origin, scene, width < 700);
          expect(await heading(page), label).toBe(scene.title);
          const drawn = await page.evaluate(check) as any;
          expect(drawn.over, label).toBeLessThanOrEqual(0);
          expect(drawn.clipped, label).toEqual([]);
          expect([drawn.logo, drawn.drawn, drawn.inside, drawn.front], label)
            .toEqual([`automagik-lockup-three-colours-${colorScheme === 'dark' ? 'cream' : 'ink'}-header.svg`, true, true, 'pet']);
          expect(drawn.genie, label).toContain('/assets/genie-faces.webp');
          expectOnlyContract(seen, origin);
          expectErrors(seen, scene.refused ?? 0);
          await page.close();
        }
        await context.close();
      }
    }
  }, 240000);

  // The same states in the other two languages: nothing left in English, nothing too long for its place.
  test.for(['pt-BR', 'es'])('each state fits and is whole in %s', { timeout: 600000 }, async (locale, { skip }) => {
    if (!(await chromium())) return skip();
    const { origin } = await world();
    const source = await read('i18n.js');
    const phrases = runInNewContext(`(${/const PHRASES = (\{[^]*?\n  \});/.exec(source)![1]})`) as Record<string, string[]>;
    const column = locale === 'es' ? 1 : 0;
    const english = Object.keys(phrases).filter(phrase => phrases[phrase][column] !== phrase);
    const options = { viewport: { width: 390, height: 844 }, locale };
    let context = await browser.newContext(options);
    // The language states choose their own; they are checked above.
    for (const scene of chosen.filter(scene => !scene.name.includes('language') && !scene.destination)) {
      const { page, seen } = await stage(context, origin, { ...scene, say: '', sayOnPhone: undefined, ways: undefined }, false, true);
      expect(await page.locator('html').getAttribute('lang'), scene.name).toBe(locale);
      const texts: string[] = await page.evaluate(`(() => {
        const found = [document.title], walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (walk.nextNode()) {
          const parent = walk.currentNode.parentElement;
          if (walk.currentNode.data.trim() && parent.checkVisibility()) found.push(walk.currentNode.data.trim());
        }
        return found;
      })()`);
      expect(texts.filter(text => english.includes(text)), scene.name).toEqual([]);
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 700 });
        expect(await page.evaluate('document.documentElement.scrollWidth - window.innerWidth'),
          `${scene.name} at ${width}`).toBeLessThanOrEqual(0);
        expect(await page.evaluate(`[...document.querySelectorAll(
          '#card .button, #card .link, #card h1, #say, #wa-code, #ways-in .button, #ways-in .link, #account-session .link, #language button')]
          .filter(node => node.offsetParent && node.scrollWidth > node.clientWidth + 1).map(node => node.id + node.textContent)`),
          `${scene.name} at ${width}`).toEqual([]);
      }
      expect(seen.errors.filter(error => !/^Failed to load resource/.test(error)), scene.name).toEqual([]);
      await page.close();
      context = await unpaused(context, options);
    }
    await context.close();
  });

  test('a page in another language is not seen in English first, and is not lost without its words', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin } = await world();
    const context = await browser.newContext({ locale: 'pt-BR' });
    const shown = (page: any) => page.evaluate("getComputedStyle(document.body).visibility");
    const page = await context.newPage();
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(`${origin}/i18n.js`, async (route: Route) => { await held; await route.continue(); });
    await page.goto(`${origin}/sign-in`, { waitUntil: 'commit' });
    await page.locator('#use-passkey').waitFor({ state: 'attached' });
    expect(await page.locator('#lead').textContent()).toBe('Sign in');
    expect(await shown(page)).toBe('hidden');
    release();
    await page.locator('#use-passkey').waitFor();
    expect(await shown(page)).toBe('visible');
    expect(await page.title()).toBe('Entrar · Automagik ID');
    expect(await textAt(page, '#use-passkey')).toBe('Entrar com chave de acesso');
    // The words never come: the page shows as it is written.
    const lost = await context.newPage();
    await lost.route(`${origin}/i18n.js`, (route: Route) => route.abort('failed'));
    await lost.goto(`${origin}/sign-in`);
    await expect.poll(() => shown(lost), { timeout: 10000 }).toBe('visible');
    await context.close();
    // No scripts at all: one line, in the page's language.
    const plain = await browser.newContext({ locale: 'es', javaScriptEnabled: false });
    const still = await plain.newPage();
    await still.goto(`${origin}/sign-in`);
    expect(await still.locator('noscript').innerText()).toBe('Activa JavaScript para iniciar sesión.');
    await plain.close();
  }, 60000);

  test('the person\'s language wins over the browser\'s once the page knows them', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin } = await world();
    const context = await browser.newContext({ locale: 'pt-BR' });
    const scene = chosen.find(scene => scene.name.includes('language-02'));
    if (!scene) return skip();
    for (const [locale, title] of [['es', 'Tu cuenta'], ['en', 'Your account'], [null, 'Sua conta']] as const) {
      const { page } = await stage(context, origin, { ...scene, say: '', ways: undefined, more: undefined,
        api: { ...scene.api, [SESSION]: spoken(locale, 'es') } }, false, true);
      expect(await heading(page)).toBe(title);
      expect(await page.locator('html').getAttribute('lang')).toBe(locale ?? 'pt-BR');
      await page.close();
    }
    await context.close();
  }, 60000);

  test('a framed page shows nothing and calls nothing', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin } = await world();
    const context = await browser.newContext();
    const page = await context.newPage();
    const seen = watch(page);
    // The Worker's own answer says DENY, so the browser refuses to frame it. A host that
    // lost that header is played here by the same files without it: the script hides them.
    for (const name of PAGES) {
      const body = await read(`${name}.html`);
      await page.route(`${origin}/bare/${name}?*`, (route: any) => route.fulfill({ contentType: 'text/html', body }));
    }
    await page.route(`${origin}/host`, (route: any) => route.fulfill({
      contentType: 'text/html',
      body: PAGES.map(name => `<iframe src="/${name}?${cloud}"></iframe><iframe src="/bare/${name}?${cloud}"></iframe>`).join(''),
    }));
    await page.goto(`${origin}/host`);
    await page.waitForLoadState('networkidle');
    const frames = page.frames().slice(1);
    expect(frames).toHaveLength(PAGES.length * 2);
    let refused = 0;
    let hidden = 0;
    for (const frame of frames) {
      if (new URL(frame.url()).pathname.startsWith('/bare/')) {
        expect(await frame.locator('#card').count(), frame.url()).toBe(1);
        expect(await frame.evaluate('document.documentElement.hidden'), frame.url()).toBe(true);
        hidden++;
      } else {
        expect(await frame.locator('#card').count(), frame.url()).toBe(0);
        refused++;
      }
    }
    expect([refused, hidden]).toEqual([PAGES.length, PAGES.length]);
    expect(seen.requests.filter(entry => entry.includes(`${origin}/id.js`))).toHaveLength(PAGES.length);
    expect(seen.requests.filter(entry => entry.includes('/api/'))).toEqual([]);
    await context.close();
  }, 60000);

  test.runIf(shots)('pictures of every state at 1440 and 390, light and dark', async ({ skip }) => {
    if (!(await chromium())) return skip();
    const { origin } = await world();
    await mkdir(shots, { recursive: true });
    const sizes = [
      { width: 1440, height: 900, scale: 1, schemes: ['light', 'dark'] },
      { width: 390, height: 844, scale: 2, schemes: ['light', 'dark'] },
      { width: 320, height: 568, scale: 2, schemes: ['light'] },
    ];
    for (const size of sizes) {
      for (const scheme of size.schemes) {
        const options = {
          viewport: { width: size.width, height: size.height }, deviceScaleFactor: size.scale,
          colorScheme: scheme, hasTouch: size.width < 700, isMobile: size.width < 700,
        };
        let context = await browser.newContext(options);
        for (const scene of chosen) {
          const { page } = await stage(context, origin, scene, size.width < 700);
          await page.waitForTimeout(350);
          await page.screenshot({ path: resolve(shots, `${scene.name}-${size.width}-${scheme}.png`),
            fullPage: size.width === 320 || scene.page === 'account' || scene.destination === 'account' });
          await page.close();
          context = await unpaused(context, options);
        }
        await context.close();
      }
    }
    const rows = chosen.map(scene => `| ${scene.name} | ${scene.title} | ${scene.say}${scene.sayOnPhone ? ` On a phone: ${scene.sayOnPhone}` : ''} | ` +
      sizes.flatMap(size => size.schemes.map(scheme =>
        `[${size.width} ${scheme}](${scene.name}-${size.width}-${scheme}.png)`)).join(' · ') + ' |');
    await writeFile(resolve(shots, 'INDEX.md'), [
      '# Automagik ID pages: every state', '',
      'Made by `ID_PAGES_SHOTS=<this folder> bun run test -- pages` in `apps/id`: the real pages, served by the',
      'real Worker, in Chromium. The service\'s answers and the browser\'s passkey prompt are scripted per state',
      '(the prompt itself belongs to the browser and cannot be pictured). 1440 x 900 at 1x; 390 x 844 and',
      '320 x 568 at 2x. The 390 and 320 pictures are a phone (touch): there the WhatsApp states show a button;',
      'at 1440 they show the code a phone scans. Genie hosts the passkey and consent states, Omni the WhatsApp ones.', '',
      '`whatsapp-flow-390.webm` is a recording of the WhatsApp flow at phone width on the real Worker with the',
      'service\'s test settings: Use WhatsApp, the message and its code, the wait while the person sends it from',
      'their phone (the test posts that message to the service\'s receiver, as WhatsApp would), then signed in',
      'and back to the product (a stand-in page).', '',
      '| State | Heading | The host says | Pictures |', '|---|---|---|---|', ...rows, '',
    ].join('\n'));
  }, 900000);
});
