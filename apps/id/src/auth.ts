import { betterAuth, type GenericEndpointContext } from 'better-auth';
import { APIError } from 'better-auth/api';
import { jwt } from 'better-auth/plugins';
import { passkey } from '@better-auth/passkey';
import { oauthDeviceAuthorization, oauthProvider } from '@better-auth/oauth-provider';
import { whatsappEnabled, whatsappPlugin } from './whatsapp';
import { passkeySiteName } from './site';
import { passkeyAccountPlugin } from './passkeys';
import { admitSignup, setPendingSignupName } from './gate';
import { ADMISSION_HEADER, DEFAULT_USER_NAME } from './admission';
import type { checkRecovery } from './gate';
import { cimdAllowedScopes, oauthResourceOptions } from './oauth-resources';
import { cimdDiscovery, type CimdFetch } from './cimd';
import { strictOAuthGrants } from './strict-oauth-grants';
import { sessionSignInMethod } from './sign-in-method';
import { DEVICE_CODE_EXPIRES_IN, DEVICE_CODE_GRANT, DEVICE_CODE_INTERVAL, DEVICE_CODE_TOKEN_RATE_LIMIT,
  deviceAuthorizationRules } from './device-authorization';
import { omniConnectScopeRules } from './omni-connect';
import { alexMcpScopeRules } from './alex-mcp';
import { avatarClaimUrl } from './avatar';
import { localeClaim, rememberDetectedLocale } from './locale';
import { googleEnabled, googlePlugin, type GoogleCallback } from './google';

function strictRedirectUri(uri: string, registered: readonly string[], defaultResult: boolean) {
  const url = new URL(uri);
  // RFC 8252's changing-port exception is for IP literals, never a DNS name.
  if (url.protocol === 'http:' && url.hostname !== '127.0.0.1' && url.hostname !== '[::1]') {
    return defaultResult && registered.includes(uri);
  }
  return defaultResult;
}

// Token lifetimes in seconds: the contract in README.md, "Token lifetimes".
// A stolen access token is bearer-usable until it expires and revocation cannot recall a JWT.
export const ACCESS_TOKEN_TTL = 15 * 60;
// The ID token proves one sign-in to the client; nothing should accept it hours later.
export const ID_TOKEN_TTL = 15 * 60;
// Desktop and Cloud stay signed in for a month of inactivity; each use rotates the token.
export const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60;
// No grace window: any reuse of a rotated refresh token counts as replay.
export const REFRESH_TOKEN_REUSE_INTERVAL = 0;

export interface Env {
  DB: D1Database;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
  /** The passkey site name (WebAuthn relying-party ID); automagik.si for real use. */
  PASSKEY_RP_ID: string;
  WHATSAPP_RECEIVING_NUMBER?: string;
  OMNI_INBOUND_TOKEN?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  WORKSPACE_CONNECTIONS_URL?: string;
  /** Public keys (a JWKS JSON string) that admission tickets are checked against. */
  ADMISSION_KEYS?: string;
  /** The issuer every admission ticket must name. */
  ADMISSION_ISSUER?: string;
  WORKLOAD_SIGNING_KEY?: string;
  WORKLOAD_VERIFY_KEYS?: string;
  WORKLOAD_TOKEN_TTL_SECONDS?: string;
  PAGES?: Fetcher;
}

export function createAuth(env: Env, ctx: Pick<ExecutionContext, 'waitUntil'>,
  authorizeRegistration?: (endpoint: GenericEndpointContext, userId: string, credentialId: string,
    ceremonyContext: string | null | undefined) => Promise<void>,
  recovery?: Awaited<ReturnType<typeof checkRecovery>>, googleCallback?: GoogleCallback,
  /** The transport for Client ID Metadata Documents; the runtime's fetch unless a test injects one. */
  cimdFetch?: CimdFetch) {
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error('BETTER_AUTH_SECRET must be provisioned');
  }
  const rpID = passkeySiteName(env);
  const origin = new URL(env.BETTER_AUTH_URL).origin;
  // MCP clients that name themselves with a metadata document URL (src/cimd.ts).
  const cimd = cimdDiscovery({ db: env.DB, idOrigin: origin, fetch: cimdFetch });
  return betterAuth({
    appName: 'Automagik ID',
    baseURL: origin,
    basePath: '/api/auth',
    secret: env.BETTER_AUTH_SECRET,
    database: env.DB,
    emailAndPassword: { enabled: false },
    socialProviders: {},
    logger: { disabled: true },
    onAPIError: { throw: true },
    user: { additionalFields: {
      phoneNumber: { type: 'string', required: false, unique: true, input: false },
      phoneNumberVerified: { type: 'boolean', required: false, defaultValue: false, input: false },
      // Written by src/locale.ts only: the person's choice, and what their browser last asked for.
      locale: { type: 'string', required: false, input: false },
      detectedLocale: { type: 'string', required: false, input: false },
    } },
    session: { cookieCache: { enabled: false } },
    databaseHooks: { session: { create: { after: async (session, endpoint) => {
      // Only a browser's own sign-in ceremony starts a session with a method. A device or
      // server grant starts none, so nothing is detected for it.
      if (!session.signInMethod) return;
      ctx.waitUntil(rememberDetectedLocale(env.DB, session.userId, endpoint?.headers));
    } } } },
    rateLimit: { enabled: true, storage: 'database', window: 60, max: 60 },
    advanced: {
      ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] },
      backgroundTasks: { handler: promise => ctx.waitUntil(promise) },
    },
    plugins: [
      passkey({
        rpID,
        rpName: 'Automagik ID',
        origin,
        ...(recovery ? { advanced: { webAuthnChallengeCookie: 'automagik-id-recovery' } } : {}),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        registration: {
          requireSession: false,
          // A capability hint only: the browser reports whether the new passkey supports PRF.
          // No `eval` and no salt, so no PRF output is ever derived, sent, stored or logged here.
          // SimpleWebAuthn's own input type predates PRF; it passes extensions through as given.
          extensions: { prf: {} } as AuthenticationExtensionsClientInputs,
          // Invite only (RFC 0032, Decided 9): the ticket is checked, and reserved, before the
          // user row is written. Every ceremony on one ticket gets the same row.
          async resolveUser({ ctx: endpoint }) {
            if (recovery) return { id: recovery.ticket.sub, name: recovery.name || DEFAULT_USER_NAME };
            const admitted = await admitSignup(env, endpoint.headers?.get(ADMISSION_HEADER));
            const adapter = endpoint.context.internalAdapter;
            let user = await adapter.findUserById(admitted.id);
            if (!user) {
              try {
                user = await adapter.createUser({
                  id: admitted.id, name: admitted.name ?? DEFAULT_USER_NAME,
                  email: `${crypto.randomUUID()}@id.invalid`, emailVerified: false,
                } as Parameters<typeof adapter.createUser>[0], { method: 'passkey' });
              } catch {
                // A concurrent ceremony on the same ticket wrote the row first.
                user = await adapter.findUserById(admitted.id);
                if (!user) throw new APIError('INTERNAL_SERVER_ERROR', { message: 'Please start again' });
              }
            }
            let displayName = user.name || DEFAULT_USER_NAME;
            if (admitted.name && user.name !== admitted.name) {
              displayName = await setPendingSignupName(env.DB, user.id, admitted.jti, admitted.name);
            }
            return { id: user.id, name: displayName, displayName };
          },
          async afterVerification({ ctx: endpoint, user, verification, context }) {
            if (!authorizeRegistration) throw new APIError('FORBIDDEN');
            await authorizeRegistration(endpoint, user.id, verification.registrationInfo!.credential.id, context);
          },
        },
      }),
      passkeyAccountPlugin(env),
      jwt({ disableSettingJwtHeader: true }),
      oauthProvider({
        loginPage: '/sign-in',
        consentPage: '/consent',
        rateLimit: { token: DEVICE_CODE_TOKEN_RATE_LIMIT },
        ...oauthResourceOptions,
        extensions: [sessionSignInMethod(env.DB), { clientDiscovery: cimd }],
        // Dynamic registration stays off, so these bound only CIMD clients: never more than the
        // CIMD resources' scopes, whatever a document asks for.
        clientRegistrationDefaultScopes: cimdAllowedScopes,
        clientRegistrationAllowedScopes: cimdAllowedScopes,
        customIdTokenClaims({ user, scopes }) {
          if (!scopes.includes('profile')) return {};
          const name = typeof user?.name === 'string' && !user.name.toLowerCase().includes('@id.invalid')
            ? user.name : undefined;
          const picture = avatarClaimUrl(user?.image, origin);
          const locale = localeClaim(user);
          return { ...(name ? { name } : {}), ...(picture ? { picture } : {}), ...(locale ? { locale } : {}) };
        },
        // The provider resolves name and picture for UserInfo itself, but not locale. Same rule:
        // the profile scope, or the claim asked for by name.
        customUserInfoClaims({ user, scopes, requestedClaims }) {
          const locale = scopes.includes('profile') || requestedClaims.includes('locale')
            ? localeClaim(user) : undefined;
          return locale ? { locale } : {};
        },
        // Replaces the provider's own list, which also bounds the claims a client may ask for by
        // name: its claims for the scopes offered here, plus locale.
        advertisedMetadata: { claims_supported: ['sub', 'iss', 'aud', 'exp', 'iat', 'sid', 'scope', 'azp',
          'name', 'picture', 'given_name', 'family_name', 'locale'] },
        grantTypes: ['authorization_code', 'refresh_token', DEVICE_CODE_GRANT],
        allowDynamicClientRegistration: false,
        allowUnauthenticatedClientRegistration: false,
        allowPublicClientPrelogin: true,
        clientPrivileges: async () => false,
        clientRegistrationRequirePKCE: true,
        validateRedirectUri: strictRedirectUri,
        accessTokenExpiresIn: ACCESS_TOKEN_TTL,
        idTokenExpiresIn: ID_TOKEN_TTL,
        refreshTokenExpiresIn: REFRESH_TOKEN_TTL,
        refreshTokenReuseInterval: REFRESH_TOKEN_REUSE_INTERVAL,
      }),
      // RFC 8628: codes at /api/auth/device/code, answered on the service's own /device page.
      oauthDeviceAuthorization({
        verificationUri: `${origin}/device`, expiresIn: DEVICE_CODE_EXPIRES_IN, interval: DEVICE_CODE_INTERVAL,
      }),
      deviceAuthorizationRules(env.DB),
      omniConnectScopeRules(env.DB, cimd),
      alexMcpScopeRules(env.DB, cimd),
      strictOAuthGrants(env.DB),
      ...(googleEnabled(env) ? [googlePlugin(env, origin, googleCallback)] : []),
      ...(whatsappEnabled(env) ? [whatsappPlugin(env)] : []),
    ],
  });
}
