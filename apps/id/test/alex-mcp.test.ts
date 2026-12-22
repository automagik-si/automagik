import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import clients from '../clients.json';
import {
  alexMcpAccessTokenTtl, alexMcpCimdScopes, alexMcpClientIds, alexMcpExecutionScopes, alexMcpPrivilegedScopes,
  alexMcpReadScopes, alexMcpResourceId, alexMcpResourceLinkId, alexMcpScopes, canonicalAlexMcpResource,
  cimdAllowedScopes, cimdDefaultScopes, cimdResources, identityResources, localDeviceResources, localDeviceScopes,
  managedResources, oauthResourceOptions, omniAttachmentScopes, validateAlexMcpOwner, validateAlexMcpScopes,
} from '../src/oauth-resources';
import { parseAlexResourceMetadata } from '../src/alex-mcp';
import { DEVICE_CODE_GRANT } from '../src/device-authorization';
import { SIGN_IN_METHOD_CLAIM } from '../src/sign-in-method';
import { alexResourceCommand, parseAlexResourceList, wranglerExecArgs } from '../scripts/alex-resource';
import { clientSeedSQL } from '../scripts/client-seed';
import { omniResourceCommand } from '../scripts/omni-resource';
import { ADMISSION_HEADER } from './admission';
import { SoftwareAuthenticator } from './authenticator';
import {
  desktop, digest, issuer, jsonOK, origin, p1aWorker, type Tokens, type WorkerResponse,
} from './brain-p1a';

const served = new Map<string, () => Response>();
const fetched: Request[] = [];
const id = p1aWorker({
  outbound: request => {
    const serve = served.get(request.url);
    if (!serve) return undefined;
    fetched.push(request);
    return serve();
  },
});

afterEach(() => {
  served.clear();
  fetched.length = 0;
});

const instanceA = 'https://a.example/mcp';
const instanceB = 'https://b.example/mcp';
const llm = 'https://llm.automagik.si';
const workit = 'https://workit.automagik.si';
const omniCloudMcp = 'https://omni.automagik.si/mcp';
const alex = { client_id: 'alex-cli', redirect_uri: 'http://127.0.0.1:54321/callback' };
const workitCli = { client_id: 'workit-cli', redirect_uri: 'http://127.0.0.1:54321/callback' };
const cimdClientId = 'https://mcp.example.com/oauth/client.json';
const cimdRedirect = 'http://127.0.0.1:54321/callback';
const pkceVerifier = 'alex-mcp-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz';
let testIpSeq = 1;
const nextIp = () => {
  const n = testIpSeq++;
  return `198.51.${100 + Math.floor(n / 200)}.${(n % 200) + 1}`;
};

type DeviceCodes = {
  device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string;
  expires_in: number; interval: number;
};

async function applySql(sql: string) {
  const db = await id.db();
  const statements = sql.split(';').map(statement => statement.trim()).filter(Boolean);
  await db.batch(statements.map(statement => db.prepare(statement)));
}

async function oauthError(response: WorkerResponse, status: number, error: string | readonly string[]) {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  const parsed = JSON.parse(body) as { error?: string };
  if (Array.isArray(error)) expect(error, body).toContain(parsed.error);
  else expect(parsed.error, body).toBe(error);
}

async function signupUser() {
  let userCookie = '';
  const capture = (response: WorkerResponse) => {
    const jar = new Map(userCookie.split('; ').filter(Boolean).map(pair => [pair.split('=')[0], pair]));
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(';')[0];
      jar.set(pair.split('=')[0], pair);
    }
    userCookie = [...jar.values()].join('; ');
  };
  const authenticator = new SoftwareAuthenticator();
  const regOptsRes = await id.request('/api/auth/passkey/generate-register-options', {
    session: false,
    headers: { [ADMISSION_HEADER]: await id.mintTicket() },
  });
  capture(regOptsRes);
  const options = await jsonOK<Parameters<SoftwareAuthenticator['register']>[0]>(regOptsRes);
  const verifyRes = await id.request('/api/auth/passkey/verify-registration', {
    session: false,
    headers: { cookie: userCookie },
    json: { response: authenticator.register(options, origin), createSession: true },
  });
  capture(verifyRes);
  await jsonOK(verifyRes);
  const session = await jsonOK<{ user: { id: string }; session: { id: string } }>(
    await id.request('/api/auth/get-session', { session: false, headers: { cookie: userCookie } }),
  );
  return { userId: session.user.id, sessionId: session.session.id, cookie: userCookie, authenticator };
}

const cimdDoc = (fields: Record<string, unknown> = {}) => ({
  client_id: cimdClientId,
  client_name: 'Example Alex MCP Client',
  redirect_uris: [cimdRedirect],
  ...fields,
});

const serveCimd = (body: unknown = cimdDoc(), headers: Record<string, string> = {}) =>
  served.set(cimdClientId, () => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  }));

const authorizeWithCookie = (cookie: string, params: Record<string, string | undefined> = {}) => {
  const query = new URLSearchParams({
    ...alex,
    response_type: 'code',
    state: 'alex-state',
    code_challenge: digest(pkceVerifier),
    code_challenge_method: 'S256',
    scope: 'alex:chat:read',
    resource: instanceA,
  });
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) query.delete(key);
    else query.set(key, value);
  }
  return id.request('/api/auth/oauth2/authorize?' + query.toString(), {
    session: false,
    headers: { cookie, 'cf-connecting-ip': nextIp() },
  });
};

const postAuthorizeWithCookie = (cookie: string, entries: Array<[string, string]>) => {
  const form = new URLSearchParams([
    ['client_id', alex.client_id],
    ['redirect_uri', alex.redirect_uri],
    ['response_type', 'code'],
    ['state', 'alex-post-state'],
    ['code_challenge', digest(pkceVerifier)],
    ['code_challenge_method', 'S256'],
    ...entries,
  ]);
  return id.request('/api/auth/oauth2/authorize', {
    session: false,
    form,
    headers: {
      cookie, accept: 'text/html', 'MF-Sec-Fetch-Mode': 'navigate', 'cf-connecting-ip': nextIp(),
    },
  });
};

const consentWithCookie = async (cookie: string, oauthQuery: string, accept = true, scope?: string) =>
  id.request('/api/auth/oauth2/consent', {
    session: false,
    headers: { cookie, 'cf-connecting-ip': nextIp() },
    json: { accept, oauth_query: oauthQuery, ...(scope !== undefined ? { scope } : {}) },
  });

const deviceCodeRequest = (fields: Record<string, string | undefined> = {}) => {
  const form: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    client_id: alex.client_id, scope: 'alex:chat:read', resource: instanceA, ...fields,
  })) {
    if (value !== undefined) form[key] = value;
  }
  return id.request('/api/auth/device/code', {
    session: false, form, headers: { 'cf-connecting-ip': nextIp() },
  });
};

const deviceDecideWithCookie = (cookie: string, action: 'claim' | 'approve' | 'deny', userCode: string) =>
  id.request(`/api/id/device/${action}`, {
    session: false,
    headers: { cookie },
    json: { user_code: userCode },
  });

const pollDeviceNow = async (codes: DeviceCodes, extra: Record<string, string> = {}) => {
  await (await id.db()).prepare('UPDATE deviceCode SET lastPolledAt = NULL WHERE deviceCode = ?')
    .bind(codes.device_code).run();
  return id.request('/api/auth/oauth2/token', {
    session: false,
    form: { grant_type: DEVICE_CODE_GRANT, client_id: alex.client_id, device_code: codes.device_code, ...extra },
  });
};

async function expectAlexJwt(
  accessToken: string,
  { audience, sub, clientId, scope }: { audience: string; sub: string; clientId: string; scope: string },
) {
  const header = decodeProtectedHeader(accessToken);
  expect(Object.keys(header).sort()).toEqual(['alg', 'kid', 'typ']);
  expect(header).toMatchObject({ alg: 'EdDSA', typ: 'at+jwt' });
  expect(typeof header.kid === 'string' && header.kid.length > 0).toBe(true);
  const { payload } = await jwtVerify(accessToken, await id.jwks(), {
    issuer, audience, typ: 'at+jwt', algorithms: ['EdDSA'],
  });
  expect(typeof payload.aud).toBe('string');
  expect(payload.aud).toBe(audience);
  expect(payload.iss).toBe(issuer);
  expect(payload.sub).toBe(sub);
  expect(payload.client_id).toBe(clientId);
  expect(payload.azp).toBe(clientId);
  expect(payload.scope).toBe(scope);
  expect(payload.jti).toMatch(/^[\x21-\x7e]{32}$/);
  expect(typeof payload.iat).toBe('number');
  expect(typeof payload.exp).toBe('number');
  expect(payload.exp! - payload.iat!).toBeGreaterThan(0);
  expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(300);
  expect(payload.amr).toEqual(['webauthn']);
  expect(payload[SIGN_IN_METHOD_CLAIM]).toBe('passkey');
  return payload;
}

test('exact 35-scope Alex MCP allowlist, CIMD exclusions, client registration, and consent UI labels', async () => {
  expect(alexMcpReadScopes).toEqual([
    'alex:chat:read',
    'alex:identity:read',
    'alex:jobs:read',
    'alex:mounts:read',
    'alex:telemetry:read',
    'alex:telemetry:voice:read',
    'alex:telemetry:waves:read',
  ]);
  expect(alexMcpExecutionScopes).toEqual([
    'alex:boletim:build',
    'alex:boletim:read',
    'alex:boletim:review',
    'alex:chat:cancel',
    'alex:chat:send',
    'alex:datasets:read',
    'alex:datasets:write',
    'alex:guard:propose',
    'alex:guard:read',
    'alex:identity:preview',
    'alex:jobs:cancel',
    'alex:judge:read',
    'alex:judge:run',
    'alex:labels:read',
    'alex:labels:write',
    'alex:ontology:read',
    'alex:ontology:write',
    'alex:simworld:read',
    'alex:simworld:run',
  ]);
  expect(alexMcpPrivilegedScopes).toEqual([
    'alex:deploy:apply',
    'alex:deploy:plan',
    'alex:deploy:read',
    'alex:deploy:rollback',
    'alex:fleet:control',
    'alex:fleet:read',
    'alex:guard:write',
    'alex:identity:write',
    'alex:mounts:write',
  ]);

  expect(alexMcpReadScopes).toHaveLength(7);
  expect(alexMcpExecutionScopes).toHaveLength(19);
  expect(alexMcpPrivilegedScopes).toHaveLength(9);
  expect(alexMcpCimdScopes).toHaveLength(26);
  expect(alexMcpScopes).toHaveLength(35);
  expect(new Set(alexMcpScopes).size).toBe(35);

  expect(alexMcpClientIds).toEqual(['alex-cli']);
  expect(alexMcpAccessTokenTtl).toBe(300);
  expect(oauthResourceOptions.scopes).toEqual(expect.arrayContaining(alexMcpScopes));
  expect(oauthResourceOptions.enforcePerClientResources).toBe(true);
  expect(cimdAllowedScopes).toEqual(expect.arrayContaining(alexMcpCimdScopes));
  for (const privileged of alexMcpPrivilegedScopes) {
    expect(cimdAllowedScopes).not.toContain(privileged);
  }

  expect(clients.filter(client => client.scopes?.some(scope => scope.startsWith('alex:'))).map(client => client.clientId))
    .toEqual(['alex-cli']);
  const alexClient = clients.find(client => client.clientId === 'alex-cli')!;
  expect(alexClient.scopes).toEqual(expect.arrayContaining(alexMcpScopes));
  expect(localDeviceScopes.filter(scope => scope.startsWith('alex:'))).toEqual([]);
  expect(identityResources.flatMap(r => r.scopes).filter(scope => scope.startsWith('alex:'))).toEqual([]);
  expect(managedResources.flatMap(r => r.scopes).filter(scope => scope.startsWith('alex:'))).toEqual([]);
  expect(cimdResources.flatMap(r => r.scopes).filter(scope => scope.startsWith('alex:'))).toEqual([]);

  // Verify consent page UI defines human-readable labels for every one of the 35 alex:* scopes.
  const idJs = readFileSync(resolve(process.cwd(), 'pages/id.js'), 'utf8');
  for (const scope of alexMcpScopes) {
    const escaped = scope.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = idJs.match(new RegExp(`'${escaped}'\\s*:\\s*\\[t\\('([^']+)'\\),\\s*t\\('([^']+)'\\)\\]`));
    expect(match, `missing consent label for ${scope}`).not.toBeNull();
    expect(match![1].toLowerCase()).not.toContain(scope);
    if (alexMcpPrivilegedScopes.includes(scope)) {
      expect(match![1], scope).toContain('(privileged)');
    }
  }
});

test('alexResourceCommand validates canonical /mcp resources, scopes, owner, client allowlist, and D1 lifecycle', async () => {
  for (const valid of [
    instanceA,
    instanceB,
    'https://sub.alex.example.org/mcp',
  ]) {
    expect(canonicalAlexMcpResource(valid), valid).toBe(valid);
  }
  expect(alexMcpResourceId(instanceA)).toBe(`op:alex:${instanceA}`);
  expect(alexMcpResourceLinkId('alex-cli', instanceA)).toBe(`op:alex:alex-cli:${instanceA}`);

  const rejectedResources = [
    '', ' ', ` ${instanceA}`, `${instanceA} `, `${instanceA}\n`,
    'http://a.example/mcp', 'ftp://a.example/mcp',
    'https://a.example', 'https://a.example/', 'https://a.example/mcp/', 'https://a.example/mcp2',
    'https://a.example/api/mcp', 'https://a.example/mcp?a=1', 'https://a.example/mcp#frag',
    'https://A.Example/mcp', 'https://a.example:443/mcp', 'https://a.example:8443/mcp', 'https://a.example:0/mcp',
    'https://user:pass@a.example/mcp', 'https://@a.example/mcp',
    'https://a.example/./mcp', 'https://a.example/../mcp', 'https://a.example/%6dcp', 'https://a.example/m\\cp',
    'https://127.0.0.1/mcp', 'https://127.0.0.1:8443/mcp', 'https://10.0.0.1/mcp',
    'https://[::1]/mcp', 'https://[2001:db8::1]/mcp',
    'https://localhost/mcp', 'https://sub.localhost/mcp', 'https://a.local/mcp', 'https://a.internal/mcp',
    'https://a.invalid/mcp', 'https://a.localdomain/mcp', 'https://a.test/mcp', 'https://singlelabel/mcp',
    'https://a.example./mcp',
    'https://id.automagik.si/mcp', 'https://id.automagik.si:8443/mcp',
    'https://llm.automagik.si/mcp', 'https://workit.automagik.si/mcp', omniCloudMcp,
    origin + '/mcp', localDeviceResources[0].identifier,
  ];
  for (const bad of rejectedResources) {
    expect(canonicalAlexMcpResource(bad), bad).toBeNull();
    expect(() => alexResourceCommand([
      '--local', 'add', bad, '--owner', 'user-1', '--scopes', 'alex:chat:read',
    ]), `add ${bad}`).toThrow('Enter a canonical HTTPS Alex MCP resource ending in /mcp');
    expect(() => alexResourceCommand([
      '--local', 'update', bad, '--scopes', 'alex:chat:read',
    ]), `update ${bad}`).toThrow('Enter a canonical HTTPS Alex MCP resource ending in /mcp');
    expect(() => alexResourceCommand(['--remote', 'retire', bad]), `retire ${bad}`)
      .toThrow('Enter a canonical HTTPS Alex MCP resource ending in /mcp');
    expect(() => alexResourceCommand(['--remote', 'disable', bad]), `disable ${bad}`)
      .toThrow('Enter a canonical HTTPS Alex MCP resource ending in /mcp');
    expect(() => alexResourceCommand(['--local', 'unlink', bad, 'alex-cli']), `unlink ${bad}`)
      .toThrow('Enter a canonical HTTPS Alex MCP resource ending in /mcp');
  }

  // Custom --id-origin and BETTER_AUTH_URL collision detection.
  expect(canonicalAlexMcpResource('https://id.custom.example/mcp', 'https://id.custom.example')).toBeNull();
  expect(canonicalAlexMcpResource('https://id.custom.example:8443/mcp', 'https://id.custom.example/api/auth')).toBeNull();
  expect(() => alexResourceCommand([
    '--local', 'add', 'https://id.custom.example/mcp', '--owner', 'user-1', '--scopes', 'alex:chat:read',
    '--id-origin', 'https://id.custom.example',
  ])).toThrow('Enter a canonical HTTPS Alex MCP resource ending in /mcp');
  expect(() => alexResourceCommand([
    '--local', 'add', 'https://id.custom.example/mcp', '--owner', 'user-1', '--scopes', 'alex:chat:read',
  ], { BETTER_AUTH_URL: 'https://id.custom.example/api/auth' }))
    .toThrow('Enter a canonical HTTPS Alex MCP resource ending in /mcp');

  // Scope and owner validation.
  expect(validateAlexMcpScopes([])).toBeNull();
  expect(validateAlexMcpScopes('alex:chat:read')).toBeNull();
  expect(validateAlexMcpScopes(['alex:chat:read', 'alex:chat:read'])).toBeNull();
  expect(validateAlexMcpScopes(['alex:unknown'])).toBeNull();
  expect(validateAlexMcpScopes(['openid'])).toBeNull();
  expect(validateAlexMcpScopes(['omni:connect'])).toBeNull();
  expect(validateAlexMcpScopes(['alex:chat:read', 'alex:jobs:read'])).toEqual(['alex:chat:read', 'alex:jobs:read']);

  expect(validateAlexMcpOwner('')).toBeNull();
  expect(validateAlexMcpOwner(' ')).toBeNull();
  expect(validateAlexMcpOwner(' user-1')).toBeNull();
  expect(validateAlexMcpOwner('user 1')).toBeNull();
  expect(validateAlexMcpOwner('user\n1')).toBeNull();
  expect(validateAlexMcpOwner('a'.repeat(129))).toBeNull();
  expect(validateAlexMcpOwner('a'.repeat(128))).toBe('a'.repeat(128));
  expect(validateAlexMcpOwner('user_123-abc')).toBe('user_123-abc');

  for (const badScopes of ['', 'alex:unknown', 'alex:chat:read,alex:chat:read', 'openid,alex:chat:read']) {
    expect(() => alexResourceCommand([
      '--local', 'add', instanceA, '--owner', 'user-1', '--scopes', badScopes,
    ]), `scopes ${badScopes}`).toThrow('Enter a non-empty unique list of allowed alex:* scopes');
  }
  for (const badOwner of ['', ' ', ' user-1', 'user 1', 'user\x001', 'x'.repeat(129)]) {
    expect(() => alexResourceCommand([
      '--local', 'add', instanceA, '--owner', badOwner, '--scopes', 'alex:chat:read',
    ]), `owner ${badOwner}`).toThrow('Enter a valid Alex MCP owner user ID');
  }
  for (const badClient of ['automagik-desktop', 'workit-cli', 'workit-mcp', 'omni-device', 'unknown', '']) {
    expect(() => alexResourceCommand([
      '--local', 'add', instanceA, '--owner', 'user-1', '--scopes', 'alex:chat:read', '--client', badClient,
    ]), `add client ${badClient}`).toThrow('Client is not allowed for Alex MCP resources');
    expect(() => alexResourceCommand(['--local', 'unlink', instanceA, badClient]), `unlink client ${badClient}`)
      .toThrow('Client is not allowed for Alex MCP resources');
  }
  for (const badArgs of [
    [], ['--staging', 'list'], ['--local'], ['--local', 'list', 'extra'],
    ['--local', 'add', instanceA],
    ['--local', 'add', instanceA, '--owner', 'user-1'],
    ['--local', 'add', instanceA, '--scopes', 'alex:chat:read'],
    ['--local', 'add', instanceA, '--owner', 'user-1', '--scopes', 'alex:chat:read', '--client', 'alex-cli', '--no-client'],
    ['--local', 'add', instanceA, '--owner', 'user-1', '--scopes', 'alex:chat:read', '--no-cimd'],
    ['--local', 'add', instanceA, '--owner', '--no-client', '--scopes', 'alex:chat:read'],
    ['--local', 'add', instanceA, '--owner', 'user-1', '--scopes', '--allow-cimd'],
    ['--local', 'add', instanceA, '--owner', 'user-1', '--scopes', 'alex:chat:read', '--client', '--allow-cimd'],
    ['--local', 'add', instanceA, '--owner', 'user-1', '--scopes', 'alex:chat:read', '--id-origin', '--allow-cimd'],
    ['--local', 'add', instanceA, '--owner', 'user-1', '--scopes', 'alex:chat:read', '--client'],
    ['--local', 'add', instanceA, '--owner', 'user-1', '--scopes', 'alex:chat:read', '--id-origin'],
    ['--local', 'update', instanceA],
    ['--local', 'update', instanceA, '--scopes', 'alex:chat:read', '--allow-cimd', '--no-cimd'],
    ['--local', 'update', instanceA, '--scopes', '--allow-cimd'],
    ['--local', 'update', instanceA, '--scopes', 'alex:chat:read', '--owner', '--allow-cimd'],
    ['--local', 'update', instanceA, '--scopes', 'alex:chat:read', '--client', '--allow-cimd'],
    ['--local', 'update', instanceA, '--scopes', 'alex:chat:read', '--id-origin', '--allow-cimd'],
    // Interleaved missing option values before --id-origin <origin> must fail closed in one pass.
    ['--local', 'add', instanceA, '--scopes', 'alex:chat:read', '--owner', '--id-origin', 'https://id.custom.example', 'user-1'],
    ['--local', 'update', instanceA, '--scopes', 'alex:chat:read', '--owner', '--id-origin', 'https://id.custom.example', 'user-1'],
    ['--local', 'add', instanceA, '--owner', 'user-1', '--scopes', '--id-origin', 'https://id.custom.example', 'alex:chat:read'],
    ['--local', 'update', instanceA, '--owner', 'user-1', '--scopes', '--id-origin', 'https://id.custom.example', 'alex:chat:read'],
    ['--local', 'add', instanceA, '--owner', 'user-1', '--scopes', 'alex:chat:read', '--client', '--id-origin', 'https://id.custom.example', 'alex-cli'],
    ['--local', 'list', '--owner', 'user-1'],
    ['--local', 'retire', instanceA, '--allow-cimd'],
    ['--local', 'unlink', instanceA, 'alex-cli', '--owner', 'user-1'],
    ['--local', 'add', instanceA, '--owner', 'user-1', '--scopes', 'alex:chat:read', '--unknown'],
    ['--local', 'retire'], ['--local', 'unlink', instanceA], ['--local', 'delete', instanceA],
  ]) {
    expect(() => alexResourceCommand(badArgs), JSON.stringify(badArgs)).toThrow('Usage:');
  }

  // Valid control cases: --id-origin accepted in any position around complete option pairs.
  const trailingOriginUpdate = alexResourceCommand([
    '--local', 'update', instanceA, '--scopes', 'alex:chat:read', '--owner', 'user-1',
    '--id-origin', 'https://id.custom.example',
  ]);
  expect(trailingOriginUpdate.ownerUserId).toBe('user-1');
  expect(trailingOriginUpdate.scopes).toEqual(['alex:chat:read']);
  const leadingOriginAdd = alexResourceCommand([
    '--local', '--id-origin', 'https://id.custom.example', 'add', instanceA,
    '--owner', 'user-1', '--scopes', 'alex:chat:read',
  ]);
  expect(leadingOriginAdd.resource).toBe(instanceA);
  expect(() => alexResourceCommand([
    '--local', '--id-origin', 'https://id.custom.example', 'add', 'https://id.custom.example/mcp',
    '--owner', 'user-1', '--scopes', 'alex:chat:read',
  ])).toThrow('Enter a canonical HTTPS Alex MCP resource ending in /mcp');

  // Wrangler execution arguments and output validation.
  const listSql = alexResourceCommand(['--remote', 'list']).sql;
  const addCmd = alexResourceCommand([
    '--local', 'add', instanceA, '--owner', 'user-1', '--scopes', 'alex:chat:read,alex:jobs:read',
  ]);
  expect(wranglerExecArgs('--remote', 'list', listSql)).toEqual([
    'x', '--no-install', 'wrangler', 'd1', 'execute', 'DB', '--remote',
    '--config', 'wrangler.local.toml', '--json', '--command', listSql,
  ]);
  expect(wranglerExecArgs('--remote', 'add', addCmd.sql, '/var/tmp/alex-resource.sql')).toEqual([
    'x', '--no-install', 'wrangler', 'd1', 'execute', 'DB', '--remote',
    '--config', 'wrangler.local.toml', '--json', '--file', '/var/tmp/alex-resource.sql',
  ]);
  expect(() => parseAlexResourceList(JSON.stringify([{
    results: [{ 'Total queries executed': 1 }], success: true,
  }]))).toThrow('Invalid Wrangler list output');

  // Execute add, update, unlink, retire/disable, and list against real D1.
  const db = await id.db();
  await db.prepare(`INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
    VALUES ('user-1', 'User One', 'u1@id.invalid', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
           ('user-2', 'User Two', 'u2@id.invalid', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
  await applySql(addCmd.sql);

  const listQuery = () => db.prepare(listSql).all<{
    id: string; identifier: string; name: string; accessTokenTtl: number;
    allowedScopes: string; disabled: number; metadata: string | null; clientIds: string;
  }>();
  const initialRows = (await listQuery()).results;
  expect(initialRows).toEqual([{
    id: `op:alex:${instanceA}`,
    identifier: instanceA,
    name: 'Alex MCP (a.example)',
    accessTokenTtl: 300,
    allowedScopes: JSON.stringify(['alex:chat:read', 'alex:jobs:read']),
    disabled: 0,
    metadata: JSON.stringify({ kind: 'alex-mcp', ownerUserId: 'user-1', allowCimd: false }),
    clientIds: JSON.stringify(['alex-cli']),
  }]);
  expect(parseAlexResourceList(JSON.stringify([{ results: initialRows }]))).toEqual(initialRows);

  // CIMD-only registration (--no-client --allow-cimd) creates no pre-registered client link.
  await applySql(alexResourceCommand([
    '--local', 'add', instanceB, '--owner', 'user-2', '--scopes', 'alex:chat:read', '--no-client', '--allow-cimd',
  ]).sql);
  expect((await listQuery()).results.find(r => r.identifier === instanceB)).toEqual({
    id: `op:alex:${instanceB}`,
    identifier: instanceB,
    name: 'Alex MCP (b.example)',
    accessTokenTtl: 300,
    allowedScopes: JSON.stringify(['alex:chat:read']),
    disabled: 0,
    metadata: JSON.stringify({ kind: 'alex-mcp', ownerUserId: 'user-2', allowCimd: true }),
    clientIds: '[]',
  });

  // Update scopes only preserves existing metadata; update --allow-cimd / --owner updates metadata cleanly.
  await applySql(alexResourceCommand([
    '--local', 'update', instanceA, '--scopes', 'alex:chat:read,alex:chat:send',
  ]).sql);
  expect((await listQuery()).results.find(r => r.identifier === instanceA)).toMatchObject({
    allowedScopes: JSON.stringify(['alex:chat:read', 'alex:chat:send']),
    metadata: JSON.stringify({ kind: 'alex-mcp', ownerUserId: 'user-1', allowCimd: false }),
  });
  await applySql(alexResourceCommand([
    '--local', 'update', instanceA, '--scopes', 'alex:chat:read', '--allow-cimd',
  ]).sql);
  expect(parseAlexResourceMetadata((await listQuery()).results.find(r => r.identifier === instanceA)!.metadata)).toEqual({
    kind: 'alex-mcp', ownerUserId: 'user-1', allowCimd: true,
  });

  // Seeded / op:omni resources are never touched by add, update, unlink, or retire.
  const seedTarget = 'https://seeded-alex.example/mcp';
  await db.prepare(`INSERT INTO oauthResource (id, identifier, name, accessTokenTtl, allowedScopes, disabled, metadata)
    VALUES ('seed:alex-custom', ?1, 'Seeded', 900, '["openid"]', 0, '{"keep":true}')`).bind(seedTarget).run();
  await db.prepare(`INSERT INTO oauthClientResource (id, clientId, resourceId)
    VALUES ('seed:alex-cli:custom', 'alex-cli', ?1)`).bind(seedTarget).run();
  await applySql(alexResourceCommand([
    '--local', 'add', seedTarget, '--owner', 'user-1', '--scopes', 'alex:chat:read',
  ]).sql);
  await applySql(alexResourceCommand([
    '--local', 'update', seedTarget, '--scopes', 'alex:jobs:read', '--owner', 'user-2',
  ]).sql);
  await applySql(alexResourceCommand(['--local', 'unlink', seedTarget, 'alex-cli']).sql);
  await applySql(alexResourceCommand(['--local', 'retire', seedTarget]).sql);
  expect(await db.prepare('SELECT id, name, accessTokenTtl, allowedScopes, disabled, metadata FROM oauthResource WHERE identifier = ?')
    .bind(seedTarget).first()).toEqual({
    id: 'seed:alex-custom', name: 'Seeded', accessTokenTtl: 900,
    allowedScopes: '["openid"]', disabled: 0, metadata: '{"keep":true}',
  });
  expect((await db.prepare('SELECT id FROM oauthClientResource WHERE resourceId = ?').bind(seedTarget).all()).results)
    .toEqual([{ id: 'seed:alex-cli:custom' }]);
});

test('alex-cli loopback PKCE S256 and RFC 8628 device grant mint scalar-aud 300s passkey at+jwt', async () => {
  const userA = await signupUser();
  await applySql(alexResourceCommand([
    '--local', 'add', instanceA, '--owner', userA.userId,
    '--scopes', 'alex:chat:read,alex:chat:send,alex:deploy:read',
  ]).sql);

  // 1. Loopback PKCE S256 (GET /oauth2/authorize -> /oauth2/consent -> /oauth2/token).
  const consentRedirect = await id.redirect(await authorizeWithCookie(userA.cookie, {
    scope: 'alex:chat:read alex:deploy:read',
    resource: instanceA,
  }));
  expect(consentRedirect.pathname).toBe('/consent');
  const callbackRedirect = await id.redirect(await consentWithCookie(userA.cookie, consentRedirect.search.slice(1)));
  expect(callbackRedirect.origin + callbackRedirect.pathname).toBe(alex.redirect_uri);
  const authCode = callbackRedirect.searchParams.get('code')!;
  expect(authCode).toBeTruthy();

  const pkceTokens = await jsonOK<Tokens>(await id.request('/api/auth/oauth2/token', {
    session: false,
    form: {
      grant_type: 'authorization_code',
      ...alex,
      code: authCode,
      code_verifier: pkceVerifier,
      resource: instanceA,
    },
  }));
  expect(pkceTokens.expires_in).toBe(300);
  expect(pkceTokens.scope).toBe('alex:chat:read alex:deploy:read');
  expect(pkceTokens).not.toHaveProperty('id_token');
  expect(pkceTokens).not.toHaveProperty('refresh_token');
  await expectAlexJwt(pkceTokens.access_token, {
    audience: instanceA,
    sub: userA.userId,
    clientId: 'alex-cli',
    scope: 'alex:chat:read alex:deploy:read',
  });

  // 2. POST /oauth2/authorize with duplicate identical resource also works and stays scalar aud.
  await (await id.db()).prepare('DELETE FROM oauthConsent').run();
  const postRes = await postAuthorizeWithCookie(userA.cookie, [
    ['scope', 'alex:chat:send'],
    ['resource', instanceA],
    ['resource', instanceA],
  ]);
  expect(postRes.status).toBe(302);
  const postConsent = new URL(postRes.headers.get('location')!, origin);
  expect(postConsent.pathname).toBe('/consent');
  const postCallback = await id.redirect(await consentWithCookie(userA.cookie, postConsent.search.slice(1)));
  const postTokens = await jsonOK<Tokens>(await id.request('/api/auth/oauth2/token', {
    session: false,
    form: {
      grant_type: 'authorization_code',
      ...alex,
      code: postCallback.searchParams.get('code')!,
      code_verifier: pkceVerifier,
    },
  }));
  await expectAlexJwt(postTokens.access_token, {
    audience: instanceA,
    sub: userA.userId,
    clientId: 'alex-cli',
    scope: 'alex:chat:send',
  });

  // 3. RFC 8628 device grant (/device/code -> /api/id/device/claim -> /api/id/device/approve -> /oauth2/token).
  const codes = await jsonOK<DeviceCodes>(await deviceCodeRequest({
    scope: 'alex:chat:read alex:chat:send',
    resource: instanceA,
  }));
  expect(await jsonOK(await deviceDecideWithCookie(userA.cookie, 'claim', codes.user_code))).toMatchObject({
    user_code: codes.user_code,
    client_id: 'alex-cli',
    client_name: 'Alex CLI',
    scope: 'alex:chat:read alex:chat:send',
    resource: instanceA,
    resource_names: [instanceA],
  });
  expect(await jsonOK(await deviceDecideWithCookie(userA.cookie, 'approve', codes.user_code))).toEqual({ success: true });
  const deviceTokens = await jsonOK<Tokens>(await pollDeviceNow(codes));
  expect(deviceTokens.expires_in).toBe(300);
  expect(deviceTokens.scope).toBe('alex:chat:read alex:chat:send');
  expect(deviceTokens).not.toHaveProperty('id_token');
  expect(deviceTokens).not.toHaveProperty('refresh_token');
  await expectAlexJwt(deviceTokens.access_token, {
    audience: instanceA,
    sub: userA.userId,
    clientId: 'alex-cli',
    scope: 'alex:chat:read alex:chat:send',
  });
});

test('negative scalar aud, cross-instance isolation, resourceless, multi-resource, and ungranted scope denial', async () => {
  const userA = await signupUser();
  await applySql(alexResourceCommand([
    '--local', 'add', instanceA, '--owner', userA.userId, '--scopes', 'alex:chat:read',
  ]).sql);
  await applySql(alexResourceCommand([
    '--local', 'add', instanceB, '--owner', userA.userId, '--scopes', 'alex:jobs:read', '--no-client',
  ]).sql);
  const omniOrigin = 'https://omni.example.com';
  await applySql(omniResourceCommand(['--local', 'add', omniOrigin]).sql);

  // 1. Token for instanceA fails audience verification against instanceB.
  const consentRedirect = await id.redirect(await authorizeWithCookie(userA.cookie, {
    scope: 'alex:chat:read', resource: instanceA,
  }));
  const callbackRedirect = await id.redirect(await consentWithCookie(userA.cookie, consentRedirect.search.slice(1)));
  const tokensA = await jsonOK<Tokens>(await id.request('/api/auth/oauth2/token', {
    session: false,
    form: {
      grant_type: 'authorization_code', ...alex,
      code: callbackRedirect.searchParams.get('code')!, code_verifier: pkceVerifier, resource: instanceA,
    },
  }));
  await expect(jwtVerify(tokensA.access_token, await id.jwks(), {
    issuer, audience: instanceB, typ: 'at+jwt',
  })).rejects.toThrow();

  // 2. Resourceless and userinfo-only requests fail closed across GET/POST authorize and device/code.
  for (const resource of [undefined, '', `${issuer}/oauth2/userinfo`]) {
    const getUrl = await id.redirect(await authorizeWithCookie(userA.cookie, { scope: 'alex:chat:read', resource }));
    expect(getUrl.origin + getUrl.pathname).toBe(alex.redirect_uri);
    expect(getUrl.searchParams.get('error')).toBe('invalid_target');
    expect(getUrl.searchParams.has('code')).toBe(false);

    await oauthError(await deviceCodeRequest({ scope: 'alex:chat:read', resource }), 400, 'invalid_target');
  }
  const postNoRes = await postAuthorizeWithCookie(userA.cookie, [['scope', 'alex:chat:read']]);
  expect(new URL(postNoRes.headers.get('location')!, origin).searchParams.get('error')).toBe('invalid_target');

  // 3. Multi-resource requests fail closed across GET/POST authorize and device/code.
  for (const resources of [
    [instanceA, instanceB],
    [instanceA, llm],
    [instanceA, `${issuer}/oauth2/userinfo`],
  ]) {
    const query = new URLSearchParams([
      ['client_id', alex.client_id], ['redirect_uri', alex.redirect_uri], ['response_type', 'code'],
      ['scope', 'alex:chat:read'], ['state', 'multi'], ['code_challenge', digest(pkceVerifier)],
      ['code_challenge_method', 'S256'], ...resources.map((r): [string, string] => ['resource', r]),
    ]);
    const getUrl = await id.redirect(await id.request('/api/auth/oauth2/authorize?' + query.toString(), {
      session: false, headers: { cookie: userA.cookie },
    }));
    expect(getUrl.searchParams.get('error'), resources.join(',')).toBe('invalid_target');

    const postRes = await postAuthorizeWithCookie(userA.cookie, [
      ['scope', 'alex:chat:read'], ...resources.map((r): [string, string] => ['resource', r]),
    ]);
    expect(new URL(postRes.headers.get('location')!, origin).searchParams.get('error')).toBe('invalid_target');

    await oauthError(await id.request('/api/auth/device/code', {
      session: false,
      form: new URLSearchParams([
        ['client_id', alex.client_id], ['scope', 'alex:chat:read'],
        ...resources.map((r): [string, string] => ['resource', r]),
      ]),
    }), 400, 'invalid_target');
  }

  // 4. Mixing openid / offline_access / profile / omni:* / workit:* / brain:* OR omitting scope on op:alex:* fails closed.
  for (const mixedScope of [
    'openid alex:chat:read',
    'offline_access alex:chat:read',
    'profile alex:chat:read',
    'omni:connect alex:chat:read',
    'omni:attachments:read alex:chat:read',
    'workit:read alex:chat:read',
    'brain:agent alex:chat:read',
    'openid',
    'omni:connect',
    '',
  ]) {
    const getUrl = await id.redirect(await authorizeWithCookie(userA.cookie, {
      scope: mixedScope, resource: instanceA,
    }));
    expect(getUrl.searchParams.get('error'), mixedScope).toBe('invalid_scope');
    await oauthError(await deviceCodeRequest({ scope: mixedScope, resource: instanceA }), 400, 'invalid_scope');
  }
  const omittedScope = await id.redirect(await authorizeWithCookie(userA.cookie, {
    scope: undefined, resource: instanceA,
  }));
  expect(omittedScope.searchParams.get('error')).toBe('invalid_scope');
  // Defense-in-depth: even if allowedScopes on an op:alex:* row included openid/offline_access, mixing is refused.
  const db = await id.db();
  const prevAllowed = await db.prepare('SELECT allowedScopes FROM oauthResource WHERE identifier = ?')
    .bind(instanceA).first<string>('allowedScopes');
  await db.prepare('UPDATE oauthResource SET allowedScopes = ? WHERE identifier = ?')
    .bind(JSON.stringify(['openid', 'offline_access', 'alex:chat:read']), instanceA).run();
  expect((await id.redirect(await authorizeWithCookie(userA.cookie, {
    scope: 'openid alex:chat:read', resource: instanceA,
  }))).searchParams.get('error')).toBe('invalid_scope');
  await db.prepare('UPDATE oauthResource SET allowedScopes = ? WHERE identifier = ?')
    .bind(prevAllowed, instanceA).run();

  // 5. Using alex:* on non-Alex resources fails closed.
  for (const wrongResource of [llm, workit, omniCloudMcp, omniOrigin]) {
    const getUrl = await id.redirect(await authorizeWithCookie(userA.cookie, {
      scope: 'alex:chat:read', resource: wrongResource,
    }));
    expect(['invalid_scope', 'invalid_target'], wrongResource).toContain(getUrl.searchParams.get('error'));
    await oauthError(await deviceCodeRequest({ scope: 'alex:chat:read', resource: wrongResource }), 400,
      ['invalid_scope', 'invalid_target']);
  }

  // 6. Cross-instance unlinked target & ungranted scope subset enforcement (never silently narrowed).
  const unlinkedUrl = await id.redirect(await authorizeWithCookie(userA.cookie, {
    scope: 'alex:jobs:read', resource: instanceB,
  }));
  expect(unlinkedUrl.searchParams.get('error')).toBe('invalid_target');
  await oauthError(await deviceCodeRequest({ scope: 'alex:jobs:read', resource: instanceB }), 400, 'invalid_target');

  for (const ungranted of ['alex:chat:send', 'alex:chat:read alex:chat:send', 'alex:deploy:apply']) {
    const getUrl = await id.redirect(await authorizeWithCookie(userA.cookie, {
      scope: ungranted, resource: instanceA,
    }));
    expect(getUrl.searchParams.get('error'), ungranted).toBe('invalid_scope');
    await oauthError(await deviceCodeRequest({ scope: ungranted, resource: instanceA }), 400, 'invalid_scope');
  }

  // 7. Other pre-registered clients cannot access alex:* scopes or op:alex:* resources.
  for (const other of [desktop, workitCli]) {
    const otherUrl = await id.redirect(await authorizeWithCookie(userA.cookie, {
      ...other, scope: 'alex:chat:read', resource: instanceA,
    }));
    expect(['invalid_scope', 'invalid_target']).toContain(otherUrl.searchParams.get('error'));
  }

  // 8. Scope update after /authorize (before /token) fails closed at /oauth2/token.
  await applySql(alexResourceCommand([
    '--local', 'update', instanceA, '--scopes', 'alex:chat:read,alex:chat:send',
  ]).sql);
  const sendConsent = await id.redirect(await authorizeWithCookie(userA.cookie, {
    scope: 'alex:chat:read alex:chat:send', resource: instanceA,
  }));
  const sendCallback = await id.redirect(await consentWithCookie(userA.cookie, sendConsent.search.slice(1)));
  await applySql(alexResourceCommand(['--local', 'update', instanceA, '--scopes', 'alex:chat:read']).sql);
  await oauthError(await id.request('/api/auth/oauth2/token', {
    session: false,
    form: {
      grant_type: 'authorization_code', ...alex,
      code: sendCallback.searchParams.get('code')!, code_verifier: pkceVerifier, resource: instanceA,
    },
  }), 400, 'invalid_scope');
});

test('owner binding refuses non-owner across authorize, consent, device claim/approve, token, and malformed metadata', async () => {
  const userA = await signupUser();
  const userB = await signupUser();
  await applySql(alexResourceCommand([
    '--local', 'add', instanceA, '--owner', userA.userId, '--scopes', 'alex:chat:read,alex:chat:send', '--allow-cimd',
  ]).sql);

  // 1. User B cannot complete /oauth2/authorize for User A's instance.
  const bAuth = await id.redirect(await authorizeWithCookie(userB.cookie, {
    scope: 'alex:chat:read', resource: instanceA,
  }));
  expect(bAuth.origin + bAuth.pathname).toBe(alex.redirect_uri);
  expect(bAuth.searchParams.get('error')).toBe('access_denied');
  expect(bAuth.searchParams.has('code')).toBe(false);

  // 2. Even holding a valid signed oauth_query from User A's consent redirect, User B cannot approve /oauth2/consent.
  const aConsent = await id.redirect(await authorizeWithCookie(userA.cookie, {
    scope: 'alex:chat:read', resource: instanceA,
  }));
  expect(aConsent.pathname).toBe('/consent');
  await oauthError(await consentWithCookie(userB.cookie, aConsent.search.slice(1)), 403, 'access_denied');
  const db = await id.db();
  expect(await db.prepare('SELECT COUNT(*) AS n FROM oauthConsent WHERE userId = ?')
    .bind(userB.userId).first<number>('n')).toBe(0);

  // 3. User B cannot claim or approve a device code targeting User A's instance.
  const codes = await jsonOK<DeviceCodes>(await deviceCodeRequest({
    scope: 'alex:chat:read', resource: instanceA,
  }));
  await oauthError(await deviceDecideWithCookie(userB.cookie, 'claim', codes.user_code), 409, 'access_denied');
  expect(await db.prepare('SELECT userId, status FROM deviceCode WHERE deviceCode = ?')
    .bind(codes.device_code).first()).toEqual({ userId: null, status: 'pending' });
  // Owner User A can still claim it afterward; User B still cannot approve.
  await jsonOK(await deviceDecideWithCookie(userA.cookie, 'claim', codes.user_code));
  await oauthError(await deviceDecideWithCookie(userB.cookie, 'approve', codes.user_code), 409, 'access_denied');

  // 4. Changing ownerUserId AFTER /authorize or device approve fails closed at /oauth2/token.
  const aCallback = await id.redirect(await consentWithCookie(userA.cookie, aConsent.search.slice(1)));
  const aCode = aCallback.searchParams.get('code')!;
  await jsonOK(await deviceDecideWithCookie(userA.cookie, 'approve', codes.user_code));
  await applySql(alexResourceCommand([
    '--local', 'update', instanceA, '--scopes', 'alex:chat:read,alex:chat:send', '--owner', userB.userId,
  ]).sql);
  await oauthError(await id.request('/api/auth/oauth2/token', {
    session: false,
    form: {
      grant_type: 'authorization_code', ...alex, code: aCode, code_verifier: pkceVerifier, resource: instanceA,
    },
  }), 400, 'invalid_grant');
  await oauthError(await pollDeviceNow(codes), 400, 'invalid_grant');

  // 5. Malformed or missing metadata / ownerUserId fails closed.
  for (const badMeta of [null, 'not-json', '{}', '{"kind":"other","ownerUserId":"u","allowCimd":false}',
    `{"kind":"alex-mcp","allowCimd":false}`, `{"kind":"alex-mcp","ownerUserId":"bad owner","allowCimd":false}`,
    `{"kind":"alex-mcp","ownerUserId":"${userB.userId}","allowCimd":"yes"}`]) {
    expect(parseAlexResourceMetadata(badMeta)).toBeNull();
    await db.prepare('UPDATE oauthResource SET metadata = ? WHERE identifier = ?').bind(badMeta, instanceA).run();
    const res = await id.redirect(await authorizeWithCookie(userB.cookie, {
      scope: 'alex:chat:read', resource: instanceA,
    }));
    expect(res.searchParams.get('error'), String(badMeta)).toBe('invalid_target');
  }
});

test('retire immediately fails closed on authorize, device/code, in-flight exchanges, links, and stored tokens', async () => {
  const userA = await signupUser();
  await applySql(alexResourceCommand([
    '--local', 'add', instanceA, '--owner', userA.userId, '--scopes', 'alex:chat:read,alex:chat:send', '--allow-cimd',
  ]).sql);
  await applySql(alexResourceCommand([
    '--local', 'add', instanceB, '--owner', userA.userId, '--scopes', 'alex:chat:read',
  ]).sql);

  // Seed a CIMD link, active token rows, an in-flight auth code, and an in-flight device code on instanceA,
  // plus an active token on instanceB that must NOT be revoked by retiring instanceA.
  const db = await id.db();
  serveCimd(cimdDoc({ scope: 'alex:chat:read' }));
  await id.redirect(await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'alex:chat:read', resource: instanceA,
  }));
  expect((await db.prepare('SELECT clientId FROM oauthClientResource WHERE resourceId = ? ORDER BY clientId')
    .bind(instanceA).all()).results).toEqual([{ clientId: 'alex-cli' }, { clientId: cimdClientId }]);

  // Repeated identical ?resource= on GET /oauth2/authorize stores JSON arrays at both $.resource and $.query.resource.
  const duplicateAuthorizeQuery = new URLSearchParams([
    ['client_id', alex.client_id],
    ['redirect_uri', alex.redirect_uri],
    ['response_type', 'code'],
    ['state', 'alex-state'],
    ['code_challenge', digest(pkceVerifier)],
    ['code_challenge_method', 'S256'],
    ['scope', 'alex:chat:read'],
    ['resource', instanceA],
    ['resource', instanceA],
  ]);
  const consentA = await id.redirect(await id.request('/api/auth/oauth2/authorize?' + duplicateAuthorizeQuery.toString(), {
    session: false,
    headers: { cookie: userA.cookie, 'cf-connecting-ip': nextIp() },
  }));
  const inFlightCallback = await id.redirect(await consentWithCookie(userA.cookie, consentA.search.slice(1)));
  const inFlightCode = inFlightCallback.searchParams.get('code')!;

  const controlConsentB = await id.redirect(await authorizeWithCookie(userA.cookie, {
    scope: 'alex:chat:read', resource: instanceB,
  }));
  const controlCallbackB = controlConsentB.pathname === '/consent'
    ? await id.redirect(await consentWithCookie(userA.cookie, controlConsentB.search.slice(1)))
    : controlConsentB;
  expect(controlCallbackB.searchParams.get('code')).toBeTruthy();

  const inFlightDevice = await jsonOK<DeviceCodes>(await deviceCodeRequest({
    scope: 'alex:chat:read', resource: instanceA,
  }));
  await jsonOK(await deviceDecideWithCookie(userA.cookie, 'claim', inFlightDevice.user_code));
  await jsonOK(await deviceDecideWithCookie(userA.cookie, 'approve', inFlightDevice.user_code));

  await db.prepare(`INSERT INTO oauthAccessToken (id, token, clientId, userId, resources, expiresAt, createdAt, scopes)
    VALUES ('tok-a', 'hash-a', 'alex-cli', ?1, ?2, '2099-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '["alex:chat:read"]'),
           ('tok-b', 'hash-b', 'alex-cli', ?1, ?3, '2099-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '["alex:chat:read"]')`)
    .bind(userA.userId, JSON.stringify([instanceA]), JSON.stringify([instanceB])).run();
  await db.prepare(`INSERT INTO oauthRefreshToken (id, token, clientId, userId, resources, expiresAt, createdAt, scopes)
    VALUES ('ref-a', 'rhash-a', 'alex-cli', ?1, ?2, '2099-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '["alex:chat:read"]'),
           ('ref-b', 'rhash-b', 'alex-cli', ?1, ?3, '2099-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '["alex:chat:read"]')`)
    .bind(userA.userId, JSON.stringify([instanceA]), JSON.stringify([instanceB])).run();

  const authCodeRowsFor = async (resource: string) => {
    const rows = (await db.prepare('SELECT value FROM verification').all<{ value: string }>()).results;
    return rows.flatMap(row => {
      try {
        const parsed = JSON.parse(row.value) as {
          type?: unknown; resource?: unknown; query?: { resource?: unknown };
        };
        if (parsed.type !== 'authorization_code') return [];
        const has = (value: unknown) =>
          value === resource || (Array.isArray(value) && value.includes(resource));
        return has(parsed.resource) || has(parsed.query?.resource) ? [parsed] : [];
      } catch {
        return [];
      }
    });
  };
  const preRetireA = await authCodeRowsFor(instanceA);
  expect(preRetireA).toHaveLength(1);
  expect(Array.isArray(preRetireA[0].resource)).toBe(true);
  expect(Array.isArray(preRetireA[0].query?.resource)).toBe(true);
  expect(await authCodeRowsFor(instanceB)).toHaveLength(1);

  // Retire instanceA.
  await applySql(alexResourceCommand(['--local', 'retire', instanceA]).sql);

  // Matching verification rows for instanceA drop 1 -> 0 immediately; instanceB control row stays 1 -> 1.
  expect(await authCodeRowsFor(instanceA)).toHaveLength(0);
  expect(await authCodeRowsFor(instanceB)).toHaveLength(1);

  // Links deleted, tokens for instanceA revoked, tokens for instanceB untouched, in-flight codes cleaned.
  expect((await db.prepare('SELECT COUNT(*) AS n FROM oauthClientResource WHERE resourceId = ?')
    .bind(instanceA).first<number>('n'))).toBe(0);
  expect(await db.prepare('SELECT disabled FROM oauthResource WHERE identifier = ?').bind(instanceA).first())
    .toEqual({ disabled: 1 });
  expect((await db.prepare('SELECT revoked FROM oauthAccessToken WHERE id = ?').bind('tok-a').first<{ revoked: string | null }>())?.revoked)
    .toBeTruthy();
  expect((await db.prepare('SELECT revoked FROM oauthAccessToken WHERE id = ?').bind('tok-b').first<{ revoked: string | null }>())?.revoked)
    .toBeNull();
  expect((await db.prepare('SELECT revoked FROM oauthRefreshToken WHERE id = ?').bind('ref-a').first<{ revoked: string | null }>())?.revoked)
    .toBeTruthy();
  expect((await db.prepare('SELECT revoked FROM oauthRefreshToken WHERE id = ?').bind('ref-b').first<{ revoked: string | null }>())?.revoked)
    .toBeNull();

  // Subsequent /authorize, /device/code, and in-flight exchanges fail closed.
  expect((await id.redirect(await authorizeWithCookie(userA.cookie, {
    scope: 'alex:chat:read', resource: instanceA,
  }))).searchParams.get('error')).toBe('invalid_target');
  await oauthError(await deviceCodeRequest({ scope: 'alex:chat:read', resource: instanceA }), 400, 'invalid_target');
  await oauthError(await id.request('/api/auth/oauth2/token', {
    session: false,
    form: {
      grant_type: 'authorization_code', ...alex, code: inFlightCode, code_verifier: pkceVerifier, resource: instanceA,
    },
  }), 400, ['invalid_target', 'invalid_grant']);
  await oauthError(await pollDeviceNow(inFlightDevice), 400, ['invalid_target', 'invalid_grant']);

  // Even if disabled=1 happens on an existing uncleaned code/deviceCode, runtime /token and /device/approve fail closed.
  const consentB = await id.redirect(await authorizeWithCookie(userA.cookie, {
    scope: 'alex:chat:read', resource: instanceB,
  }));
  const callbackB = consentB.pathname === '/consent'
    ? await id.redirect(await consentWithCookie(userA.cookie, consentB.search.slice(1)))
    : consentB;
  const codeB = callbackB.searchParams.get('code')!;
  const deviceB = await jsonOK<DeviceCodes>(await deviceCodeRequest({ scope: 'alex:chat:read', resource: instanceB }));
  await jsonOK(await deviceDecideWithCookie(userA.cookie, 'claim', deviceB.user_code));
  await db.prepare('UPDATE oauthResource SET disabled = 1 WHERE identifier = ?').bind(instanceB).run();
  await oauthError(await deviceDecideWithCookie(userA.cookie, 'approve', deviceB.user_code), 400, 'invalid_target');
  await oauthError(await pollDeviceNow(deviceB), 400, 'invalid_target');
  await oauthError(await id.request('/api/auth/oauth2/token', {
    session: false,
    form: {
      grant_type: 'authorization_code', ...alex, code: codeB, code_verifier: pkceVerifier, resource: instanceB,
    },
  }), 400, 'invalid_target');
});

test('CIMD enforcement: opt-in only, non-privileged only, strict resource isolation, and no regression', async () => {
  const userA = await signupUser();
  const userB = await signupUser();
  // Enable ALL 35 scopes on instanceA with allowCimd: true; instanceB has allowCimd: false.
  await applySql(alexResourceCommand([
    '--local', 'add', instanceA, '--owner', userA.userId, '--scopes', alexMcpScopes.join(','),
    '--no-client', '--allow-cimd',
  ]).sql);
  await applySql(alexResourceCommand([
    '--local', 'add', instanceB, '--owner', userA.userId, '--scopes', alexMcpCimdScopes.join(','),
    '--no-client',
  ]).sql);

  const db = await id.db();

  // 1. CIMD doc asking only for privileged scopes is rejected with invalid_client.
  serveCimd(cimdDoc({ scope: alexMcpPrivilegedScopes.join(' ') }));
  const privOnlyRes = await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'alex:deploy:apply', resource: instanceA,
  });
  await oauthError(privOnlyRes, 400, 'invalid_client');
  expect(fetched).toHaveLength(1);

  // 2. CIMD doc mixing read + execution + privileged scopes only receives non-privileged alexMcpCimdScopes.
  serveCimd(cimdDoc({ scope: [...alexMcpReadScopes, ...alexMcpExecutionScopes, ...alexMcpPrivilegedScopes].join(' ') }));
  // Invalid redirect_uri does NOT link CIMD client to instanceA.
  const badRedirectRes = await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: 'https://evil.example/cb', scope: 'alex:chat:read', resource: instanceA,
  });
  expect(badRedirectRes.status).toBeLessThan(500);
  expect((await db.prepare('SELECT COUNT(*) AS n FROM oauthClientResource WHERE clientId = ? AND resourceId = ?')
    .bind(cimdClientId, instanceA).first<number>('n'))).toBe(0);

  // 3. ALL 9 privileged scopes fail closed even on allowCimd: true instance where all 35 scopes are enabled!
  for (const priv of alexMcpPrivilegedScopes) {
    const res = await id.redirect(await authorizeWithCookie(userA.cookie, {
      client_id: cimdClientId, redirect_uri: cimdRedirect, scope: priv, resource: instanceA,
    }));
    expect(res.searchParams.get('error'), priv).toBe('invalid_scope');
    expect(res.searchParams.has('code'), priv).toBe(false);
  }
  // Defense-in-depth: even if a stored CIMD row in D1 held a privileged scope, runtime binding still refuses it.
  await db.prepare('UPDATE oauthClient SET scopes = ? WHERE clientId = ?')
    .bind(JSON.stringify([...alexMcpCimdScopes, 'alex:deploy:apply']), cimdClientId).run();
  expect((await id.redirect(await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'alex:deploy:apply', resource: instanceA,
  }))).searchParams.get('error')).toBe('invalid_scope');
  await db.prepare('UPDATE oauthClient SET scopes = ? WHERE clientId = ?')
    .bind(JSON.stringify(alexMcpCimdScopes), cimdClientId).run();

  // 4. allowCimd: false instance fails closed and is never linked.
  const disallowedRes = await id.redirect(await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'alex:chat:read', resource: instanceB,
  }));
  expect(disallowedRes.searchParams.get('error')).toBe('invalid_target');
  expect((await db.prepare('SELECT COUNT(*) AS n FROM oauthClientResource WHERE clientId = ? AND resourceId = ?')
    .bind(cimdClientId, instanceB).first<number>('n'))).toBe(0);

  // 5. Cross-resource CIMD isolation: alex:* on omni.automagik.si/mcp and omni:attachments:* on instanceA both fail.
  expect((await id.redirect(await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'alex:chat:read', resource: omniCloudMcp,
  }))).searchParams.get('error')).toBe('invalid_scope');
  expect((await id.redirect(await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'omni:attachments:read', resource: instanceA,
  }))).searchParams.get('error')).toBe('invalid_scope');
  // Even when a CIMD document includes both omni:attachments:read and alex:chat:read, mixing them or targeting the
  // wrong resource fails closed.
  serveCimd(cimdDoc({ scope: 'omni:attachments:read alex:chat:read' }));
  await db.prepare(`UPDATE oauthClient SET metadata = '{"cimdExpiresAt":0}' WHERE clientId = ?`).bind(cimdClientId).run();
  expect((await id.redirect(await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'omni:attachments:read', resource: instanceA,
  }))).searchParams.get('error')).toBe('invalid_target');
  expect((await id.redirect(await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'omni:attachments:read alex:chat:read', resource: instanceA,
  }))).searchParams.get('error')).toBe('invalid_target');
  expect((await id.redirect(await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'omni:attachments:read alex:chat:read', resource: omniCloudMcp,
  }))).searchParams.get('error')).toBe('invalid_scope');

  // 6. User B (non-owner) cannot authorize or consent for CIMD on User A's allowCimd: true instance.
  serveCimd(cimdDoc({ scope: [...alexMcpReadScopes, ...alexMcpExecutionScopes, ...alexMcpPrivilegedScopes].join(' ') }));
  await db.prepare(`UPDATE oauthClient SET metadata = '{"cimdExpiresAt":0}' WHERE clientId = ?`).bind(cimdClientId).run();
  const bCimd = await id.redirect(await authorizeWithCookie(userB.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'alex:chat:read alex:chat:send', resource: instanceA,
  }));
  expect(bCimd.searchParams.get('error')).toBe('access_denied');

  // 7. User A consents -> CIMD client receives 300s EdDSA at+jwt with scalar aud === instanceA and passkey claims.
  const consentRedirect = await id.redirect(await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'alex:chat:read alex:chat:send', resource: instanceA,
  }));
  expect(consentRedirect.pathname).toBe('/consent');
  const callbackRedirect = await id.redirect(await consentWithCookie(userA.cookie, consentRedirect.search.slice(1)));
  const cimdTokens = await jsonOK<Tokens>(await id.request('/api/auth/oauth2/token', {
    session: false,
    form: {
      grant_type: 'authorization_code',
      client_id: cimdClientId,
      redirect_uri: cimdRedirect,
      code: callbackRedirect.searchParams.get('code')!,
      code_verifier: pkceVerifier,
      resource: instanceA,
    },
  }));
  expect(cimdTokens).not.toHaveProperty('id_token');
  expect(cimdTokens).not.toHaveProperty('refresh_token');
  await expectAlexJwt(cimdTokens.access_token, {
    audience: instanceA,
    sub: userA.userId,
    clientId: cimdClientId,
    scope: 'alex:chat:read alex:chat:send',
  });
  expect((await db.prepare('SELECT resourceId FROM oauthClientResource WHERE clientId = ? ORDER BY resourceId')
    .bind(cimdClientId).all()).results).toEqual([{ resourceId: instanceA }, { resourceId: omniCloudMcp }]);

  // 8. Turning off CIMD via update --no-cimd removes cimd:alex:* link and blocks cached CIMD client immediately.
  await applySql(alexResourceCommand([
    '--local', 'update', instanceA, '--scopes', alexMcpCimdScopes.join(','), '--no-cimd',
  ]).sql);
  expect((await id.redirect(await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'alex:chat:read', resource: instanceA,
  }))).searchParams.get('error')).toBe('invalid_target');

  // 9. Expired CIMD client refreshes before alexMcpScopeRules validates scopes/redirect, and fails closed if narrowed.
  serveCimd(cimdDoc({ scope: 'alex:chat:read' }));
  await db.prepare(`UPDATE oauthClient SET metadata = '{"cimdExpiresAt":0}' WHERE clientId = ?`).bind(cimdClientId).run();
  expect((await id.redirect(await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId, redirect_uri: cimdRedirect, scope: 'alex:chat:send', resource: instanceA,
  }))).searchParams.get('error')).toBe('invalid_scope');

  // 10. Re-seeding preserves op:alex:* resources and links while keeping managed/CIMD resources healthy.
  await applySql(alexResourceCommand([
    '--local', 'add', instanceA, '--owner', userA.userId, '--scopes', 'alex:chat:read', '--allow-cimd',
  ]).sql);
  await applySql(clientSeedSQL(digest('reseed-secret-0123456789abcdefghijklmnopqrstuvwxyz')));
  expect((await db.prepare('SELECT id, disabled FROM oauthResource WHERE identifier = ?').bind(instanceA).first()))
    .toEqual({ id: `op:alex:${instanceA}`, disabled: 0 });
  expect((await db.prepare('SELECT clientId FROM oauthClientResource WHERE resourceId = ?').bind(instanceA).all()).results)
    .toEqual([{ clientId: 'alex-cli' }]);
});

test('omitted-scope CIMD document reaches Omni Cloud MCP consent without registering alex:* scopes', async () => {
  const userA = await signupUser();
  serveCimd(cimdDoc());
  const authorizeRes = await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId,
    redirect_uri: cimdRedirect,
    scope: undefined,
    resource: omniCloudMcp,
  });
  const consentRedirect = await id.redirect(authorizeRes);
  expect(consentRedirect.pathname).toBe('/consent');
  expect(consentRedirect.searchParams.get('error')).toBeNull();

  const db = await id.db();
  const row = await db.prepare('SELECT scopes FROM oauthClient WHERE clientId = ?')
    .bind(cimdClientId).first<{ scopes: string }>();
  expect(row).not.toBeNull();
  const registeredScopes = JSON.parse(row!.scopes) as string[];
  expect(registeredScopes).toEqual(cimdDefaultScopes);
  expect(registeredScopes).toEqual(omniAttachmentScopes);
  expect(registeredScopes.some(scope => scope.startsWith('alex:'))).toBe(false);

  // Consent and token exchange succeed for Omni Cloud MCP, while alex:* stays refused.
  const callbackRedirect = await id.redirect(await consentWithCookie(userA.cookie, consentRedirect.search.slice(1)));
  expect(callbackRedirect.origin + callbackRedirect.pathname).toBe(cimdRedirect);
  const tokens = await jsonOK<Tokens>(await id.request('/api/auth/oauth2/token', {
    session: false,
    form: {
      grant_type: 'authorization_code',
      client_id: cimdClientId,
      redirect_uri: cimdRedirect,
      code: callbackRedirect.searchParams.get('code')!,
      code_verifier: pkceVerifier,
      resource: omniCloudMcp,
    },
  }));
  expect(tokens.scope).toBe(omniAttachmentScopes.join(' '));

  await applySql(alexResourceCommand([
    '--local', 'add', instanceA, '--owner', userA.userId, '--scopes', 'alex:chat:read', '--no-client', '--allow-cimd',
  ]).sql);
  const alexAttempt = await id.redirect(await authorizeWithCookie(userA.cookie, {
    client_id: cimdClientId,
    redirect_uri: cimdRedirect,
    scope: 'alex:chat:read',
    resource: instanceA,
  }));
  expect(alexAttempt.searchParams.get('error')).toBe('invalid_scope');
});
