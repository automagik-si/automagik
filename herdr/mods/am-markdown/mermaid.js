// Draws a Markdown file's ```mermaid blocks as pictures.
// This machine's own Chrome or Edge renders them in the background (nothing is sent anywhere: mermaid
// is the copy in vendor/, and the page's policy blocks the network), and each picture is kept in
// data/am-markdown under a name made from its source, so an unchanged diagram is drawn once.
import { exec, appHome, readTextFile, writeTextFile, window } from "herdr";
import * as fs from "fs/promises";

const DIR = "data/am-markdown";
const VERSION = "1"; // part of each name: raise it when the drawing changes
const KEEP_DAYS = 30;

// The text as parts, in order: { md } or { code }. Only a closed fence is a diagram.
export function parts(text) {
  const out = [], lines = text.split(/\r?\n/);
  let md = [], fence = null;
  const flush = () => { if (md.join("").trim()) out.push({ md: md.join("\n") }); md = []; };
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^ {0,3}(`{3,}|~{3,})\s*(.*)$/);
    const closes = (f, x) => x && x[1][0] === f[0] && x[1].length >= f.length && !x[2].trim();
    if (fence) { if (closes(fence, m)) fence = null; md.push(lines[i]); continue; }
    if (m && /^mermaid\b/i.test(m[2])) {
      let end = i + 1;
      while (end < lines.length && !closes(m[1], lines[end].match(/^ {0,3}(`{3,}|~{3,})\s*(.*)$/))) end++;
      if (end < lines.length) {
        const code = lines.slice(i + 1, end).join("\n");
        flush();
        out.push({ code });
        i = end;
        continue;
      }
    }
    if (m) fence = m[1];
    md.push(lines[i]);
  }
  flush();
  return out;
}

// Two 32-bit hashes (cyrb53's halves): a name for the cache, not a security measure.
export function keyOf(code, dark) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (const ch of `${VERSION}|${dark}|${code}`) {
    const c = ch.codePointAt(0);
    a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

export function isDark(color) {
  const n = parseInt(String(color).replace("#", "").slice(0, 6), 16);
  return Number.isNaN(n) || ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 < 128;
}

function browsers() {
  if (window().platform === "windows") return [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"];
  if (window().platform === "macos") return [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"];
  return ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"];
}

const fileUrl = (path) => "file://" + encodeURI(path.replace(/\\/g, "/").replace(/^(?!\/)/, "/")).replace(/[?#]/g, encodeURIComponent);

// Runs in the browser page: each block to a PNG at twice its size, the answers as JSON in #out.
const PAGE = `(async () => {
  const out = [];
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: DARK ? "dark" : "default", fontFamily: "Segoe UI, Helvetica, Arial, sans-serif" });
  for (let i = 0; i < BLOCKS.length; i++) {
    try {
      const { svg } = await mermaid.render("m" + i, BLOCKS[i]);
      const box = document.createElement("div");
      box.innerHTML = svg;
      const s = box.firstElementChild, v = s.viewBox.baseVal, w = Math.ceil(v.width), h = Math.ceil(v.height);
      s.setAttribute("width", w); s.setAttribute("height", h); s.style.maxWidth = "none";
      const im = new Image();
      im.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(s));
      await im.decode();
      const k = Math.min(2, 8000 / w, 8000 / h), c = document.createElement("canvas");
      c.width = Math.round(w * k); c.height = Math.round(h * k);
      c.getContext("2d").drawImage(im, 0, 0, c.width, c.height);
      out.push({ w, h, png: c.toDataURL("image/png") });
    } catch (e) { out.push({ error: String(e?.message ?? e).slice(0, 400) }); }
  }
  document.body.textContent = "";
  const p = document.createElement("pre");
  p.id = "out"; p.textContent = JSON.stringify(out);
  document.body.append(p);
})();`;

const page = (codes, dark) => {
  const lib = fileUrl(`${appHome()}/mods/am-markdown/vendor/mermaid.min.js`);
  const data = JSON.stringify(codes).replace(/</g, "\\u003c").replace(/\u2028|\u2029/g, " ");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src file: 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:"><script src="${lib}"></script></head><body><script>const DARK = ${dark}, BLOCKS = ${data};\n${PAGE}</script></body></html>`;
};

// Writes unless it is already there (the same name always holds the same content).
async function put(rel, text) {
  const path = `${appHome()}/${rel}`;
  if ((await readTextFile(path).catch(() => "")) !== null) return;
  try { await writeTextFile(path, text, null); } catch (e) {
    if ((await readTextFile(path).catch(() => "")) === null) throw e;
  }
}

async function runBrowser(url) {
  let why = "Chrome or Edge not found";
  for (const exe of browsers()) {
    let r;
    try {
      r = await exec(exe, ["--headless", "--disable-gpu", "--no-first-run", "--disable-extensions", "--virtual-time-budget=15000", "--dump-dom", url], { timeout: 30000 });
    } catch { continue; }
    const m = r.stdout.match(/<pre id="out">([\s\S]*?)<\/pre>/);
    if (m) return JSON.parse(m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, "\u00a0").replace(/&amp;/g, "&"));
    why = "The browser gave no picture";
  }
  throw new Error(why);
}

// Pictures drawn more than a month ago go; one still in use is drawn once more. Herdr's `fs` has no
// stat, so each picture's .json holds when it was drawn. A failure here is no reason to show no picture.
async function prune() {
  const dir = `${appHome()}/${DIR}`, old = Date.now() - KEEP_DAYS * 86400000;
  try {
    for (const name of await fs.readdir(dir)) {
      const key = name.match(/^([0-9a-f]{16})\.json$/)?.[1];
      if (!key || JSON.parse(await readTextFile(`${dir}/${name}`)).at > old) continue;
      await fs.unlink(`${dir}/${name}`);
      await fs.unlink(`${dir}/${key}.svg`);
    }
  } catch { /* the next draw tries again */ }
}

// Resolves with { key: { w, h, path } | { error } } for the given sources. `path` is for image().
export async function draw(codes, dark) {
  const found = {}, missing = [];
  for (const code of new Set(codes)) {
    const key = keyOf(code, dark);
    const size = await readTextFile(`${appHome()}/${DIR}/${key}.json`).catch(() => null);
    if (size) found[key] = JSON.parse(size);
    else missing.push(code);
  }
  if (!missing.length) return found;
  await prune();
  // The page is this draw's alone (another preview may draw the same file now), and goes after it.
  const sheet = `${appHome()}/${DIR}/${Math.random().toString(36).slice(2, 12)}.html`;
  try {
    await writeTextFile(sheet, page(missing, dark), null);
    const drawn = await runBrowser(fileUrl(sheet));
    for (let i = 0; i < missing.length; i++) {
      const key = keyOf(missing[i], dark), d = drawn[i];
      if (!d?.png) { found[key] = { error: d?.error ?? "No picture" }; continue; }
      // writeTextFile writes text only: the PNG goes inside an SVG.
      const path = `${DIR}/${key}.svg`;
      await put(path, `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${d.w * 2}" height="${d.h * 2}" viewBox="0 0 ${d.w} ${d.h}"><image width="${d.w}" height="${d.h}" xlink:href="${d.png}"/></svg>`);
      found[key] = { w: d.w, h: d.h, path };
      await put(`${DIR}/${key}.json`, JSON.stringify({ ...found[key], at: Date.now() }));
    }
  } catch (e) {
    for (const code of missing) found[keyOf(code, dark)] ??= { error: String(e?.message ?? e) };
  } finally {
    await fs.unlink(sheet).catch(() => {});
  }
  return found;
}
