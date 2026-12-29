// Fail-closed scope-to-resource binding for `omni:*` scopes.
//
// `@better-auth/oauth-provider` permits resourceless authorization requests (minting an opaque
// token) and intersects `requestedScopes` with `oauthResource.allowedScopes` (only throwing
// `invalid_scope` when the intersection is empty). For `omni:*` scopes, neither is acceptable:
// - an `omni:*` scope must never be granted without an explicit, enabled, client-linked target
//   resource that explicitly allows every requested `omni:*` scope;
// - requesting `omni:*` alongside `openid` on an identity-only resource such as
//   `https://llm.automagik.si` must be rejected with `invalid_scope` rather than silently
//   narrowed or stored on a device code.
import type { BetterAuthPlugin, GenericEndpointContext } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { omniConnectScopes } from './oauth-resources';
import type { SchemaClient, Scope } from '@better-auth/oauth-provider';
import type { CimdDiscovery } from './cimd';

type ClientRow = {
  clientId: string;
  disabled: number | null;
  applicationType: string | null;
  redirectUris: string | null;
  scopes: string | null;
  grantTypes: string | null;
};

type OAuthBindingFailure = {
  error: 'invalid_scope' | 'invalid_target';
  description: string;
};

const isOmniScope = (scope: string) => scope.startsWith('omni:') || omniConnectScopes.includes(scope);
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
  const raw = (ctx.body as Record<string, unknown> | undefined)?.resource;
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw)) return raw.filter((entry): entry is string => typeof entry === 'string');
  return [];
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

async function checkOmniScopeBinding(
  db: D1Database,
  clientId: string,
  clientScopes: string[] | null,
  omniRequested: readonly string[],
  rawResources: readonly string[],
  baseURL: string,
): Promise<OAuthBindingFailure | null> {
  if (clientScopes && omniRequested.some(scope => !clientScopes.includes(scope))) {
    return { error: 'invalid_scope', description: 'Client is not authorized for requested Omni scopes' };
  }
  const userInfo = `${baseURL}/oauth2/userinfo`;
  const unique = [...new Set(rawResources.filter(Boolean))];
  if (unique.length === 0) {
    return { error: 'invalid_target', description: 'Omni scopes require a registered Omni resource' };
  }
  for (const target of unique) {
    if (target === userInfo) continue;
    const row = await db.prepare('SELECT id, disabled, allowedScopes FROM oauthResource WHERE identifier = ?')
      .bind(target).first<{ id: string; disabled: number | null; allowedScopes: string | null }>();
    if (!row || row.disabled) {
      return { error: 'invalid_target', description: 'Requested resource is not available' };
    }
    const linked = await db.prepare('SELECT 1 AS ok FROM oauthClientResource WHERE clientId = ? AND resourceId = ?')
      .bind(clientId, target).first<{ ok: number }>();
    if (!linked) {
      return { error: 'invalid_target', description: 'Client is not authorized for requested resource' };
    }
    const allowed = parseJsonStringArray(row.allowedScopes);
    if (!allowed || omniRequested.some(scope => !allowed.includes(scope))) {
      return { error: 'invalid_scope', description: 'Requested Omni scopes are not allowed for resource' };
    }
  }
  if (unique.includes(userInfo) || unique.length !== 1) {
    return { error: 'invalid_target', description: 'Omni scopes require exactly one target resource' };
  }
  return null;
}

function redirectError(
  ctx: GenericEndpointContext,
  redirectUri: string,
  failure: OAuthBindingFailure,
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

export function omniConnectScopeRules(db: D1Database, cimd?: CimdDiscovery): BetterAuthPlugin {
  return {
    id: 'automagik-omni-connect-scopes',
    async onRequest(request, ctx) {
      if (request.method !== 'POST' || request.bodyUsed) return;
      const type = request.headers.get('content-type')?.toLowerCase() ?? '';
      if (!type.includes('application/x-www-form-urlencoded')) return;
      const pathname = new URL(request.url).pathname;
      const basePath = new URL(ctx.baseURL).pathname.replace(/\/+$/, '');
      const path = (basePath && pathname.startsWith(basePath) ? pathname.slice(basePath.length) : pathname)
        .replace(/\/+$/, '');
      if (path !== '/oauth2/authorize' && path !== '/device/code') return;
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
          const omniRequested = parseScopes(body.scope).filter(isOmniScope);
          if (!omniRequested.length) return;
          const client = await db.prepare('SELECT scopes FROM oauthClient WHERE clientId = ?')
            .bind(clientId).first<{ scopes: string | null }>();
          if (!client) return;
          const rawResources = await extractFormOrBodyResources(ctx);
          const failure = await checkOmniScopeBinding(
            db, clientId, parseJsonStringArray(client.scopes), omniRequested, rawResources, ctx.context.baseURL,
          );
          if (failure) {
            throw new APIError('BAD_REQUEST', { error: failure.error, error_description: failure.description });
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

          if (cimd?.matches(clientId)) {
            // A CIMD client is resolved here, as the provider will resolve it: a new one is fetched
            // and stored, an expired one refreshed, a fresh one has any missing resource link
            // added. Its redirect URIs, scopes and resource are then checked against the row the
            // provider will read, on this very request, and the provider never fetches again. A
            // row another source owns is left to the provider, untouched.
            const existing = await ctx.context.adapter.findOne<SchemaClient<Scope[]>>({
              model: 'oauthClient', where: [{ field: 'clientId', value: clientId }],
            });
            const owned = !existing || existing.clientDiscoveryId === cimd.id;
            if (owned && !await cimd.resolve(ctx, clientId, existing)) {
              throw new APIError('BAD_REQUEST', {
                error: 'invalid_client', error_description: 'Client metadata document could not be used',
              });
            }
          }
          const client = await db.prepare(`SELECT clientId, disabled, applicationType, redirectUris, scopes,
            grantTypes FROM oauthClient WHERE clientId = ?`).bind(clientId).first<ClientRow>();
          if (!client || client.disabled) return;
          const grants = parseJsonStringArray(client.grantTypes);
          if (grants?.length && !grants.includes('authorization_code')) return;

          const clientScopes = parseJsonStringArray(client.scopes);
          const hasExplicitScope = isPost ? Object.hasOwn(body, 'scope') && body.scope !== undefined :
            searchParams!.has('scope');
          const requestedScopes = hasExplicitScope ? parseScopes(param('scope')) : (clientScopes ?? []);
          const omniRequested = requestedScopes.filter(isOmniScope);
          if (!omniRequested.length) return;

          const redirectUri = param('redirect_uri');
          if (typeof redirectUri !== 'string' || !isValidRedirectUri(client, redirectUri)) return;

          const rawResources = isPost ? await extractFormOrBodyResources(ctx) : searchParams!.getAll('resource');
          const failure = await checkOmniScopeBinding(
            db, clientId, clientScopes, omniRequested, rawResources, ctx.context.baseURL,
          );
          if (failure) {
            const state = param('state');
            return redirectError(ctx, redirectUri, failure, typeof state === 'string' && state ? state : undefined);
          }
        }),
      }],
    },
  };
}
