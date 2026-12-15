// RFC 8628 device authorization on top of the pinned provider's `oauthDeviceAuthorization()`.
//
// The provider owns codes, polling and token issuance. The service owns everything a person does
// with a code, at its own routes (DEVICE_ROUTES, served by src/index.ts):
// - only a reviewed, enabled client registered for the device grant may ask for a code, and the
//   request never names an account (`user_id` is refused);
// - only a live passkey session may claim a code for its account, or approve it; a live session
//   of the account that claimed it may cancel it;
// - each claim, approval and cancellation is one conditional write on a pending, unexpired code
//   that also checks the session in the same statement. The person is told it worked only when
//   that write changed the code, so two answers to one code never both succeed;
// - approving records the approving passkey session on the code. The provider hands the consumed
//   code's approving session to token issuance (patches/oauth-provider-webauthn.patch), and the
//   tokens say a passkey approved them (`amr: ["webauthn"]`) only while that session is a passkey
//   session (src/sign-in-method.ts). Ending the session ends an unredeemed approval with it
//   (migrations/0009_device_authorization.sql).
// Better Auth's own `/device`, `/device/approve`, `/device/deny` and `/device/token` read a code,
// then update it by id: they are not routed (src/index.ts) and refused here as well.
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { seedClientId } from './client-policy';
import { localDeviceResources, managedResources } from './oauth-resources';
import { checkAlexMcpDeviceDecision } from './alex-mcp';
import clients from '../clients.json';

export const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** The code lifetime and the polling interval the service hands out (RFC 8628 3.2). */
export const DEVICE_CODE_EXPIRES_IN = '10m';
export const DEVICE_CODE_INTERVAL = '5s';
/**
 * Rate limit for `/oauth2/token`: Better Auth's DB limiter resets only after `window` seconds of
 * inactivity, so `max` must cover a full 10m / 5s = 120-poll RFC 8628 ceremony with 2x headroom
 * for concurrent clients or refreshes behind one IP, while still capping floods in D1.
 */
export const DEVICE_CODE_TOKEN_RATE_LIMIT = { window: 60, max: 240 } as const;
/** The longest user code the service reads; its own codes are eight characters. */
export const USER_CODE_MAX_LENGTH = 64;

/** The provider's routes that would change a code without the service's checks. */
export const UPSTREAM_DEVICE_ROUTES: ReadonlySet<string> = new Set([
  '/device', '/device/approve', '/device/deny', '/device/token',
]);

export type DeviceAction = 'claim' | 'approve' | 'deny';
/** The device page's calls: each a same-origin JSON POST naming a user code. */
export const DEVICE_ROUTES: ReadonlyMap<string, DeviceAction> = new Map([
  ['/api/id/device/claim', 'claim'], ['/api/id/device/approve', 'approve'], ['/api/id/device/deny', 'deny'],
]);

/** Whether an answer at this address carries a code or a decision, so it is never stored. */
export const deviceRoute = (pathname: string) => /^\/api\/(?:auth|id)\/device(?:\/|$)/.test(pathname);

/** The session the Worker read for the request, or null when it has none. Throws when unread. */
export type DeviceSession = {
  session: { id: string; signInMethod?: string | null }; user: { id: string; name?: string | null };
};

const CLIENT_NAMES: ReadonlyMap<string, string> = new Map(clients.map(client => [client.clientId, client.name]));
const RESOURCE_NAMES: ReadonlyMap<string, string> = new Map([...localDeviceResources, ...managedResources]
  .map(({ identifier, name }) => [identifier, name]));

const NO_STORE = { 'cache-control': 'no-store', pragma: 'no-cache' };
const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
const refuse = (status: number, error: string, description: string) =>
  answer(status, { error, error_description: description });

// The provider looks a user code up as typed, then with its separators removed and in capitals.
function userCodes(value: unknown): [string, string] | null {
  if (typeof value !== 'string' || !value || value.length > USER_CODE_MAX_LENGTH) return null;
  return [value, value.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()];
}

function resourceList(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

// The device page reviews a code's request: its reviewed client and resources, by name, and the
// account that claimed it (its display name only), which may not be the one the page loaded with.
function reviewedRequest(userCode: string, row: { clientId: string | null; scope: string | null; resources: string | null },
  user: DeviceSession['user']) {
  const resources = resourceList(row.resources);
  return {
    user_code: userCode,
    account: { name: typeof user.name === 'string' ? user.name : null },
    client_id: row.clientId,
    ...(row.clientId && CLIENT_NAMES.has(row.clientId) ? { client_name: CLIENT_NAMES.get(row.clientId) } : {}),
    scope: row.scope,
    ...(resources.length ? {
      resource: resources.length === 1 ? resources[0] : resources,
      resource_names: resources.map(resource => RESOURCE_NAMES.get(resource) ?? resource),
    } : {}),
  };
}

/**
 * The database's clock, read by the statement that compares with it, in the ISO 8601 UTC form
 * (`2026-01-02T03:04:05.678Z`) Better Auth stores in `expiresAt`, so the two compare as text.
 */
export const DB_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

// Each transition is one statement: the code is pending, unexpired and the account's (or, for a
// claim, nobody's yet), and the session is still the live one it must be, at the moment of the
// write, by the database's clock then. A write that changed no row is never reported as done.
const LIVE_PASSKEY_SESSION = `EXISTS (SELECT 1 FROM session WHERE id = ?4 AND userId = ?3
  AND signInMethod = 'passkey' AND expiresAt > ${DB_NOW})`;
const LIVE_SESSION = `EXISTS (SELECT 1 FROM session WHERE id = ?4 AND userId = ?3 AND expiresAt > ${DB_NOW})`;
const TRANSITIONS: Readonly<Record<DeviceAction, string>> = {
  claim: `UPDATE deviceCode SET userId = ?3
    WHERE userCode IN (?1, ?2) AND (userId IS NULL OR userId = ?3) AND status = 'pending' AND expiresAt > ${DB_NOW}
      AND ${LIVE_PASSKEY_SESSION}
    RETURNING clientId, scope, resources`,
  approve: `UPDATE deviceCode SET status = 'approved', approvingSessionId = ?4, signInMethod = 'passkey'
    WHERE userCode IN (?1, ?2) AND userId = ?3 AND status = 'pending' AND expiresAt > ${DB_NOW}
      AND ${LIVE_PASSKEY_SESSION}
    RETURNING id`,
  deny: `UPDATE deviceCode SET status = 'denied'
    WHERE userCode IN (?1, ?2) AND userId = ?3 AND status = 'pending' AND expiresAt > ${DB_NOW}
      AND ${LIVE_SESSION}
    RETURNING id`,
};

// Why a transition changed nothing, read after it: nothing here changes the code.
async function unchanged(db: D1Database, action: DeviceAction, codes: [string, string], userId: string) {
  const row = await db.prepare(`SELECT userId, status, expiresAt <= ${DB_NOW} AS expired
    FROM deviceCode WHERE userCode IN (?1, ?2) LIMIT 1`)
    .bind(codes[0], codes[1]).first<{ userId: string | null; status: string; expired: number }>();
  if (!row) return refuse(400, 'invalid_grant', 'Invalid user code');
  if (row.expired) return refuse(400, 'expired_token', 'The code has expired');
  if (row.status !== 'pending') return refuse(409, 'invalid_grant', 'The code was already answered');
  if (row.userId !== null && row.userId !== userId) {
    return refuse(409, 'access_denied', 'The code belongs to another account');
  }
  if (row.userId === null && action !== 'claim') {
    return refuse(409, 'access_denied', 'The code was not claimed by this account');
  }
  // The code could take the answer: the session is no longer the one it needs.
  return refuse(401, 'unauthorized', 'Sign in again');
}

/**
 * Claims, approves or cancels a device code for the signed-in person. `session` reads the
 * request's session from the database; it throws when the read fails, and the code stays as it was.
 */
export async function deviceDecision(request: Request, db: D1Database, origin: string, action: DeviceAction,
  session: () => Promise<DeviceSession | null>): Promise<Response> {
  if (request.method !== 'POST') return answer(405, { error: 'invalid_request' }, { allow: 'POST' });
  // A browser names the page that sent a POST. Only the service's own pages may answer a code.
  const site = request.headers.get('sec-fetch-site');
  if (request.headers.get('origin') !== origin || (site !== null && site !== 'same-origin')) {
    return refuse(403, 'invalid_request', 'Cross-origin request refused');
  }
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return refuse(400, 'invalid_request', 'A JSON body is required');
  }
  let body: unknown;
  try { body = await request.json(); } catch { body = undefined; }
  const fields = body && typeof body === 'object' && !Array.isArray(body) ?
    body as { user_code?: unknown; userCode?: unknown } : {};
  const typed = fields.user_code ?? fields.userCode;
  const codes = userCodes(typed);
  if (!codes) return refuse(400, 'invalid_request', `user_code must be 1 to ${USER_CODE_MAX_LENGTH} characters`);

  let current: DeviceSession | null;
  try {
    current = await session();
  } catch {
    // An unread session is not a missing one: nothing is claimed, approved or cancelled.
    return refuse(503, 'temporarily_unavailable', 'Try again');
  }
  if (!current?.session?.id || !current.user?.id) return refuse(401, 'unauthorized', 'Sign in first');
  if (action !== 'deny' && current.session.signInMethod !== 'passkey') {
    return refuse(403, 'access_denied', 'Sign in with a passkey to approve a device');
  }
  if (action === 'claim' || action === 'approve') {
    const pending = await db.prepare(
      `SELECT userId, status, expiresAt <= ${DB_NOW} AS expired, clientId, oauthClientId, scope, resources
        FROM deviceCode WHERE userCode IN (?1, ?2) LIMIT 1`,
    ).bind(codes[0], codes[1]).first<{
      userId: string | null; status: string; expired: number;
      clientId: string | null; oauthClientId: string | null; scope: string | null; resources: string | null;
    }>();
    if (pending && !pending.expired && pending.status === 'pending' &&
        (action === 'claim' ? (pending.userId === null || pending.userId === current.user.id)
          : pending.userId === current.user.id)) {
      const failure = await checkAlexMcpDeviceDecision(
        db, pending.oauthClientId ?? pending.clientId, pending.scope, resourceList(pending.resources), current.user.id,
      );
      if (failure) {
        return refuse(failure.error === 'access_denied' ? 409 : 400, failure.error, failure.description);
      }
    }
  }
  // Expiry is judged by the write itself, not by when the request arrived: a code or a session that
  // expires while the request waits is expired.
  const { results, meta } = await db.prepare(TRANSITIONS[action])
    .bind(codes[0], codes[1], current.user.id, current.session.id)
    .all<{ clientId: string | null; scope: string | null; resources: string | null }>();
  if (meta.changes !== 1 || results.length !== 1) return unchanged(db, action, codes, current.user.id);
  return answer(200, action === 'claim' ? reviewedRequest(typed as string, results[0], current.user) : { success: true });
}

export function deviceAuthorizationRules(db: D1Database): BetterAuthPlugin {
  return {
    id: 'automagik-device-authorization',
    // The two columns the service adds to the provider's table, so the provider's reads keep them.
    schema: {
      deviceCode: {
        fields: {
          approvingSessionId: {
            type: 'string', required: false, input: false,
            references: { model: 'session', field: 'id', onDelete: 'cascade' },
          },
          signInMethod: { type: 'string', required: false, input: false },
        },
      },
    },
    hooks: {
      before: [{
        // A code is only for a reviewed client the seed enabled for this grant, and for whoever
        // claims it on the device page. The provider checks the grant and the enabled flag again;
        // the seed's own row is checked here.
        matcher: ctx => ctx.path === '/device/code',
        handler: createAuthMiddleware(async ctx => {
          const body = ctx.body && typeof ctx.body === 'object' ? ctx.body as Record<string, unknown> : {};
          let named = Object.hasOwn(body, 'user_id');
          const type = ctx.request?.headers.get('content-type')?.toLowerCase() ?? '';
          if (!named && ctx.request && type.includes('application/x-www-form-urlencoded')) {
            named = new URLSearchParams(await ctx.request.clone().text()).has('user_id');
          }
          if (named) {
            throw new APIError('BAD_REQUEST', { error: 'invalid_request', error_description: 'user_id is not supported' });
          }
          const clientId = body.client_id;
          if (typeof clientId !== 'string' || !clientId) {
            throw new APIError('BAD_REQUEST', { error: 'invalid_request', error_description: 'client_id is required' });
          }
          const client = await db.prepare('SELECT id, disabled, grantTypes FROM oauthClient WHERE clientId = ?')
            .bind(clientId).first<{ id: string; disabled: number | null; grantTypes: string | null }>();
          let grants: unknown = [];
          try { grants = JSON.parse(client?.grantTypes ?? '[]'); } catch { grants = []; }
          if (!client || client.id !== seedClientId(clientId) || client.disabled ||
              !Array.isArray(grants) || !grants.includes(DEVICE_CODE_GRANT)) {
            throw new APIError('BAD_REQUEST', { error: 'invalid_client', error_description: 'Invalid client ID' });
          }
        }),
      }, {
        // Never the provider's read-then-update answers: the service's routes answer a code.
        matcher: ctx => UPSTREAM_DEVICE_ROUTES.has(ctx.path ?? ''),
        handler: createAuthMiddleware(async () => { throw new APIError('NOT_FOUND'); }),
      }],
    },
  };
}
