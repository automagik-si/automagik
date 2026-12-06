// RFC 8628 device authorization on top of the pinned provider's `oauthDeviceAuthorization()`.
//
// The provider owns codes, polling and token issuance. This plugin adds the service's own rules:
// - only a reviewed, enabled client registered for the device grant may ask for a code;
// - only a session made by a passkey ceremony may claim a code for its account, or approve it;
// - the passkey proof is written on the code's row when the code is claimed, strictly before it
//   can be approved, and read back when the code is redeemed, so the issued tokens can say a
//   passkey approved them (`amr: ["webauthn"]`) without a race against the client's polling.
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { seedClientId } from './client-policy';

export const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** The code lifetime and the polling interval the service hands out (RFC 8628 3.2). */
export const DEVICE_CODE_EXPIRES_IN = '10m';
export const DEVICE_CODE_INTERVAL = '5s';

/** What the token request's device code carried, read before the provider consumes it. */
export interface DeviceCodeProof { userId?: string | null; signInMethod?: string | null }

type SessionRow = { session: { id: string; signInMethod?: string | null }; user: { id: string } };

const passkeyRequired = () => new APIError('FORBIDDEN', {
  error: 'access_denied', error_description: 'Sign in with a passkey to approve a device',
});

// The provider looks a user code up as typed, then with its separators removed and in capitals.
function userCodes(value: unknown): [string, string] | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  return [value, value.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()];
}

async function passkeySession(ctx: Parameters<typeof getSessionFromCtx>[0]): Promise<SessionRow | null> {
  const session = await getSessionFromCtx(ctx) as SessionRow | null;
  if (!session) return null;
  if (session.session.signInMethod !== 'passkey') throw passkeyRequired();
  return session;
}

async function recordProof(db: D1Database, codes: [string, string], session: SessionRow) {
  await db.prepare(`UPDATE deviceCode SET signInMethod = 'passkey', approvingSessionId = ?1
    WHERE userCode IN (?2, ?3) AND userId = ?4 AND status = 'pending'`)
    .bind(session.session.id, codes[0], codes[1], session.user.id).run();
}

export function deviceAuthorizationRules(db: D1Database, proof: DeviceCodeProof): BetterAuthPlugin {
  return {
    id: 'automagik-device-authorization',
    hooks: {
      before: [{
        // A code is only for a reviewed client the seed enabled for this grant. The provider
        // checks the grant and the enabled flag again; the seed's own row is checked here.
        matcher: ctx => ctx.path === '/device/code',
        handler: createAuthMiddleware(async ctx => {
          const clientId = (ctx.body as { client_id?: unknown } | undefined)?.client_id;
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
        // Reading a code with a session claims it for that account: a passkey session only.
        matcher: ctx => ctx.path === '/device',
        handler: createAuthMiddleware(async ctx => { await passkeySession(ctx); }),
      }, {
        matcher: ctx => ctx.path === '/device/approve',
        handler: createAuthMiddleware(async ctx => {
          const session = await passkeySession(ctx);
          const codes = userCodes((ctx.body as { userCode?: unknown } | undefined)?.userCode);
          // No session: the provider answers 401. The approving session replaces the claiming one.
          if (session && codes) await recordProof(db, codes, session);
        }),
      }, {
        matcher: ctx => ctx.path === '/oauth2/token' &&
          (ctx.body as { grant_type?: unknown } | undefined)?.grant_type === DEVICE_CODE_GRANT,
        handler: createAuthMiddleware(async ctx => {
          const deviceCode = (ctx.body as { device_code?: unknown }).device_code;
          if (typeof deviceCode !== 'string' || !deviceCode) return;
          const row = await db.prepare('SELECT userId, signInMethod FROM deviceCode WHERE deviceCode = ?')
            .bind(deviceCode).first<{ userId: string | null; signInMethod: string | null }>();
          proof.userId = row?.userId ?? null;
          proof.signInMethod = row?.signInMethod ?? null;
        }),
      }],
      after: [{
        // The claim is the provider's; once it holds, the claiming passkey session is recorded.
        matcher: ctx => ctx.path === '/device',
        handler: createAuthMiddleware(async ctx => {
          const session = await getSessionFromCtx(ctx) as SessionRow | null;
          const codes = userCodes((ctx.query as { user_code?: unknown } | undefined)?.user_code);
          if (session?.session.signInMethod === 'passkey' && codes) await recordProof(db, codes, session);
        }),
      }],
    },
  };
}
