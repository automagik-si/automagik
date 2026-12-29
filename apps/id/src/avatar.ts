import type { Env } from './auth';

export const MAX_AVATAR_BYTES = 256 * 1024;
const MAX_DIMENSION = 4096;
const MUTATION_LIMIT = 20;
const WINDOW_MS = 60_000;
const AVATAR_PATH = /^\/avatars\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\s\S])/;
const NO_STORE = { 'cache-control': 'no-store' };
const EXIF_PREFIX = 'Exif\0\0';
const PNG_CHUNKS = new Set([
  'PLTE', 'IDAT', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'bKGD', 'hIST', 'pHYs', 'sPLT',
  'cICP', 'mDCv', 'cLLI',
]); // IHDR and IEND are handled separately.

export function avatarClaimUrl(image: unknown, origin: string): string | undefined {
  if (typeof image === 'string' && image.startsWith(origin) && AVATAR_PATH.test(image.slice(origin.length))) {
    return image;
  }
}

export function toUint8Array(value: unknown): Uint8Array<ArrayBuffer> | null {
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return Uint8Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (Array.isArray(value)) {
    for (const byte of value) {
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) return null;
    }
    return Uint8Array.from(value);
  }
  return null;
}

function mime(value: unknown) {
  return value === 'image/png' || value === 'image/jpeg' || value === 'image/webp' ? value : null;
}

function dimensions(width: number, height: number): boolean {
  return width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION;
}

function tag(bytes: Uint8Array, offset: number, value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (bytes[offset + i] !== value.charCodeAt(i)) return false;
  }
  return true;
}

type ByteRange = [start: number, end: number];

function readExifOrientation(tiffBytes: Uint8Array): number | null {
  const littleEndian = tag(tiffBytes, 0, 'II');
  if (tiffBytes.length < 8 || (!littleEndian && !tag(tiffBytes, 0, 'MM'))) return null;
  const view = new DataView(tiffBytes.buffer, tiffBytes.byteOffset, tiffBytes.byteLength);
  if (view.getUint16(2, littleEndian) !== 42) return null;
  const ifd = view.getUint32(4, littleEndian);
  if (ifd < 8 || ifd + 6 > view.byteLength) return null;
  const end = ifd + 2 + 12 * view.getUint16(ifd, littleEndian);
  if (end + 4 > view.byteLength) return null;
  for (let entry = ifd + 2; entry < end; entry += 12) {
    if (view.getUint16(entry, littleEndian) !== 0x0112) continue;
    if (view.getUint16(entry + 2, littleEndian) !== 3 ||
        view.getUint32(entry + 4, littleEndian) !== 1) {
      return null;
    }
    const orientation = view.getUint16(entry + 8, littleEndian);
    return orientation >= 2 && orientation <= 8 ? orientation : null;
  }
  return null;
}

function orientationTiff(orientation: number) {
  return Uint8Array.of(
    0x4d, 0x4d, 0, 42, 0, 0, 0, 8, // Big-endian TIFF header, IFD0 at byte 8.
    0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, // One inline SHORT.
    0, 0, 0, 0, // No next IFD.
  );
}

function insertBytes(bytes: Uint8Array, offset: number, part: Uint8Array) {
  const result = new Uint8Array(bytes.length + part.length);
  result.set(bytes.subarray(0, offset));
  result.set(part, offset);
  result.set(bytes.subarray(offset), offset + part.length);
  return result;
}

function pngOrientationChunk(orientation: number) {
  const chunk = new Uint8Array(38);
  chunk.set([0, 0, 0, 26, 0x65, 0x58, 0x49, 0x66]); // eXIf
  chunk.set(orientationTiff(orientation), 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  new DataView(chunk.buffer).setUint32(chunk.length - 4, ~crc);
  return chunk;
}

function stripRanges(bytes: Uint8Array<ArrayBuffer>, removed: ByteRange[]): Uint8Array<ArrayBuffer> {
  if (removed.length === 0) return bytes;
  const length = removed.reduce((total, [start, end]) => total - (end - start), bytes.length);
  const stripped = new Uint8Array(length);
  let source = 0;
  let target = 0;
  for (const [start, end] of removed) {
    stripped.set(bytes.subarray(source, start), target);
    target += start - source;
    source = end;
  }
  stripped.set(bytes.subarray(source), target);
  return stripped;
}

function sanitizePng(bytes: Uint8Array<ArrayBuffer>, view: DataView) {
  if (bytes.length < 33 || !tag(bytes, 0, '\x89PNG\r\n\x1a\n') ||
      view.getUint32(8) !== 13 || !tag(bytes, 12, 'IHDR') ||
      !dimensions(view.getUint32(16), view.getUint32(20))) return null;

  // Require a complete chunk stream and no bytes after IEND.
  const removed: ByteRange[] = [];
  let orientation: number | null = null;
  let hasData = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const size = view.getUint32(offset);
    const end = offset + 12 + size;
    if (end > bytes.length) return null;
    const type = offset + 4;
    const chunk = String.fromCharCode(...bytes.subarray(type, type + 4));
    if (chunk === 'IEND') {
      if (size !== 0 || !hasData || end !== bytes.length) return null;
      const stripped = stripRanges(bytes, removed);
      if (orientation === null) return stripped;
      return insertBytes(stripped, 33, pngOrientationChunk(orientation));
    }
    if (chunk === 'IHDR') return null;
    if (chunk === 'IDAT' && size > 0) hasData = true;
    if (chunk === 'eXIf') orientation ??= readExifOrientation(bytes.subarray(offset + 8, end - 4));
    if (!PNG_CHUNKS.has(chunk)) removed.push([offset, end]);
    offset = end;
  }
  return null;
}

function sanitizeJpeg(bytes: Uint8Array<ArrayBuffer>, view: DataView) {
  if (bytes.length < 4 || !tag(bytes, 0, '\xff\xd8\xff') || !tag(bytes, bytes.length - 2, '\xff\xd9')) {
    return null;
  }
  const removed: ByteRange[] = [];
  let orientation: number | null = null;
  let inScan = false;
  let hasScan = false;
  let components = 0;
  for (let offset = 2; offset < bytes.length;) {
    const start = offset;
    if (bytes[offset++] !== 0xff) {
      if (!inScan) return null;
      continue;
    }
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    inScan = false;
    if (marker === 0xd9) {
      if (!hasScan || offset !== bytes.length) return null;
      const stripped = stripRanges(bytes, removed);
      if (orientation === null) return stripped;
      const app1 = new Uint8Array(36);
      app1.set([0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0]); // Exif\0\0
      app1.set(orientationTiff(orientation), 10);
      return insertBytes(stripped, 2, app1);
    }
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8) || offset + 2 > bytes.length) return null;

    const size = view.getUint16(offset);
    const end = offset + size;
    if (size < 2 || end > bytes.length) return null;
    if (marker >= 0xc0 && marker <= 0xc2) {
      if (components || size < 8 || !dimensions(view.getUint16(offset + 5), view.getUint16(offset + 3))) {
        return null;
      }
      components = bytes[offset + 7];
      if (components === 0 || size !== 8 + 3 * components) return null;
    }
    if (marker === 0xda) {
      const scanComponents = bytes[offset + 2];
      if (!(scanComponents > 0 && scanComponents <= components && size === 6 + 2 * scanComponents)) {
        return null;
      }
      inScan = hasScan = true;
    }
    if (marker >= 0xe0 && marker <= 0xef) {
      const payload = bytes.subarray(offset + 2, end);
      if (marker === 0xe1 && tag(payload, 0, EXIF_PREFIX)) {
        orientation ??= readExifOrientation(payload.subarray(EXIF_PREFIX.length));
      }
      const keep = (marker === 0xe0 && (tag(payload, 0, 'JFIF\0') || tag(payload, 0, 'JFXX\0'))) ||
        (marker === 0xe2 && tag(payload, 0, 'ICC_PROFILE\0')) ||
        (marker === 0xee && tag(payload, 0, 'Adobe\0'));
      if (!keep) removed.push([start, end]);
    } else if (marker === 0xfe) removed.push([start, end]);
    offset = end;
  }
  return null;
}

function uint24(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function webpImage(bytes: Uint8Array, view: DataView, offset: number, size: number): boolean {
  const data = offset + 8;
  if (tag(bytes, offset, 'VP8 ')) {
    return size > 10 && (bytes[data] & 1) === 0 && tag(bytes, data + 3, '\x9d\x01\x2a') &&
      dimensions(view.getUint16(data + 6, true) & 0x3fff, view.getUint16(data + 8, true) & 0x3fff);
  }
  if (tag(bytes, offset, 'VP8L') && size > 5 && bytes[data] === 0x2f) {
    const bits = view.getUint32(data + 1, true);
    return bits >>> 29 === 0 && dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  return false;
}

function webpChunks(
  bytes: Uint8Array, view: DataView, start: number, end: number, animated = false,
  extended?: { removed: ByteRange[]; orientation: number | null },
): boolean {
  let hasImage = false;
  for (let offset = start; offset < end;) {
    if (end - offset < 8) return false;
    const size = view.getUint32(offset + 4, true);
    const dataEnd = offset + 8 + size;
    const next = dataEnd + (size % 2);
    if (next > end || (next !== dataEnd && bytes[dataEnd] !== 0)) return false;
    if (tag(bytes, offset, 'VP8 ') || tag(bytes, offset, 'VP8L')) {
      if (animated || hasImage || !webpImage(bytes, view, offset, size)) return false;
      hasImage = true;
    } else if (tag(bytes, offset, 'ANMF')) {
      if (!animated || size < 16 ||
          !dimensions(uint24(bytes, offset + 14) + 1, uint24(bytes, offset + 17) + 1) ||
          !webpChunks(bytes, view, offset + 24, dataEnd)) return false;
      hasImage = true;
    } else if (tag(bytes, offset, 'VP8X')) {
      return false;
    } else if (!tag(bytes, offset, 'ALPH')) {
      // Frame chunks may contain only alpha and image data.
      if (!extended) return false;
      if (!tag(bytes, offset, 'ICCP') && !tag(bytes, offset, 'ANIM')) {
        if (tag(bytes, offset, 'EXIF')) {
          const payload = bytes.subarray(offset + 8, dataEnd);
          const tiff = tag(payload, 0, EXIF_PREFIX)
            ? payload.subarray(EXIF_PREFIX.length) : payload;
          extended.orientation ??= readExifOrientation(tiff);
        }
        extended.removed.push([offset, next]);
      }
    }
    offset = next;
  }
  return hasImage;
}

function sanitizeWebp(bytes: Uint8Array<ArrayBuffer>, view: DataView) {
  if (bytes.length < 20 || !tag(bytes, 0, 'RIFF') || !tag(bytes, 8, 'WEBP') ||
      view.getUint32(4, true) + 8 !== bytes.length) return null;

  const size = view.getUint32(16, true);
  if (tag(bytes, 12, 'VP8X')) {
    if (size !== 10 || bytes.length < 30 || (bytes[20] & 0xc1) !== 0 || uint24(bytes, 21) !== 0 ||
        !dimensions(uint24(bytes, 24) + 1, uint24(bytes, 27) + 1)) return null;
    const extended = { removed: [] as ByteRange[], orientation: null as number | null };
    if (!webpChunks(bytes, view, 30, bytes.length, (bytes[20] & 2) !== 0, extended)) return null;
    const { removed, orientation } = extended;
    const flags = (bytes[20] & ~0x0c) | (orientation === null ? 0 : 0x08);
    if (removed.length === 0 && flags === bytes[20]) return bytes;
    let stripped = removed.length ? stripRanges(bytes, removed) : bytes.slice();
    if (orientation !== null) {
      const chunk = new Uint8Array(34);
      chunk.set([0x45, 0x58, 0x49, 0x46, 26, 0, 0, 0]); // EXIF
      chunk.set(orientationTiff(orientation), 8);
      stripped = insertBytes(stripped, stripped.length, chunk);
    }
    stripped[20] = flags;
    new DataView(stripped.buffer).setUint32(4, stripped.length - 8, true);
    return stripped;
  }
  return 20 + size + (size % 2) === bytes.length &&
    webpChunks(bytes, view, 12, bytes.length) ? bytes : null;
}

export function validateAvatar(bytes: Uint8Array<ArrayBuffer>) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const png = sanitizePng(bytes, view);
  if (png) return { contentType: 'image/png', bytes: png };
  const jpeg = sanitizeJpeg(bytes, view);
  if (jpeg) return { contentType: 'image/jpeg', bytes: jpeg };
  const webp = sanitizeWebp(bytes, view);
  if (webp) return { contentType: 'image/webp', bytes: webp };
  return null;
}

export async function readAvatar(
  request: Request | Response,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_AVATAR_BYTES + 1);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.slice(0, length);
      const chunk = value.subarray(0, bytes.length - length);
      bytes.set(chunk, length);
      length += chunk.length;
      if (length === bytes.length) {
        void reader.cancel().catch(() => {});
        return null;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function sameOrigin(headers: Headers, origin: string): boolean {
  const site = headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'none') return false;
  const suppliedOrigin = headers.get('origin');
  if (suppliedOrigin !== null && suppliedOrigin !== origin) return false;
  const referer = headers.get('referer');
  if (referer === null) return true;
  try { return new URL(referer).origin === origin; }
  catch { return false; }
}

function avatarError(status: number, code: string, message: string, headers = {}) {
  return Response.json({ code, message }, { status, headers: { ...NO_STORE, ...headers } });
}

/** Counts one account change against `key`; the seconds to wait when it is over the limit, else 0. */
export async function retryAfter(db: D1Database, key: string): Promise<number> {
  const now = Date.now();
  const cutoff = now - WINDOW_MS;
  // One atomic upsert shares the window across every change under this key, even across Workers.
  // lastRequest stores the start of this window, so a refused call cannot extend it.
  const row = await db.prepare(`
    INSERT INTO "rateLimit" ("id", "key", "count", "lastRequest") VALUES (?1, ?1, 1, ?2)
    ON CONFLICT("key") DO UPDATE SET
      "count" = CASE WHEN "lastRequest" <= ?3 THEN 1 ELSE MIN("count" + 1, ?4 + 1) END,
      "lastRequest" = CASE WHEN "lastRequest" <= ?3 THEN ?2 ELSE "lastRequest" END
    RETURNING "count", "lastRequest"
  `).bind(key, now, cutoff, MUTATION_LIMIT).first<{ count: number; lastRequest: number }>();
  if (!row) throw new Error('Account change rate limit did not return a row');
  return row.count > MUTATION_LIMIT ? Math.max(1, Math.ceil((row.lastRequest - cutoff) / 1000)) : 0;
}

export async function mutateAvatar(request: Request, env: Env, sessionUserId: () => Promise<string | undefined>) {
  if (request.method !== 'PUT' && request.method !== 'DELETE') {
    return avatarError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'PUT, DELETE' });
  }
  const origin = new URL(env.BETTER_AUTH_URL).origin;
  if (!sameOrigin(request.headers, origin)) return avatarError(403, 'FORBIDDEN', 'Forbidden');
  const userId = await sessionUserId();
  if (!userId) return avatarError(401, 'UNAUTHORIZED', 'Unauthorized');
  const wait = await retryAfter(env.DB, `avatar:${userId}`);
  if (wait) {
    const seconds = String(wait);
    return avatarError(429, 'RATE_LIMITED', 'Too many avatar changes', {
      'retry-after': seconds, 'x-retry-after': seconds,
    });
  }

  if (request.method === 'DELETE') {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM "user_avatar" WHERE "userId" = ?1').bind(userId),
      env.DB.prepare('UPDATE "user" SET "image" = NULL, "updatedAt" = ?1 WHERE "id" = ?2')
        .bind(new Date().toISOString(), userId),
    ]);
    return Response.json({ picture: null }, { headers: NO_STORE });
  }

  const contentType = mime(request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase());
  if (!contentType) return avatarError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Choose a PNG, JPEG or WebP image');
  const bytes = await readAvatar(request);
  if (!bytes) return avatarError(413, 'AVATAR_TOO_LARGE', 'Choose an image no larger than 256 KiB');
  if (!bytes.length) return avatarError(400, 'AVATAR_EMPTY', 'The image is empty');
  const avatar = validateAvatar(bytes);
  if (avatar?.contentType !== contentType) return avatarError(400, 'INVALID_AVATAR', 'The image is invalid');
  if (avatar.bytes.length > MAX_AVATAR_BYTES) {
    return avatarError(413, 'AVATAR_TOO_LARGE', 'Choose an image no larger than 256 KiB');
  }

  const id = crypto.randomUUID();
  const picture = `${origin}/avatars/${id}`;
  const updatedAt = Date.now();
  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO "user_avatar" ("id", "userId", "contentType", "data", "updatedAt")
      VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT("userId") DO UPDATE SET "id" = excluded."id", "contentType" = excluded."contentType",
        "data" = excluded."data", "updatedAt" = excluded."updatedAt"
    `).bind(id, userId, contentType, avatar.bytes, updatedAt),
    env.DB.prepare('UPDATE "user" SET "image" = ?1, "updatedAt" = ?2 WHERE "id" = ?3')
      .bind(picture, new Date(updatedAt).toISOString(), userId),
  ]);
  return Response.json({ picture }, { headers: NO_STORE });
}

export async function serveAvatar(request: Request, db: D1Database, path: string): Promise<Response> {
  const id = AVATAR_PATH.exec(path)?.[1];
  const notFound = () => new Response(request.method === 'HEAD' ? null : 'Not found', { status: 404, headers: NO_STORE });
  if (!id) return notFound();
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { ...NO_STORE, allow: 'GET, HEAD' } });
  }
  const row = await db.prepare('SELECT "contentType", "data" FROM "user_avatar" WHERE "id" = ?1')
    .bind(id).first<{ contentType: unknown; data: unknown }>();
  const contentType = mime(row?.contentType);
  if (!contentType) return notFound();
  const bytes = toUint8Array(row?.data);
  if (!bytes || !bytes.length || bytes.length > MAX_AVATAR_BYTES) return notFound();
  return new Response(request.method === 'HEAD' ? null : bytes, {
    headers: {
      'content-type': contentType,
      'content-length': String(bytes.byteLength),
      'cache-control': 'public, max-age=31536000, immutable',
      'cross-origin-resource-policy': 'cross-origin',
      'content-disposition': 'inline',
    },
  });
}
