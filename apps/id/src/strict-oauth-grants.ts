import type { BetterAuthPlugin, GenericEndpointContext } from 'better-auth';
import { APIError, createAuthEndpoint, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { decodeBasicCredentials, parseAccessTokenAuthorization, stripAccessTokenAuthorizationScheme } from 'better-auth/oauth2';
import {
  extendOAuthProvider, getOAuthProviderApi,
  type Confirmation, type OAuthOptions, type OAuthTokenResponse, type SchemaClient,
} from '@better-auth/oauth-provider';
import { decodeJwt } from 'jose';
import { refreshRevocationPolicy } from './client-policy';
import { DEVICE_CODE_GRANT } from './device-authorization';
import { epochSeconds, StrictGrantStore, type DraftToken, type Grant, type StoredRefresh } from './strict-grant-store';

export const GRANT_STATUS = '/oauth2/grant-status';
export const GRANT_INVALIDATIONS = '/oauth2/grant-invalidations';
export const GRANT_RATE_LIMIT = { window: 60, max: 30 };
const TOKEN = '/oauth2/token';
const REVOKE = '/oauth2/revoke';
const USERINFO = '/oauth2/userinfo';
const noStore = { noStore: true };
const invalidGrant = () => new APIError('BAD_REQUEST', { error: 'invalid_grant' });
const invalidToken = () => new APIError('UNAUTHORIZED', { error: 'invalid_token' });
const unavailable = () => new APIError('SERVICE_UNAVAILABLE', { error: 'temporarily_unavailable' });

const strict = (client: { id?: string; clientId: string }) =>
  refreshRevocationPolicy(client) === 'strict-per-grant';
const strictRefresh = (row: StoredRefresh) => strict({ id: row.clientRowId, clientId: row.clientId });
const bearerToken = (ctx: GenericEndpointContext) =>
  /^(?:Bearer|DPoP) ([^\s]+)$/i.exec(ctx.headers?.get('authorization') ?? '')?.[1];

// Set by the pinned provider patch only after the device code is consumed.
const deviceGrantKey = Symbol.for('automagik.id.deviceGrant');
type DeviceGrant = { id: string; client: SchemaClient<string[]>; sessionId?: string };
const consumedDeviceGrant = (ctx: GenericEndpointContext) =>
  (ctx.context as typeof ctx.context & { [deviceGrantKey]?: DeviceGrant })[deviceGrantKey];

function options(ctx: GenericEndpointContext) {
  return ctx.context.getPlugin('oauth-provider')?.options as OAuthOptions<string[]>;
}

/** Route revoke by the claimed ID. The provider verifies the credentials on the selected path. */
async function claimedRevokeClient(request: Request) {
  const form = new URLSearchParams(await request.clone().text());
  const assertion = form.getAll('client_assertion').find(Boolean);
  const authorization = request.headers.get('authorization');
  try {
    if (assertion) {
      const { sub, iss } = decodeJwt(assertion);
      const clientId = sub ?? iss;
      return typeof clientId === 'string' ? clientId : undefined;
    }
    if (authorization && /^Basic +/i.test(authorization)) return decodeBasicCredentials(authorization).clientId;
  } catch {
    // The provider reports malformed credentials.
    return;
  }
  return form.getAll('client_id').find(Boolean);
}

/** On refresh, let the pinned provider prepare signed tokens and the matching DB rows.
 * Its public issuance API treats an empty refresh id as a new write. Stage those writes
 * until D1 can commit them together with our compare-and-swap. */
function stageTokenRows(ctx: GenericEndpointContext) {
  const rows = new Map<string, DraftToken>();
  const adapter = ctx.context.adapter;
  const staged: typeof adapter = {
    ...adapter,
    async create<T extends Record<string, unknown>, R = T>(args: Parameters<typeof adapter.create<T, R>>[0]) {
      if (args.model !== 'oauthRefreshToken' && args.model !== 'oauthAccessToken') return adapter.create<T, R>(args);
      if (rows.has(args.model)) throw new Error('Unexpected second token write');
      const row = { ...args.data, id: crypto.randomUUID() };
      rows.set(args.model, row as unknown as DraftToken);
      return row as unknown as R;
    },
    async findOne<T>(args: Parameters<typeof adapter.findOne<T>>[0]) {
      if (args.model === 'oauthRefreshToken' && args.where.length === 1) {
        const row = rows.get(args.model);
        if (row && args.where[0].field === 'id' && args.where[0].value === row.id) return row as unknown as T;
      }
      return adapter.findOne<T>(args);
    },
  };
  return { rows, ctx: {
    ...ctx, context: { ...ctx.context, adapter: staged }, json: (data: unknown) => data,
  } as GenericEndpointContext };
}

function refreshedScopes(row: StoredRefresh, requested: unknown) {
  const scopes = JSON.parse(row.scopes) as string[];
  if (requested === undefined) return scopes;
  if (typeof requested !== 'string' || !requested.trim()) {
    throw new APIError('BAD_REQUEST', { error: 'invalid_scope' });
  }
  const narrower = [...new Set(requested.trim().split(/ +/))];
  if (narrower.some(scope => !scopes.includes(scope))) throw new APIError('BAD_REQUEST', { error: 'invalid_scope' });
  return narrower;
}

async function rotate(ctx: GenericEndpointContext, store: StrictGrantStore, client: SchemaClient<string[]>,
  row: StoredRefresh, grant: Grant, opts: OAuthOptions<string[]>) {
  if (grant.revokedAt !== null || grant.idleExpiresAt <= epochSeconds() ||
      row.userId !== grant.userId || row.clientId !== grant.clientId || !grant.currentRefreshId) throw invalidGrant();
  if (row.id !== grant.currentRefreshId) {
    await store.revoke(grant.id, grant.clientId).catch(() => { throw unavailable(); });
    throw invalidGrant();
  }

  // Read the submitted list, including duplicates that the form parser may collapse.
  const form = new URLSearchParams(await ctx.request!.clone().text());
  const requested = form.getAll('resource');
  if (requested.length && (requested.length !== 1 || requested[0] !== grant.resource)) {
    throw new APIError('BAD_REQUEST', { error: 'invalid_target' });
  }
  const resources = grant.resource ? [grant.resource] : undefined;
  const scopes = refreshedScopes(row, ctx.body.scope);
  if (client.scopes && scopes.some(scope => !client.scopes!.includes(scope))) {
    throw new APIError('BAD_REQUEST', { error: 'invalid_scope' });
  }
  const user = await ctx.context.internalAdapter.findUserById(grant.userId);
  if (!user) throw invalidGrant();
  const drafts = stageTokenRows(ctx);
  const provider = getOAuthProviderApi(drafts.ctx, opts, 'refresh_token');
  const tokens = await provider.issueTokens({
    user, client, scopes, resources, authTime: row.authTime ? new Date(row.authTime) : undefined,
    referenceId: row.referenceId ?? undefined, sessionId: row.sessionId ?? undefined,
    refreshToken: {
      ...row, id: '', authorizationCodeId: grant.id, sessionId: row.sessionId ?? undefined,
      referenceId: row.referenceId ?? undefined, scopes: JSON.parse(row.scopes), resources,
      createdAt: new Date(row.createdAt), expiresAt: new Date(row.expiresAt),
      authTime: row.authTime ? new Date(row.authTime) : undefined,
      confirmation: row.confirmation ? JSON.parse(row.confirmation) as Confirmation : undefined,
      requestedUserInfoClaims: row.requestedUserInfoClaims ? JSON.parse(row.requestedUserInfoClaims) : undefined,
    },
    accessTokenClaims: { grant_id: grant.id },
  });
  const next = drafts.rows.get('oauthRefreshToken');
  if (!next || !tokens.refresh_token) throw unavailable();
  const accessDigest = await provider.hashToken(tokens.access_token, 'access_token');
  const committed = await store.rotate(grant, row, next, drafts.rows.get('oauthAccessToken'),
    accessDigest, tokens.expires_at).catch(() => { throw unavailable(); });
  if (!committed) throw invalidGrant();
  return ctx.json({ ...tokens, grant_id: grant.id });
}

async function openCodeGrant(ctx: GenericEndpointContext, tokens: OAuthTokenResponse, db: D1Database,
  store: StrictGrantStore, provider: ReturnType<typeof getOAuthProviderApi>, grantId: string, device?: DeviceGrant) {
  try {
    const accessDigest = await provider.hashToken(tokens.access_token, 'access_token');
    const refresh = tokens.refresh_token ? await store.refresh(await provider.hashToken(tokens.refresh_token, 'refresh_token')) : null;
    const opaque = !tokens.access_token.includes('.') ? await db.prepare(
      'SELECT clientId, userId FROM oauthAccessToken WHERE token = ? AND authorizationCodeId = ?',
    ).bind(accessDigest, grantId).first<{ clientId: string; userId: string }>() : null;
    // A JWT here is the provider response, still inside the issuer.
    const jwt = tokens.access_token.includes('.') ? decodeJwt(tokens.access_token) : undefined;
    const clientId = refresh?.clientId ?? opaque?.clientId ?? jwt?.client_id;
    if (typeof clientId !== 'string') throw invalidGrant();
    const client = await provider.getClient(clientId);
    if (!client) throw invalidGrant();
    if (!strict(client)) {
      if (device) throw invalidGrant();
      return;
    }
    if (client.disabled || (tokens.refresh_token && !refresh)) throw invalidGrant();
    if (device && (!device.sessionId || clientId !== device.client.clientId || (jwt && jwt.grant_id !== grantId))) {
      throw invalidGrant();
    }
    const userId = refresh?.userId ?? opaque?.userId ?? jwt?.sub;
    if (!userId) throw invalidGrant();
    const audiences = Array.isArray(jwt?.aud) ? jwt.aud : jwt?.aud ? [jwt.aud] : [];
    const resources = audiences.filter(value => value !== ctx.context.baseURL + USERINFO);
    if (resources.length > 1) throw new APIError('BAD_REQUEST', { error: 'invalid_target' });
    const stored = await store.open({
      id: grantId, clientId, userId, resource: resources[0] ?? null, currentRefreshId: refresh?.id ?? null,
      idleExpiresAt: refresh ? Math.floor(new Date(refresh.expiresAt).getTime() / 1000) : tokens.expires_at,
      revokedAt: null,
    }, accessDigest, tokens.expires_at, device?.sessionId);
    if (!stored) throw invalidGrant();
  } catch (error) {
    // The provider spent the code and wrote its token rows before this hook ran.
    await store.discardProviderTokens(grantId).catch(() => { throw unavailable(); });
    throw isAPIError(error) ? error : unavailable();
  }
  return ctx.json({ ...tokens, grant_id: grantId });
}

export function strictOAuthGrants(db: D1Database): BetterAuthPlugin {
  const store = new StrictGrantStore(db);
  async function presentedGrant(ctx: GenericEndpointContext) {
    const token = bearerToken(ctx);
    if (!token) throw invalidToken();
    const provider = getOAuthProviderApi(ctx, options(ctx));
    const grant = await store.access(await provider.hashToken(token, 'access_token'), epochSeconds());
    if (!grant || new URL(ctx.request!.url).searchParams.get('grant_id') !== grant.id) throw invalidToken();
    const client = await provider.getClient(grant.clientId);
    if (!client || !strict(client)) throw invalidToken();
    return grant;
  }

  return {
    id: 'automagik-strict-oauth-grants',
    rateLimit: [{
      pathMatcher: path => path === GRANT_STATUS || path === GRANT_INVALIDATIONS,
      ...GRANT_RATE_LIMIT,
    }],
    init(ctx) {
      extendOAuthProvider(ctx, {
        claims: {
          accessToken: async ({ ctx: endpoint, opts, client, grantType }) => {
            if (!strict(client)) return {};
            if (grantType === DEVICE_CODE_GRANT) {
              const device = consumedDeviceGrant(endpoint);
              if (!device) throw invalidGrant();
              return { grant_id: device.id };
            }
            if (grantType !== 'authorization_code' || typeof endpoint.body?.code !== 'string') return {};
            return { grant_id: await getOAuthProviderApi(endpoint, opts).hashToken(endpoint.body.code, 'authorization_code') };
          },
        },
      });
      return {
        options: {
          databaseHooks: {
            verification: {
              delete: {
                before: async verification => {
                  if (typeof verification.identifier !== 'string' || !verification.identifier) return;
                  const expiresAt = new Date(verification.expiresAt).getTime();
                  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
                  let parsed: unknown;
                  try { parsed = JSON.parse(verification.value); } catch { return; }
                  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
                  const record = parsed as { type?: unknown; query?: { client_id?: unknown } | null };
                  const clientId = record.type === 'authorization_code' && typeof record.query?.client_id === 'string'
                    ? record.query.client_id : undefined;
                  if (!clientId) return;
                  const client = await store.client(clientId);
                  if (!client || !strict(client)) return;
                  await store.recordStrictCode(verification.identifier, client.clientId, client.id)
                    .catch(() => { throw unavailable(); });
                },
              },
            },
          },
        },
      };
    },
    endpoints: {
      strictGrantStatus: createAuthEndpoint(GRANT_STATUS, { method: 'GET', metadata: noStore }, async ctx => {
        const grant = await presentedGrant(ctx);
        return ctx.json({ grant_id: grant.id, active: grant.active === 1, revision: Number(grant.revokedAt !== null) });
      }),
      strictGrantInvalidations: createAuthEndpoint(GRANT_INVALIDATIONS, { method: 'GET', metadata: noStore }, async ctx => {
        const grant = await presentedGrant(ctx);
        const after = new URL(ctx.request!.url).searchParams.get('after') ?? '0';
        if (after !== '0' && after !== '1') throw new APIError('BAD_REQUEST', { error: 'invalid_request' });
        const invalidations = grant.revokedAt !== null && after === '0'
          ? [{ grant_id: grant.id, revision: 1, revoked_at: grant.revokedAt }] : [];
        return ctx.json({ invalidations });
      }),
    },
    hooks: {
      before: [{
        matcher: ctx => (ctx.path === TOKEN && ctx.body?.grant_type?.trim?.() === 'refresh_token') || ctx.path === REVOKE,
        handler: createAuthMiddleware(async ctx => {
          if (ctx.request?.method !== 'POST' ||
              ctx.request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !==
              'application/x-www-form-urlencoded') return;
          const isRefresh = ctx.path === TOKEN;
          const value: unknown = isRefresh ? ctx.body?.refresh_token : ctx.body?.token;
          const token = typeof value !== 'string' ? '' : isRefresh ? value : stripAccessTokenAuthorizationScheme(value);
          const opts = options(ctx);
          const provider = getOAuthProviderApi(ctx, opts, isRefresh ? 'refresh_token' : undefined);
          const row = token ? await store.refresh(await provider.hashToken(token, 'refresh_token')) : null;
          const access = isRefresh || row || !token ? null : await store.access(
            await provider.hashToken(token, 'access_token'), epochSeconds(),
          );
          if (!(row && strictRefresh(row)) && !access) {
            if (isRefresh) return;
            const claimedId = await claimedRevokeClient(ctx.request);
            const claimed = claimedId && await provider.getClient(claimedId);
            if (!claimed || !strict(claimed)) return;
          }
          ctx.setHeader('cache-control', 'no-store');
          const { client } = await provider.authenticateClient({ requireCredentials: false });
          if (isRefresh) {
            if (!row || !row.authorizationCodeId || !strict(client) || row.clientId !== client.clientId) throw invalidGrant();
            const grant = await store.grant(row.authorizationCodeId);
            if (!grant) throw invalidGrant();
            return rotate(ctx, store, client, row, grant, opts);
          }
          // RFC 7009 hides unknown and other-client tokens.
          if (!token) throw new APIError('BAD_REQUEST', { error: 'invalid_request' });
          const grantId = row?.authorizationCodeId ?? access?.id;
          if (strict(client) && grantId && (row ? strictRefresh(row) && row.clientId === client.clientId :
            access?.clientId === client.clientId)) {
            await store.revoke(grantId, client.clientId).catch(() => { throw unavailable(); });
          }
          return ctx.json({});
        }),
      }, {
        matcher: ctx => ctx.path === USERINFO,
        handler: createAuthMiddleware(async ctx => {
          const headerToken = parseAccessTokenAuthorization(ctx.headers?.get('authorization'))?.token;
          const bodyToken = ctx.request?.method === 'POST' && typeof ctx.body?.access_token === 'string' ?
            ctx.body.access_token : undefined;
          // The provider rejects a request that uses both transports.
          if (headerToken && bodyToken) return;
          const token = headerToken ?? bodyToken;
          if (!token) return;
          const provider = getOAuthProviderApi(ctx, options(ctx));
          const digest = await provider.hashToken(token, 'access_token');
          const grant = await store.access(digest, epochSeconds());
          if (grant) {
            if (grant.active !== 1) throw invalidToken();
            return;
          }
          if (token.includes('.')) {
            let claims: { grant_id?: unknown; azp?: unknown };
            try { claims = decodeJwt(token); } catch { return; }
            if (typeof claims.grant_id === 'string' && claims.grant_id) throw invalidToken();
            if (typeof claims.azp === 'string' && claims.azp) {
              const client = await provider.getClient(claims.azp);
              if (client && strict(client)) throw invalidToken();
            }
            return;
          }
          const owner = await store.opaqueAccessOwner(digest);
          if (owner && (owner.strictGrant === 1 ||
              (owner.clientRowId !== null && strict({ id: owner.clientRowId, clientId: owner.clientId })))) {
            throw invalidToken();
          }
        }),
      }],
      after: [{
        matcher: ctx => ctx.path === TOKEN &&
          ['authorization_code', DEVICE_CODE_GRANT].includes(ctx.body?.grant_type?.trim?.()),
        handler: createAuthMiddleware(async ctx => {
          const returned: unknown = ctx.context.returned;
          const provider = getOAuthProviderApi(ctx, options(ctx));
          if (ctx.body.grant_type.trim() === DEVICE_CODE_GRANT) {
            if (isAPIError(returned)) return;
            const tokens = returned as OAuthTokenResponse | undefined;
            if (!tokens?.access_token || typeof tokens.expires_at !== 'number') return;
            const device = consumedDeviceGrant(ctx);
            if (!device) throw invalidGrant();
            if (!strict(device.client)) return;
            return openCodeGrant(ctx, tokens, db, store, provider, device.id, device);
          }
          if (typeof ctx.body?.code !== 'string') return;
          if (isAPIError(returned)) {
            // In 1.7.21 only a missing/spent code reaches this error after client authentication.
            if (returned.statusCode !== 400 || returned.body?.error !== 'invalid_grant' ||
                returned.body.error_description !== 'invalid code') return;
            const grantId = await provider.hashToken(ctx.body.code, 'authorization_code');
            if (!await store.isStrictCode(grantId)) return;
            await store.recordCodeReplay(grantId).catch(() => { throw unavailable(); });
            return;
          }
          const tokens = returned as OAuthTokenResponse | undefined;
          if (!tokens?.access_token || typeof tokens.expires_at !== 'number') return;
          const grantId = await provider.hashToken(ctx.body.code, 'authorization_code');
          return openCodeGrant(ctx, tokens, db, store, provider, grantId);
        }),
      }],
    },
  };
}
