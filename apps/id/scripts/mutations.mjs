import {
  copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile,
} from 'node:fs/promises';
import { execFile, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

// node_modules files may be hard links into the package manager's cache: replace, never rewrite.
const PROVIDER = 'node_modules/@better-auth/oauth-provider';
const PLUGIN = `${PROVIDER}/dist/authorize-PV1rSogq.mjs`;
const DEVICE_GRANT = `${PROVIDER}/dist/index.mjs`;
const CI_WORKFLOW = '../../.github/workflows/ci.yml';
const LINKED_DOMAIN_RESOURCE_FILTER = '\t\t[LINKED_VERIFIED_DOMAIN_CLAIM]: _ignoredLinkedDomain,\n';
const LINKED_TIME_RESOURCE_FILTER = '\t\t[LINKED_DOMAIN_VERIFIED_AT_CLAIM]: _ignoredLinkedVerifiedAt, ';
const SESSION_RESOURCE_CLAIM_FILTER = `	const {
		[SIGN_IN_METHOD_CLAIM]: _ignoredMethod, [VERIFIED_DOMAIN_CLAIM]: _ignoredDomain,
${LINKED_DOMAIN_RESOURCE_FILTER}${LINKED_TIME_RESOURCE_FILTER}...safeClaims
	} = stripReservedClaims({`;
const LINKED_CLAIM_SOURCE_TEST = 'client and resource claim sources cannot supply or override';
// The seed's guard that writes a missing link under a fresh row id when another row holds its seed id.
const SEED_ID_GUARD = 'VALUES (CASE WHEN EXISTS (SELECT 1 FROM "oauthClientResource" WHERE id = ${id})\n' +
  "          THEN ${id} || ':' || lower(hex(randomblob(8))) ELSE ${id} END, ${sqlString(clientId)}";
// Workit RFC v3 Phase 2B: the PRF hint and the passkey service routes (src/passkey-lookup.ts).
const PRF_HINT_LINE = '          extensions: { prf: {} } as AuthenticationExtensionsClientInputs,\n';
const PRF_HINT_TEST = 'every registration route asks the browser for the PRF capability';
const PASSKEY_CLIENT_AUTH_TEST = 'lookup and counter refuse a client that is not an enabled client_secret_basic client';
const PASSKEY_LOOKUP_404_TEST = 'lookup gives one passkey_not_found answer for every person or credential it cannot show';
const PASSKEY_COUNTER_404_TEST = 'counter answers passkey_not_found for an unconsented person or a missing credential';
const PASSKEY_COUNTER_CAS_TEST = 'counter refuses a stale or backward update with counter_conflict and changes nothing';
const PASSKEY_LONG_CREDENTIAL_TEST = 'a credential ID up to the 1023 bytes WebAuthn allows registers';
const PASSKEY_LOOKUP_REQUEST_TEST = 'lookup refuses malformed requests with invalid_request';
const PASSKEY_COUNTER_REQUEST_TEST = 'counter refuses malformed requests and clients serving no enabled resource';
// A filtered mutation can still exercise a parameterized suite with real D1 or Chromium.
const MUTATION_TIMEOUT_MS = 5 * 60_000;
// Real browser and D1 tests can share a capped run with three other mutant workers.
const MUTATION_TEST_TIMEOUT_MS = 120_000;
async function replaceFile(file, text) {
  const temporary = `${file}.mutation-tmp`;
  await writeFile(temporary, text);
  await rename(temporary, file);
}

const mutations = [
  {
    name: 'trust a Google hosted domain without verified email',
    test: 'Google admission refuses unverified Workspace email',
    edits: [['src/google.ts',
      'payload.email_verified === true ? enterpriseDomain(payload.hd) : null',
      'enterpriseDomain(payload.hd)']],
  },
  {
    name: 'admit a Google hosted domain without an enabled runtime row',
    test: 'Google admission refuses unlisted Workspace domain',
    edits: [['src/google.ts',
      'EXISTS (SELECT 1 FROM enterprise_domain WHERE domain = ? AND enabled = 1)',
      '(? IS NOT NULL)']],
  },
  {
    name: 'emit a stale Google domain from a passkey session',
    test: 'a linked passkey session cannot carry the previous Google domain',
    edits: [['src/sign-in-method.ts',
      "amr: ['webauthn'], [SIGN_IN_METHOD_CLAIM]: 'passkey',",
      "amr: ['webauthn'], [SIGN_IN_METHOD_CLAIM]: 'passkey', [VERIFIED_DOMAIN_CLAIM]: verifiedDomain,"]],
  },
  {
    name: 'emit linked Workspace claims past the freshness window',
    test: 'passkey enrollment after Google sign-in preserves linked proof until it expires or Google clears it',
    edits: [['src/google.ts', 'now - linkedDomainVerifiedAt > LINKED_DOMAIN_TTL_MS ||\n      ', '']],
  },
  {
    name: 'emit linked Workspace claims for a disabled domain',
    test: 'passkey exchanges omit the linked claim pair when the Workspace domain is disabled',
    edits: [['src/google.ts', ' AND enterprise.enabled = 1', '']],
  },
  {
    name: 'retain linked Workspace evidence after Google stops verifying it',
    test: 'passkey enrollment after Google sign-in preserves linked proof until it expires or Google clears it',
    edits: [['src/google.ts', 'SET verifiedDomain = ?, domainVerifiedAt = ?, updatedAt = ?',
      'SET verifiedDomain = COALESCE(?, verifiedDomain), domainVerifiedAt = COALESCE(?, domainVerifiedAt), updatedAt = ?']],
  },
  {
    name: 'let a client claims request set the linked domain in the ID token',
    test: LINKED_CLAIM_SOURCE_TEST,
    edits: [[PLUGIN, '\t\tlinkedVerifiedDomain,\n\t\tlinkedDomainVerifiedAt\n',
      '\t\tlinkedVerifiedDomain: parseClaimsRequestValue(verificationValue?.query?.claims)?.id_token?.[LINKED_VERIFIED_DOMAIN_CLAIM]?.value ?? linkedVerifiedDomain,\n\t\tlinkedDomainVerifiedAt\n']],
  },
  {
    name: 'let a client claims request set the linked verification time in the ID token',
    test: LINKED_CLAIM_SOURCE_TEST,
    edits: [[PLUGIN, '\t\tlinkedDomainVerifiedAt\n\t}) : void 0;',
      '\t\tlinkedDomainVerifiedAt: parseClaimsRequestValue(verificationValue?.query?.claims)?.id_token?.[LINKED_DOMAIN_VERIFIED_AT_CLAIM]?.value ?? linkedDomainVerifiedAt\n\t}) : void 0;']],
  },
  {
    name: 'let a resource policy set the linked domain in the access token',
    test: LINKED_CLAIM_SOURCE_TEST,
    edits: [[PLUGIN, SESSION_RESOURCE_CLAIM_FILTER,
      SESSION_RESOURCE_CLAIM_FILTER.replace(LINKED_DOMAIN_RESOURCE_FILTER, '')]],
  },
  {
    name: 'let a resource policy set the linked verification time in the access token',
    test: LINKED_CLAIM_SOURCE_TEST,
    edits: [[PLUGIN, SESSION_RESOURCE_CLAIM_FILTER,
      SESSION_RESOURCE_CLAIM_FILTER.replace(LINKED_TIME_RESOURCE_FILTER, '\t\t')]],
  },
  {
    name: 'give Google sessions WebAuthn proof',
    test: 'Google Workspace admission resumes Workit OAuth',
    edits: [['src/sign-in-method.ts', "[SIGN_IN_METHOD_CLAIM]: 'google',",
      "[SIGN_IN_METHOD_CLAIM]: 'google', amr: ['webauthn'],"]],
  },
  {
    name: 'drop the Google link freshness check',
    test: 'Google link refuses a WhatsApp-only session',
    edits: [['src/google.ts', '        requireFreshPasskeySession(session);\n', '']],
  },
  {
    name: 'drop the Google unlink freshness check',
    test: 'Google unlink refuses a stale Google session',
    edits: [['src/google.ts',
      "if (!fresh || (signInMethod !== 'passkey' && signInMethod !== 'google')) {",
      'if (false) {']],
  },
  {
    name: 'disconnect the only sign-in method',
    test: 'Google unlink refuses the last sign-in method',
    edits: [['src/google.ts', 'AND (EXISTS (SELECT 1 FROM passkey WHERE userId = ?1)',
      'AND (1 OR EXISTS (SELECT 1 FROM passkey WHERE userId = ?1)']],
  },
  {
    name: 'let the auth router log unexpected errors',
    test: 'an auth endpoint D1 fault returns a generic 500 without console output',
    edits: [['src/auth.ts', '    onAPIError: { throw: true },\n', '']],
  },
  {
    name: 'skip admission diagnostics when the auth handler throws',
    test: 'an auth endpoint D1 fault returns a generic 500 without console output',
    edits: [['src/index.ts',
      '      // A thrown provider error still needs the admission diagnostic.',
      '      throw error;']],
  },
  {
    name: 'restore the untrimmed registration cookie name',
    test: 'registration ignores whitespace session cookies',
    edits: [['src/index.ts', "part.split('=', 1)[0].trim()", "part.trim().split('=')[0]"]],
  },
  {
    name: 'drop the sign-out before Create a passkey',
    test: 'signed-in Create a passkey creates a fresh account',
    edits: [['pages/id.js', "if (signedIn) { await call('/api/auth/sign-out', {}); signedIn = false; }", '']],
  },
  {
    name: 'drop the inbound bearer check',
    test: 'WhatsApp bearer check',
    edits: [['src/whatsapp.ts', 'if (!authorized)', 'if (false)']],
  },
  {
    name: 'drop the message timestamp window',
    test: 'WhatsApp timestamp window',
    edits: [['src/whatsapp.ts', 'if (!timestampValid)', 'if (false)']],
  },
  {
    name: 'allow WhatsApp code reuse',
    test: 'IDs are independently idempotent',
    edits: [['src/whatsapp.ts', "AND state = 'pending' AND expiresAt > ?", 'AND expiresAt > ?']],
  },
  {
    name: "link to the session's account",
    test: 'never links the current passkey account',
    edits: [
      ['src/whatsapp.ts', 'createAuthEndpoint, APIError', 'createAuthEndpoint, APIError, getSessionFromCtx'],
      ['src/whatsapp.ts', 'let user = await findPhoneUser();',
        'let user = (await getSessionFromCtx(ctx))?.user ?? await findPhoneUser();'],
    ],
  },
  {
    name: 'restore the email-bearing session JWT header',
    test: 'internal email stays out',
    edits: [['src/auth.ts', 'disableSettingJwtHeader: true', 'disableSettingJwtHeader: false']],
  },
  {
    name: 'allow phone-number linking flags',
    test: 'phone linking flags cannot select',
    edits: [['src/whatsapp.ts', "Object.keys(body).some(key => key !== 'oauth_query')", 'false']],
  },
  {
    name: 'drop PKCE enforcement',
    test: 'plain and missing PKCE',
    edits: [['scripts/client-seed.ts', 'requirePKCE: true', 'requirePKCE: false']],
  },
  {
    name: 'allow any redirect',
    test: 'registered native loopback',
    edits: [['src/auth.ts', 'validateRedirectUri: strictRedirectUri', 'validateRedirectUri: () => true']],
  },
  {
    name: 'turn public registration on',
    test: 'unsupported sign-in',
    edits: [
      ['src/auth.ts', 'allowDynamicClientRegistration: false', 'allowDynamicClientRegistration: true'],
      ['src/auth.ts', 'allowUnauthenticatedClientRegistration: false', 'allowUnauthenticatedClientRegistration: true'],
      ['src/index.ts', "'/oauth2/public-client-prelogin',", "'/oauth2/public-client-prelogin', '/oauth2/register',"],
    ],
  },
  {
    name: 'store the rate limit in memory',
    test: 'D1 rate limit survives',
    edits: [['src/auth.ts', "storage: 'database'", "storage: 'memory'"]],
  },
  {
    name: 'serve a page file directly as .html',
    test: 'direct .html paths answer 404',
    edits: [['src/index.ts', 'if (directPage(url.pathname)) return', 'if (false) return']],
  },
  {
    name: 'take the passkey site name from the service host',
    test: 'registration and sign-in options carry the site name automagik.si',
    edits: [['src/auth.ts', '        rpID,', '        rpID: new URL(origin).hostname,']],
  },
  {
    name: 'start on a host outside the passkey site name',
    test: 'a host outside the site name is refused',
    edits: [['src/site.ts', 'if (!hostUnderSiteName(host, siteName))', 'if (false)']],
  },
  {
    name: 'accept a look-alike host ending in the site name',
    test: 'a host outside the site name is refused',
    edits: [['src/site.ts', 'host.endsWith(`.${siteName}`)', 'host.endsWith(siteName)']],
  },
  {
    name: 'let configure accept a workers.dev origin',
    test: 'a host outside automagik.si, a workers.dev one included, is refused',
    edits: [['scripts/configure.ts', '!hostUnderSiteName(origin.hostname, PASSKEY_SITE_NAME)', 'false']],
  },
  {
    name: 'drop the Custom Domain from the generated config',
    test: 'the origin host is the one Custom Domain',
    edits: [['scripts/configure.ts', '\\ncustom_domain = true\\n', '\\ncustom_domain = false\\n']],
  },
  {
    name: 'let configure accept an origin with a port',
    test: 'an invalid origin writes no route',
    edits: [['scripts/configure.ts', '    origin.port) {', '    false) {']],
  },
  {
    name: 'let cleanup ignore the passkey condition',
    test: 'cleanup keeps young passkeyless users',
    edits: [['src/cleanup.ts', 'AND NOT EXISTS (SELECT 1 FROM passkey p WHERE p.userId = u.id)', '']],
  },
  {
    name: 'let cleanup ignore the age cutoff',
    test: 'cleanup keeps young passkeyless users',
    edits: [['src/cleanup.ts', 'WHERE u.createdAt < ?1', 'WHERE ?1 IS NOT NULL']],
  },
  {
    name: 'let cleanup remove phone accounts',
    test: 'cleanup keeps young passkeyless users',
    edits: [['src/cleanup.ts', 'AND u.phoneNumber IS NULL', '']],
  },
  {
    name: 'let cleanup remove a user with a live session',
    test: 'cleanup keeps an old user that still has a live session',
    edits: [['src/cleanup.ts',
      'AND NOT EXISTS (SELECT 1 FROM session s WHERE s.userId = u.id AND s.expiresAt > ?2)',
      'AND ?2 IS NOT NULL']],
  },
  {
    name: 'let cleanup ignore the batch limit',
    test: 'cleanup is bounded per run',
    edits: [['src/cleanup.ts', 'LIMIT ?3', 'LIMIT -1 + 0 * ?3']],
  },
  {
    name: 'return session tokens in the session list',
    test: 'list sessions shows only',
    edits: [['src/index.ts', "['email', 'emailVerified', 'token']", 'undefined']],
  },
  {
    name: 'let CI skip the page browser tests',
    test: 'the CI job runs the browser tests',
    edits: [[CI_WORKFLOW, 'ID_PAGES_BROWSER: required', 'ID_PAGES_BROWSER: optional']],
  },
  {
    name: 'drop the Content-Security-Policy',
    test: 'security headers on every answer',
    edits: [['src/index.ts', "'content-security-policy': \"default-src", "'x-csp-dropped': \"default-src"]],
  },
  {
    name: 'let inline script run',
    test: 'security headers on every answer',
    edits: [['src/index.ts', "script-src 'self'; style", "script-src 'self' 'unsafe-inline'; style"]],
  },
  {
    name: 'drop nosniff',
    test: 'security headers on every answer',
    edits: [['src/index.ts', "  'x-content-type-options': 'nosniff',\n", '']],
  },
  {
    name: 'send static files and API answers without the headers',
    test: 'security headers on every answer',
    edits: [['src/index.ts', 'return withSecurityHeaders(await router.route(request, env, ctx), noStore);',
      'return router.route(request, env, ctx);']],
  },
  {
    name: 'let a direct .html path bypass the page',
    test: 'security headers on every answer',
    edits: [['src/index.ts', 'if (directPage(url.pathname)) return', 'if (false) return']],
  },
  {
    name: 'rebuild the headers and lose the cookies',
    test: 'security headers keep Better Auth redirects',
    edits: [['src/index.ts', '  const headers = new Headers(response.headers);\n  for (const [name',
      '  const headers = new Headers();\n  for (const [name']],
  },
  {
    name: 'lengthen the access token lifetime',
    test: 'token lifetimes are 15 minutes',
    edits: [['src/auth.ts', 'ACCESS_TOKEN_TTL = 15 * 60;', 'ACCESS_TOKEN_TTL = 60 * 60;']],
  },
  {
    name: 'lengthen the ID token lifetime',
    test: 'token lifetimes are 15 minutes',
    edits: [['src/auth.ts', 'ID_TOKEN_TTL = 15 * 60;', 'ID_TOKEN_TTL = 10 * 60 * 60;']],
  },
  {
    name: 'lengthen the refresh token lifetime',
    test: 'token lifetimes are 15 minutes',
    edits: [['src/auth.ts', 'REFRESH_TOKEN_TTL = 30 * 24', 'REFRESH_TOKEN_TTL = 90 * 24']],
  },
  {
    name: 'let a rotated refresh token be replayed for an hour',
    test: 'refreshing rotates',
    edits: [['src/auth.ts', 'REFRESH_TOKEN_REUSE_INTERVAL = 0;', 'REFRESH_TOKEN_REUSE_INTERVAL = 3600;']],
  },
  // The pinned plugin's own refresh checks: a version bump that drops one must fail a test.
  {
    name: 'issue a refresh token without offline_access',
    test: 'issued only with offline_access',
    edits: [[PLUGIN, '(existingRefreshToken?.scopes?.includes("offline_access") || scopes.includes("offline_access"))', 'true']],
  },
  {
    name: 'stop retiring a rotated refresh token',
    test: 'refreshing rotates',
    edits: [[PLUGIN, 'revoked: rotatedAt,', 'revoked: null,']],
  },
  {
    name: 'accept an expired refresh token',
    test: 'an expired refresh token fails',
    edits: [[PLUGIN, 'if (refreshToken.expiresAt < /* @__PURE__ */ new Date())', 'if (false)']],
  },
  {
    name: 'drop the refresh token client binding',
    test: 'a refresh token is bound to its client',
    edits: [[PLUGIN, 'if (refreshToken.clientId !== client_id)', 'if (false)']],
  },
  {
    name: 'ignore refresh token revocation',
    test: 'revoking a refresh token makes it fail',
    edits: [[PLUGIN, 'set: { revoked: /* @__PURE__ */ new Date(iat * 1e3) }', 'set: {}']],
  },
  {
    name: 'ignore the signed ticket purpose',
    test: 'signup and recovery tickets cannot cross purposes',
    edits: [['src/admission.ts', 'if (payload.use !== use) throw invalid();', '']],
  },
  {
    name: 'ignore ticket purpose when finishing signup',
    test: 'signup and recovery tickets cannot cross purposes',
    edits: [['src/index.ts', "} else if (path === '/passkey/verify-registration' && request.headers.has(ADMISSION_HEADER)) {",
      '} else if (false) {']],
  },
  {
    name: 'accept recovery for an absent subject',
    test: 'recovery refuses missing, unknown and deleted subjects',
    edits: [['src/gate.ts', 'FROM "user" WHERE id = ?2', 'FROM "user" WHERE ?2 IS NOT NULL']],
  },
  {
    name: 'allow a different ticket to finish recovery',
    test: 'recovery binds verification to the exact ticket and subject',
    edits: [['src/index.ts', 'userId !== ticket.sub || ceremonyContext !== `${RECOVERY_CONTEXT_PREFIX}${ticket.jti}`',
      'userId !== ticket.sub']],
  },
  {
    name: 'allow a different subject to finish recovery',
    test: 'recovery binds verification to the exact ticket and subject',
    edits: [['src/index.ts', 'userId !== ticket.sub || ceremonyContext !== `${RECOVERY_CONTEXT_PREFIX}${ticket.jti}`',
      'ceremonyContext !== `${RECOVERY_CONTEXT_PREFIX}${ticket.jti}`']],
  },
  {
    name: 'trust a caller-supplied recovery ceremony tag',
    test: 'registration purpose stays bound even if a caller renames the ceremony cookie',
    edits: [['src/index.ts', "url.searchParams.getAll('context').some(value => value.startsWith(RECOVERY_CONTEXT_PREFIX))",
      'false']],
  },
  {
    name: 'allow a recovery ceremony to finish as signup',
    test: 'registration purpose stays bound even if a caller renames the ceremony cookie',
    edits: [['src/index.ts', "if (ceremonyContext?.startsWith(RECOVERY_CONTEXT_PREFIX)) throw refusal('INVITATION_INVALID');", '']],
  },
  {
    name: 'start recovery on an already claimed ticket',
    test: 'recovery accepts one concurrent redemption and refuses reuse',
    edits: [['src/gate.ts', "user.claimed ? 'INVITATION_USED' : null", 'null']],
  },
  {
    name: 'save a recovery credential after the ticket was claimed',
    test: 'recovery credential insert refuses a ticket claimed after preflight',
    edits: [['migrations/0010_google_enterprise_domain.sql',
      "SELECT RAISE(ABORT, 'passkey recovery refused') WHERE changes() <> 1",
      "SELECT RAISE(ABORT, 'passkey recovery refused') WHERE 0"]],
  },
  {
    name: 'save a recovery credential after ticket expiry',
    test: 'recovery commit checks ticket expiry with 30 seconds of skew',
    edits: [['migrations/0010_google_enterprise_domain.sql',
      'AND recoveryExpiresAt > (SELECT cutoff FROM admission_clock)', '']],
  },
  {
    name: 'keep old sessions after recovery',
    test: 'recovery enrolls for the named subject and ends all of its sessions',
    edits: [['migrations/0005_staff_recovery.sql', 'DELETE FROM session WHERE userId = NEW.userId;', '']],
  },
  {
    name: 'start a session during recovery',
    test: 'recovery enrolls for the named subject and ends all of its sessions',
    edits: [['src/index.ts', 'JSON.stringify({ response: credential })', 'JSON.stringify({ response: credential, createSession: true })']],
  },
  {
    name: 'keep old refresh tokens after recovery',
    test: 'recovery ends refresh tokens across clients',
    edits: [['migrations/0005_staff_recovery.sql', 'DELETE FROM "oauthRefreshToken" WHERE userId = NEW.userId;', '']],
  },
  {
    name: 'allow an in-flight sessionless refresh to restore a recovered grant',
    test: 'recovery ends refresh tokens across clients',
    edits: [['migrations/0005_staff_recovery.sql', 'WHEN NEW.sessionId IS NULL', 'WHEN 0']],
  },
  {
    name: 'mint a signup ticket for account recovery',
    test: 'mint --recover signs a recovery-only ticket',
    edits: [['scripts/admission.ts', "sub ? { use: 'recover', sub }", "sub ? { use: 'signup', sub }"]],
  },
  {
    name: 'leave the recovery ticket off verification',
    test: 'each state says what it should',
    pages: 'recovery-saved',
    edits: [['pages/id.js', '        }, headers);\n        if (result?.status', '        });\n        if (result?.status']],
  },
  {
    name: 'reuse the browser session when signing in after recovery',
    test: 'a staff recovery link saves a passkey on a new device',
    edits: [['pages/id.js', "if (recoveryLink) await call('/api/auth/sign-out', {});", '']],
  },
  {
    name: 'restore the provider default token rate limit',
    test: 'device polling from one IP can continue for the full code lifetime',
    edits: [['src/auth.ts', '        rateLimit: { token: DEVICE_CODE_TOKEN_RATE_LIMIT },\n', '']],
  },
  {
    name: 'disable the provider token rate limit',
    test: 'the token route allows 240 requests per IP and returns 429 across D1 isolates',
    edits: [['src/auth.ts', 'rateLimit: { token: DEVICE_CODE_TOKEN_RATE_LIMIT }', 'rateLimit: { token: false }']],
  },
  {
    name: 'let a WhatsApp session claim and approve a device code',
    test: 'only a live passkey session claims and approves a code',
    edits: [['src/device-authorization.ts', "if (action !== 'deny' && current.session.signInMethod !== 'passkey') {",
      'if (false) {']],
  },
  {
    name: 'accept a caller-supplied user_id on a device code',
    test: 'a code request that names an account is refused the same way',
    edits: [['src/device-authorization.ts', '          if (named) {', '          if (false) {']],
  },
  {
    name: 'give a device code to a client the seed did not review',
    test: 'only a reviewed, enabled client registered for the device grant gets a code',
    edits: [['src/device-authorization.ts', 'client.id !== seedClientId(clientId) || ', '']],
  },
  {
    name: 'route the provider device read and its first-party session route',
    test: 'the provider\'s device routes are not offered',
    edits: [['src/index.ts', "      '/device/code',\n", "      '/device/code', '/device', '/device/token',\n"]],
  },
  {
    name: 'route and run the provider read-then-update device answers',
    test: 'the provider\'s device routes are not offered',
    edits: [
      ['src/index.ts', "      '/device/code',\n", "      '/device/code', '/device', '/device/approve', '/device/deny', '/device/token',\n"],
      ['src/device-authorization.ts', "matcher: ctx => UPSTREAM_DEVICE_ROUTES.has(ctx.path ?? ''),", 'matcher: () => false,'],
    ],
  },
  {
    name: 'answer a device code from another site',
    test: 'the provider\'s device routes are not offered',
    edits: [['src/device-authorization.ts',
      "if (request.headers.get('origin') !== origin || (site !== null && site !== 'same-origin')) {", 'if (false) {']],
  },
  {
    name: 'store device answers in caches',
    test: 'the provider\'s device routes are not offered',
    edits: [['src/index.ts', "  if (noStore) headers.set('cache-control', 'no-store');\n", '']],
  },
  {
    name: 'let an Allow overwrite an answered device code',
    test: 'Allow and Cancel on one code',
    edits: [['src/device-authorization.ts', `signInMethod = 'passkey'
    WHERE userCode IN (?1, ?2) AND userId = ?3 AND status = 'pending' AND`, `signInMethod = 'passkey'
    WHERE userCode IN (?1, ?2) AND userId = ?3 AND`]],
  },
  {
    name: 'let a Cancel overwrite an answered device code',
    test: 'Allow and Cancel on one code',
    edits: [['src/device-authorization.ts', `SET status = 'denied'
    WHERE userCode IN (?1, ?2) AND userId = ?3 AND status = 'pending' AND`, `SET status = 'denied'
    WHERE userCode IN (?1, ?2) AND userId = ?3 AND`]],
  },
  {
    name: 'acknowledge a device answer that changed nothing',
    test: 'Allow and Cancel on one code',
    edits: [['src/device-authorization.ts', 'if (meta.changes !== 1 || results.length !== 1) return unchanged(',
      'if (meta.changes > 1) return unchanged(']],
  },
  {
    name: 'claim another account\'s device code',
    test: 'another account cannot answer a claimed code',
    edits: [['src/device-authorization.ts', 'AND (userId IS NULL OR userId = ?3) AND', 'AND']],
  },
  {
    name: 'treat an unread session as a signed-out one',
    test: 'a session that cannot be read changes nothing',
    edits: [['src/device-authorization.ts', `  } catch {
    // An unread session is not a missing one: nothing is claimed, approved or cancelled.
    return refuse(503, 'temporarily_unavailable', 'Try again');
  }`, `  } catch {
    current = null;
  }`]],
  },
  {
    name: 'read a user code of any length',
    test: 'a user code over 64 characters is refused',
    edits: [['src/device-authorization.ts', "if (typeof value !== 'string' || !value || value.length > USER_CODE_MAX_LENGTH) return null;",
      "if (typeof value !== 'string' || !value) return null;"]],
  },
  {
    name: 'trust a redeemed device code without its approving passkey session',
    test: 'a redeemed code says passkey only while its approving passkey session',
    edits: [['src/sign-in-method.ts', '    if (!user || !sessionId) return null;\n',
      "    if (!user) return null;\n    if (grantType === DEVICE_CODE_GRANT) " +
        "return { signInMethod: 'passkey', verifiedDomain: null, linkedDomain: null };\n" +
        "    if (!sessionId) return null;\n"]],
  },
  {
    name: 'trust an approving passkey session that has expired in place',
    test: 'a code approved by a passkey session that has since expired in place',
    edits: [['src/sign-in-method.ts', ' AND expiresAt > ${DB_NOW}`)', '`)']],
  },
  {
    name: 'judge a device decision by when the request arrived',
    test: 'a decision is judged when it is written',
    edits: [
      ['src/device-authorization.ts', `export const DB_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";`, "export const DB_NOW = '?5';"],
      ['src/device-authorization.ts', "  if (request.method !== 'POST') return answer(405",
        "  const arrived = new Date().toISOString();\n  if (request.method !== 'POST') return answer(405"],
      ['src/device-authorization.ts', '.bind(codes[0], codes[1], current.user.id, current.session.id)\n',
        '.bind(codes[0], codes[1], current.user.id, current.session.id, arrived)\n'],
    ],
  },
  {
    name: 'leave the claiming account out of the claim',
    test: 'the claim names the account that claimed the code',
    edits: [['src/device-authorization.ts', "account: { name: typeof user.name === 'string' ? user.name : null },",
      'account: { name: null },']],
  },
  {
    name: 'keep the page-load account on the device review',
    test: 'each state says what it should',
    pages: 'device-16',
    edits: [['pages/id.js', '    badge(found.account);\n', '']],
  },
  {
    name: 'reconcile gateway links by row id only',
    test: 're-seeding keeps an Alex gateway link made under another row id',
    edits: [['scripts/client-seed.ts', '        ON CONFLICT(clientId, resourceId) DO NOTHING;`;',
      '        ON CONFLICT(id) DO NOTHING;`;']],
  },
  {
    name: 'link a missing pair only under its seed row id',
    test: 're-seeding links Alex CLI to the gateway when a Brain link holds its seed row id',
    edits: [['scripts/client-seed.ts', SEED_ID_GUARD, 'VALUES (${id}, ${sqlString(clientId)}']],
  },
  {
    name: 'link gateway clients by any row id before clearing stray links',
    test: 're-seeding relinks Alex CLI to the gateway when a stray link holds its seed row id',
    edits: [
      ['scripts/client-seed.ts', SEED_ID_GUARD, 'VALUES (${id}, ${sqlString(clientId)}'],
      ['scripts/client-seed.ts', 'ON CONFLICT(clientId, resourceId) DO NOTHING;`;', 'ON CONFLICT DO NOTHING;`;'],
      ['scripts/client-seed.ts', '...clearStray, ...clientIds.map(link),', '...clientIds.map(link), ...clearStray,'],
    ],
  },
  {
    name: 'keep an approved device code when its approving session ends',
    test: 'a redeemed code says passkey only while its approving passkey session',
    edits: [['migrations/0009_device_authorization.sql', '"approvingSessionId" text references "session" ("id") on delete cascade',
      '"approvingSessionId" text references "session" ("id") on delete set null']],
  },
  {
    name: 'keep device codes through a staff recovery',
    test: 'staff recovery ends every device code of the account',
    edits: [['migrations/0009_device_authorization.sql', '  DELETE FROM "deviceCode" WHERE userId = NEW.userId;', '  SELECT 1;']],
  },
  {
    name: 'issue device tokens without the consumed code\'s session and family',
    test: 'staff recovery ends every device code of the account',
    edits: [[DEVICE_GRANT, `		confirmation,
		sessionId,
		authorizationCodeId`, '		confirmation']],
  },
  {
    name: 'refresh a resourceless grant into the gateway',
    test: 'a refresh never adds the gateway to a grant made without it',
    edits: [[PLUGIN, 'if (resources && (!refreshToken.resources || !resources.every((v) => refreshToken.resources?.includes(v))))',
      'if (resources && refreshToken.resources && !resources.every((v) => refreshToken.resources?.includes(v)))']],
  },
  {
    name: 'let a resource policy set the access token amr',
    test: 'a resource\'s own claims never carry amr',
    edits: [[PLUGIN, `${SESSION_RESOURCE_CLAIM_FILTER}
		...extensionClaims,
		...perRequestClaims ?? {},
		...pluginClaims,
		...resourcePolicyClaims
	});`, `${SESSION_RESOURCE_CLAIM_FILTER.replace('...safeClaims', '...strippedClaims')}
		...extensionClaims,
		...perRequestClaims ?? {},
		...pluginClaims
	});
	const safeClaims = {
		...strippedClaims,
		...resourcePolicyClaims
	};`]],
  },
  {
    name: 'let a resource policy set the access token sign-in method',
    test: 'a resource\'s own claims never carry amr',
    edits: [[PLUGIN, SESSION_RESOURCE_CLAIM_FILTER,
      '	const safeClaims = stripReservedClaims({']],
  },
  {
    name: 'let another ID token claim source set the sign-in method',
    test: 'a resource\'s own claims never carry amr',
    edits: [[PLUGIN, '		[SIGN_IN_METHOD_CLAIM]: serverClaims?.signInMethod,\n', '']],
  },
  {
    name: 'leave other clients linked to the gateway on a re-seed',
    test: 're-seeding links the LLM gateway to Alex CLI and Omni install',
    edits: [['scripts/client-seed.ts', 'resource(identifier, name, accessTokenTtl, scopes, clientIds, true)),',
      'resource(identifier, name, accessTokenTtl, scopes, clientIds, false)),']],
  },
  {
    name: 'sign the session method into refreshed tokens',
    test: 'loopback PKCE on any port',
    edits: [['src/sign-in-method.ts', "    if (grantType !== 'authorization_code' && grantType !== DEVICE_CODE_GRANT) return null;\n", '']],
  },
  {
    name: 'strip the WebAuthn proof from the access token',
    test: 'loopback PKCE on any port',
    edits: [[PLUGIN, 'return verifiedMethods ? {\n\t\t...serverClaims,\n\t\tamr: verifiedMethods\n\t} : serverClaims;', 'return serverClaims;']],
  },
  {
    name: 'link the LLM gateway to every native client',
    test: 'per-client resources: Alex gets no Brain resource',
    edits: [['src/oauth-resources.ts', "clientIds: ['alex-cli', 'automagik-desktop-alex', 'omni-device'],",
      "clientIds: ['alex-cli', 'automagik-desktop-alex', 'omni-device', 'automagik-desktop', 'brain-cli'],"]],
  },
  {
    name: 'link Omni device to Workit',
    test: 'Omni device and gateway requests stay within their reviewed grants and resources',
    edits: [['src/oauth-resources.ts', "clientIds: ['workit-cli', 'workit-mcp'],",
      "clientIds: ['workit-cli', 'workit-mcp', 'omni-device'],"]],
  },
  {
    name: 'link Omni device to Brain local-device resources',
    test: 'Omni device and gateway requests stay within their reviewed grants and resources',
    edits: [['src/oauth-resources.ts', "localDeviceClientIds = ['brain-device', 'brain-cli'];",
      "localDeviceClientIds = ['brain-device', 'brain-cli', 'omni-device'];"]],
  },
  {
    name: 'skip strict device grants on initial issuance',
    test: 'Omni pairing opens a strict grant with passkey proof',
    edits: [['src/strict-oauth-grants.ts', "['authorization_code', DEVICE_CODE_GRANT].includes(",
      "['authorization_code'].includes("]],
  },
  {
    name: 'omit the device grant ID from signed access tokens',
    test: 'Omni pairing opens a strict grant with passkey proof',
    edits: [['src/strict-oauth-grants.ts', 'return { grant_id: device.id };', 'return {};']],
  },
  {
    name: 'leave a device grant active after refresh replay',
    test: 'Omni refresh replay ends only its install',
    edits: [['src/strict-oauth-grants.ts',
      '    await store.revoke(grant.id, grant.clientId).catch(() => { throw unavailable(); });',
      "    if (!grant.id.startsWith('device:')) await store.revoke(grant.id, grant.clientId);"]],
  },
  {
    name: 'keep a device token family when opening its strict grant fails',
    test: 'an Omni grant receipt failure discards both provider token rows',
    edits: [['src/strict-oauth-grants.ts', '    await store.discardProviderTokens(grantId).catch(() => { throw unavailable(); });',
      '    if (!device) await store.discardProviderTokens(grantId).catch(() => { throw unavailable(); });']],
  },
  {
    name: 'open a device grant after its approving session was deleted during issuance',
    test: 'staff recovery prevents an in-flight Omni exchange',
    edits: [['src/strict-grant-store.ts',
      'AND (?7 IS NULL OR EXISTS (SELECT 1 FROM session WHERE id = ?7 AND userId = ?3))',
      'AND (?7 IS NULL OR ?7 IS NOT NULL)']],
  },
  {
    name: 'link the Workit resource to every native client',
    test: 'cross-client isolation: Alex CLI and the desktop app get neither the Workit resource',
    edits: [['src/oauth-resources.ts', "clientIds: ['workit-cli', 'workit-mcp'],",
      "clientIds: ['workit-cli', 'workit-mcp', 'alex-cli', 'automagik-desktop'],"]],
  },
  {
    name: 'register Alex CLI for the Workit scopes',
    test: 'cross-client isolation: Alex CLI and the desktop app get neither the Workit resource',
    edits: [['clients.json', `"alex:mounts:write"
    ],
    "grantTypes": ["authorization_code", "urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],`,
    `"alex:mounts:write",
      "workit:read",
      "workit:write"
    ],
    "grantTypes": ["authorization_code", "urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],`]],
  },
  {
    name: 'leave other clients linked to Workit on a re-seed',
    test: 'cross-client isolation: Alex CLI and the desktop app get neither the Workit resource',
    edits: [['scripts/client-seed.ts', 'resource(identifier, name, accessTokenTtl, scopes, clientIds, true)),',
      'resource(identifier, name, accessTokenTtl, scopes, clientIds, false)),']],
  },
  {
    name: 'name only the identity resources on the device review',
    test: 'Workit CLI device grant: the review names Workit CLI and Workit MCP',
    edits: [
      ['src/device-authorization.ts', "import { localDeviceResources, managedResources } from './oauth-resources';",
        "import { identityResources, localDeviceResources } from './oauth-resources';"],
      ['src/device-authorization.ts', 'new Map([...localDeviceResources, ...managedResources]',
        'new Map([...localDeviceResources, ...identityResources]'],
    ],
  },
  {
    name: 'issue Workit access tokens for the default lifetime',
    test: 'Workit CLI loopback PKCE on any port',
    edits: [['src/oauth-resources.ts', "name: 'Workit MCP', accessTokenTtl: 300,", "name: 'Workit MCP', accessTokenTtl: 900,"]],
  },
  {
    name: 'drop PKCE enforcement for Workit MCP',
    test: 'Workit MCP requirePKCE refuses a request without PKCE at runtime',
    edits: [['scripts/client-seed.ts', 'requirePKCE: true', 'requirePKCE: false']],
  },
  {
    name: 'name the confidential Workit MCP on the signed-in page',
    test: 'the signed-in page names Workit CLI, and never the confidential Workit MCP',
    edits: [['src/index.ts', ".filter(client => client.applicationType === 'native')", '.filter(() => true)']],
  },
  {
    name: 'keep expired device codes',
    test: 'the hourly cleanup removes expired device codes',
    edits: [['src/cleanup.ts', 'WHERE expiresAt < ?1 ORDER BY expiresAt', 'WHERE expiresAt < ?1 AND 0 ORDER BY expiresAt']],
  },
  {
    name: 'name any app on the signed-in page',
    test: 'the signed-in page names only reviewed native apps',
    edits: [['src/index.ts', ".filter(client => client.applicationType === 'native')", '.filter(() => true)']],
  },
  {
    name: 'follow any return_to after a sign-in',
    test: 'each state says what it should',
    pages: 'sign-in-43',
    edits: [['pages/id.js', "page === 'sign-in' && /^\\/device(?:\\?user_code=[A-Za-z0-9-]{1,32})?$/.test(back) ? back : ''",
      "page === 'sign-in' && back ? back : ''"]],
  },
  {
    name: 'skip the first passkey saved pause',
    test: 'each state says what it should',
    pages: 'sign-in-09',
    edits: [['pages/id.js', 'setTimeout(resolve, 4000)', 'setTimeout(resolve, 0)']],
  },
  {
    name: 'accept account return path suffixes',
    test: 'each state says what it should',
    pages: 'sign-in-43',
    edits: [['pages/id.js', "back === '/account'", "back.startsWith('/account')"]],
  },
  {
    name: 'keep help closed after a cancelled passkey prompt',
    test: 'each state says what it should',
    pages: 'sign-in-05',
    edits: [['pages/id.js', 'if (!recovering) help(true);', '']],
  },
  {
    name: 'continue adding after a different account confirms',
    test: 'each state says what it should',
    pages: 'account-13-switched',
    edits: [['pages/account.js', 'confirmed.user.id !== startingUserId', 'false']],
  },
  {
    name: 'claim a device code with a GET',
    test: 'each state says what it should',
    pages: 'device-06',
    edits: [['pages/id.js', "await call('/api/id/device/claim', { user_code: code })",
      "await call(`/api/id/device/claim?user_code=${encodeURIComponent(code)}`)"]],
  },
  {
    name: 'answer a device code on load',
    test: 'each state says what it should',
    pages: 'device-04',
    edits: [['pages/id.js', '    // Never allowed on load: the person checks the code and answers.\n    enterCode();',
      "    enterCode();\n    if (given) checkCode();"]],
  },
  {
    name: 'trust the avatar upload content type without checking image bytes',
    test: 'avatar upload rejects spoofed, truncated, oversized and non-image payloads',
    edits: [['src/avatar.ts', 'const avatar = validateAvatar(bytes);', 'const avatar = { contentType, bytes };']],
  },
  {
    name: 'store avatar uploads with their original metadata',
    test: 'avatar storage strips PNG, JPEG and WebP metadata',
    edits: [['src/avatar.ts', '.bind(id, userId, contentType, avatar.bytes, updatedAt)',
      '.bind(id, userId, contentType, bytes, updatedAt)']],
  },
  {
    name: 'drop EXIF orientation when sanitizing avatars',
    test: 'metadata and retains orientation 6',
    edits: [['src/avatar.ts', 'return orientation >= 2 && orientation <= 8 ? orientation : null;',
      'return null;']],
  },
  {
    name: 'write a numeric user updatedAt when uploading an avatar',
    test: 'avatar upload and removal keep the user updatedAt an ISO timestamp',
    edits: [['src/avatar.ts', '.bind(picture, new Date(updatedAt).toISOString(), userId)',
      '.bind(picture, updatedAt, userId)']],
  },
  {
    name: 'write a numeric user updatedAt when removing an avatar',
    test: 'avatar upload and removal keep the user updatedAt an ISO timestamp',
    edits: [['src/avatar.ts', '.bind(new Date().toISOString(), userId)', '.bind(Date.now(), userId)']],
  },
  {
    name: 'skip the avatar mutation same-origin check',
    test: 'avatar mutation rejects missing sessions and cross-origin requests',
    edits: [['src/avatar.ts', 'if (!sameOrigin(request.headers, origin))', 'if (false)']],
  },
  {
    name: 'emit an external picture URL in ID tokens',
    test: 'avatar claims honor profile and explicit UserInfo requests',
    edits: [['src/auth.ts', 'const picture = avatarClaimUrl(user?.image, origin);', 'const picture = user?.image;']],
  },
  {
    name: 'expose the provider’s unfiltered UserInfo picture',
    test: 'avatar claims honor profile and explicit UserInfo requests',
    edits: [['src/index.ts', "if (path === '/oauth2/userinfo' && !avatarClaimUrl(data.picture, origin)) delete data.picture;", '']],
  },
  {
    name: 'drop cross-origin resource policy from served avatars',
    test: 'avatar storage strips PNG, JPEG and WebP metadata',
    edits: [['src/avatar.ts', "      'cross-origin-resource-policy': 'cross-origin',\n", '']],
  },
  {
    name: 'serve avatars without nosniff',
    test: 'avatar storage strips PNG, JPEG and WebP metadata',
    edits: [['src/index.ts', "  'x-content-type-options': 'nosniff',\n", '']],
  },
  {
    name: 'bypass the avatar mutation rate limit',
    test: 'avatar uploads and deletes share an atomic per-account rate limit',
    edits: [['src/avatar.ts', '  if (wait) {', '  if (false) {']],
  },
  {
    name: 'skip the language same-origin check',
    test: 'locale refuses missing sessions, other origins and other methods',
    edits: [['src/locale.ts', 'if (!sameOrigin(request.headers, new URL(env.BETTER_AUTH_URL).origin))', 'if (false)']],
  },
  {
    name: 'accept any language value',
    test: 'locale refuses every other value and body, and keeps the choice',
    edits: [['src/locale.ts', "  if (Object.keys(body).join() !== 'locale') return undefined;\n", '']],
  },
  {
    name: 'let generic auth input set the language',
    test: 'locale cannot be set through generic sign-up or update-user input',
    edits: [['src/auth.ts', "locale: { type: 'string', required: false, input: false },\n      detectedLocale",
      "locale: { type: 'string', required: false },\n      detectedLocale"]],
  },
  {
    name: 'prefer the detected language over the choice',
    test: 'locale claim is the choice, else the detected language, else absent',
    edits: [['src/locale.ts', 'supportedLocale(user?.locale) ?? supportedLocale(user?.detectedLocale)',
      'supportedLocale(user?.detectedLocale) ?? supportedLocale(user?.locale)']],
  },
  {
    name: 'share the language with a client that has no profile scope',
    test: 'locale claim needs the profile scope or an explicit UserInfo request',
    edits: [['src/auth.ts', "scopes.includes('profile') || requestedClaims.includes('locale')", 'true']],
  },
  {
    name: 'overwrite the language choice at sign-in',
    test: 'each sign-in remembers the browser language, and only a supported one',
    edits: [['src/locale.ts', 'SET "detectedLocale" = ?1 WHERE', 'SET "detectedLocale" = ?1, "locale" = ?1 WHERE']],
  },
  {
    name: 'fail when a detected language cannot be stored',
    test: 'a detection that cannot be stored never fails the sign-in',
    edits: [['src/locale.ts', '  } catch {\n    // The previous value stays', '  } catch (error) {\n    throw error;\n    // The previous value stays']],
  },
  {
    name: 'claim a language the service has not saved',
    test: 'each state says what it should',
    pages: 'account-language-03',
    edits: [['pages/account.js', "    announce(t('Saving language…'));", "    showLanguage(wanted, account.detectedLocale);\n    announce(t('Saving language…'));"]],
  },
  {
    name: 'lose a page when its language cannot be looked up',
    test: 'a page is served in the chosen language',
    edits: [['src/locale.ts', 'supportedLocale(await preference()); } catch {}', 'supportedLocale(await preference()); } finally {}']],
  },
  {
    name: 'serve the browser language over the choice',
    test: 'a page is served in the chosen language',
    edits: [['src/locale.ts', "chosen ?? detectLocale(headers.get('accept-language'))", "detectLocale(headers.get('accept-language')) ?? chosen"]],
  },
  {
    name: 'show an untranslated page first',
    test: 'a page in another language is not seen in English first',
    pages: 'language',
    edits: [['pages/id.css', 'body{animation:unworded 4s step-end}', 'body{}']],
  },
  {
    name: 'workload replay receipt bypass',
    test: 'replay guard allows one concurrent exchange across isolates and refuses later retries across types',
    edits: [['src/workload-identity.ts', 'if (!receipt.success || receipt.meta.changes !== 1)',
      'if (!receipt.success)']],
  },
  {
    name: 'workload tenant allowlist bypass',
    test: 'tenant allowlist refuses a verified assertion for a different tenant',
    edits: [['src/workload-identity.ts', "  if (!allowed.tenants.includes(tenant)) return error('invalid_grant');", '']],
  },
  {
    name: 'workload assertion lifetime cap bypass',
    test: 'assertion lifetime cap refuses a valid signature over more than 300 seconds',
    edits: [['src/workload-identity.ts', ' || exp - iat > MAX_LIFETIME', '']],
  },
  {
    name: 'workload offline access bypass',
    test: 'offline_access is explicitly refused even if a registered row includes it',
    edits: [
      ['src/workload-identity.ts', "  if (requestedScopes.includes('offline_access')) return error('invalid_scope');", ''],
      ['src/workload-registry.ts', "value !== 'offline_access' && matches(value, scopeToken)", 'matches(value, scopeToken)'],
    ],
  },
  {
    name: 'workload private RSA JWK leak',
    test: 'JWKS publishes only public RSA fields alongside the live Ed25519 key',
    edits: [['src/workload-identity.ts', 'const { jwk } = active;',
      'const jwk = { ...active.jwk, d: JSON.parse(env.WORKLOAD_SIGNING_KEY).d };']],
  },
  {
    name: 'workload ID-JAG WIF class bypass',
    test: 'ID-JAG refuses a signed WIF class even for a valid user, actor and API target',
    edits: [['src/workload-identity.ts', "tokenClass !== undefined && tokenClass !== 'id_jag'",
      "tokenClass !== undefined && tokenClass !== 'id_jag' && tokenClass !== 'wif'"]],
  },
  {
    name: 'workload API and WIF allowlist overlap',
    test: 'API and Cloud WIF audience allowlists are disjoint at exchange',
    edits: [['src/workload-registry.ts',
      "  if (wifAudiences.some(value => resources.includes(value))) throw new Error('Overlapping workload allowlists');", '']],
  },
  {
    name: 'grant omni connect scopes to Workit CLI',
    test: 'cross-client isolation for Omni Connect',
    edits: [['clients.json', `"scopes": ["openid", "profile", "offline_access", "workit:read", "workit:write"],
    "grantTypes": ["authorization_code", "urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],`,
    `"scopes": ["openid", "profile", "offline_access", "workit:read", "workit:write", "omni:connect"],
    "grantTypes": ["authorization_code", "urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],`]],
  },
  {
    name: 'accept non-canonical or reserved Omni origins',
    test: 'omniResourceCommand validates canonical origins, enforces client allowlist, and keeps SQL scoped to op:omni',
    edits: [['src/oauth-resources.ts',
      "  if (url.protocol !== 'https:' || url.username || url.password || input !== url.origin || url.port === '0') {",
      "  if (url.username || url.password) {"]],
  },
  {
    name: 'issue Omni Connect access tokens longer than 300 seconds',
    test: 'Omni Connect device ceremony mints a 300s passkey',
    edits: [['src/oauth-resources.ts', 'export const omniAccessTokenTtl = 300;', 'export const omniAccessTokenTtl = 900;']],
  },
  {
    name: 'allow resourceless Omni Connect scope requests',
    test: 'cross-resource and resourceless isolation for Omni Connect',
    edits: [['src/omni-connect.ts',
      "  if (unique.length === 0) {\n    return { error: 'invalid_target', description: 'Omni scopes require a registered Omni resource' };\n  }",
      '  if (unique.length === 0) return null;']],
  },
  {
    name: 'allow multiple distinct target resources for Omni Connect scopes',
    test: 'Omni Connect enforces a single distinct target resource across GET, POST, and device authorization',
    edits: [['src/omni-connect.ts',
      '  if (unique.includes(userInfo) || unique.length !== 1) {',
      '  if (unique.includes(userInfo)) {']],
  },
  {
    name: 'follow redirects when fetching a CIMD document',
    test: 'one GET with no redirect, the CIMD agent and a deadline',
    edits: [
      ['src/cimd.ts', 'redirect: \'manual\'', 'redirect: \'follow\''],
    ],
  },
  {
    name: 'accept a non-200 CIMD document response',
    test: 'anything but a 200 JSON response fails closed',
    edits: [
      ['src/cimd.ts', 'if (response.status !== 200) {', 'if (response.status >= 400) {'],
    ],
  },
  {
    name: 'accept a CIMD document that is not application/json',
    test: 'anything but a 200 JSON response fails closed',
    edits: [
      ['src/cimd.ts', 'if (mediaType !== \'application/json\') {', 'if (!mediaType.includes(\'json\')) {'],
    ],
  },
  {
    name: 'trust Content-Length instead of counting CIMD body bytes',
    test: 'a document over 32 KiB is refused, by header or while streaming',
    edits: [
      ['src/cimd.ts', '      if (total > CIMD_MAX_DOCUMENT_BYTES) throw new CimdError(\'too_large\');\n', ''],
    ],
  },
  {
    name: 'ignore an oversized CIMD Content-Length',
    test: 'a document over 32 KiB is refused, by header or while streaming',
    edits: [
      ['src/cimd.ts', '(!/^\\d+$/.test(declared.trim()) || Number(declared) > CIMD_MAX_DOCUMENT_BYTES)', 'Number(declared) > Infinity'],
    ],
  },
  {
    name: 'never time out a CIMD document fetch',
    test: 'a slow server is cut off after three seconds',
    edits: [
      ['src/cimd.ts', 'setTimeout(() => controller.abort(), CIMD_FETCH_TIMEOUT_MS)', 'setTimeout(() => undefined, CIMD_FETCH_TIMEOUT_MS)'],
    ],
  },
  {
    name: 'leave the CIMD fetch timer running',
    test: 'a slow server is cut off after three seconds',
    edits: [
      ['src/cimd.ts', '    clearTimeout(timer);\n', ''],
    ],
  },
  {
    name: 'accept an http CIMD client_id',
    test: 'a CIMD client_id is a canonical public https URL with a path',
    edits: [
      ['src/cimd.ts', '!input.startsWith(\'https://\') || ', ''],
      ['src/cimd.ts', 'if (url.protocol !== \'https:\' || url.port', 'if (url.port'],
    ],
  },
  {
    name: 'accept an explicit port in a CIMD client_id',
    test: 'a CIMD client_id is a canonical public https URL with a path',
    edits: [
      ['src/cimd.ts', "url.port !== '' || url.search", 'url.search'],
    ],
  },
  {
    name: 'accept a non-canonical CIMD client_id',
    test: 'a CIMD client_id is a canonical public https URL with a path',
    edits: [
      ['src/cimd.ts', '  if (input !== `${url.origin}${url.pathname}`) return null;\n', ''],
    ],
  },
  {
    name: 'accept an IP address as a CIMD host',
    test: 'a CIMD client_id never names an address, an internal name or this service',
    edits: [
      ['src/cimd.ts', 'if (/^\\d+$/.test(tld) || RESERVED_TLDS.has(tld)) return false;', 'if (RESERVED_TLDS.has(tld)) return false;'],
    ],
  },
  {
    name: 'accept an internal name as a CIMD host',
    test: 'a CIMD client_id never names an address, an internal name or this service',
    edits: [
      ['src/cimd.ts', 'if (/^\\d+$/.test(tld) || RESERVED_TLDS.has(tld)) return false;', 'if (/^\\d+$/.test(tld)) return false;'],
    ],
  },
  {
    name: 'let a CIMD client_id name this service',
    test: 'a CIMD client_id never names an address, an internal name or this service',
    edits: [
      ['src/cimd.ts', 'return host !== DEFAULT_ID_HOST && host !== idHost(idOrigin);', 'return true;'],
    ],
  },
  {
    name: 'drop the CIMD cache lifetime floor',
    test: 'cache lifetime is held between one minute and one hour',
    edits: [
      ['src/cimd.ts', 'Math.max(CIMD_MIN_TTL, Number(match[1]))', 'Number(match[1])'],
    ],
  },
  {
    name: 'accept a CIMD document for another client_id',
    test: 'the document must be a JSON object naming exactly this client_id',
    edits: [
      ['src/cimd.ts', 'if (doc.client_id !== clientId || parseCimdClientId', 'if (parseCimdClientId'],
    ],
  },
  {
    name: 'rely only on the provider list of forbidden CIMD fields',
    test: 'every privileged or secret field is refused',
    edits: [
      ['src/cimd.ts', 'if (FORBIDDEN_FIELDS.has(field) || isForbiddenCimdClientMetadataField(field))', 'if (isForbiddenCimdClientMetadataField(field))'],
    ],
  },
  {
    name: 'let a CIMD client use private_key_jwt',
    test: 'every privileged or secret field is refused',
    edits: [
      ['src/cimd.ts', 'doc.token_endpoint_auth_method !== \'none\') {', '![\'none\', \'private_key_jwt\'].includes(String(doc.token_endpoint_auth_method))) {'],
    ],
  },
  {
    name: 'accept any grant type in a CIMD document',
    test: 'only the authorization code grant, with an optional refresh',
    edits: [
      ['src/cimd.ts', 'doc.grant_types.some(grant => !ALLOWED_GRANT_TYPES.has(grant))', 'false'],
    ],
  },
  {
    name: 'accept localhost and any http redirect for a CIMD client',
    test: 'redirect URIs are loopback IP literals or public https',
    edits: [
      ['src/cimd.ts', 'if (url.protocol === \'http:\') return url.hostname === \'127.0.0.1\' || url.hostname === \'[::1]\';', 'if (url.protocol === \'http:\') return true;'],
    ],
  },
  {
    name: 'accept a private https redirect for a CIMD client',
    test: 'redirect URIs are loopback IP literals or public https',
    edits: [
      ['src/cimd.ts', '  return url.protocol === \'https:\' && isPublicDnsHost(url.hostname, idOrigin);\n}', '  return url.protocol === \'https:\';\n}'],
    ],
  },
  {
    name: 'let a CIMD document choose its own scopes',
    test: 'a document cannot reach beyond the CIMD resources scopes',
    edits: [
      ['src/cimd.ts', 'const granted = cimdAllowedScopes.filter(allowed => asked.has(allowed));', 'const granted = [...asked];'],
    ],
  },
  {
    name: 'show a CIMD client name without its host',
    test: 'the name pages show is bound to the client host',
    edits: [
      ['src/cimd.ts', 'return rawName && rawName.toLowerCase() !== host ? `${rawName} (${host})` : host;', 'return rawName || host;'],
    ],
  },
  {
    name: 'let CIMD discovery take over a client another source owns',
    test: 'discovery matches CIMD URLs only and leaves other owners alone',
    edits: [
      ['src/cimd.ts', '      if (existing && existing.clientDiscoveryId !== CIMD_DISCOVERY_ID) return null;\n', ''],
    ],
  },
  {
    name: 'refresh a disabled CIMD client',
    test: 'a disabled CIMD client stays disabled and is not fetched again',
    edits: [
      ['src/cimd.ts', '      if (existing?.disabled) return existing;\n', ''],
    ],
  },
  {
    name: 'fetch a CIMD document on every lookup',
    test: 'consent is never skipped and a stored client is served from cache',
    edits: [
      ['src/cimd.ts', 'if (existing && started < cimdExpiresAt(existing)) {', 'if (false) {'],
    ],
  },
  {
    name: 'never link a CIMD client to the Omni Cloud MCP resource',
    test: 'a passkey user consents and the CIMD client gets a 300s EdDSA at',
    edits: [
      ['src/cimd.ts', '        await linkCimdResources(options.db, clientId);\n        return client;', '        return client;'],
    ],
  },
  {
    name: 'skip consent for CIMD clients',
    test: 'consent is never skipped and a stored client is served from cache',
    edits: [
      ['src/cimd.ts', '    skip_consent: false,\n', '    skip_consent: true,\n'],
    ],
  },
  {
    name: 'stop advertising Client ID Metadata Document support',
    test: 'discovery advertises CIMD and the attachment scopes',
    edits: [
      ['src/cimd.ts', 'discoveryMetadata: { client_id_metadata_document_supported: true },', 'discoveryMetadata: {},'],
    ],
  },
  {
    name: 'store the provider registration scopes instead of the CIMD document scopes',
    test: 'the stored scopes are the document scopes, on registration and on every refresh',
    edits: [
      ['src/cimd.ts', 'registerClientMetadataDocument(ctx, scopedOptions, {', 'registerClientMetadataDocument(ctx, provider.options, {'],
    ],
  },
  {
    name: 'store the server default scopes beside the CIMD document scopes',
    test: 'the stored scopes are the document scopes, on registration and on every refresh',
    edits: [
      ['src/cimd.ts', '          clientRegistrationDefaultScopes: documentScopes,\n', ''],
    ],
  },
  {
    name: 'ignore a CIMD supported auth methods list',
    test: 'a supported auth methods list must offer none and agree with the single method',
    edits: [
      ['src/cimd.ts', 'if (supportedMethods !== undefined && (', 'if (false && ('],
    ],
  },
  {
    name: 'accept a CIMD supported auth methods list without none',
    test: 'a supported auth methods list must offer none and agree with the single method',
    edits: [
      ['src/cimd.ts', ' || !supportedMethods.includes(\'none\')', ''],
    ],
  },
  {
    name: 'accept an empty entry in a CIMD supported auth methods list',
    test: 'a supported auth methods list must offer none and agree with the single method',
    edits: [
      ['src/cimd.ts', 'supportedMethods.some(method => !method)', 'false'],
    ],
  },
  {
    name: 'accept a shared-secret method beside none in a CIMD supported auth methods list',
    test: 'a supported auth methods list never names a shared-secret method',
    edits: [
      ['src/cimd.ts', ' ||\n      supportedMethods.some(method => FORBIDDEN_SHARED_SECRET_AUTH_METHODS.has(method))', ''],
    ],
  },
  {
    name: 'accept a CIMD supported auth methods list that is not a string array',
    test: 'a supported auth methods list must offer none and agree with the single method',
    edits: [
      ['src/cimd.ts', '(!stringArray(supportedMethods) || ', '(!Array.isArray(supportedMethods) || '],
    ],
  },
  {
    name: 'never add a missing link to a fresh CIMD client',
    test: 'a late seed or a lost link is recovered on retry without another fetch',
    edits: [
      ['src/cimd.ts', '          await linkCimdResources(options.db, clientId);\n          return existing;', '          return existing;'],
    ],
  },
  {
    name: 'trust a declared Content-Length while streaming a CIMD document',
    test: 'a falsely low Content-Length does not lift the streaming cap',
    edits: [
      ['src/cimd.ts', 'if (total > CIMD_MAX_DOCUMENT_BYTES) throw', 'if (declared === null && total > CIMD_MAX_DOCUMENT_BYTES) throw'],
    ],
  },
  {
    name: 'skip Omni scope binding on a CIMD client first request',
    test: 'the first request of an unseen CIMD client is bound',
    edits: [
      ['src/omni-connect.ts', 'if (cimd?.matches(clientId)) {', 'if (false) {'],
    ],
  },
  {
    name: 'let the provider fetch a refused CIMD document again',
    test: 'a document that cannot be used fails closed on every OAuth endpoint',
    edits: [
      ['src/omni-connect.ts', 'if (owned && !await cimd.resolve(ctx, clientId, existing)) {', 'if (owned && !await cimd.resolve(ctx, clientId, existing) && false) {'],
    ],
  },
  {
    name: 'bind a stored CIMD client against its expired row',
    test: 'an expired client is refreshed before the Omni scope binding runs',
    edits: [
      ['src/omni-connect.ts', 'const owned = !existing || existing.clientDiscoveryId === cimd.id;', 'const owned = !existing;'],
    ],
  },
  {
    name: 'let the provider refresh an expired CIMD client after a failed refresh',
    test: 'an expired client whose document is gone or refused gets invalid_client',
    edits: [
      ['src/omni-connect.ts', 'if (owned && !await cimd.resolve(ctx, clientId, existing)) {', 'if (owned && !await cimd.resolve(ctx, clientId, existing) && !existing) {'],
    ],
  },
  {
    name: 'resolve a seeded client through CIMD in the Omni scope binding',
    test: 'a seeded client is never taken over or refreshed by CIMD discovery',
    edits: [
      ['src/omni-connect.ts', 'const owned = !existing || existing.clientDiscoveryId === cimd.id;', 'const owned = true;'],
    ],
  },
  {
    name: 'seed the Omni Cloud MCP resource exclusively',
    test: 'a re-seed updates Omni Cloud MCP and keeps every CIMD client link',
    edits: [
      ['scripts/client-seed.ts', 'resource(identifier, name, accessTokenTtl, scopes, clientIds, false)),', 'resource(identifier, name, accessTokenTtl, scopes, clientIds, true)),'],
    ],
  },
  {
    name: 'omit the PRF capability hint from passkey registration',
    test: PRF_HINT_TEST,
    edits: [['src/auth.ts', PRF_HINT_LINE, '']],
  },
  {
    name: 'ask the authenticator to evaluate PRF during registration',
    test: PRF_HINT_TEST,
    edits: [['src/auth.ts', 'extensions: { prf: {} } as',
      'extensions: { prf: { eval: { first: new Uint8Array(32) } } } as']],
  },
  {
    name: 'accept any secret for a passkey service client',
    test: PASSKEY_CLIENT_AUTH_TEST,
    edits: [['src/passkey-lookup.ts', 'return stored !== null && matches ? clientId : null;',
      'return stored !== null ? clientId : null;']],
  },
  {
    name: 'accept a disabled passkey service client',
    test: PASSKEY_CLIENT_AUTH_TEST,
    edits: [['src/passkey-lookup.ts', "AND (disabled IS NULL OR disabled = 0) AND tokenEndpointAuthMethod = 'client_secret_basic'",
      "AND tokenEndpointAuthMethod = 'client_secret_basic'"]],
  },
  {
    name: 'accept a passkey service client of any authentication method',
    test: PASSKEY_CLIENT_AUTH_TEST,
    edits: [['src/passkey-lookup.ts', "AND (disabled IS NULL OR disabled = 0) AND tokenEndpointAuthMethod = 'client_secret_basic'",
      'AND (disabled IS NULL OR disabled = 0)']],
  },
  {
    name: 'answer a passkey lookup for an audience linked to another client',
    test: 'lookup answers only for an enabled audience linked to the authenticated client',
    edits: [['src/passkey-lookup.ts', 'AND link.clientId = ?2`', 'AND (link.clientId = ?2 OR 1)`']],
  },
  {
    name: 'answer a passkey lookup for a disabled audience',
    test: 'lookup answers only for an enabled audience linked to the authenticated client',
    edits: [['src/passkey-lookup.ts', 'WHERE resource.identifier = ?1 AND (resource.disabled IS NULL OR resource.disabled = 0)',
      'WHERE resource.identifier = ?1']],
  },
  {
    name: 'show the passkeys of a person who never consented to the client',
    test: PASSKEY_LOOKUP_404_TEST,
    edits: [['src/passkey-lookup.ts',
      '      AND EXISTS (SELECT 1 FROM oauthConsent WHERE clientId = ?3 AND userId = ?1)\n    ORDER BY', '    ORDER BY']],
  },
  {
    name: 'tell an unconsented person apart from an unknown one on lookup',
    test: PASSKEY_LOOKUP_404_TEST,
    edits: [['src/passkey-lookup.ts', 'if (!rows.results.length) return passkeyNotFound();',
      "if (!rows.results.length) return (await env.DB.prepare('SELECT 1 FROM passkey WHERE userId = ?').bind(sub).first())" +
        ' ? accessDenied() : passkeyNotFound();']],
  },
  {
    name: 'sign the passkey lookup proof as an access token',
    test: 'lookup returns the consented person active passkeys with a signed proof minted on first use',
    edits: [['src/passkey-lookup.ts', 'header: { typ: PASSKEY_LOOKUP_TYP },', "header: { typ: 'at+jwt' },"]],
  },
  {
    name: 'sign the passkey lookup proof with whatever key the JWKS holds',
    test: 'the lookup proof is signed with an EdDSA key even when the JWKS holds only another algorithm',
    edits: [['src/passkey-lookup.ts', "    signingAlgorithm: 'EdDSA',\n", '']],
  },
  {
    name: 'cap a credential ID at 512 characters instead of 1023 bytes',
    test: PASSKEY_LONG_CREDENTIAL_TEST,
    edits: [['src/passkey-lookup.ts', 'text.length > Math.ceil(maxBytes * 4 / 3)', 'text.length > 512']],
  },
  {
    name: 'accept a credential ID past 1023 bytes',
    test: PASSKEY_LOOKUP_REQUEST_TEST,
    edits: [['src/passkey-lookup.ts', 'bytes.length <= maxBytes && base64url(bytes)', 'base64url(bytes)'],
      ['src/passkey-lookup.ts', ' || text.length > Math.ceil(maxBytes * 4 / 3)', '']],
  },
  {
    name: 'accept a non-canonical credential ID spelling',
    test: PASSKEY_LOOKUP_REQUEST_TEST,
    edits: [['src/passkey-lookup.ts', ' && base64url(bytes) === text ? bytes : null', ' ? bytes : null']],
  },
  {
    name: 'write the counter of a person who never consented to the client',
    test: PASSKEY_COUNTER_404_TEST,
    edits: [['src/passkey-lookup.ts',
      '      AND EXISTS (SELECT 1 FROM oauthConsent WHERE clientId = ?5 AND userId = ?2)\n', '']],
  },
  {
    name: 'tell an unconsented person credential apart on a counter write',
    test: PASSKEY_COUNTER_404_TEST,
    edits: [['src/passkey-lookup.ts', 'return live?.live ? counterConflict() : passkeyNotFound();',
      "return (await env.DB.prepare('SELECT 1 FROM passkey WHERE userId = ?1 AND credentialID = ?2')" +
        '.bind(sub, credentialId).first()) ? counterConflict() : passkeyNotFound();']],
  },
  {
    name: 'write a counter without comparing the expected value',
    test: PASSKEY_COUNTER_CAS_TEST,
    edits: [['src/passkey-lookup.ts', 'AND credentialID = ?3 AND counter = ?4 AND ?1 > counter',
      'AND credentialID = ?3 AND ?4 IS NOT NULL AND ?1 > counter']],
  },
  {
    name: 'let a counter write stand still or move backward',
    test: PASSKEY_COUNTER_CAS_TEST,
    edits: [['src/passkey-lookup.ts', 'AND credentialID = ?3 AND counter = ?4 AND ?1 > counter',
      'AND credentialID = ?3 AND counter = ?4 AND ?1 IS NOT NULL']],
  },
  {
    name: 'accept a zero counter write',
    test: PASSKEY_COUNTER_REQUEST_TEST,
    edits: [['src/passkey-lookup.ts', '!isCounter(newCounter, 1)', '!isCounter(newCounter, 0)']],
  },
  {
    name: 'let a client linked to no enabled resource write counters',
    test: PASSKEY_COUNTER_REQUEST_TEST,
    edits: [['src/passkey-lookup.ts', 'WHERE link.clientId = ? AND', 'WHERE (link.clientId = ? OR 1) AND']],
  },
  {
    name: 'allow privileged alex:* scopes for CIMD clients',
    test: 'exact 35-scope Alex MCP allowlist, CIMD exclusions, client registration, and consent UI labels',
    edits: [
      ['src/oauth-resources.ts',
        'export const cimdAllowedScopes = [...new Set([...cimdDefaultScopes, ...alexMcpCimdScopes])];',
        'export const cimdAllowedScopes = [...new Set([...cimdDefaultScopes, ...alexMcpScopes])];'],
    ],
  },
  {
    name: 'default omitted CIMD document scope to all cimdAllowedScopes including alex:*',
    test: 'omitted-scope CIMD document reaches Omni Cloud MCP consent',
    edits: [
      ['src/cimd.ts',
        "  let scope = cimdDefaultScopes.join(' ');",
        "  let scope = cimdAllowedScopes.join(' ');"],
    ],
  },
  {
    name: 'let CIMD runtime binding accept privileged alex:* scopes',
    test: 'CIMD enforcement: opt-in only, non-privileged only, strict resource isolation, and no regression',
    edits: [
      ['src/alex-mcp.ts',
        '  const isCimd = client.clientDiscoveryId === CIMD_DISCOVERY_ID;\n  if (isCimd && requestedScopes.some(scope => !ALEX_CIMD_SCOPE_SET.has(scope))) {',
        '  const isCimd = client.clientDiscoveryId === CIMD_DISCOVERY_ID;\n  if (false && isCimd && requestedScopes.some(scope => !ALEX_CIMD_SCOPE_SET.has(scope))) {'],
    ],
  },
  {
    name: 'let CIMD clients link to non-opted-in Alex MCP instances',
    test: 'CIMD enforcement: opt-in only, non-privileged only, strict resource isolation, and no regression',
    edits: [
      ['src/alex-mcp.ts',
        '  if (isCimd) {\n    if (!metadata.allowCimd) {',
        '  if (isCimd) {\n    if (false && !metadata.allowCimd) {'],
    ],
  },
  {
    name: 'accept non-canonical or reserved Alex MCP resource URLs',
    test: 'alexResourceCommand validates canonical /mcp resources, scopes, owner, client allowlist, and D1 lifecycle',
    edits: [
      ['src/oauth-resources.ts',
        "  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||\n      url.port !== '' || url.pathname !== '/mcp' || input !== `${url.origin}/mcp`) {",
        '  if (url.username || url.password) {'],
    ],
  },
  {
    name: 'accept an explicit port in an Alex MCP resource URL',
    test: 'alexResourceCommand validates canonical /mcp resources, scopes, owner, client allowlist, and D1 lifecycle',
    edits: [
      ['src/oauth-resources.ts',
        "url.port !== '' || url.pathname !== '/mcp'",
        "url.port === '0' || url.pathname !== '/mcp'"],
    ],
  },
  {
    name: 'skip owner binding enforcement for Alex MCP resources',
    test: 'owner binding refuses non-owner across authorize, consent, device claim/approve, token, and malformed metadata',
    edits: [
      ['src/alex-mcp.ts',
        '  if (options.requireOwnerMatch && (!options.userId || options.userId !== metadata.ownerUserId)) {',
        '  if (false && options.requireOwnerMatch && (!options.userId || options.userId !== metadata.ownerUserId)) {'],
    ],
  },
  {
    name: 'skip owner binding on Alex MCP device claim/approve',
    test: 'owner binding refuses non-owner across authorize, consent, device claim/approve, token, and malformed metadata',
    edits: [
      ['src/device-authorization.ts',
        '      const failure = await checkAlexMcpDeviceDecision(\n        db, pending.oauthClientId ?? pending.clientId, pending.scope, resourceList(pending.resources), current.user.id,\n      );',
        '      const failure = null;'],
    ],
  },
  {
    name: 'allow retired/disabled Alex MCP instances at token exchange',
    test: 'retire immediately fails closed on authorize, device/code, in-flight exchanges, links, and stored tokens',
    edits: [
      ['src/alex-mcp.ts',
        "  if (row.disabled) {\n    return {\n      applies: true,\n      failure: { error: 'invalid_target', description: 'Requested Alex MCP resource is disabled' },\n    };\n  }",
        "  if (false && row.disabled) {\n    return {\n      applies: true,\n      failure: { error: 'invalid_target', description: 'Requested Alex MCP resource is disabled' },\n    };\n  }"],
    ],
  },
  {
    name: 'allow resourceless or multi-resource Alex MCP requests',
    test: 'negative scalar aud, cross-instance isolation, resourceless, multi-resource, and ungranted scope denial',
    edits: [
      ['src/alex-mcp.ts',
        "  if (unique.includes(userInfo) || unique.length !== 1) {\n    return {\n      applies: true,\n      failure: { error: 'invalid_target', description: 'Alex MCP scopes require exactly one target resource' },\n    };\n  }",
        "  if (unique.includes(userInfo)) {\n    return {\n      applies: true,\n      failure: { error: 'invalid_target', description: 'Alex MCP scopes require exactly one target resource' },\n    };\n  }"],
    ],
  },
  {
    name: 'allow mixing openid or omni scopes with alex:* scopes',
    test: 'negative scalar aud, cross-instance isolation, resourceless, multi-resource, and ungranted scope denial',
    edits: [
      ['src/alex-mcp.ts',
        '  if (requestedScopes.some(scope => !ALEX_SCOPE_SET.has(scope))) {',
        '  if (false && requestedScopes.some(scope => !ALEX_SCOPE_SET.has(scope))) {'],
    ],
  },
  {
    name: 'leave active tokens unrevoked when retiring an Alex MCP instance',
    test: 'retire immediately fails closed on authorize, device/code, in-flight exchanges, links, and stored tokens',
    edits: [
      ['scripts/alex-resource.ts',
        "      `UPDATE \"oauthAccessToken\" SET revoked = ${DB_NOW}\n        WHERE revoked IS NULL AND ${owned} AND ${jsonArrayContains('resources', identifier)};`,",
        '      `SELECT 1;`,'],
    ],
  },
  {
    name: 'issue Alex MCP access tokens longer than 300 seconds',
    test: 'alex-cli loopback PKCE S256 and RFC 8628 device grant mint scalar-aud 300s passkey',
    edits: [
      ['src/oauth-resources.ts',
        'export const alexMcpAccessTokenTtl = 300;',
        'export const alexMcpAccessTokenTtl = 900;'],
    ],
  },
  {
    name: 'use unqualified json_each(value, ...) when retiring Alex MCP verification rows',
    test: 'retire immediately fails closed on authorize, device/code, in-flight exchanges, links, and stored tokens',
    edits: [
      ['scripts/alex-resource.ts',
        "`EXISTS (SELECT 1 FROM json_each(\"verification\".\"value\", '${path}') AS je WHERE je.value = ${identifierSql}))`",
        "`EXISTS (SELECT 1 FROM json_each(value, '${path}') WHERE value = ${identifierSql}))`"],
    ],
  },
];

async function readReport(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}
/** Whether a test named `name` failed on its own assertion, by the mutation reporter's record. */
function killedBy(failed, name) {
  return Array.isArray(failed) && failed.some(test => typeof test?.name === 'string' && test.name.includes(name) &&
    Array.isArray(test.errors) && test.errors.includes('AssertionError'));
}

const project = process.cwd();
const vitest = 'node_modules/vitest/vitest.mjs';
const outputDir = resolve('.wrangler');
const concurrency = Math.trunc(Number(process.env.ID_MUTATION_CONCURRENCY || 4));
const workerCount = Math.min(4, Math.max(1, concurrency || 1));

async function createWorker(checkout) {
  const cwd = join(checkout, 'apps', 'id');
  await mkdir(cwd, { recursive: true });
  // The pages suite reads the CI workflow relative to apps/id, including when it is mutated.
  const workflow = resolve(cwd, CI_WORKFLOW);
  await mkdir(dirname(workflow), { recursive: true });
  await copyFile(resolve(project, CI_WORKFLOW), workflow);
  // Admission's checkout guard only looks for the marker, so no Git metadata is needed.
  await mkdir(join(checkout, '.git'));
  await mkdir(join(cwd, '.wrangler'));
  for (const entry of ['src', 'pages', 'test', 'scripts', 'migrations', 'patches', 'package.json',
    'tsconfig.json', 'vitest.config.ts', 'wrangler.toml', 'clients.json', 'PAGES-CONTRACT.md']) {
    await cp(join(project, entry), join(cwd, entry), { recursive: true });
  }
  // Keep dependency resolution local to this copy. Only the provider is writable here.
  const dependencies = join(cwd, 'node_modules');
  await mkdir(join(dependencies, '@better-auth'), { recursive: true });
  for (const entry of await readdir(join(project, 'node_modules'))) {
    if (entry.startsWith('.') || entry === '@better-auth') continue;
    await symlink(join(project, 'node_modules', entry), join(dependencies, entry));
  }
  for (const entry of await readdir(join(project, 'node_modules', '@better-auth'))) {
    const path = join('node_modules', '@better-auth', entry);
    if (path === PROVIDER) {
      await cp(join(project, path), join(cwd, path), { recursive: true, dereference: true });
    } else {
      await symlink(join(project, path), join(cwd, path));
    }
  }
  return cwd;
}

function runTests(cwd, files, mutation, report) {
  return new Promise(done => {
    execFile(process.execPath, [vitest, 'run', ...files, '-t', mutation.test,
      '--testTimeout', String(MUTATION_TEST_TIMEOUT_MS),
      '--reporter=default', '--reporter=./scripts/mutation-reporter.mjs'], {
      cwd, encoding: 'utf8', timeout: MUTATION_TIMEOUT_MS,
      env: { ...process.env, ID_TEST_WORKERS: '1', ID_MUTATION_REPORT: report,
        ...(mutation.pages ? { ID_PAGES_ONLY: mutation.pages } : {}) },
    }, (error, stdout, stderr) => {
      const status = error ? error.code : 0;
      done({ status, stdout, stderr, error: typeof status === 'number' ? undefined : error });
    });
  });
}

async function runMutation(cwd, checkout, { index, mutation, files }) {
  process.stdout.write(`Mutation check: ${mutation.name}.\n`);
  const originals = new Map();
  try {
    for (const [file, before, after] of mutation.edits) {
      const target = resolve(cwd, file);
      if (!target.startsWith(checkout + sep) || await realpath(target) !== target) {
        throw new Error(`Mutation target is outside the worker's private files: ${file}`);
      }
      const current = await readFile(target, 'utf8');
      if (!originals.has(target)) originals.set(target, current);
      if (current.split(before).length !== 2) throw new Error(`Ambiguous mutation in ${file}`);
      await replaceFile(target, current.replace(before, after));
    }
    // The reporter captures the names and error types without depending on console formatting.
    const stem = `mutation-${index + 1}`;
    const report = join(cwd, '.wrangler', `${stem}.json`);
    const result = await runTests(cwd, files, mutation, report);
    const output = `${result.stdout}\n${result.stderr}\n${result.error?.message ?? ''}`;
    await writeFile(join(outputDir, `${stem}.log`), output);
    const savedReport = join(outputDir, `${stem}.json`);
    try {
      await copyFile(report, savedReport);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await rm(savedReport, { force: true });
    }
    // Killed only by the named test's own assertion: another test failing proves nothing here.
    if (result.status !== 1 || !killedBy(await readReport(report), mutation.test)) {
      throw new Error(`${mutation.name}: survived or infrastructure failed; see ${stem}.log`);
    }
  } catch (error) {
    return error;
  } finally {
    // A failed restoration rejects this worker, so it cannot test another job on dirty files.
    for (const [file, original] of originals) await replaceFile(file, original);
  }
}

const selectedMutation = process.env.ID_MUTATION;
if (selectedMutation && !mutations.some(mutation => mutation.name === selectedMutation)) {
  throw new Error('Unknown mutation name');
}
// Collect once before editing any sources. Vitest otherwise imports every test file for
// every mutation, even though the existing name filter only runs a few tests.
const collected = spawnSync(process.execPath, [vitest, 'list', '--json'], {
  encoding: 'utf8', timeout: MUTATION_TIMEOUT_MS, env: { ...process.env, ID_TEST_WORKERS: '1' },
});
if (collected.status !== 0) {
  throw new Error(`Cannot collect mutation tests: ${collected.error?.message ?? collected.stderr}`);
}
const tests = JSON.parse(collected.stdout);

const jobs = [];
for (const [index, mutation] of mutations.entries()) {
  if (selectedMutation && mutation.name !== selectedMutation) continue;
  const pattern = new RegExp(mutation.test);
  // The JSON display separates suites with " > ". Vitest's name filter uses spaces.
  const files = [...new Set(tests.filter(({ name }) => pattern.test(name.replaceAll(' > ', ' ')))
    .map(({ file }) => relative(project, resolve(file))))];
  if (!files.length) throw new Error(`No tests match mutation "${mutation.name}"`);
  jobs.push({ index, mutation, files });
}

await mkdir(outputDir, { recursive: true });
const scratch = await realpath(await mkdtemp(join(tmpdir(), 'id-mut-workers-')));
let next = 0;
let killed = 0;
const failures = [];
try {
  const workers = Array.from({ length: Math.min(workerCount, jobs.length) }, async (_, index) => {
    const checkout = join(scratch, `w${index}`);
    const cwd = await createWorker(checkout);
    while (next < jobs.length) {
      const job = jobs[next++];
      const failure = await runMutation(cwd, checkout, job);
      if (failure) {
        // Keep running the other mutations so a failure cannot hide their results.
        failures[job.index] = failure;
      } else {
        killed++;
        process.stdout.write(`${job.mutation.name}: KILLED (assertion failed)\n`);
      }
    }
  });
  for (const result of await Promise.allSettled(workers)) {
    if (result.status === 'rejected') failures.push(result.reason);
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
process.stdout.write(`${killed}/${jobs.length} mutations killed\n`);
if (failures.length) {
  throw new AggregateError(failures.filter(Boolean), 'Mutation checks failed');
}
