import type { Env } from './auth';

export const MAX_AVATAR_BYTES = 256 * 1024;
const MAX_DIMENSION = 4096;
const MUTATION_LIMIT = 20;
const WINDOW_MS = 60_000;
const AVATAR_PATH = /^\/avatars\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\s\S])/;
const NO_STORE = { 'cache-control': 'no-store' };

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

function isPng(bytes: Uint8Array, view: DataView): boolean {
  if (bytes.length < 33 || !tag(bytes, 0, '\x89PNG\r\n\x1a\n') ||
      view.getUint32(8) !== 13 || !tag(bytes, 12, 'IHDR') ||
      !dimensions(view.getUint32(16), view.getUint32(20))) return false;

  // Require a complete chunk stream and no bytes after IEND.
  let hasData = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const size = view.getUint32(offset);
    const end = offset + 12 + size;
    if (end > bytes.length) return false;
    if (tag(bytes, offset + 4, 'IEND')) return size === 0 && hasData && end === bytes.length;
    if (tag(bytes, offset + 4, 'IHDR')) return false;
    if (tag(bytes, offset + 4, 'IDAT') && size > 0) hasData = true;
    offset = end;
  }
  return false;
}

function isJpeg(bytes: Uint8Array, view: DataView): boolean {
  if (bytes.length < 4 || !tag(bytes, 0, '\xff\xd8\xff') || !tag(bytes, bytes.length - 2, '\xff\xd9')) {
    return false;
  }
  let inScan = false;
  let hasScan = false;
  let components = 0;
  for (let offset = 2; offset < bytes.length;) {
    if (bytes[offset++] !== 0xff) {
      if (!inScan) return false;
      continue;
    }
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    inScan = false;
    if (marker === 0xd9) return hasScan && offset === bytes.length;
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8) || offset + 2 > bytes.length) return false;

    // Walk length-delimited segments, including APP1/EXIF before the frame header.
    const size = view.getUint16(offset);
    if (size < 2 || offset + size > bytes.length) return false;
    if (marker >= 0xc0 && marker <= 0xc2) {
      if (components || size < 8 || !dimensions(view.getUint16(offset + 5), view.getUint16(offset + 3))) return false;
      components = bytes[offset + 7];
      if (components === 0 || size !== 8 + 3 * components) return false;
    }
    if (marker === 0xda) {
      const scanComponents = bytes[offset + 2];
      if (!(scanComponents > 0 && scanComponents <= components && size === 6 + 2 * scanComponents)) return false;
      inScan = hasScan = true;
    }
    offset += size;
  }
  return false;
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

function webpChunks(bytes: Uint8Array, view: DataView, start: number, end: number, animated = false): boolean {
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
    }
    offset = next;
  }
  return hasImage;
}

function isWebp(bytes: Uint8Array, view: DataView): boolean {
  if (bytes.length < 20 || !tag(bytes, 0, 'RIFF') || !tag(bytes, 8, 'WEBP') ||
      view.getUint32(4, true) + 8 !== bytes.length) return false;

  const size = view.getUint32(16, true);
  if (tag(bytes, 12, 'VP8X')) {
    if (size !== 10 || bytes.length < 30 || (bytes[20] & 0xc1) !== 0 || uint24(bytes, 21) !== 0 ||
        !dimensions(uint24(bytes, 24) + 1, uint24(bytes, 27) + 1)) return false;
    return webpChunks(bytes, view, 30, bytes.length, (bytes[20] & 2) !== 0);
  }
  return 20 + size + (size % 2) === bytes.length &&
    webpChunks(bytes, view, 12, bytes.length);
}

function sniff(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (isPng(bytes, view)) return 'image/png';
  if (isJpeg(bytes, view)) return 'image/jpeg';
  if (isWebp(bytes, view)) return 'image/webp';
  return null;
}

async function readAvatar(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_AVATAR_BYTES + 1);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, length);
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

function sameOrigin(headers: Headers, origin: string): boolean {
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

async function retryAfter(db: D1Database, userId: string): Promise<number> {
  const now = Date.now();
  const cutoff = now - WINDOW_MS;
  // One atomic upsert shares the window across upload and removal, even across Workers.
  // lastRequest stores the start of this avatar window, so a refused call cannot extend it.
  const key = `avatar:${userId}`;
  const row = await db.prepare(`
    INSERT INTO "rateLimit" ("id", "key", "count", "lastRequest") VALUES (?1, ?1, 1, ?2)
    ON CONFLICT("key") DO UPDATE SET
      "count" = CASE WHEN "lastRequest" <= ?3 THEN 1 ELSE MIN("count" + 1, ?4 + 1) END,
      "lastRequest" = CASE WHEN "lastRequest" <= ?3 THEN ?2 ELSE "lastRequest" END
    RETURNING "count", "lastRequest"
  `).bind(key, now, cutoff, MUTATION_LIMIT).first<{ count: number; lastRequest: number }>();
  if (!row) throw new Error('Avatar rate limit did not return a row');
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
  const wait = await retryAfter(env.DB, userId);
  if (wait) {
    const seconds = String(wait);
    return avatarError(429, 'RATE_LIMITED', 'Too many avatar changes', {
      'retry-after': seconds, 'x-retry-after': seconds,
    });
  }

  if (request.method === 'DELETE') {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM "user_avatar" WHERE "userId" = ?1').bind(userId),
      env.DB.prepare('UPDATE "user" SET "image" = NULL, "updatedAt" = ?1 WHERE "id" = ?2').bind(Date.now(), userId),
    ]);
    return Response.json({ picture: null }, { headers: NO_STORE });
  }

  const contentType = mime(request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase());
  if (!contentType) return avatarError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Choose a PNG, JPEG or WebP image');
  const bytes = await readAvatar(request);
  if (!bytes) return avatarError(413, 'AVATAR_TOO_LARGE', 'Choose an image no larger than 256 KiB');
  if (!bytes.length) return avatarError(400, 'AVATAR_EMPTY', 'The image is empty');
  if (sniff(bytes) !== contentType) return avatarError(400, 'INVALID_AVATAR', 'The image is invalid');

  const id = crypto.randomUUID();
  const picture = `${origin}/avatars/${id}`;
  const updatedAt = Date.now();
  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO "user_avatar" ("id", "userId", "contentType", "data", "updatedAt")
      VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT("userId") DO UPDATE SET "id" = excluded."id", "contentType" = excluded."contentType",
        "data" = excluded."data", "updatedAt" = excluded."updatedAt"
    `).bind(id, userId, contentType, bytes, updatedAt),
    env.DB.prepare('UPDATE "user" SET "image" = ?1, "updatedAt" = ?2 WHERE "id" = ?3')
      .bind(picture, updatedAt, userId),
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
