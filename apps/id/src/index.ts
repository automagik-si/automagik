import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from '@better-auth/oauth-provider';
import { createAuth, type Env } from './auth';
import { getCookies } from 'better-auth/cookies';
import { APIError } from 'better-auth/api';
import { inbound, readChallenge, whatsappEnabled } from './whatsapp';
import { passkeySiteName, workspaceConnectionsUrl } from './site';
import {
  ADD_PASSKEY_HEADER, ADD_PASSKEY_ROUTES, PASSKEY_ACCOUNT_ROUTES, RECOVER_PASSKEY_ROUTES,
  RECOVERY_CONTEXT_PREFIX, passkeyEnrollmentSession, FRESH_SIGN_IN_MS, passkeyView,
} from './passkeys';
import {
  cleanupExpiredDeviceCodes, cleanupExpiredGoogleChallenges, cleanupExpiredStrictAccess,
  cleanupExpiredWorkloadJtis, cleanupExpiredWorkloadRateLimits, cleanupOrphanUsers,
} from './cleanup';
import { handleWorkloadTokenExchange, withWorkloadJwks, withWorkloadMetadata } from './workload-identity';
import { authorizeCredential, checkRecovery, checkTicket, passkeyAdmissionFailure, recoveryRefusal,
  recoveryState, refusal } from './gate';
import { ADMISSION_HEADER, ADMISSION_MESSAGES, DEFAULT_USER_NAME } from './admission';
import { GRANT_INVALIDATIONS, GRANT_STATUS } from './strict-oauth-grants';
import { DEVICE_ROUTES, deviceDecision, deviceRoute, type DeviceSession } from './device-authorization';
import { avatarClaimUrl, mutateAvatar, serveAvatar } from './avatar';
import { mutateLocale, pageInLanguage } from './locale';
import { PASSKEY_COUNTER_PATH, PASSKEY_LOOKUP_PATH, passkeyService } from './passkey-lookup';
import clients from '../clients.json';
import { clearGoogleCookie, googleAccountMethods, googleEnabled, GOOGLE_BEGIN, GOOGLE_CALLBACK,
  GOOGLE_FINISH, GOOGLE_LINK, GOOGLE_START, GOOGLE_UNLINK, takeGoogleChallenge } from './google';

// The pages the Worker serves, each at its own address only.
const PAGES = new Set(['/sign-in', '/consent', '/device', '/signed-in', '/account']);

const ROBOTS_TXT = [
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

// Names a page may show for a native app: the reviewed clients.json entries, nothing typed into
// an address. A loopback CLI sends the browser to /signed-in?app=<client id> when it is done.
const NATIVE_APP_NAMES: ReadonlyMap<string, string> = new Map(clients
  .filter(client => client.applicationType === 'native').map(client => [client.clientId, client.name]));

function publicData(value: unknown, hidden: readonly string[] = ['email', 'emailVerified']): unknown {
  if (Array.isArray(value)) return value.map(entry => publicData(entry, hidden));
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).filter(([key]) => !hidden.includes(key))
      .map(([key, entry]) => [key, publicData(entry, hidden)]));
  if (typeof value === 'string' && value.endsWith('@id.invalid')) return DEFAULT_USER_NAME;
  return value;
}

// Every answer the Worker gives carries these, whatever produced it: a page, a static file,
// Better Auth, the well-known metadata, an error. PAGES-CONTRACT.md lists them.
// The CSP is the strictest the pages run under: same-origin script, style, fonts, images and
// fetch, no inline code, no framing. It goes on every response, not only HTML: an SVG or any
// file a browser renders as a document gets the same limits, and elsewhere it is inert.
const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; " +
    "img-src 'self' data:; font-src 'self'; connect-src 'self'; form-action 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  'x-content-type-options': 'nosniff',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

// Copies the response so its headers can change; status, body, Location and every Set-Cookie
// stay as they were.
// A device code or a decision about one is never stored, whatever answered it (a refusal included).
function withSecurityHeaders(response: Response, noStore = false): Response {
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  if (noStore) headers.set('cache-control', 'no-store');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function internalServerError(): Response {
  return new Response('Internal Server Error', {
    status: 500, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

// The pages answer only at their own addresses (PAGES), where the Worker adds their headers.
// A direct .html path, however it is spelled, is not a page.
function directPage(pathname: string): boolean {
  try {
    return /\.html?$/i.test(decodeURIComponent(pathname).replace(/\/+$/, ''));
  } catch {
    return true;
  }
}

async function withStepUpMetadata(response: Response): Promise<Response> {
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return response;
  const text = await response.text();
  if (!text) return new Response(null, response);
  const metadata = JSON.parse(text) as { claims_supported?: string[] };
  metadata.claims_supported = [...new Set([...(metadata.claims_supported ?? []), 'auth_time', 'amr'])];
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('etag');
  return Response.json(metadata, {
    status: response.status, statusText: response.statusText, headers,
  });
}

function admissionError(error: unknown): Response {
  if (!(error instanceof APIError) || error.statusCode !== 403) throw error;
  return Response.json(error.body, { status: 403, headers: { 'cache-control': 'no-store' } });
}

async function googleCallback(request: Request, env: Env, ctx: ExecutionContext) {
  const callback = await takeGoogleChallenge(env.DB, request);
  const signIn = (error: string, query?: string | null) =>
    `/sign-in${query ? `?${query}` : ''}#google_error=${error}`;
  const headers = new Headers({ 'cache-control': 'no-store' });
  const redirect = (location: string) => {
    headers.set('location', location);
    return new Response(null, { status: 303, headers });
  };
  if (!callback) return redirect(signIn('failed'));
  const { oauthQuery, sessionId } = callback.challenge;
  headers.append('set-cookie', clearGoogleCookie);
  const failed = sessionId ? '/account?google=failed' : signIn('failed', oauthQuery);
  const origin = new URL(env.BETTER_AUTH_URL).origin;
  const internalHeaders = new Headers(request.headers);
  internalHeaders.set('origin', origin);
  internalHeaders.set('content-type', 'application/json');
  internalHeaders.set('accept', 'text/html');
  internalHeaders.set('sec-fetch-mode', 'navigate');
  internalHeaders.set('sec-fetch-site', 'same-origin');
  internalHeaders.delete('referer');
  try {
    // Only this cookie-bound callback reaches the internal endpoint. Better Auth verifies
    // the saved signed query again and resumes authorization after setting the session cookie.
    const auth = createAuth(env, ctx, undefined, undefined, callback);
    const response = await auth.handler(new Request(`${origin}/api/auth${GOOGLE_FINISH}`, {
      method: 'POST', headers: internalHeaders,
      body: JSON.stringify(oauthQuery ? { oauth_query: oauthQuery } : {}),
    }));
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      for (const cookie of response.headers.getSetCookie()) headers.append('set-cookie', cookie);
      return redirect(location);
    }
    if (!response.ok) return redirect(failed);
    const data = await response.json() as {
      googleError?: string; connected?: boolean; signedIn?: boolean;
    };
    if (data.googleError === 'invitation') return redirect(signIn('invitation', oauthQuery));
    if (data.googleError === 'create') return redirect(signIn('create', oauthQuery));
    if (data.googleError === 'link') return redirect('/account?google=conflict');
    if (data.connected) return redirect('/account?google=connected');
    if (data.signedIn) {
      for (const cookie of response.headers.getSetCookie()) headers.append('set-cookie', cookie);
      return redirect('/account');
    }
  } catch {
    // Upstream, signature and storage errors never surface response data or credentials.
  }
  return redirect(failed);
}

const router = {
  async route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // A service whose host cannot carry the passkey site name answers nothing else.
    try {
      passkeySiteName(env);
    } catch (error) {
      return new Response(`Automagik ID is not configured: ${(error as Error).message}\n`, {
        status: 500, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    const url = new URL(request.url);
    if (url.pathname === '/avatars' || url.pathname.startsWith('/avatars/')) {
      return serveAvatar(request, env.DB, url.pathname);
    }
    if (url.pathname === '/api/id/avatar' || url.pathname === '/api/id/locale') {
      const mutate = url.pathname === '/api/id/avatar' ? mutateAvatar : mutateLocale;
      return mutate(request, env, async () => {
        const session = await createAuth(env, ctx).api.getSession({ headers: request.headers });
        return session?.user.id;
      });
    }
    if (url.pathname === PASSKEY_LOOKUP_PATH || url.pathname === PASSKEY_COUNTER_PATH) {
      return passkeyService(request, env, () => createAuth(env, ctx));
    }
    const readPage = request.method === 'GET' || request.method === 'HEAD';
    if (url.pathname === '/robots.txt') {
      if (!readPage) {
        return new Response('Method not allowed', { status: 405, headers: {
          allow: 'GET, HEAD', 'cache-control': 'no-store',
        } });
      }
      return new Response(request.method === 'HEAD' ? null : ROBOTS_TXT, {
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'public, max-age=3600',
        },
      });
    }
    if (url.pathname === '/' && readPage) {
      return new Response(null, { status: 302, headers: { location: '/account', 'cache-control': 'no-store' } });
    }
    if (PAGES.has(url.pathname)) {
      if (url.pathname === '/account' && !readPage) {
        return new Response('Method not allowed', { status: 405, headers: {
          allow: 'GET, HEAD', 'cache-control': 'no-store',
        } });
      }
      if (env.PAGES) {
        const page = new URL(`${url.pathname.slice(1)}.html`, url.origin);
        const response = await env.PAGES.fetch(new Request(page, request));
        if (response.ok) return pageInLanguage(response, request.headers, async () => {
          const current = await createAuth(env, ctx).api.getSession({
            headers: request.headers, query: { disableCookieCache: true, disableRefresh: true },
          });
          return current?.user.locale;
        });
      }
      return new Response(request.method === 'HEAD' ? null : 'page not built yet', {
        status: 501, headers: { 'cache-control': 'no-store' },
      });
    }
    if (directPage(url.pathname)) return new Response('Not found', { status: 404 });
    const whatsappOn = whatsappEnabled(env);
    const googleOn = googleEnabled(env);
    if (url.pathname === '/api/id/config') {
      const connections = workspaceConnectionsUrl(env.WORKSPACE_CONNECTIONS_URL);
      return Response.json({
        phoneEnabled: false, whatsappEnabled: whatsappOn, googleEnabled: googleOn,
        ...(connections ? { workspaceConnectionsUrl: connections } : {}) });
    }
    if (url.pathname === '/api/id/account/methods' && request.method === 'GET') {
      const current = await createAuth(env, ctx).api.getSession({
        headers: request.headers, query: { disableCookieCache: true, disableRefresh: true },
      });
      const methods = current &&
        await googleAccountMethods(env.DB, current.user.id, current.session.id);
      return Response.json(methods, {
        status: methods ? 200 : 401, headers: { 'cache-control': 'no-store' },
      });
    }
    if (url.pathname === `/api/auth${GOOGLE_CALLBACK}`) {
      if (!googleOn || request.method !== 'GET') return new Response('Not found', { status: 404 });
      return googleCallback(request, env, ctx);
    }
    if (url.pathname === '/api/id/app') {
      const name = NATIVE_APP_NAMES.get(url.searchParams.get('client_id') ?? '');
      if (request.method !== 'GET' || !name) return new Response('Not found', { status: 404 });
      return Response.json({ client_id: url.searchParams.get('client_id'), client_name: name });
    }
    if (url.pathname === '/api/omni/inbound') {
      if (!whatsappOn || request.method !== 'POST') return new Response('Not found', { status: 404 });
      return inbound(request, env);
    }
    if (url.pathname === '/api/auth/whatsapp/status') {
      if (!whatsappOn || request.method !== 'GET') return new Response('Not found', { status: 404 });
      const origin = new URL(env.BETTER_AUTH_URL).origin;
      const suppliedOrigin = request.headers.get('origin');
      if ((suppliedOrigin && suppliedOrigin !== origin) || request.headers.get('sec-fetch-site') === 'cross-site') {
        return new Response('Forbidden', { status: 403 });
      }
      const challenge = await readChallenge(env, request);
      const headers = new Headers(request.headers);
      headers.set('origin', origin);
      headers.set('content-type', 'application/json');
      // Only a cookie-bound stored query reaches Better Auth's normal OAuth/session hooks.
      request = new Request(url, { method: 'POST', headers, body: JSON.stringify({
        ...(challenge?.state === 'verified' && challenge.oauthQuery ? { oauth_query: challenge.oauthQuery } : {}),
      }) });
    }
    if (env.PAGES && ['GET', 'HEAD'].includes(request.method) &&
        !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/.well-known/')) {
      return env.PAGES.fetch(request);
    }
    const path = url.pathname.replace(/^\/api\/auth/, '');
    const addTarget = ADD_PASSKEY_ROUTES.get(path);
    const recoverTarget = url.pathname.startsWith('/api/auth/') ? RECOVER_PASSKEY_ROUTES.get(path) : undefined;
    let recovery: Awaited<ReturnType<typeof checkRecovery>> | undefined;
    if (recoverTarget) {
      const method = recoverTarget === '/passkey/verify-registration' ? 'POST' : 'GET';
      if (request.method !== method) return new Response('Not found', { status: 404 });
      try { recovery = await checkRecovery(env, request.headers.get(ADMISSION_HEADER)); }
      catch (error) { return admissionError(error); }
    }
    let verifiedSignup: { userId: string; credentialId: string } | undefined;
    // The original public route selects the operation before the provider receives its mapped URL.
    const auth = createAuth(env, ctx, async (endpoint, userId, credentialId, ceremonyContext) => {
      if (recovery && recoverTarget === '/passkey/verify-registration') {
        const { ticket } = recovery;
        if (userId !== ticket.sub || ceremonyContext !== `${RECOVERY_CONTEXT_PREFIX}${ticket.jti}`) {
          throw recoveryRefusal('INVITATION_INVALID');
        }
        await authorizeCredential(env.DB, userId, credentialId, { purpose: 'recover', ticket });
        return;
      }
      if (ceremonyContext?.startsWith(RECOVERY_CONTEXT_PREFIX)) throw refusal('INVITATION_INVALID');
      if (addTarget === '/passkey/verify-registration') {
        const owner = await passkeyEnrollmentSession(endpoint, env);
        if (owner.user.id !== userId) throw new APIError('FORBIDDEN');
        await authorizeCredential(env.DB, userId, credentialId, { purpose: 'add', sessionId: owner.session.id,
          freshUntil: new Date(owner.session.createdAt).getTime() + FRESH_SIGN_IN_MS });
        return;
      }
      if (path !== '/passkey/verify-registration') throw new APIError('FORBIDDEN');
      const code = await passkeyAdmissionFailure(env.DB, userId);
      if (code) throw refusal(code);
      await authorizeCredential(env.DB, userId, credentialId, { purpose: 'signup' });
      verifiedSignup = { userId, credentialId };
    }, recovery);
    const deviceAction = DEVICE_ROUTES.get(url.pathname);
    if (deviceAction) {
      // Read from the database, never a cookie cache; a failed read throws and changes nothing.
      const session = async () => await auth.api.getSession({
        headers: request.headers, query: { disableCookieCache: true, disableRefresh: true },
      }) as DeviceSession | null;
      return deviceDecision(request, env.DB, new URL(env.BETTER_AUTH_URL).origin, deviceAction, session);
    }
    if (url.pathname === '/.well-known/openid-configuration' ||
        url.pathname === '/api/auth/.well-known/openid-configuration') {
      const response = await withStepUpMetadata(await oauthProviderOpenIdConfigMetadata(auth)(request));
      return request.method === 'GET' ? withWorkloadMetadata(response, env) : response;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server/api/auth') {
      const response = await withStepUpMetadata(await oauthProviderAuthServerMetadata(auth)(request));
      return request.method === 'GET' ? withWorkloadMetadata(response, env) : response;
    }
    // Expose only the authentication surface we support. Managed client CRUD is server only.
    const allowed = new Set([
      '/get-session', '/sign-out', '/jwks',
      '/list-sessions', '/revoke-session', '/revoke-sessions',
      '/passkey/generate-register-options', '/passkey/verify-registration',
      '/passkey/generate-authenticate-options', '/passkey/verify-authentication',
      '/oauth2/authorize', '/oauth2/token', '/oauth2/userinfo', '/oauth2/revoke',
      '/oauth2/end-session', '/oauth2/end-session/confirm', '/oauth2/consent', '/oauth2/continue',
      '/oauth2/public-client-prelogin', GRANT_STATUS, GRANT_INVALIDATIONS,
      // RFC 8628: codes only. The device page answers them at DEVICE_ROUTES. The provider's
      // `/device`, `/device/approve` and `/device/deny` read, then update by id, and
      // `/device/token` would start a first-party session: none is offered.
      '/device/code',
      ...(googleOn ? [GOOGLE_START, GOOGLE_LINK, GOOGLE_UNLINK] : []),
      ...(whatsappOn ? ['/whatsapp/start', '/whatsapp/status'] : []),
      ...ADD_PASSKEY_ROUTES.keys(), ...RECOVER_PASSKEY_ROUTES.keys(), ...PASSKEY_ACCOUNT_ROUTES,
    ]);
    if (!url.pathname.startsWith('/api/auth/') || !allowed.has(path)) {
      return new Response('Not found', { status: 404 });
    }
    if (path === '/oauth2/token' && request.method === 'POST') {
      const exchange = await handleWorkloadTokenExchange(request, env);
      if (exchange instanceof Response) return exchange;
      request = exchange;
    }
    if (recoverTarget || path === '/passkey/generate-register-options' || path === '/passkey/verify-registration') {
      // Ticket-based enrollment keeps the ceremony cookie and ignores browser session identity.
      const cookies = getCookies(auth.options);
      const sessionNames = [cookies.sessionToken.name, cookies.sessionData.name];
      const headers = new Headers(request.headers);
      const ceremonyCookies = (headers.get('cookie') ?? '').split(';').filter(part => {
        // Match Better Call's getSignedCookie parser: trim the name before '='.
        const name = part.split('=', 1)[0].trim();
        return !sessionNames.some(sessionName => name === sessionName || name.startsWith(`${sessionName}.`));
      }).join(';');
      headers.set('cookie', ceremonyCookies);
      headers.delete('authorization');
      headers.delete(ADD_PASSKEY_HEADER);
      request = new Request(request, { headers });
    }
    if ((path === '/passkey/generate-register-options' || addTarget === '/passkey/generate-register-options') &&
        url.searchParams.getAll('context').some(value => value.startsWith(RECOVERY_CONTEXT_PREFIX))) {
      // Ordinary registration callers cannot tag a challenge as recovery.
      url.searchParams.delete('context');
      request = new Request(url, request);
    }
    if (recovery && recoverTarget) {
      const target = new URL(`/api/auth${recoverTarget}${url.search}`, url);
      if (request.method === 'GET') {
        // The provider stores this context in the challenge and returns it after verification.
        target.searchParams.set('context', `${RECOVERY_CONTEXT_PREFIX}${recovery.ticket.jti}`);
        request = new Request(target, request);
      } else {
        // Recovery verifies only the credential. Starting a session and resuming a product
        // request belong to the next sign-in, after the old sessions have been revoked.
        let credential: unknown;
        try { ({ response: credential } = await request.json() as { response?: unknown }); }
        catch { return Response.json({ code: 'INVALID_REQUEST' }, { status: 400 }); }
        const headers = new Headers(request.headers);
        headers.delete('content-length');
        headers.set('content-type', 'application/json');
        request = new Request(target, { method: 'POST', headers, body: JSON.stringify({ response: credential }) });
      }
    } else if (path === '/passkey/verify-registration' && request.headers.has(ADMISSION_HEADER)) {
      // Older signup callers only sent the ticket with options. Validate its purpose if repeated.
      try { await checkTicket(env, request.headers.get(ADMISSION_HEADER)); }
      catch (error) { return admissionError(error); }
    }
    // Adding a passkey to the signed-in account: the same plugin step, with the session kept.
    // The passkey-account plugin refuses it without a fresh passkey session (src/passkeys.ts).
    if (addTarget) {
      const headers = new Headers(request.headers);
      headers.set(ADD_PASSKEY_HEADER, '1');
      request = new Request(new URL(`/api/auth${addTarget}${url.search}`, url), new Request(request, { headers }));
    }
    if (path === '/revoke-session' && request.method === 'POST') {
      // The session list carries ids, never tokens, so a page names the session by id.
      // Validate the body first (no database access), then authenticate the caller before any
      // lookup: an unauthenticated request must never make the Worker read a session row.
      let id: unknown;
      try { ({ id } = await request.clone().json() as { id?: unknown }); } catch { id = undefined; }
      if (typeof id !== 'string' || !id) {
        return Response.json({ code: 'INVALID_SESSION_ID', message: 'A session id is required' },
          { status: 400 });
      }
      const caller = await auth.api.getSession({ headers: request.headers });
      if (!caller) {
        return Response.json({ message: 'Unauthorized', code: 'UNAUTHORIZED' }, { status: 401 });
      }
      // Scoped to the caller: another person's id finds no row, so its token is never read.
      const row = await env.DB.prepare('SELECT token FROM session WHERE id = ? AND userId = ?')
        .bind(id, caller.user.id).first<{ token: string }>();
      // An id the caller does not own still reaches Better Auth, which leaves it alone and
      // answers {status: true}, exactly as before.
      const token = row?.token ?? crypto.randomUUID();
      const headers = new Headers(request.headers);
      headers.delete('content-length');
      headers.set('content-type', 'application/json');
      request = new Request(url, { method: 'POST', headers, body: JSON.stringify({ token }) });
    }
    if (path === GOOGLE_START) {
      request = new Request(new URL(`/api/auth${GOOGLE_BEGIN}`, url), request);
    }
    let response: Response | undefined;
    try {
      response = await auth.handler(request);
    } catch (error) {
      if ((path === GOOGLE_START || path === GOOGLE_LINK || path === GOOGLE_UNLINK) &&
          error instanceof APIError && error.statusCode >= 400 && error.statusCode < 500) {
        const code = error.body?.code ?? 'GOOGLE_REQUEST_REFUSED';
        return Response.json({ code }, {
          status: error.statusCode, headers: { 'cache-control': 'no-store' },
        });
      }
      // A thrown provider error still needs the admission diagnostic.
    }
    if (recovery && recoverTarget === '/passkey/verify-registration') {
      if (response?.ok) return Response.json({ status: true }, { headers: response.headers });
      if (!response || response.status === 500) {
        // A concurrent redemption or deletion may have won after the preflight read.
        const state = await recoveryState(env.DB, recovery.ticket).catch(() => null);
        if (state?.code) return admissionError(recoveryRefusal(state.code));
      }
    }
    if ((!response || response.status === 500) && verifiedSignup) {
      // A D1 outage may also prevent the diagnostic read. Keep the provider's original error.
      const code = await passkeyAdmissionFailure(env.DB, verifiedSignup.userId, verifiedSignup.credentialId)
        .catch(() => null);
      if (code) return Response.json({ code, message: ADMISSION_MESSAGES[code] },
        { status: 403, headers: response?.headers });
    }
    if (!response || (recoverTarget && response.status === 500)) return internalServerError();
    if (response.headers.get('content-type')?.includes('application/json')) {
      const text = await response.text();
      if (!text) return new Response(null, response);
      // The list holds the person's other sessions: their tokens would let a script take them over.
      const data = JSON.parse(text);
      if (response.ok && data && (path === '/get-session' || path === '/oauth2/userinfo')) {
        const origin = new URL(env.BETTER_AUTH_URL).origin;
        if (path === '/get-session' && data.user) {
          data.user.image = avatarClaimUrl(data.user.image, origin) ?? null;
        }
        // The provider adds standard UserInfo claims before merging custom claims.
        // An undefined custom claim cannot remove a value it already added.
        if (path === '/oauth2/userinfo' && !avatarClaimUrl(data.picture, origin)) delete data.picture;
      }
      const body = addTarget === '/passkey/verify-registration' && response.ok ?
        passkeyView(data) : publicData(data,
          path === '/list-sessions' ? ['email', 'emailVerified', 'token'] : undefined);
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      headers.delete('etag');
      const filtered = new Response(JSON.stringify(body), {
        status: response.status, statusText: response.statusText, headers,
      });
      return path === '/jwks' && request.method === 'GET' ? withWorkloadJwks(filtered, env) : filtered;
    }
    return response;
  },
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    let noStore = false;
    try {
      noStore = deviceRoute(new URL(request.url).pathname);
      return withSecurityHeaders(await router.route(request, env, ctx), noStore);
    } catch {
      // A dependency error can include request data. Surface only the HTTP failure.
      return withSecurityHeaders(internalServerError(), noStore);
    }
  },
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    // Each sweep runs whatever the others do; a failure is reported after all of them.
    const [orphans, deviceCodes, strictAccess, googleChallenges, workloadJtis, workloadLimits] = await Promise.allSettled([
      cleanupOrphanUsers(env.DB), cleanupExpiredDeviceCodes(env.DB), cleanupExpiredStrictAccess(env.DB),
      cleanupExpiredGoogleChallenges(env.DB), cleanupExpiredWorkloadJtis(env.DB),
      cleanupExpiredWorkloadRateLimits(env.DB),
    ]);
    if (orphans.status === 'fulfilled' && orphans.value > 0) {
      console.info('Automagik ID orphan cleanup', { removed: orphans.value });
    }
    if (deviceCodes.status === 'fulfilled' && deviceCodes.value > 0) {
      console.info('Automagik ID device code cleanup', { removed: deviceCodes.value });
    }
    if (strictAccess.status === 'fulfilled' && strictAccess.value > 0) {
      console.info('Automagik ID strict access cleanup', { removed: strictAccess.value });
    }
    if (orphans.status === 'rejected') throw new Error('Automagik ID orphan cleanup failed');
    if (deviceCodes.status === 'rejected') throw new Error('Automagik ID device code cleanup failed');
    if (googleChallenges.status === 'rejected') {
      throw new Error('Automagik ID Google challenge cleanup failed');
    }
    if (strictAccess.status === 'rejected') throw new Error('Automagik ID strict access cleanup failed');
    if (workloadJtis.status === 'rejected') throw new Error('Automagik ID workload replay cleanup failed');
    if (workloadLimits.status === 'rejected') throw new Error('Automagik ID workload quota cleanup failed');
  },
} satisfies ExportedHandler<Env>;
