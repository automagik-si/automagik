import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from '@better-auth/oauth-provider';
import { createAuth, type Env } from './auth';
import { getCookies } from 'better-auth/cookies';
import { APIError } from 'better-auth/api';
import { inbound, readChallenge, whatsappEnabled } from './whatsapp';
import { passkeySiteName } from './site';
import { ADD_PASSKEY_HEADER, ADD_PASSKEY_ROUTES, PASSKEY_ACCOUNT_ROUTES, RECOVER_PASSKEY_ROUTES,
  RECOVERY_CONTEXT_PREFIX, freshPasskeySession, FRESH_SIGN_IN_MS, passkeyView } from './passkeys';
import { cleanupExpiredDeviceCodes, cleanupOrphanUsers } from './cleanup';
import { authorizeCredential, checkRecovery, checkTicket, passkeyAdmissionFailure, recoveryRefusal,
  recoveryState, refusal } from './gate';
import { ADMISSION_HEADER, ADMISSION_MESSAGES, DEFAULT_USER_NAME } from './admission';
import { GRANT_INVALIDATIONS, GRANT_STATUS } from './strict-oauth-grants';
import { identityResources, localDeviceResources } from './oauth-resources';
import clients from '../clients.json';

// The pages the Worker serves, each at its own address only.
const PAGES = new Set(['/sign-in', '/consent', '/device', '/signed-in']);

// Names a page may show for a native app: the reviewed clients.json entries, nothing typed into
// an address. A loopback CLI sends the browser to /signed-in?app=<client id> when it is done.
const NATIVE_APP_NAMES: ReadonlyMap<string, string> = new Map(clients
  .filter(client => client.applicationType === 'native').map(client => [client.clientId, client.name]));
const CLIENT_NAMES: ReadonlyMap<string, string> = new Map(clients.map(client => [client.clientId, client.name]));
const RESOURCE_NAMES: ReadonlyMap<string, string> = new Map([...localDeviceResources, ...identityResources]
  .map(({ identifier, name }) => [identifier, name]));

// The device page reviews a code's request: its reviewed client and resources, by name.
function namedDeviceRequest(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const request = body as { client_id?: unknown; resource?: unknown };
  const named: Record<string, unknown> = { ...request };
  if (typeof request.client_id === 'string' && CLIENT_NAMES.has(request.client_id)) {
    named.client_name = CLIENT_NAMES.get(request.client_id);
  }
  const resources = typeof request.resource === 'string' ? [request.resource] :
    Array.isArray(request.resource) ? request.resource.filter(entry => typeof entry === 'string') : [];
  if (resources.length) named.resource_names = resources.map(resource => RESOURCE_NAMES.get(resource) ?? resource);
  return named;
}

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
function withSecurityHeaders(response: Response): Response {
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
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
    if (PAGES.has(url.pathname)) {
      if (env.PAGES) {
        const page = new URL(`${url.pathname.slice(1)}.html`, url.origin);
        const response = await env.PAGES.fetch(new Request(page, request));
        if (response.ok) {
          const headers = new Headers(response.headers);
          headers.set('cache-control', 'no-store');
          return new Response(response.body, { status: response.status, headers });
        }
      }
      return new Response('page not built yet', { status: 501 });
    }
    if (directPage(url.pathname)) return new Response('Not found', { status: 404 });
    const whatsappOn = whatsappEnabled(env);
    if (url.pathname === '/api/id/config') {
      return Response.json({ phoneEnabled: false, whatsappEnabled: whatsappOn });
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
        const owner = await freshPasskeySession(endpoint);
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
    if (url.pathname === '/.well-known/openid-configuration' ||
        url.pathname === '/api/auth/.well-known/openid-configuration') {
      return withStepUpMetadata(await oauthProviderOpenIdConfigMetadata(auth)(request));
    }
    if (url.pathname === '/.well-known/oauth-authorization-server/api/auth') {
      return withStepUpMetadata(await oauthProviderAuthServerMetadata(auth)(request));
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
      // RFC 8628. `/device/token`, which would start a first-party session, is not offered.
      '/device/code', '/device', '/device/approve', '/device/deny',
      ...(whatsappOn ? ['/whatsapp/start', '/whatsapp/status'] : []),
      ...ADD_PASSKEY_ROUTES.keys(), ...RECOVER_PASSKEY_ROUTES.keys(), ...PASSKEY_ACCOUNT_ROUTES,
    ]);
    if (!url.pathname.startsWith('/api/auth/') || !allowed.has(path)) {
      return new Response('Not found', { status: 404 });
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
    let response: Response | undefined;
    try {
      response = await auth.handler(request);
    } catch {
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
      const parsed = JSON.parse(text);
      const body = addTarget === '/passkey/verify-registration' && response.ok ? passkeyView(parsed) :
        path === '/device' && response.ok ? namedDeviceRequest(publicData(parsed)) :
        publicData(parsed, path === '/list-sessions' ? ['email', 'emailVerified', 'token'] : undefined);
      return new Response(JSON.stringify(body), response);
    }
    return response;
  },
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return withSecurityHeaders(await router.route(request, env, ctx));
    } catch {
      // A dependency error can include request data. Surface only the HTTP failure.
      return withSecurityHeaders(internalServerError());
    }
  },
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    // Each sweep runs whatever the other one does; a failure is reported after both.
    const [orphans, deviceCodes] = await Promise.allSettled([
      cleanupOrphanUsers(env.DB), cleanupExpiredDeviceCodes(env.DB),
    ]);
    if (orphans.status === 'fulfilled' && orphans.value > 0) {
      console.info('Automagik ID orphan cleanup', { removed: orphans.value });
    }
    if (deviceCodes.status === 'fulfilled' && deviceCodes.value > 0) {
      console.info('Automagik ID device code cleanup', { removed: deviceCodes.value });
    }
    if (orphans.status === 'rejected') throw new Error('Automagik ID orphan cleanup failed');
    if (deviceCodes.status === 'rejected') throw new Error('Automagik ID device code cleanup failed');
  },
} satisfies ExportedHandler<Env>;
