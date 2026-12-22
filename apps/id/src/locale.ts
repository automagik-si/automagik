import type { Env } from './auth';
import { retryAfter, sameOrigin } from './avatar';

/** The languages Automagik apps speak, as BCP 47 tags. English is the source and the fallback. */
export const LOCALES = ['en', 'pt-BR', 'es'] as const;
export type Locale = typeof LOCALES[number];

const NO_STORE = { 'cache-control': 'no-store' };
// Browsers send well under this; a longer header is not worth reading.
const MAX_ACCEPT_LANGUAGE = 1024;
const MAX_BODY_BYTES = 1024;
const BY_LANGUAGE = new Map<string, Locale>([['en', 'en'], ['pt', 'pt-BR'], ['es', 'es']]);

export function supportedLocale(value: unknown): Locale | null {
  return LOCALES.find(locale => locale === value) ?? null;
}

/** What apps are told: the person's own choice, else what their browser last asked for. */
export function localeClaim(user: Record<string, unknown> | null | undefined): Locale | undefined {
  return supportedLocale(user?.locale) ?? supportedLocale(user?.detectedLocale) ?? undefined;
}

/** The first supported language of an Accept-Language header, by quality and then by order. */
export function detectLocale(header: string | null | undefined): Locale | null {
  if (!header || header.length > MAX_ACCEPT_LANGUAGE) return null;
  let best: Locale | null = null;
  let bestQuality = 0;
  for (const entry of header.split(',')) {
    const [range, ...parameters] = entry.split(';').map(part => part.trim().toLowerCase());
    const locale = BY_LANGUAGE.get(range.split('-', 1)[0]);
    if (!locale) continue;
    const weight = parameters.find(parameter => parameter.startsWith('q='));
    const quality = weight === undefined ? 1 : Number(weight.slice(2) || NaN);
    if (quality > bestQuality && quality <= 1) [best, bestQuality] = [locale, quality];
  }
  return best;
}

/**
 * Remembers the language of the browser that just signed in. It runs after the response, and
 * its failure is nobody's: a sign-in never waits for it. Only the matched tag is stored, never
 * the header, and the person's own choice is not touched.
 */
export async function rememberDetectedLocale(db: D1Database, userId: string, headers?: Headers | null) {
  try {
    const detected = detectLocale(headers?.get('accept-language'));
    if (!detected) return;
    await db.prepare('UPDATE "user" SET "detectedLocale" = ?1 WHERE "id" = ?2 AND "detectedLocale" IS NOT ?1')
      .bind(detected, userId).run();
  } catch {
    // The previous value stays; the next sign-in tries again.
  }
}

function localeError(status: number, code: string, message: string, headers = {}) {
  return Response.json({ code, message }, { status, headers: { ...NO_STORE, ...headers } });
}

/** The body's one field, or undefined when the body is anything but `{"locale": <value>}`. */
async function requestedLocale(request: Request): Promise<Locale | null | undefined> {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return undefined;
  let body: unknown;
  try { body = await request.json(); } catch { return undefined; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  if (Object.keys(body).join() !== 'locale') return undefined;
  const { locale } = body as { locale: unknown };
  return locale === null ? null : supportedLocale(locale) ?? undefined;
}

export async function mutateLocale(request: Request, env: Env, sessionUserId: () => Promise<string | undefined>) {
  if (request.method !== 'PUT') {
    return localeError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'PUT' });
  }
  if (!sameOrigin(request.headers, new URL(env.BETTER_AUTH_URL).origin)) {
    return localeError(403, 'FORBIDDEN', 'Forbidden');
  }
  const userId = await sessionUserId();
  if (!userId) return localeError(401, 'UNAUTHORIZED', 'Unauthorized');
  const wait = await retryAfter(env.DB, `locale:${userId}`);
  if (wait) {
    const seconds = String(wait);
    return localeError(429, 'RATE_LIMITED', 'Too many language changes', {
      'retry-after': seconds, 'x-retry-after': seconds,
    });
  }
  const locale = await requestedLocale(request);
  if (locale === undefined) {
    return localeError(400, 'INVALID_LOCALE', `locale must be ${LOCALES.join(', ')} or null`);
  }
  await env.DB.prepare('UPDATE "user" SET "locale" = ?1, "updatedAt" = ?2 WHERE "id" = ?3')
    .bind(locale, new Date().toISOString(), userId).run();
  return Response.json({ locale }, { headers: NO_STORE });
}
