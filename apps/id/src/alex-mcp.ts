// Fail-closed per-instance scope, target-resource, owner, and CIMD binding for `alex:*` scopes.
//
// `@better-auth/oauth-provider` allows resourceless opaque tokens, intersects scopes rather than
// rejecting ungranted scopes, and has no notion of per-instance owner binding or CIMD opt-in.
// This plugin enforces all RFC 0008 Alex MCP invariants fail-closed across `/oauth2/authorize`,
// `/oauth2/consent`, `/oauth2/continue`, `/device/code`, `/api/id/device/*`, and `/oauth2/token`:
// - every `alex:*` request targets exactly one enabled `op:alex:*` resource (`aud` stays scalar);
// - `alex:*` scopes cannot be mixed with `openid`, `offline_access`, `profile`, `omni:*`, etc.;
// - every requested scope must be allowed by both the client and `oauthResource.allowedScopes`;
// - `oauthResource.metadata` must carry `kind: 'alex-mcp'`, a valid `ownerUserId`, and boolean
//   `allowCimd`, and only `ownerUserId` may authorize, consent, approve, or redeem tokens;
// - public CIMD clients may never request privileged `alex:*` scopes and may only link to
//   opted-in (`allowCimd: true`) instances after redirect URI and scope checks pass.
import type { BetterAuthPlugin, GenericEndpointContext } from 'better-auth';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import {
  getOAuthProviderApi, getOAuthProviderState, type OAuthOptions, type SchemaClient, type Scope,
} from '@better-auth/oauth-provider';
import { CIMD_DISCOVERY_ID, cimdExpiresAt, type CimdDiscovery } from './cimd';
import { DEVICE_CODE_GRANT } from './device-authorization';
import { alexMcpCimdScopes, alexMcpScopes, validateAlexMcpOwner } from './oauth-resources';

type ClientRow = {
  clientId: string;
  clientDiscoveryId: string | null;
  disabled: number | null;
  applicationType: string | null;
  redirectUris: string | null;
  scopes: string | null;
  grantTypes: string | null;
};

type ResourceRow = {
  id: string;
  identifier: string;
  disabled: number | null;
  allowedScopes: string | null;
  metadata: string | null;
};

export type AlexMcpMetadata = {
  kind: 'alex-mcp';
  ownerUserId: string;
  allowCimd: boolean;
};

type BindingError = {
  error: 'invalid_scope' | 'invalid_target' | 'access_denied';
  description: string;
};

type BindingResult =
  | { applies: false }
  | { applies: true; failure: BindingError }
  | { applies: true; failure: null; target: string; metadata: AlexMcpMetadata };

const ALEX_SCOPE_SET: ReadonlySet<string> = new Set(alexMcpScopes);
const ALEX_CIMD_SCOPE_SET: ReadonlySet<string> = new Set(alexMcpCimdScopes);
const isAlexScope = (scope: string) => scope.startsWith('alex:') || ALEX_SCOPE_SET.has(scope);
const capturedFormResources = new WeakMap<Request, string[]>();

function parseJsonStringArray(value: string | null): string[] | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((entry): entry is string => typeof entry === 'string')
      ? parsed : null;
  } catch {
    return null;
  }
}

function parseScopes(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const trimmed = value.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}

function toStringList(value: unknown): string[] {
  if (typeof value === 'string') return value ? [value] : [];
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string' && !!entry);
  return [];
}

export function parseAlexResourceMetadata(value: string | null): AlexMcpMetadata | null {
  if (!value) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.kind !== 'alex-mcp' || typeof record.allowCimd !== 'boolean') return null;
  const ownerUserId = validateAlexMcpOwner(record.ownerUserId);
  if (!ownerUserId) return null;
  return { kind: 'alex-mcp', ownerUserId, allowCimd: record.allowCimd };
}

async function extractFormOrBodyResources(ctx: GenericEndpointContext): Promise<string[]> {
  if (ctx.request) {
    const captured = capturedFormResources.get(ctx.request);
    if (captured) return captured;
    const type = ctx.request.headers.get('content-type')?.toLowerCase() ?? '';
    if (type.includes('application/x-www-form-urlencoded') && !ctx.request.bodyUsed) {
      try {
        return new URLSearchParams(await ctx.request.clone().text()).getAll('resource');
      } catch {
        // Fall through to parsed body if the stream cannot be cloned or read.
      }
    }
  }
  return toStringList((ctx.body as Record<string, unknown> | undefined)?.resource);
}

function isValidRedirectUri(client: ClientRow, redirectUri: string): boolean {
  if (!redirectUri || /[\s\\\x00-\x1f\x7f#]/.test(redirectUri) || !URL.canParse(redirectUri)) return false;
  const registered = parseJsonStringArray(client.redirectUris);
  if (!registered?.length) return false;
  const url = new URL(redirectUri);
  if (url.username || url.password) return false;
  if (client.applicationType === 'web') {
    return url.protocol === 'https:' && registered.includes(redirectUri);
  }
  if (registered.includes(redirectUri)) {
    return url.protocol === 'https:' ||
      (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === '[::1]'));
  }
  if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === '[::1]')) {
    return registered.some(entry => {
      if (!URL.canParse(entry)) return false;
      const candidate = new URL(entry);
      return candidate.protocol === url.protocol && candidate.hostname === url.hostname &&
        candidate.pathname === url.pathname && candidate.search === url.search &&
        candidate.hash === url.hash && !candidate.username && !candidate.password;
    });
  }
  return false;
}

async function hasAlexResourceTarget(db: D1Database, rawResources: readonly string[]): Promise<boolean> {
  const unique = [...new Set(rawResources.filter(Boolean))];
  for (const identifier of unique) {
    const row = await db.prepare('SELECT id FROM oauthResource WHERE identifier = ? LIMIT 1')
      .bind(identifier).first<{ id: string }>();
    if (row?.id.startsWith('op:alex:')) return true;
  }
  return false;
}

async function checkAlexMcpBinding(
  db: D1Database,
  client: Pick<ClientRow, 'clientId' | 'clientDiscoveryId' | 'disabled' | 'scopes'>,
  requestedScopes: readonly string[],
  rawResources: readonly string[],
  baseURL: string,
  options: {
    userId?: string | null;
    requireOwnerMatch: boolean;
    linkCimd: boolean;
  },
): Promise<BindingResult> {
  const alexRequested = requestedScopes.filter(isAlexScope);
  const alexTargeted = alexRequested.length > 0 || await hasAlexResourceTarget(db, rawResources);
  if (!alexTargeted) return { applies: false };

  if (client.disabled) {
    return { applies: true, failure: { error: 'invalid_target', description: 'Client is disabled' } };
  }
  if (requestedScopes.length === 0) {
    return { applies: true, failure: { error: 'invalid_scope', description: 'Alex MCP requests require alex:* scopes' } };
  }
  if (requestedScopes.some(scope => !ALEX_SCOPE_SET.has(scope))) {
    return {
      applies: true,
      failure: { error: 'invalid_scope', description: 'Alex MCP scopes cannot be mixed with non-Alex scopes' },
    };
  }
  const clientScopes = parseJsonStringArray(client.scopes);
  if (clientScopes && requestedScopes.some(scope => !clientScopes.includes(scope))) {
    return {
      applies: true,
      failure: { error: 'invalid_scope', description: 'Client is not authorized for requested Alex MCP scopes' },
    };
  }
  const isCimd = client.clientDiscoveryId === CIMD_DISCOVERY_ID;
  if (isCimd && requestedScopes.some(scope => !ALEX_CIMD_SCOPE_SET.has(scope))) {
    return {
      applies: true,
      failure: { error: 'invalid_scope', description: 'CIMD clients cannot request privileged Alex MCP scopes' },
    };
  }

  const userInfo = `${baseURL}/oauth2/userinfo`;
  const unique = [...new Set(rawResources.filter(Boolean))];
  if (unique.length === 0) {
    return {
      applies: true,
      failure: { error: 'invalid_target', description: 'Alex MCP scopes require a registered Alex MCP resource' },
    };
  }
  if (unique.includes(userInfo) || unique.length !== 1) {
    return {
      applies: true,
      failure: { error: 'invalid_target', description: 'Alex MCP scopes require exactly one target resource' },
    };
  }

  const target = unique[0];
  const row = await db.prepare(
    'SELECT id, identifier, disabled, allowedScopes, metadata FROM oauthResource WHERE identifier = ? LIMIT 1',
  ).bind(target).first<ResourceRow>();
  if (!row) {
    return {
      applies: true,
      failure: { error: 'invalid_target', description: 'Requested Alex MCP resource is not available' },
    };
  }
  if (!row.id.startsWith('op:alex:')) {
    return {
      applies: true,
      failure: { error: 'invalid_scope', description: 'Requested Alex MCP scopes are not allowed for resource' },
    };
  }
  if (row.disabled) {
    return {
      applies: true,
      failure: { error: 'invalid_target', description: 'Requested Alex MCP resource is disabled' },
    };
  }
  const metadata = parseAlexResourceMetadata(row.metadata);
  if (!metadata) {
    return {
      applies: true,
      failure: { error: 'invalid_target', description: 'Requested Alex MCP resource has invalid metadata' },
    };
  }
  const allowed = parseJsonStringArray(row.allowedScopes);
  if (!allowed || requestedScopes.some(scope => !allowed.includes(scope))) {
    return {
      applies: true,
      failure: { error: 'invalid_scope', description: 'Requested Alex MCP scopes are not allowed for resource' },
    };
  }

  if (isCimd) {
    if (!metadata.allowCimd) {
      return {
        applies: true,
        failure: { error: 'invalid_target', description: 'CIMD clients are not enabled for this Alex MCP resource' },
      };
    }
    if (options.linkCimd) {
      await db.prepare(
        `INSERT INTO "oauthClientResource" (id, clientId, resourceId, createdAt)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(clientId, resourceId) DO NOTHING`,
      ).bind(`cimd:alex:${client.clientId}:${target}`, client.clientId, target, new Date().toISOString()).run();
    } else {
      const linked = await db.prepare(
        'SELECT 1 AS ok FROM oauthClientResource WHERE clientId = ? AND resourceId = ? LIMIT 1',
      ).bind(client.clientId, target).first<{ ok: number }>();
      if (!linked) {
        return {
          applies: true,
          failure: { error: 'invalid_target', description: 'Client is not authorized for requested Alex MCP resource' },
        };
      }
    }
  } else {
    const linked = await db.prepare(
      'SELECT 1 AS ok FROM oauthClientResource WHERE clientId = ? AND resourceId = ? LIMIT 1',
    ).bind(client.clientId, target).first<{ ok: number }>();
    if (!linked) {
      return {
        applies: true,
        failure: { error: 'invalid_target', description: 'Client is not authorized for requested Alex MCP resource' },
      };
    }
  }

  if (options.requireOwnerMatch && (!options.userId || options.userId !== metadata.ownerUserId)) {
    return {
      applies: true,
      failure: { error: 'access_denied', description: 'Requested Alex MCP resource belongs to another account' },
    };
  }

  return { applies: true, failure: null, target, metadata };
}

export async function checkAlexMcpDeviceDecision(
  db: D1Database,
  clientId: string | null,
  scope: string | null,
  resources: readonly string[],
  userId: string,
): Promise<BindingError | null> {
  const scopes = parseScopes(scope);
  const alexTargeted = scopes.some(isAlexScope) || await hasAlexResourceTarget(db, resources);
  if (!alexTargeted) return null;
  if (!clientId) {
    return { error: 'invalid_target', description: 'Client is required for Alex MCP device authorization' };
  }
  const client = await db.prepare(
    'SELECT clientId, clientDiscoveryId, disabled, scopes FROM oauthClient WHERE clientId = ? LIMIT 1',
  ).bind(clientId).first<Pick<ClientRow, 'clientId' | 'clientDiscoveryId' | 'disabled' | 'scopes'>>();
  if (!client) {
    return { error: 'invalid_target', description: 'Client is not available for Alex MCP device authorization' };
  }
  const result = await checkAlexMcpBinding(db, client, scopes, resources, '', {
    userId,
    requireOwnerMatch: true,
    linkCimd: false,
  });
  return result.applies ? result.failure : null;
}

function redirectError(
  ctx: GenericEndpointContext,
  redirectUri: string,
  failure: BindingError,
  state: string | undefined,
) {
  const target = new URL(redirectUri);
  target.searchParams.append('error', failure.error);
  target.searchParams.append('error_description', failure.description);
  if (state) target.searchParams.append('state', state);
  target.searchParams.append('iss', ctx.context.baseURL);
  const fromFetch = ctx.headers?.get('sec-fetch-mode') === 'cors';
  const acceptJson = ctx.headers?.get('accept')?.includes('application/json');
  if (fromFetch || acceptJson) return ctx.json({ redirect: true, url: target.toString() });
  throw ctx.redirect(target.toString());
}

async function resolveCimdIfNeeded(ctx: GenericEndpointContext, cimd: CimdDiscovery | undefined, clientId: string) {
  if (!cimd?.matches(clientId)) return;
  const existing = await ctx.context.adapter.findOne<SchemaClient<Scope[]>>({
    model: 'oauthClient', where: [{ field: 'clientId', value: clientId }],
  });
  const owned = !existing || existing.clientDiscoveryId === cimd.id;
  if (!owned) return;
  if (existing && Date.now() < cimdExpiresAt(existing as SchemaClient<Scope[]> & { metadata?: unknown })) return;
  if (!await cimd.resolve(ctx, clientId, existing)) {
    throw new APIError('BAD_REQUEST', {
      error: 'invalid_client', error_description: 'Client metadata document could not be used',
    });
  }
}

async function loadClient(db: D1Database, clientId: string): Promise<ClientRow | null> {
  return await db.prepare(
    `SELECT clientId, clientDiscoveryId, disabled, applicationType, redirectUris, scopes, grantTypes
      FROM oauthClient WHERE clientId = ? LIMIT 1`,
  ).bind(clientId).first<ClientRow>();
}

function parsePromptSet(value: unknown): Set<string> {
  return new Set(typeof value === 'string' ? value.trim().split(/\s+/).filter(Boolean) : []);
}

export function alexMcpScopeRules(db: D1Database, cimd?: CimdDiscovery): BetterAuthPlugin {
  return {
    id: 'automagik-alex-mcp-scopes',
    async onRequest(request, ctx) {
      if (request.method !== 'POST' || request.bodyUsed) return;
      const type = request.headers.get('content-type')?.toLowerCase() ?? '';
      if (!type.includes('application/x-www-form-urlencoded')) return;
      const pathname = new URL(request.url).pathname;
      const basePath = new URL(ctx.baseURL).pathname.replace(/\/+$/, '');
      const path = (basePath && pathname.startsWith(basePath) ? pathname.slice(basePath.length) : pathname)
        .replace(/\/+$/, '');
      if (path !== '/oauth2/authorize' && path !== '/device/code' && path !== '/oauth2/token') return;
      try {
        const text = await request.clone().text();
        capturedFormResources.set(request, new URLSearchParams(text).getAll('resource'));
      } catch {
        // Leave uncaptured; extractFormOrBodyResources falls back to ctx.body.resource.
      }
    },
    hooks: {
      before: [{
        matcher: ctx => ctx.path === '/device/code',
        handler: createAuthMiddleware(async ctx => {
          const body = ctx.body && typeof ctx.body === 'object' ? ctx.body as Record<string, unknown> : {};
          const clientId = body.client_id;
          if (typeof clientId !== 'string' || !clientId) return;
          if (cimd?.matches(clientId)) {
            throw new APIError('BAD_REQUEST', {
              error: 'invalid_client', error_description: 'CIMD clients cannot use device authorization',
            });
          }
          const client = await loadClient(db, clientId);
          if (!client) return;
          const requestedScopes = parseScopes(body.scope);
          const rawResources = await extractFormOrBodyResources(ctx);
          const result = await checkAlexMcpBinding(db, client, requestedScopes, rawResources, ctx.context.baseURL, {
            requireOwnerMatch: false,
            linkCimd: false,
          });
          if (result.applies && result.failure) {
            throw new APIError('BAD_REQUEST', {
              error: result.failure.error, error_description: result.failure.description,
            });
          }
        }),
      }, {
        matcher: ctx => ctx.path === '/oauth2/authorize',
        handler: createAuthMiddleware(async ctx => {
          if (!ctx.request) return;
          const isPost = ctx.request.method === 'POST';
          const searchParams = !isPost ? new URL(ctx.request.url).searchParams : null;
          const body = isPost && ctx.body && typeof ctx.body === 'object' ? ctx.body as Record<string, unknown> : {};
          const param = (name: string) => isPost ? body[name] : searchParams!.get(name) ?? undefined;

          const clientId = param('client_id');
          const responseType = param('response_type');
          if (typeof clientId !== 'string' || !clientId || responseType !== 'code') return;

          await resolveCimdIfNeeded(ctx, cimd, clientId);
          const client = await loadClient(db, clientId);
          if (!client || client.disabled) return;
          const grants = parseJsonStringArray(client.grantTypes);
          if (grants?.length && !grants.includes('authorization_code')) return;

          const clientScopes = parseJsonStringArray(client.scopes);
          const hasExplicitScope = isPost ? Object.hasOwn(body, 'scope') && body.scope !== undefined :
            searchParams!.has('scope');
          const requestedScopes = hasExplicitScope ? parseScopes(param('scope')) : (clientScopes ?? []);
          const rawResources = isPost ? await extractFormOrBodyResources(ctx) : searchParams!.getAll('resource');

          const redirectUri = param('redirect_uri');
          if (typeof redirectUri !== 'string' || !isValidRedirectUri(client, redirectUri)) return;

          const prompts = parsePromptSet(param('prompt'));
          const session = await getSessionFromCtx(ctx);
          const maxAgeRaw = param('max_age');
          const maxAge = typeof maxAgeRaw === 'string' && /^\d+$/.test(maxAgeRaw) ? Number(maxAgeRaw) : undefined;
          const staleForMaxAge = session && maxAge !== undefined &&
            Date.now() - new Date(session.session.createdAt).getTime() > maxAge * 1000;
          const activeUserId = session && !prompts.has('login') && !prompts.has('create') && !staleForMaxAge
            ? session.user.id : null;

          const result = await checkAlexMcpBinding(db, client, requestedScopes, rawResources, ctx.context.baseURL, {
            userId: activeUserId,
            requireOwnerMatch: activeUserId !== null,
            linkCimd: true,
          });
          if (result.applies && result.failure) {
            const state = param('state');
            return redirectError(ctx, redirectUri, result.failure, typeof state === 'string' && state ? state : undefined);
          }
        }),
      }, {
        matcher: ctx => ctx.path === '/oauth2/consent' || ctx.path === '/oauth2/continue',
        handler: createAuthMiddleware(async ctx => {
          const oauthState = await getOAuthProviderState();
          if (!oauthState?.query) return;
          const query = new URLSearchParams(oauthState.query);
          const clientId = query.get('client_id');
          if (!clientId) return;
          const client = await loadClient(db, clientId);
          if (!client) return;

          const rawResources = query.getAll('resource');
          const originalScopes = parseScopes(query.get('scope') ?? '');
          const acceptedScopes = ctx.path === '/oauth2/consent' && typeof ctx.body?.scope === 'string'
            ? parseScopes(ctx.body.scope) : originalScopes;
          const alexTargeted = originalScopes.some(isAlexScope) || acceptedScopes.some(isAlexScope) ||
            await hasAlexResourceTarget(db, rawResources);
          if (!alexTargeted) return;
          if (ctx.path === '/oauth2/consent' && ctx.body?.accept !== true) return;

          const session = await getSessionFromCtx(ctx);
          if (!session?.user?.id) return;
          const result = await checkAlexMcpBinding(db, client, acceptedScopes, rawResources, ctx.context.baseURL, {
            userId: session.user.id,
            requireOwnerMatch: true,
            linkCimd: false,
          });
          if (result.applies && result.failure) {
            throw new APIError(result.failure.error === 'access_denied' ? 'FORBIDDEN' : 'BAD_REQUEST', {
              error: result.failure.error, error_description: result.failure.description,
            });
          }
        }),
      }, {
        matcher: ctx => ctx.path === '/oauth2/token',
        handler: createAuthMiddleware(async ctx => {
          const body = ctx.body && typeof ctx.body === 'object' ? ctx.body as Record<string, unknown> : {};
          const grantType = typeof body.grant_type === 'string' ? body.grant_type.trim() : '';
          const opts = ctx.context.getPlugin('oauth-provider')?.options as OAuthOptions<Scope[]> | undefined;
          if (!opts) return;
          const provider = getOAuthProviderApi(ctx, opts);

          if (grantType === 'authorization_code') {
            const code = typeof body.code === 'string' ? body.code : '';
            if (!code) return;
            const identifier = await provider.hashToken(code, 'authorization_code');
            const verification = await db.prepare('SELECT value FROM verification WHERE identifier = ? LIMIT 1')
              .bind(identifier).first<{ value: string }>();
            if (!verification) return;
            let parsed: {
              type?: unknown;
              userId?: unknown;
              resource?: unknown;
              query?: { client_id?: unknown; scope?: unknown; resource?: unknown } | null;
            };
            try {
              parsed = JSON.parse(verification.value);
            } catch {
              return;
            }
            if (!parsed || parsed.type !== 'authorization_code' || typeof parsed.query?.client_id !== 'string') return;
            const clientId = parsed.query.client_id;
            const storedScopes = parseScopes(parsed.query.scope);
            const storedResources = toStringList(parsed.resource ?? parsed.query.resource);
            const rawTokenResources = await extractFormOrBodyResources(ctx);
            const alexTargeted = storedScopes.some(isAlexScope) ||
              await hasAlexResourceTarget(db, [...storedResources, ...rawTokenResources]);
            if (!alexTargeted) return;

            if (rawTokenResources.length) {
              const storedSet = new Set(storedResources);
              if (rawTokenResources.some(resource => !storedSet.has(resource))) {
                throw new APIError('BAD_REQUEST', {
                  error: 'invalid_target', error_description: 'Requested resource was not authorized',
                });
              }
            }
            await resolveCimdIfNeeded(ctx, cimd, clientId);
            const client = await loadClient(db, clientId);
            if (!client) {
              throw new APIError('BAD_REQUEST', { error: 'invalid_client', error_description: 'Client not found' });
            }
            const effectiveResources = rawTokenResources.length ? rawTokenResources : storedResources;
            const userId = typeof parsed.userId === 'string' ? parsed.userId : null;
            const result = await checkAlexMcpBinding(
              db, client, storedScopes, effectiveResources, ctx.context.baseURL, {
                userId,
                requireOwnerMatch: true,
                linkCimd: false,
              },
            );
            if (result.applies && result.failure) {
              throw new APIError('BAD_REQUEST', {
                error: result.failure.error === 'access_denied' ? 'invalid_grant' : result.failure.error,
                error_description: result.failure.description,
              });
            }
            return;
          }

          if (grantType === DEVICE_CODE_GRANT) {
            const deviceCode = typeof body.device_code === 'string' ? body.device_code : '';
            if (!deviceCode) return;
            const row = await db.prepare(
              'SELECT clientId, oauthClientId, userId, scope, resources, status FROM deviceCode WHERE deviceCode = ? LIMIT 1',
            ).bind(deviceCode).first<{
              clientId: string | null; oauthClientId: string | null; userId: string | null;
              scope: string | null; resources: string | null; status: string;
            }>();
            if (!row) return;
            const clientId = row.oauthClientId ?? row.clientId;
            if (!clientId) return;
            const storedScopes = parseScopes(row.scope);
            const storedResources = parseJsonStringArray(row.resources) ?? [];
            const rawTokenResources = await extractFormOrBodyResources(ctx);
            const alexTargeted = storedScopes.some(isAlexScope) ||
              await hasAlexResourceTarget(db, [...storedResources, ...rawTokenResources]);
            if (!alexTargeted) return;

            if (rawTokenResources.length) {
              const storedSet = new Set(storedResources);
              if (rawTokenResources.some(resource => !storedSet.has(resource))) {
                throw new APIError('BAD_REQUEST', {
                  error: 'invalid_target', error_description: 'Requested resource was not authorized',
                });
              }
            }
            const client = await loadClient(db, clientId);
            if (!client) {
              throw new APIError('BAD_REQUEST', { error: 'invalid_client', error_description: 'Client not found' });
            }
            const effectiveResources = rawTokenResources.length ? rawTokenResources : storedResources;
            const result = await checkAlexMcpBinding(
              db, client, storedScopes, effectiveResources, ctx.context.baseURL, {
                userId: row.userId,
                requireOwnerMatch: row.status === 'approved',
                linkCimd: false,
              },
            );
            if (result.applies && result.failure) {
              throw new APIError('BAD_REQUEST', {
                error: result.failure.error === 'access_denied' ? 'invalid_grant' : result.failure.error,
                error_description: result.failure.description,
              });
            }
            return;
          }

          if (grantType === 'refresh_token') {
            const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : '';
            if (!refreshToken) return;
            const tokenDigest = await provider.hashToken(refreshToken, 'refresh_token');
            const row = await db.prepare('SELECT scopes, resources FROM oauthRefreshToken WHERE token = ? LIMIT 1')
              .bind(tokenDigest).first<{ scopes: string | null; resources: string | null }>();
            if (!row) return;
            const scopes = parseJsonStringArray(row.scopes) ?? [];
            const resources = parseJsonStringArray(row.resources) ?? [];
            if (scopes.some(isAlexScope) || await hasAlexResourceTarget(db, resources)) {
              throw new APIError('BAD_REQUEST', {
                error: 'invalid_grant', error_description: 'Refresh tokens are not supported for Alex MCP resources',
              });
            }
          }
        }),
      }],
    },
  };
}
