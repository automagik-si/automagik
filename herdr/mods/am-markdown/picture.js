// The preview's pictures. Herdr's image() draws only a path under the app's folder (an absolute
// path draws nothing), so a picture is copied there first: read here, or, from the terminal's
// machine, sent as base64 through one `sh`. Each copy is a new file (a redraw from the same path
// could come from the image cache); the preview drops the one it replaces, and copies a day old go.
import { exec, appHome } from "herdr";
import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { IMAGE } from "./marks.js";

export const CACHE = "am-markdown-images";
// exec gives at most 8 MiB of output: 5 MiB in base64 is under 7.
export const IMAGE_MAX = 5 * 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;

// On the terminal's machine: the size on one line, then the bytes in base64 on one line.
// Exit 3: no such file; 4: over IMAGE_MAX (the size is printed). `$((n + 0))` drops the spaces
// macOS's wc puts around the number.
const FETCH =
  'f=$1; [ -f "$f" ] || exit 3; n=$(wc -c < "$f") || exit 1; n=$((n + 0)); ' +
  `[ "$n" -le ${IMAGE_MAX} ] || { printf %s "$n"; exit 4; }; ` +
  'printf "%s\\n" "$n"; base64 < "$f" | tr -d "\\n\\r"';
// Its time and size, to fetch it again only when they change (GNU stat, else BSD's).
const STAMP = 'stat -L -c "%Y %s" -- "$1" 2>/dev/null || stat -L -f "%m %z" -- "$1"';

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const tooBig = (n) => `Image is ${mb(n)}, over the ${mb(IMAGE_MAX)} preview limit: open it in its default app`;

// The time and size of a file on another machine, or null.
export async function stamp(file, on) {
  const r = await exec("sh", ["-c", STAMP, "am-markdown", file], { on });
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

// The picture's bytes: { bytes } or { error }.
export async function fetchBytes(file, on) {
  if (!on) {
    let bytes;
    try {
      bytes = await fs.readFile(file);
    } catch (e) {
      const why = String(e?.message ?? e);
      return { error: e?.code === "ENOENT" || /no such file|not found/i.test(why) ? "File not found" : why };
    }
    return bytes.length > IMAGE_MAX ? { error: tooBig(bytes.length) } : { bytes };
  }
  const r = await exec("sh", ["-c", FETCH, "am-markdown", file], { on });
  if (r.code === 3) return { error: "File not found" };
  if (r.code === 4) return { error: tooBig(Number(r.stdout)) };
  if (r.code !== 0) return { error: String(r.stderr || `sh exited with ${r.code}`).trim() };
  const out = r.stdout ?? "";
  const nl = out.indexOf("\n");
  const size = Number(out.slice(0, nl));
  const bytes = Buffer.from(out.slice(nl + 1).replace(/\s+/g, ""), "base64");
  if (nl < 1 || !Number.isInteger(size) || bytes.length !== size) return { error: "The image did not arrive whole" };
  return { bytes };
}

// Writes the bytes under the app's folder and answers the path image() takes.
export async function stage(bytes, file) {
  const dir = `${appHome()}/${CACHE}`;
  await fs.mkdir(dir, { recursive: true });
  const ext = (file.match(IMAGE)?.[1] ?? "png").toLowerCase();
  const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await fs.writeFile(`${dir}/${name}`, bytes);
  prune(dir).catch(() => {});
  return `${CACHE}/${name}`;
}

// A copy the preview no longer shows.
export async function drop(path) {
  if (path) await fs.unlink(`${appHome()}/${path}`).catch(() => {});
}

// Copies older than a day: their name starts with when they were made.
async function prune(dir) {
  const now = Date.now();
  for (const name of await fs.readdir(dir)) {
    const made = parseInt(String(name).split("-")[0], 36);
    if (Number.isFinite(made) && now - made > DAY) await fs.unlink(`${dir}/${name}`).catch(() => {});
  }
}
