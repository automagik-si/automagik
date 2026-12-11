import type { BetterAuthPlugin, GenericEndpointContext } from 'better-auth';
import { APIError, createAuthEndpoint, getAuthoritativeSessionFromCtx } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { base64url, createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { ADMISSION_HEADER, DEFAULT_USER_NAME, admissionUnused, newUserId,
  parseAdmissionName } from './admission';
import type { Env } from './auth';
import { MAX_AVATAR_BYTES, readAvatar, sameOrigin, validateAvatar } from './avatar';
import { DB_NOW } from './device-authorization';
import { enterpriseDomain } from './enterprise-domain';
import { checkTicket, refusal } from './gate';
import { FRESH_SIGN_IN_MS, requireFreshPasskeySession } from './passkeys';
import { whatsappEnabled } from './whatsapp';

export const GOOGLE_START = '/sign-in/social';
export const GOOGLE_BEGIN = '/google/start';
export const GOOGLE_CALLBACK = '/callback/google';
export const GOOGLE_LINK = '/google/link';
export const GOOGLE_UNLINK = '/google/unlink';
export const GOOGLE_FINISH = '/google/finish';
export const LINKED_DOMAIN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const COOKIE = '__Host-automagik-id-google';
const LIFE_SECONDS = 300;
const RANDOM_PROOF = /^[A-Za-z0-9_-]{43}(?![\s\S])/;
const AUTHORIZATION = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), {
  timeoutDuration: 5000,
  [customFetch]: (url, options) => fetch(url, { ...options, redirect: 'manual' }),
});
const GOOGLE_ACCOUNT = "SELECT 1 FROM account WHERE providerId = 'google'";
const ACTIVE_SESSION = `SELECT 1 FROM session
  WHERE id = ? AND userId = ? AND expiresAt > ${DB_NOW} AND signInMethod = 'passkey'`;

export const LINKED_GOOGLE_DOMAIN_JOIN = `LEFT JOIN account AS google
  ON session.signInMethod = 'passkey' AND google.userId = session.userId AND google.providerId = 'google'
  LEFT JOIN enterprise_domain AS enterprise ON enterprise.domain = google.verifiedDomain AND enterprise.enabled = 1`;

export type LinkedGoogleDomain = {
  linkedVerifiedDomain: string | null;
  linkedDomainVerifiedAt: number | null;
};

export function freshLinkedGoogleDomain(row: LinkedGoogleDomain) {
  const linkedVerifiedDomain = enterpriseDomain(row.linkedVerifiedDomain);
  const { linkedDomainVerifiedAt } = row;
  const now = Date.now();
  if (!linkedVerifiedDomain || typeof linkedDomainVerifiedAt !== 'number' ||
      !Number.isInteger(linkedDomainVerifiedAt) || now - linkedDomainVerifiedAt > LINKED_DOMAIN_TTL_MS ||
      linkedDomainVerifiedAt > now + 60_000) return null;
  return { linkedVerifiedDomain, linkedDomainVerifiedAt };
}

type Challenge = {
  verifier: string; nonce: string; oauthQuery: string | null; admissionJti: string | null;
  admissionExpiresAt: number | null; sessionId: string | null;
};
export type GoogleCallback = { challenge: Challenge; code: string | null };
type Profile = { sub: string; name: string; picture: unknown; verifiedDomain: string | null };

export function googleEnabled(env: Env): boolean {
  return typeof env.GOOGLE_CLIENT_ID === 'string' && !!env.GOOGLE_CLIENT_ID.trim() &&
    typeof env.GOOGLE_CLIENT_SECRET === 'string' && !!env.GOOGLE_CLIENT_SECRET.trim();
}

const randomProof = () => base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
const digest = async (value: string) => base64url.encode(
  new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
);

export async function takeGoogleChallenge(
  db: D1Database, request: Request,
): Promise<GoogleCallback | null> {
  const query = new URL(request.url).searchParams;
  const state = query.get('state');
  const cookies = request.headers.get('cookie')?.split(';').map(part => part.trim());
  const proof = cookies?.find(part => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!state || !proof || query.getAll('state').length !== 1 ||
      !RANDOM_PROOF.test(state) || !RANDOM_PROOF.test(proof)) return null;
  const challenge = await db.prepare(`DELETE FROM google_challenge
    WHERE stateHash = ? AND cookieHash = ? AND expiresAt > ?
    RETURNING nonce, verifier, oauthQuery, admissionJti, admissionExpiresAt, sessionId`)
    .bind(await digest(state), await digest(proof), Date.now()).first<Challenge>();
  if (!challenge) return null;
  const code = !query.has('error') && query.getAll('code').length === 1 ? query.get('code') : null;
  return { challenge, code: code && code.length <= 4096 ? code : null };
}

export const clearGoogleCookie = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

function callbackUri(env: Env) {
  return new URL(`/api/auth${GOOGLE_CALLBACK}`, env.BETTER_AUTH_URL).href;
}

function csrf(ctx: GenericEndpointContext, origin: string) {
  if (ctx.headers?.get('origin') !== origin || !sameOrigin(ctx.headers, origin)) {
    throw new APIError('FORBIDDEN');
  }
}

async function start(ctx: GenericEndpointContext, env: Env, sessionId: string | null) {
  const body = ctx.body as { oauth_query?: unknown } | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => sessionId || key !== 'oauth_query')) {
    throw new APIError('BAD_REQUEST');
  }
  const query = body.oauth_query;
  if (query !== undefined && (typeof query !== 'string' || !query || query.length > 8192)) {
    throw new APIError('BAD_REQUEST');
  }
  // The OAuth provider's before hook verifies oauth_query before it can be stored.
  const ticket = sessionId ? null : ctx.headers?.get(ADMISSION_HEADER);
  const admission = ticket ? await checkTicket(env, ticket) : null;
  if (admission && !(await admissionUnused(env.DB, admission.jti))) {
    throw refusal('INVITATION_USED');
  }
  const state = randomProof();
  const proof = randomProof();
  const nonce = randomProof();
  const verifier = randomProof();
  const oauthQuery = query ? new URLSearchParams(query).toString() : null;
  await env.DB.prepare(`INSERT INTO google_challenge (
      stateHash, cookieHash, nonce, verifier, expiresAt, oauthQuery,
      admissionJti, admissionExpiresAt, sessionId
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(await digest(state), await digest(proof), nonce, verifier,
      Date.now() + LIFE_SECONDS * 1000, oauthQuery, admission?.jti ?? null,
      admission?.expiresAt ?? null, sessionId).run();
  ctx.setCookie(COOKIE, proof, {
    httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: LIFE_SECONDS,
  });
  const url = new URL(AUTHORIZATION);
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!.trim(), redirect_uri: callbackUri(env), response_type: 'code',
    scope: 'openid profile email', state, nonce, code_challenge: await digest(verifier),
    code_challenge_method: 'S256', prompt: 'select_account',
  }).toString();
  return ctx.json({ url: url.href });
}

async function googleProfile(env: Env, code: string, challenge: Challenge): Promise<Profile> {
  const clientId = env.GOOGLE_CLIENT_ID!.trim();
  const result = await fetch(TOKEN, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: clientId,
      client_secret: env.GOOGLE_CLIENT_SECRET!.trim(), redirect_uri: callbackUri(env), code,
      code_verifier: challenge.verifier,
    }),
  });
  if (!result.ok) {
    void result.body?.cancel().catch(() => {});
    throw new Error('Google exchange refused');
  }
  const { id_token: idToken } = await result.json() as { id_token?: unknown };
  if (typeof idToken !== 'string') throw new Error('No Google ID token');
  const { payload } = await jwtVerify(idToken, JWKS, {
    algorithms: ['RS256'], issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience: clientId, requiredClaims: ['exp', 'sub', 'nonce'],
  });
  if (payload.aud !== clientId || (payload.azp !== undefined && payload.azp !== clientId) ||
      payload.nonce !== challenge.nonce || !payload.sub ||
      !/^[!-~]{1,255}(?![\s\S])/.test(payload.sub) || payload.sub.includes('@')) {
    throw new Error('Invalid Google identity');
  }
  const name = parseAdmissionName(payload.name);
  return {
    sub: payload.sub,
    name: name && !name.includes('@') ? name : DEFAULT_USER_NAME,
    picture: payload.picture,
    verifiedDomain: payload.email_verified === true ? enterpriseDomain(payload.hd) : null,
  };
}

async function findGoogleUser(db: D1Database, sub: string) {
  const account = await db.prepare(`SELECT userId FROM account
    WHERE providerId = 'google' AND accountId = ?`).bind(sub).first<{ userId: string }>();
  return account?.userId;
}

async function admitGoogleUser(db: D1Database, profile: Profile, challenge: Challenge, now: number) {
  const existing = await findGoogleUser(db, profile.sub);
  if (existing) return { id: existing, created: false };
  const id = newUserId();
  const date = new Date(now).toISOString();
  const autoAdmit = 'EXISTS (SELECT 1 FROM enterprise_domain WHERE domain = ? AND enabled = 1)';
  const unlinked = `NOT EXISTS (${GOOGLE_ACCOUNT} AND accountId = ?)`;
  // D1 runs the batch in one transaction. The ticket and domain predicates are evaluated in
  // that transaction, so disabling a domain, competing sign-ups and replays cannot bypass them.
  const [, inserted] = await db.batch([
    db.prepare(`INSERT INTO admission_ticket (jti, userId, state, ceremonies, expiresAt, createdAt)
      SELECT ?, ?, 'used', 0, ?, ? WHERE ? IS NOT NULL
        AND ? > (SELECT cutoff FROM admission_clock) AND NOT ${autoAdmit} AND ${unlinked}
      ON CONFLICT(jti) DO NOTHING`)
      .bind(challenge.admissionJti, id, challenge.admissionExpiresAt, now,
        challenge.admissionJti, challenge.admissionExpiresAt, profile.verifiedDomain, profile.sub),
    db.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
      SELECT ?, ?, ?, 0, ?, ? WHERE ${unlinked}
        AND (${autoAdmit} OR EXISTS (SELECT 1 FROM admission_ticket WHERE jti = ? AND userId = ?))`)
      .bind(id, profile.name, `${crypto.randomUUID()}@id.invalid`, date, date, profile.sub,
        profile.verifiedDomain, challenge.admissionJti, id),
    db.prepare(`INSERT INTO account
      (id, accountId, providerId, userId, createdAt, updatedAt, verifiedDomain, domainVerifiedAt)
      SELECT ?, ?, 'google', id, ?, ?, ?, ? FROM "user" WHERE id = ?`)
      .bind(newUserId(), profile.sub, date, date, profile.verifiedDomain,
        profile.verifiedDomain ? now : null, id),
  ]);
  const userId = await findGoogleUser(db, profile.sub);
  return userId && { id: userId, created: inserted.meta.changes === 1 };
}

async function importGoogleAvatar(env: Env, origin: string, userId: string, picture: unknown) {
  if (typeof picture !== 'string' || picture.length > 2048) return;
  try {
    const url = new URL(picture);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.googleusercontent.com') ||
        url.username || url.password || url.port) return;
    const existing = await env.DB.prepare('SELECT 1 FROM user_avatar WHERE userId = ?')
      .bind(userId).first();
    if (existing) return;
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return;
    }
    const bytes = await readAvatar(response);
    const avatar = bytes && validateAvatar(bytes);
    if (!avatar || avatar.bytes.length > MAX_AVATAR_BYTES) return;
    const id = crypto.randomUUID();
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO user_avatar (id, userId, contentType, data, updatedAt)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(userId) DO NOTHING`)
        .bind(id, userId, avatar.contentType, avatar.bytes, now),
      env.DB.prepare(`UPDATE "user" SET image = ?, updatedAt = ? WHERE id = ?
        AND EXISTS (SELECT 1 FROM user_avatar WHERE id = ? AND userId = "user".id)`)
        .bind(`${origin}/avatars/${id}`, new Date(now).toISOString(), userId, id),
    ]);
  } catch {
    // A Google photo or its storage can fail independently of identity proof.
  }
}

export async function googleAccountMethods(db: D1Database, userId: string, sessionId: string) {
  const methods = await db.prepare(`SELECT
    (SELECT count(*) FROM passkey WHERE userId = ?1) AS passkeyCount,
    EXISTS (${GOOGLE_ACCOUNT} AND userId = ?1) AS googleLinked,
    CASE WHEN session.signInMethod = 'google' THEN session.verifiedDomain END AS verifiedDomain,
    enterprise.domain AS linkedVerifiedDomain, google.domainVerifiedAt AS linkedDomainVerifiedAt
    FROM session ${LINKED_GOOGLE_DOMAIN_JOIN}
    WHERE session.userId = ?1 AND session.id = ?2 AND session.expiresAt > ${DB_NOW}`)
    .bind(userId, sessionId).first<LinkedGoogleDomain & {
      passkeyCount: number; googleLinked: number; verifiedDomain: string | null;
    }>();
  return methods && {
    hasPasskey: methods.passkeyCount > 0, passkeyCount: methods.passkeyCount,
    googleLinked: Boolean(methods.googleLinked), verifiedDomain: methods.verifiedDomain,
    ...freshLinkedGoogleDomain(methods),
  };
}

export function googlePlugin(
  env: Env, origin: string, callback?: GoogleCallback,
): BetterAuthPlugin {
  const post = { method: 'POST', metadata: { noStore: true } } as const;
  const finish = async (ctx: GenericEndpointContext) => {
    if (!callback?.code) return ctx.json({ googleError: 'failed' });
    const { code, challenge } = callback;
    const owner = challenge.sessionId ? await getAuthoritativeSessionFromCtx(ctx) : null;
    if (challenge.sessionId && owner?.session.id !== challenge.sessionId) {
      return ctx.json({ googleError: 'failed' });
    }
    let profile: Profile;
    try { profile = await googleProfile(env, code, challenge); }
    catch { return ctx.json({ googleError: 'failed' }); }
    const now = Date.now();
    const date = new Date(now).toISOString();
    const domainVerifiedAt = profile.verifiedDomain ? now : null;
    if (owner) {
      const { id: userId } = owner.user;
      const linked = await env.DB.prepare(`INSERT INTO account
        (id, accountId, providerId, userId, createdAt, updatedAt, verifiedDomain, domainVerifiedAt)
        SELECT ?, ?, 'google', ?, ?, ?, ?, ? WHERE EXISTS (${ACTIVE_SESSION})
        ON CONFLICT DO NOTHING`).bind(newUserId(), profile.sub, userId, date, date,
        profile.verifiedDomain, domainVerifiedAt, owner.session.id, userId).run();
      if (!linked.meta.changes) return ctx.json({ googleError: 'link' });
      await importGoogleAvatar(env, origin, userId, profile.picture);
      return ctx.json({ connected: true });
    }
    const admission = await admitGoogleUser(env.DB, profile, challenge, now);
    if (!admission) return ctx.json({ googleError: 'invitation' });
    const { id: userId, created } = admission;
    await env.DB.prepare(`UPDATE account SET verifiedDomain = ?, domainVerifiedAt = ?, updatedAt = ?
      WHERE providerId = 'google' AND accountId = ? AND userId = ?`)
      .bind(profile.verifiedDomain, domainVerifiedAt, date, profile.sub, userId).run();
    const prompt = new URLSearchParams(challenge.oauthQuery ?? '').get('prompt') ?? '';
    if (prompt.split(' ').includes('create') && !created) {
      return ctx.json({ googleError: 'create' });
    }
    await importGoogleAvatar(env, origin, userId, profile.picture);
    const user = await ctx.context.internalAdapter.findUserById(userId);
    if (!user) throw new APIError('INTERNAL_SERVER_ERROR');
    const session = await ctx.context.internalAdapter.createSession(userId, false, {
      verifiedDomain: profile.verifiedDomain,
    });
    await setSessionCookie(ctx, { session, user });
    return ctx.json({ signedIn: true, created });
  };
  return {
    id: 'automagik-google',
    endpoints: {
      // The router exposes these only while configured. The stock social endpoint stays disabled.
      googleStart: createAuthEndpoint(GOOGLE_BEGIN, post, async ctx => {
        csrf(ctx, origin);
        return start(ctx, env, null);
      }),
      googleLink: createAuthEndpoint(GOOGLE_LINK, post, async ctx => {
        csrf(ctx, origin);
        const session = await getAuthoritativeSessionFromCtx(ctx);
        if (!session) throw new APIError('UNAUTHORIZED');
        requireFreshPasskeySession(session);
        return start(ctx, env, session.session.id);
      }),
      googleUnlink: createAuthEndpoint(GOOGLE_UNLINK, post, async ctx => {
        csrf(ctx, origin);
        const session = await getAuthoritativeSessionFromCtx(ctx);
        if (!session) throw new APIError('UNAUTHORIZED');
        const { createdAt, signInMethod } = session.session;
        const fresh = Date.now() - new Date(createdAt).getTime() < FRESH_SIGN_IN_MS;
        if (!fresh || (signInMethod !== 'passkey' && signInMethod !== 'google')) {
          throw new APIError('FORBIDDEN', {
            code: 'SESSION_NOT_FRESH', message: 'Sign in again before disconnecting Google.',
          });
        }
        const userId = session.user.id;
        // A single conditional delete makes the lockout check and the write indivisible.
        const deleted = await env.DB.prepare(`DELETE FROM account
          WHERE providerId = 'google' AND userId = ?1
          AND EXISTS (SELECT 1 FROM session WHERE id = ?2 AND userId = ?1 AND expiresAt > ${DB_NOW})
          AND (EXISTS (SELECT 1 FROM passkey WHERE userId = ?1)
            OR (?3 = 1 AND EXISTS (SELECT 1 FROM "user" WHERE id = ?1 AND phoneNumberVerified = 1
              AND length(phoneNumber) BETWEEN 9 AND 16 AND phoneNumber GLOB '+[1-9]*'
              AND substr(phoneNumber, 2) NOT GLOB '*[^0-9]*')))`)
          .bind(userId, session.session.id, Number(whatsappEnabled(env))).run();
        if (!deleted.meta.changes && await env.DB.prepare(`${GOOGLE_ACCOUNT} AND userId = ?`)
          .bind(userId).first()) throw new APIError('CONFLICT', { code: 'LAST_SIGN_IN_METHOD' });
        return ctx.json({ status: true });
      }),
      googleFinish: createAuthEndpoint(GOOGLE_FINISH, post, finish),
    },
    rateLimit: [{
      pathMatcher: path => path === GOOGLE_BEGIN || path === GOOGLE_LINK, window: 60, max: 10,
    }],
  };
}
