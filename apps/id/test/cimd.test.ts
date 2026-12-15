import { afterEach, describe, expect, test, vi } from 'vitest';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import clients from '../clients.json';
import {
  CIMD_DEFAULT_TTL, CIMD_DISCOVERY_ID, CIMD_FETCH_TIMEOUT_MS, CIMD_MAX_DOCUMENT_BYTES, CIMD_USER_AGENT, CimdError,
  cimdCacheTtl, cimdDiscovery, cimdDisplayName, cimdExpiresAt, fetchCimdDocument, isPublicDnsHost,
  parseCimdClientId, validateCimdDocument, type CimdFetch,
} from '../src/cimd';
import {
  alexMcpCimdScopes, alexMcpPrivilegedScopes, canonicalOmniOrigin, cimdAllowedScopes, cimdDefaultScopes, cimdResources,
  localDeviceResources, managedResources, oauthResourceOptions, omniAttachmentScopes, omniConnectScopes,
} from '../src/oauth-resources';
import { SIGN_IN_METHOD_CLAIM } from '../src/sign-in-method';
import { clientSeedSQL } from '../scripts/client-seed';
import { omniResourceCommand } from '../scripts/omni-resource';
import { digest, issuer, jsonOK, origin, p1aWorker, type Tokens, type WorkerResponse } from './brain-p1a';

const mcp = 'https://omni.automagik.si/mcp';
const clientId = 'https://mcp.example.com/oauth/client.json';
const host = 'mcp.example.com';
const redirectUri = 'http://127.0.0.1:54321/callback';
const attachScopes = omniAttachmentScopes.join(' ');
const pkceVerifier = 'cimd-test-verifier-0123456789-abcdefghijklmnopqrstuvwxyz';
const sharedSecretMethods = ['client_secret_basic', 'client_secret_post', 'client_secret_jwt'];

const document = (fields: Record<string, unknown> = {}) => ({
  client_id: clientId, client_name: 'Example MCP', redirect_uris: [redirectUri], ...fields,
});
const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), {
  status: 200, headers: { 'content-type': 'application/json', ...headers },
});
const refused = (code: string) => expect.objectContaining({ name: 'CimdError', code });

describe('client_id', () => {
  test('a CIMD client_id is a canonical public https URL with a path', () => {
    expect(parseCimdClientId(clientId)).toBe(clientId);
    expect(parseCimdClientId('https://example.com/client')).toBe('https://example.com/client');
    expect(parseCimdClientId('https://a.b.example.com/x/y.json', origin)).toBe('https://a.b.example.com/x/y.json');
    for (const reviewed of clients.map(client => client.clientId)) expect(parseCimdClientId(reviewed)).toBeNull();
    for (const input of [
      undefined, 42, '', 'alex-cli', 'workit-mcp', 'eugenia-alex',
      'http://mcp.example.com/client.json',
      'https://mcp.example.com', 'https://mcp.example.com/',
      'https://mcp.example.com/client.json?x=1', 'https://mcp.example.com/client.json?',
      'https://mcp.example.com/client.json#frag', 'https://mcp.example.com/client.json#',
      'https://user@mcp.example.com/client.json', ['https://', 'user', ':', 'pass', '@mcp.example.com/client.json'].join(''),
      'https://mcp.example.com:443/client.json', 'https://mcp.example.com:8443/client.json',
      'https://MCP.example.com/client.json', 'https://mcp.example.com./client.json',
      'https://mcp.example.com/a/../client.json', 'https://mcp.example.com/./client.json',
      'https://mcp.example.com/a/..', 'https://mcp.example.com/a/%2e%2e/client.json',
      'https://mcp.example.com/a%2fb', 'https://mcp.example.com/a%5Cb', 'https://mcp.example.com/a\\b',
      'https://mcp.example.com/a b', 'https://mcp.example.com/a\tb', ' https://mcp.example.com/client.json',
      'https://mcp.example.com/client.json\n', 'https://mcp.example.com/\x00',
      `https://mcp.example.com/${'a'.repeat(2048)}`,
    ]) {
      expect(parseCimdClientId(input), String(input)).toBeNull();
    }
  });

  test('a CIMD client_id never names an address, an internal name or this service', () => {
    for (const input of [
      'https://127.0.0.1/client.json', 'https://10.0.0.1/client.json', 'https://169.254.169.254/latest',
      'https://[::1]/client.json', 'https://[fd00::1]/client.json', 'https://2130706433/client.json',
      'https://0x7f000001/client.json', 'https://0177.0.0.1/client.json', 'https://127.1/client.json',
      'https://1.2.3.4.5/client.json',
      'https://localhost/client.json', 'https://intranet/client.json', 'https://metadata/client.json',
      'https://app.localhost/x', 'https://printer.local/x', 'https://db.internal/x', 'https://a.localdomain/x',
      'https://a.invalid/x', 'https://1.0.0.127.in-addr.arpa/x', 'https://nas.lan/x', 'https://hr.corp/x',
      'https://router.home/x', 'https://wiki.intranet/x', 'https://a.test/x', 'https://a.onion/x',
      'https://id.automagik.si/x', 'https://-bad.example.com/x', 'https://bad-.example.com/x',
      'https://a_b.example.com/x', `https://${'a'.repeat(64)}.example.com/x`,
    ]) {
      expect(parseCimdClientId(input), input).toBeNull();
    }
    expect(parseCimdClientId('https://auth.example.org/client', 'https://auth.example.org')).toBeNull();
    expect(parseCimdClientId('https://auth.example.org/client', 'https://id.example.net')).toBe('https://auth.example.org/client');
    expect(isPublicDnsHost('example.com')).toBe(true);
    expect(isPublicDnsHost(`${'a.'.repeat(126)}com`)).toBe(false);
    expect(isPublicDnsHost('id.automagik.si')).toBe(false);
    expect(isPublicDnsHost('auth.example.org', 'https://auth.example.org')).toBe(false);
  });

  test('cache lifetime is held between one minute and one hour', () => {
    expect(cimdCacheTtl(null)).toBe(CIMD_DEFAULT_TTL);
    expect(cimdCacheTtl('')).toBe(300);
    expect(cimdCacheTtl('no-store')).toBe(300);
    expect(cimdCacheTtl('public, max-age=600')).toBe(600);
    expect(cimdCacheTtl('max-age=0')).toBe(60);
    expect(cimdCacheTtl('max-age=59')).toBe(60);
    expect(cimdCacheTtl('max-age=60')).toBe(60);
    expect(cimdCacheTtl('Max-Age=3600')).toBe(3600);
    expect(cimdCacheTtl('max-age=3601')).toBe(3600);
    expect(cimdCacheTtl('max-age=99999999999')).toBe(3600);
    expect(cimdCacheTtl('s-maxage=10')).toBe(300);
    expect(cimdCacheTtl('max-age=-5')).toBe(300);
  });
});

describe('document fetch', () => {
  afterEach(() => { vi.useRealTimers(); });

  test('one GET with no redirect, the CIMD agent and a deadline', async () => {
    const seen: Array<{ input: string; init: RequestInit }> = [];
    const result = await fetchCimdDocument(clientId, async (input, init) => {
      seen.push({ input, init });
      return json(document(), { 'cache-control': 'max-age=120' });
    });
    expect(result).toEqual({ document: document(), ttl: 120 });
    expect(seen).toHaveLength(1);
    expect(seen[0].input).toBe(clientId);
    expect(seen[0].init.method).toBe('GET');
    expect(seen[0].init.redirect).toBe('manual');
    expect(seen[0].init.headers).toEqual({ Accept: 'application/json', 'User-Agent': CIMD_USER_AGENT });
    expect(seen[0].init.signal).toBeInstanceOf(AbortSignal);
    expect(seen[0].init.body).toBeUndefined();
  });

  test('anything but a 200 JSON response fails closed', async () => {
    const answer = (response: Response) => fetchCimdDocument(clientId, async () => response);
    for (const status of [201, 204, 301, 302, 303, 307, 308, 304, 400, 404, 500]) {
      const response = new Response(status === 204 || status === 304 ? null : '{}', {
        status, headers: { 'content-type': 'application/json', location: 'https://169.254.169.254/' },
      });
      await expect(answer(response), String(status)).rejects.toEqual(refused('status'));
    }
    await expect(answer(new Response('{}', { status: 200 }))).rejects.toEqual(refused('content_type'));
    for (const type of ['text/html', 'application/jsonp', 'text/json', 'application/json-patch+json',
      'application/x-json']) {
      await expect(answer(new Response('{}', { headers: { 'content-type': type } })), type)
        .rejects.toEqual(refused('content_type'));
    }
    for (const type of ['application/json', 'Application/JSON', 'application/json; charset=utf-8']) {
      await expect(answer(new Response('{"a":1}', { headers: { 'content-type': type } })), type)
        .resolves.toEqual({ document: { a: 1 }, ttl: 300 });
    }
    await expect(answer(new Response('not json', { headers: { 'content-type': 'application/json' } })))
      .rejects.toEqual(refused('json'));
    await expect(answer(new Response(new Uint8Array([0x22, 0xff, 0x22]), {
      headers: { 'content-type': 'application/json' },
    }))).rejects.toEqual(refused('encoding'));
    await expect(fetchCimdDocument(clientId, async () => { throw new TypeError('network'); }))
      .rejects.toEqual(refused('fetch'));
  });

  test('a document over 32 KiB is refused, by header or while streaming', async () => {
    const exact = JSON.stringify({ pad: 'a'.repeat(CIMD_MAX_DOCUMENT_BYTES - 10) });
    expect(new TextEncoder().encode(exact).byteLength).toBe(CIMD_MAX_DOCUMENT_BYTES);
    await expect(fetchCimdDocument(clientId, async () => new Response(exact, {
      headers: { 'content-type': 'application/json' },
    }))).resolves.toMatchObject({ ttl: 300 });

    await expect(fetchCimdDocument(clientId, async () => new Response('{}', {
      headers: { 'content-type': 'application/json', 'content-length': String(CIMD_MAX_DOCUMENT_BYTES + 1) },
    }))).rejects.toEqual(refused('too_large'));
    await expect(fetchCimdDocument(clientId, async () => new Response('{}', {
      headers: { 'content-type': 'application/json', 'content-length': 'nope' },
    }))).rejects.toEqual(refused('too_large'));

    // 64 KiB of valid JSON with no Content-Length: only counting the bytes read can refuse it.
    let pulled = 0;
    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled === 1) controller.enqueue(new TextEncoder().encode('{"pad":"'));
        else if (pulled <= 17) controller.enqueue(new Uint8Array(4096).fill(0x61));
        else {
          controller.enqueue(new TextEncoder().encode('"}'));
          controller.close();
        }
      },
      cancel() { cancelled = true; },
    });
    await expect(fetchCimdDocument(clientId, async () => new Response(oversized, {
      headers: { 'content-type': 'application/json' },
    }))).rejects.toEqual(refused('too_large'));
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(CIMD_MAX_DOCUMENT_BYTES / 4096 + 3);
  });

  test('a falsely low Content-Length does not lift the streaming cap', async () => {
    let pulled = 0;
    const lying = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled === 1) controller.enqueue(new TextEncoder().encode('{"pad":"'));
        else if (pulled <= 17) controller.enqueue(new Uint8Array(4096).fill(0x61));
        else {
          controller.enqueue(new TextEncoder().encode('"}'));
          controller.close();
        }
      },
    });
    await expect(fetchCimdDocument(clientId, async () => new Response(lying, {
      headers: { 'content-type': 'application/json', 'content-length': '10' },
    }))).rejects.toEqual(refused('too_large'));
    expect(pulled).toBeLessThanOrEqual(CIMD_MAX_DOCUMENT_BYTES / 4096 + 3);
  });

  test('a slow server is cut off after three seconds and the timer is cleared', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const hanging = fetchCimdDocument(clientId, (_input, init) => {
      signal = init.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    });
    const outcome = expect(hanging).rejects.toEqual(refused('timeout'));
    await vi.advanceTimersByTimeAsync(CIMD_FETCH_TIMEOUT_MS - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    await outcome;

    let cancelled = false;
    const stalled = fetchCimdDocument(clientId, async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"a":')); },
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'application/json' } }));
    const stalledOutcome = expect(stalled).rejects.toEqual(refused('timeout'));
    await vi.advanceTimersByTimeAsync(CIMD_FETCH_TIMEOUT_MS);
    expect(cancelled).toBe(true);
    await stalledOutcome;

    await fetchCimdDocument(clientId, async () => json({}));
    expect(vi.getTimerCount()).toBe(0);
    await expect(fetchCimdDocument(clientId, async () => new Response('', { status: 500 })))
      .rejects.toEqual(refused('status'));
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('document validation', () => {
  test('a minimal document becomes a public PKCE client of the CIMD scopes only', () => {
    expect(validateCimdDocument({ client_id: clientId, redirect_uris: [redirectUri] }, clientId)).toEqual({
      client_id: clientId, client_name: host, redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'],
      scope: cimdDefaultScopes.join(' '), require_pkce: true, skip_consent: false,
    });
    expect(validateCimdDocument(document({
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], scope: 'openid offline_access omni:attachments:read brain:admin omni:connect',
      client_uri: 'https://mcp.example.com/', tos_uri: 'https://mcp.example.com/tos',
      policy_uri: 'https://mcp.example.com/privacy', logo_uri: 'https://mcp.example.com/logo.png',
      contacts: ['a@example.com'], software_id: 'x', application_type: 'web', unknown_extension: true,
      post_logout_redirect_uris: ['https://mcp.example.com/bye'],
      redirect_uris: [redirectUri, 'http://[::1]:8080/cb', 'https://mcp.example.com/cb'],
    }), clientId)).toEqual({
      client_id: clientId, client_name: 'Example MCP (mcp.example.com)',
      redirect_uris: [redirectUri, 'http://[::1]:8080/cb', 'https://mcp.example.com/cb'],
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], scope: 'omni:attachments:read', require_pkce: true, skip_consent: false,
      client_uri: 'https://mcp.example.com/', tos_uri: 'https://mcp.example.com/tos',
      policy_uri: 'https://mcp.example.com/privacy',
    });
  });

  test('the document must be a JSON object naming exactly this client_id', () => {
    for (const value of [null, [], 'x', 1, true, Object.create(null)]) {
      expect(() => validateCimdDocument(value, clientId)).toThrow(CimdError);
    }
    for (const id of [undefined, '', `${clientId}/`, clientId.toUpperCase(), 'https://other.example.com/oauth/client.json']) {
      expect(() => validateCimdDocument(document({ client_id: id }), clientId), String(id)).toThrow(/client_id/);
    }
    expect(() => validateCimdDocument(document({ client_id: 'http://mcp.example.com/c' }), 'http://mcp.example.com/c'))
      .toThrow(/client_id/);
  });

  test('every privileged or secret field is refused', () => {
    for (const field of [
      'client_secret', 'client_secret_expires_at', 'client_id_issued_at', 'backchannel_logout_uri',
      'backchannel_logout_session_required', 'jwks', 'jwks_uri', 'skip_consent', 'skipConsent', 'disabled',
      'require_pkce', 'requirePKCE', 'resources', 'client_credentials_scopes', 'user_id', 'reference_id',
      'subject_type', 'dpop_bound_access_tokens', 'software_statement', 'enable_end_session', 'clientDiscoveryId',
      'scopes', 'redirectUris', 'tokenEndpointAuthMethod',
    ]) {
      expect(() => validateCimdDocument(document({ [field]: field === 'disabled' ? false : 'x' }), clientId), field)
        .toThrow(/forbidden_field/);
    }
    for (const method of ['client_secret_basic', 'client_secret_post', 'private_key_jwt', 'tls_client_auth', '', null]) {
      expect(() => validateCimdDocument(document({ token_endpoint_auth_method: method }), clientId), String(method))
        .toThrow(/token_endpoint_auth_method/);
    }
  });

  test('a supported auth methods list must offer none and agree with the single method', () => {
    const codeOf = (fields: Record<string, unknown>) => {
      try {
        validateCimdDocument(document(fields), clientId);
      } catch (error) {
        return (error as CimdError).code;
      }
      return null;
    };
    for (const methods of [['none'], ['none', 'private_key_jwt'], ['private_key_jwt', 'none']]) {
      const client = validateCimdDocument(document({ token_endpoint_auth_methods_supported: methods }), clientId);
      expect(client.token_endpoint_auth_method, JSON.stringify(methods)).toBe('none');
      expect(client, JSON.stringify(methods)).not.toHaveProperty('token_endpoint_auth_methods_supported');
      expect(codeOf({ token_endpoint_auth_method: 'none', token_endpoint_auth_methods_supported: methods }),
        JSON.stringify(methods)).toBeNull();
    }
    for (const methods of [['private_key_jwt'], ['client_secret_basic'], ['client_secret_post', 'tls_client_auth'],
      [], 'none', [1], [''], ['none', ''], ['none', 1], null, {}, [null]]) {
      expect(codeOf({ token_endpoint_auth_methods_supported: methods }), JSON.stringify(methods))
        .toBe('token_endpoint_auth_methods_supported');
    }
    // Contradictions: one method that is not none, or a list that leaves none out.
    expect(codeOf({ token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none'] }))
      .toBe('token_endpoint_auth_method');
    expect(codeOf({
      token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    })).toBe('token_endpoint_auth_method');
    expect(codeOf({ token_endpoint_auth_method: 'none', token_endpoint_auth_methods_supported: ['private_key_jwt'] }))
      .toBe('token_endpoint_auth_methods_supported');
  });

  test('a supported auth methods list never names a shared-secret method, even beside none', () => {
    for (const secret of sharedSecretMethods) {
      for (const methods of [['none', secret], [secret, 'none'], ['none', 'private_key_jwt', secret]]) {
        for (const fields of [{}, { token_endpoint_auth_method: 'none' }]) {
          expect(() => validateCimdDocument(document({ ...fields, token_endpoint_auth_methods_supported: methods }),
            clientId), JSON.stringify(methods)).toThrow(/token_endpoint_auth_methods_supported/);
        }
      }
    }
    // A key-based method beside none stays compatible: the stored client is still public.
    const client = validateCimdDocument(document({ token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'] }),
      clientId);
    expect(client.token_endpoint_auth_method).toBe('none');
  });

  test('only the authorization code grant, with an optional refresh, and only the code response', () => {
    for (const grants of [[], 'authorization_code', ['refresh_token'], ['authorization_code', 'client_credentials'],
      ['authorization_code', 'urn:ietf:params:oauth:grant-type:device_code'], ['authorization_code', 'implicit'],
      ['authorization_code', 'password'], ['authorization_code', 'urn:example:custom'], ['authorization_code', 1]]) {
      expect(() => validateCimdDocument(document({ grant_types: grants }), clientId), JSON.stringify(grants))
        .toThrow(/grant_types/);
    }
    for (const types of [[], 'code', ['token'], ['code', 'token'], ['code', 'code'], ['id_token']]) {
      expect(() => validateCimdDocument(document({ response_types: types }), clientId), JSON.stringify(types))
        .toThrow(/response_types/);
    }
  });

  test('redirect URIs are loopback IP literals or public https, nothing else', () => {
    const many = Array.from({ length: 17 }, (_, index) => `http://127.0.0.1/cb${index}`);
    for (const uris of [
      undefined, [], 'http://127.0.0.1/cb', [1], many.slice(0, 17), [redirectUri, redirectUri],
      ['http://localhost:3000/cb'], ['http://mcp.example.com/cb'], ['http://127.0.0.2/cb'],
      ['https://127.0.0.1/cb'], ['https://[::1]/cb'], ['https://10.1.2.3/cb'], ['https://intranet/cb'],
      ['https://app.internal/cb'], ['https://id.automagik.si/cb'], ['https://user@mcp.example.com/cb'],
      ['http://127.0.0.1@evil.example.com/cb'], ['https://mcp.example.com/cb#x'], ['https://mcp.example.com/a\\b'],
      ['https://mcp.example.com/a b'], ['https://mcp.example.com/\x01'], ['myapp://callback'],
      ['javascript:alert(1)'], ['data:text/html,x'], [`https://mcp.example.com/${'a'.repeat(2048)}`], ['not a url'],
    ]) {
      expect(() => validateCimdDocument(document({ redirect_uris: uris }), clientId), JSON.stringify(uris))
        .toThrow(/redirect_uris/);
    }
    expect(validateCimdDocument(document({ redirect_uris: many.slice(0, 16) }), clientId).redirect_uris).toHaveLength(16);
    expect(() => validateCimdDocument(document({ redirect_uris: ['https://auth.example.org/cb'] }), clientId,
      'https://auth.example.org')).toThrow(/redirect_uris/);
  });

  test('links must be public https and the logo is never kept', () => {
    for (const field of ['client_uri', 'tos_uri', 'policy_uri']) {
      for (const value of [1, 'http://mcp.example.com/', 'https://127.0.0.1/', 'https://intranet/x',
        'https://user@mcp.example.com/', 'https://mcp.example.com/#x', 'javascript:alert(1)', '']) {
        expect(() => validateCimdDocument(document({ [field]: value }), clientId), `${field} ${value}`).toThrow(field);
      }
    }
    expect(validateCimdDocument(document({ logo_uri: 'https://mcp.example.com/logo.png' }), clientId))
      .not.toHaveProperty('logo_uri');
  });

  test('the name pages show is bound to the client host', () => {
    const name = (client_name: unknown) => validateCimdDocument(document({ client_name }), clientId).client_name;
    expect(name(undefined)).toBe(host);
    expect(name('')).toBe(host);
    expect(name('   ')).toBe(host);
    expect(name('Automagik')).toBe('Automagik (mcp.example.com)');
    expect(name('Automagik ID')).toBe('Automagik ID (mcp.example.com)');
    expect(name('MCP.Example.com')).toBe(host);
    expect(name('  Example\u0000 MCP\u202e\n ')).toBe('Example MCP (mcp.example.com)');
    expect(name('x'.repeat(200))).toBe(`${'x'.repeat(80)} (mcp.example.com)`);
    expect(() => name(42)).toThrow(/client_name/);
    expect(() => name(['Automagik'])).toThrow(/client_name/);
    expect(cimdDisplayName(undefined, 'a.example.com')).toBe('a.example.com');
  });

  test('a document cannot reach beyond the CIMD resources scopes', () => {
    expect(cimdDefaultScopes).toEqual(['omni:attachments:read', 'omni:attachments:write']);
    expect(cimdAllowedScopes).toEqual([...omniAttachmentScopes, ...alexMcpCimdScopes]);
    expect(oauthResourceOptions.scopes).toEqual(expect.arrayContaining(omniAttachmentScopes));
    const scope = (value: unknown) => validateCimdDocument(document({ scope: value }), clientId).scope;
    expect(scope(undefined)).toBe(cimdDefaultScopes.join(' '));
    expect(scope('omni:attachments:write')).toBe('omni:attachments:write');
    expect(scope('  omni:attachments:write\tomni:attachments:read ')).toBe(attachScopes);
    for (const value of ['', 'openid', 'openid profile offline_access', 'brain:admin workit:write',
      omniConnectScopes.join(' '), 'omni:attachments:admin', 'omni:attachments:read:x',
      ...alexMcpPrivilegedScopes]) {
      expect(() => scope(value), value).toThrow(/scope/);
    }
    expect(() => scope(['omni:attachments:read'])).toThrow(/scope/);
  });
});

describe('discovery', () => {
  const unusedCtx = undefined as never;
  const stored = (fields: Record<string, unknown>) => ({
    clientId, clientDiscoveryId: CIMD_DISCOVERY_ID, disabled: false, redirectUris: [redirectUri], ...fields,
  }) as never;

  test('discovery matches CIMD URLs only and leaves other owners alone without fetching', async () => {
    const fetcher = vi.fn<CimdFetch>(async () => json(document()));
    const bound: unknown[][] = [];
    const db = {
      prepare: () => ({ bind: (...values: unknown[]) => { bound.push(values); return {}; } }),
      batch: vi.fn(async () => []),
    };
    const cimd = cimdDiscovery({ db: db as never, idOrigin: origin, fetch: fetcher, now: () => 1_000 });
    expect(cimd.id).toBe('cimd');
    expect(cimd.discoveryMetadata).toEqual({ client_id_metadata_document_supported: true });
    expect(cimd.matches(clientId)).toBe(true);
    for (const other of ['alex-cli', 'workit-mcp', 'eugenia-alex', 'http://mcp.example.com/c', `${origin}/client`]) {
      expect(cimd.matches(other), other).toBe(false);
    }
    expect(await cimd.resolve(unusedCtx, clientId, stored({ clientDiscoveryId: null }))).toBeNull();
    expect(await cimd.resolve(unusedCtx, clientId, stored({ clientDiscoveryId: 'other' }))).toBeNull();
    expect(await cimd.resolve(unusedCtx, 'alex-cli', null)).toBeNull();
    const disabled = stored({ disabled: true, metadata: '{"cimdExpiresAt":0}' });
    expect(await cimd.resolve(unusedCtx, clientId, disabled)).toBe(disabled);
    expect(db.batch).not.toHaveBeenCalled();
    // A fresh client is served as stored; only its missing links are added, never with a fetch.
    const fresh = stored({ metadata: JSON.stringify({ cimdExpiresAt: 1_001 }) });
    expect(await cimd.resolve(unusedCtx, clientId, fresh)).toBe(fresh);
    expect(fetcher).not.toHaveBeenCalled();
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(bound).toEqual(cimdResources.map(({ identifier }) => [expect.stringMatching(/^cimd:/), clientId,
      expect.any(String), identifier]));
    db.batch.mockRejectedValueOnce(new Error('D1 unavailable'));
    expect(await cimd.resolve(unusedCtx, clientId, fresh)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();

    const stale = stored({ metadata: { cimdExpiresAt: 1_000 } });
    fetcher.mockResolvedValueOnce(new Response('', { status: 404 }));
    expect(await cimd.resolve(unusedCtx, clientId, stale)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cimdExpiresAt(stored({ metadata: 'not json' }))).toBe(0);
    expect(cimdExpiresAt(stored({ metadata: { cimdExpiresAt: '9' } }))).toBe(0);
  });
});

describe('Omni Cloud MCP over CIMD', () => {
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
  const serve = (body: unknown = document(), headers: Record<string, string> = {}) =>
    served.set(clientId, () => json(body, headers));

  const authorize = (params: Record<string, string | undefined> = {}) => {
    const query = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state: 'cimd-state',
      scope: attachScopes, resource: mcp, code_challenge: digest(pkceVerifier), code_challenge_method: 'S256',
    });
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) query.delete(key);
      else query.set(key, value);
    }
    return id.request('/api/auth/oauth2/authorize?' + query.toString());
  };
  const errorOf = async (response: WorkerResponse) => {
    expect(response.status, await response.clone().text()).toBeLessThan(500);
    const target = await id.redirect(response);
    expect(target.origin + target.pathname).toBe(redirectUri);
    expect(target.searchParams.get('code')).toBeNull();
    return target.searchParams.get('error');
  };
  const clientRow = async () => (await id.db()).prepare(`SELECT id, clientId, clientDiscoveryId, disabled,
    skipConsent, requirePKCE, scopes, name, icon, uri, redirectUris, grantTypes, responseTypes,
    tokenEndpointAuthMethod, clientSecret, jwksUri, jwks, metadata FROM oauthClient WHERE clientId = ?`)
    .bind(clientId).first<Record<string, string | number | null>>();
  const links = async () => (await (await id.db()).prepare(
    'SELECT resourceId FROM oauthClientResource WHERE clientId = ? ORDER BY resourceId',
  ).bind(clientId).all<{ resourceId: string }>()).results.map(row => row.resourceId);
  const expire = async () => (await id.db()).prepare(
    `UPDATE oauthClient SET metadata = '{"cimdExpiresAt":0}' WHERE clientId = ?`,
  ).bind(clientId).run();
  const consented = async (response: WorkerResponse, beforeConsent?: (oauthQuery: string) => Promise<void>) => {
    let target = await id.redirect(response);
    expect(target.pathname).toBe('/consent');
    const oauthQuery = target.search.slice(1);
    await beforeConsent?.(oauthQuery);
    target = await id.redirect(await id.request('/api/auth/oauth2/consent', {
      json: { accept: true, oauth_query: oauthQuery },
    }));
    expect(target.origin + target.pathname).toBe(redirectUri);
    return target;
  };
  const exchange = (code: string, fields: Record<string, string> = {}) => id.request('/api/auth/oauth2/token', {
    session: false, form: {
      grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri, code,
      code_verifier: pkceVerifier, resource: mcp, ...fields,
    },
  });

  test('discovery advertises CIMD and the attachment scopes, and no registration endpoint', async () => {
    for (const path of ['/.well-known/oauth-authorization-server/api/auth', '/.well-known/openid-configuration']) {
      const metadata = await jsonOK<Record<string, unknown>>(await id.request(path, { session: false }));
      expect(metadata.client_id_metadata_document_supported, path).toBe(true);
      expect(metadata.scopes_supported, path).toEqual(expect.arrayContaining(omniAttachmentScopes));
      expect(metadata, path).not.toHaveProperty('registration_endpoint');
      expect(metadata.code_challenge_methods_supported, path).toEqual(['S256']);
    }
    expect(fetched).toHaveLength(0);
    expect((await id.request('/api/auth/oauth2/register', { json: document() })).status).toBe(404);
  });

  test('the Omni Cloud MCP resource is seeded apart from the managed and bare-origin Omni resources', async () => {
    expect(cimdResources).toEqual([{
      identifier: mcp, name: 'Omni Cloud MCP', accessTokenTtl: 300, scopes: omniAttachmentScopes, clientIds: [],
    }]);
    expect(managedResources.map(resource => resource.identifier)).not.toContain(mcp);
    expect(clients.filter(client => client.scopes?.some(scope => scope.startsWith('omni:attachments'))))
      .toEqual([]);
    expect(canonicalOmniOrigin('https://omni.automagik.si')).toBe('https://omni.automagik.si');
    const db = await id.db();
    const resources = await db.prepare('SELECT id, identifier, name, accessTokenTtl, allowedScopes, disabled FROM oauthResource')
      .all<{ id: string; identifier: string; allowedScopes: string }>();
    expect(resources.results).toHaveLength(localDeviceResources.length + managedResources.length + cimdResources.length);
    expect(resources.results.find(row => row.identifier === mcp)).toEqual({
      id: `seed:${mcp}`, identifier: mcp, name: 'Omni Cloud MCP', accessTokenTtl: 300,
      allowedScopes: JSON.stringify(omniAttachmentScopes), disabled: 0,
    });
    for (const row of resources.results.filter(entry => entry.identifier !== mcp)) {
      expect(JSON.parse(row.allowedScopes).filter((scope: string) => scope.startsWith('omni:')), row.identifier).toEqual([]);
    }
    expect((await db.prepare('SELECT COUNT(*) AS n FROM oauthClientResource WHERE resourceId = ?').bind(mcp)
      .first<number>('n'))).toBe(0);

    const bare = omniResourceCommand(['--local', 'add', 'https://omni.automagik.si']);
    await db.batch(bare.sql.split(';').map(sql => sql.trim()).filter(Boolean).map(sql => db.prepare(sql)));
    const omni = await db.prepare(`SELECT identifier FROM oauthResource WHERE id LIKE 'op:omni:%'`).all();
    expect(omni.results).toEqual([{ identifier: 'https://omni.automagik.si' }]);
    const listed = await db.prepare(omniResourceCommand(['--local', 'list']).sql).all<{ identifier: string }>();
    expect(listed.results.map(row => row.identifier)).toEqual(['https://omni.automagik.si']);
    expect(await db.prepare('SELECT allowedScopes FROM oauthResource WHERE identifier = ?').bind(mcp)
      .first<string>('allowedScopes')).toBe(JSON.stringify(omniAttachmentScopes));
  });

  test('a passkey user consents and the CIMD client gets a 300s EdDSA at+jwt for Omni Cloud MCP', async () => {
    serve(document({ client_name: 'Automagik' }), { 'cache-control': 'max-age=600' });
    await id.signup();
    const db = await id.db();
    const userId = await db.prepare('SELECT userId FROM session ORDER BY createdAt DESC LIMIT 1').first<string>('userId');
    const before = Date.now();
    let shownName = '';
    const target = await consented(await authorize(), async oauthQuery => {
      const client = await jsonOK<{ client_name: string }>(await id.request(
        '/api/auth/oauth2/public-client-prelogin', { json: { client_id: clientId, oauth_query: oauthQuery } }));
      shownName = client.client_name;
    });
    expect(shownName).toBe('Automagik (mcp.example.com)');
    expect(fetched).toHaveLength(1);
    expect(fetched[0].method).toBe('GET');
    expect(fetched[0].headers.get('accept')).toBe('application/json');
    expect(fetched[0].headers.get('user-agent')).toBe(CIMD_USER_AGENT);
    expect(target.searchParams.get('state')).toBe('cimd-state');
    const code = target.searchParams.get('code')!;
    expect(code).toBeTruthy();

    const row = (await clientRow())!;
    expect(row).toMatchObject({
      clientDiscoveryId: 'cimd', disabled: 0, skipConsent: 0, requirePKCE: 1, name: 'Automagik (mcp.example.com)',
      icon: null, clientSecret: null, jwksUri: null, jwks: null, tokenEndpointAuthMethod: 'none',
      scopes: JSON.stringify(cimdDefaultScopes), redirectUris: JSON.stringify([redirectUri]),
      grantTypes: JSON.stringify(['authorization_code']), responseTypes: JSON.stringify(['code']),
    });
    expect(row.id).not.toMatch(/^seed:/);
    const expiresAt = JSON.parse(String(row.metadata)).cimdExpiresAt;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 600_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
    expect(await links()).toEqual([mcp]);


    const tokens = await jsonOK<Tokens>(await exchange(code));
    expect(tokens.expires_in).toBe(300);
    expect(tokens.scope).toBe(attachScopes);
    expect(tokens).not.toHaveProperty('id_token');
    expect(tokens).not.toHaveProperty('refresh_token');
    const header = decodeProtectedHeader(tokens.access_token);
    expect(Object.keys(header).sort()).toEqual(['alg', 'kid', 'typ']);
    expect(header).toMatchObject({ alg: 'EdDSA', typ: 'at+jwt' });
    expect(typeof header.kid === 'string' && header.kid.length > 0).toBe(true);
    const { payload } = await jwtVerify(tokens.access_token, await id.jwks(), {
      issuer, audience: mcp, typ: 'at+jwt', algorithms: ['EdDSA'],
    });
    expect(payload.aud).toBe(mcp);
    expect(payload.iss).toBe(issuer);
    expect(payload.sub).toBe(userId);
    expect(payload.client_id).toBe(clientId);
    expect(payload.azp).toBe(clientId);
    expect(payload.scope).toBe(attachScopes);
    expect(payload.exp! - payload.iat!).toBe(300);
    expect(payload.amr).toEqual(['webauthn']);
    expect(payload[SIGN_IN_METHOD_CLAIM]).toBe('passkey');
    expect(payload.jti).toMatch(/^[\x21-\x7e]{32}$/);
    // The document was fetched once: every later lookup read the stored client.
    expect(fetched).toHaveLength(1);
    expect((await exchange(code)).status).toBeGreaterThanOrEqual(400);
  });

  test('the first request of an unseen CIMD client is bound to its scopes and the Omni Cloud MCP resource', async () => {
    serve();
    await id.signup();
    // Each case is the client's very first request: the stored row is removed in between.
    const fresh = async (params: Record<string, string | undefined>) => {
      await (await id.db()).prepare('DELETE FROM oauthClient WHERE clientId = ?').bind(clientId).run();
      const before = fetched.length;
      const error = await errorOf(await authorize(params));
      expect(fetched.length - before).toBe(1);
      return error;
    };
    expect(await fresh({ resource: undefined })).toBe('invalid_target');
    expect(await fresh({ resource: undefined, scope: undefined })).toBe('invalid_target');
    expect(await fresh({ resource: 'https://llm.automagik.si' })).toBe('invalid_target');
    expect(await fresh({ resource: 'https://workit.automagik.si' })).toBe('invalid_target');
    expect(await fresh({ resource: 'urn:automagik:brain:personal:local-device' })).toBe('invalid_target');
    expect(await fresh({ resource: `${origin}/api/auth/oauth2/userinfo` })).toBe('invalid_target');
    expect(await fresh({ scope: 'omni:connect' })).toBe('invalid_scope');
    expect(await fresh({ scope: `${attachScopes} omni:messages:send` })).toBe('invalid_scope');
    expect(await fresh({ scope: `openid ${attachScopes}` })).toBe('invalid_scope');
    expect(await fresh({ scope: `offline_access ${attachScopes}` })).toBe('invalid_scope');
    expect(await fresh({ scope: 'brain:admin' })).toBe('invalid_scope');
    const db = await id.db();
    expect(await db.prepare('SELECT COUNT(*) AS n FROM oauthAccessToken').first<number>('n')).toBe(0);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM oauthConsent').first<number>('n')).toBe(0);
  });

  test('consent is never skipped and a stored client is served from cache until its document expires', async () => {
    serve();
    await id.signup();
    const first = await consented(await authorize());
    expect(first.searchParams.get('code')).toBeTruthy();
    expect(fetched).toHaveLength(1);
    expect((await clientRow())?.skipConsent).toBe(0);

    // A cached client is read without another fetch, and the consent given is remembered.
    const again = await id.redirect(await authorize());
    expect(again.origin + again.pathname).toBe(redirectUri);
    expect(again.searchParams.get('code')).toBeTruthy();
    expect(fetched).toHaveLength(1);
    // Asking for more than was consented shows the consent page again.
    await (await id.db()).prepare('DELETE FROM oauthConsent').run();
    expect((await id.redirect(await authorize({ scope: 'omni:attachments:read' }))).pathname).toBe('/consent');
    expect(fetched).toHaveLength(1);

    // Once expired the document is fetched again; its new metadata replaces the old, links stay.
    serve(document({ client_name: 'Renamed', redirect_uris: [redirectUri, 'https://mcp.example.com/cb'] }));
    await expire();
    expect((await id.redirect(await authorize())).pathname).toBe('/consent');
    expect(fetched).toHaveLength(2);
    expect(await clientRow()).toMatchObject({
      name: 'Renamed (mcp.example.com)', redirectUris: JSON.stringify([redirectUri, 'https://mcp.example.com/cb']),
      clientDiscoveryId: 'cimd', skipConsent: 0, requirePKCE: 1,
    });
    expect(JSON.parse(String((await clientRow())!.metadata)).cimdExpiresAt).toBeGreaterThan(Date.now());
    expect(await links()).toEqual([mcp]);

    // A refresh that fails ends the client's use until a good document is served again.
    served.set(clientId, () => new Response('gone', { status: 404 }));
    await expire();
    const failed = await id.request('/api/auth/oauth2/authorize?' + new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: attachScopes, resource: mcp,
      code_challenge: digest(pkceVerifier), code_challenge_method: 'S256', state: 's',
    }));
    expect(failed.status).toBeLessThan(500);
    const location = failed.headers.get('location') ?? '';
    expect(location).not.toContain('code=');
    expect(fetched).toHaveLength(3);
  });

  test('a disabled CIMD client stays disabled and is not fetched again', async () => {
    serve();
    await id.signup();
    await consented(await authorize());
    expect(fetched).toHaveLength(1);
    const db = await id.db();
    await db.prepare('UPDATE oauthClient SET disabled = 1 WHERE clientId = ?').bind(clientId).run();
    await expire();
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await authorize();
      expect(response.status).toBeLessThan(500);
      expect(response.headers.get('location') ?? '').not.toContain('code=');
    }
    const token = await exchange('not-a-code');
    expect(token.status).toBeGreaterThanOrEqual(400);
    expect(token.status).toBeLessThan(500);
    expect(fetched).toHaveLength(1);
    expect((await clientRow())?.disabled).toBe(1);
  });

  test('a disabled Omni Cloud MCP resource issues no code and no token', async () => {
    serve();
    await id.signup();
    const target = await consented(await authorize());
    const code = target.searchParams.get('code')!;
    const db = await id.db();
    await db.prepare('UPDATE oauthResource SET disabled = 1 WHERE identifier = ?').bind(mcp).run();
    const token = await exchange(code);
    expect(token.status).toBe(400);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM oauthAccessToken').first<number>('n')).toBe(0);
    expect(await errorOf(await authorize())).toBe('invalid_target');

    // A new client meeting a disabled resource is stored but can use nothing.
    await db.prepare('DELETE FROM oauthClient WHERE clientId = ?').bind(clientId).run();
    expect(await errorOf(await authorize())).toBe('invalid_target');
    expect(await db.prepare('SELECT COUNT(*) AS n FROM oauthAccessToken').first<number>('n')).toBe(0);

    // The seed enables it again and keeps the client's link.
    const seed = clientSeedSQL(digest('x'.repeat(32))).split(';').filter(sql => sql.trim());
    await db.batch(seed.map(sql => db.prepare(sql)));
    expect(await db.prepare('SELECT disabled FROM oauthResource WHERE identifier = ?').bind(mcp).first<number>('disabled'))
      .toBe(0);
    expect(await links()).toEqual([mcp]);
  });

  test('a re-seed updates Omni Cloud MCP and keeps every CIMD client link', async () => {
    serve();
    await id.signup();
    await consented(await authorize());
    expect(await links()).toEqual([mcp]);
    const db = await id.db();
    await db.prepare(`UPDATE oauthResource SET name = 'stale', accessTokenTtl = 9999, allowedScopes = '["openid"]',
      disabled = 1 WHERE identifier = ?`).bind(mcp).run();
    const seed = clientSeedSQL(digest('x'.repeat(32))).split(';').filter(sql => sql.trim());
    await db.batch(seed.map(sql => db.prepare(sql)));
    expect(await db.prepare('SELECT id, name, accessTokenTtl, allowedScopes, disabled FROM oauthResource WHERE identifier = ?')
      .bind(mcp).first()).toEqual({
      id: `seed:${mcp}`, name: 'Omni Cloud MCP', accessTokenTtl: 300,
      allowedScopes: JSON.stringify(omniAttachmentScopes), disabled: 0,
    });
    expect(await links()).toEqual([mcp]);
    expect(await clientRow()).toMatchObject({ clientDiscoveryId: 'cimd', disabled: 0 });
    // Managed resources stay exclusive: a CIMD client linked by hand to one loses that link.
    await db.prepare(`INSERT INTO oauthClientResource (id, clientId, resourceId) VALUES ('stray', ?, ?)`)
      .bind(clientId, 'https://workit.automagik.si').run();
    await db.batch(seed.map(sql => db.prepare(sql)));
    expect(await links()).toEqual([mcp]);
  });

  test('a document that cannot be used fails closed on every OAuth endpoint, never with a server error', async () => {
    const cases: Array<[string, () => Response]> = [
      ['not found', () => new Response('missing', { status: 404 })],
      ['redirect', () => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/' } })],
      ['html', () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } })],
      ['too large', () => json({ pad: 'a'.repeat(CIMD_MAX_DOCUMENT_BYTES) })],
      ['not json', () => new Response('{', { headers: { 'content-type': 'application/json' } })],
      ['other client', () => json(document({ client_id: 'https://evil.example.com/oauth/client.json' }))],
      ['secret', () => json(document({ token_endpoint_auth_method: 'client_secret_basic' }))],
      ['jwks', () => json(document({ token_endpoint_auth_method: 'private_key_jwt', jwks_uri: 'https://mcp.example.com/jwks' }))],
      ['no public auth', () => json(document({ token_endpoint_auth_methods_supported: ['private_key_jwt'] }))],
      ['skip consent', () => json(document({ skip_consent: true }))],
      ['device grant', () => json(document({ grant_types: ['authorization_code', 'urn:ietf:params:oauth:grant-type:device_code'] }))],
      ['private redirect', () => json(document({ redirect_uris: ['https://10.0.0.1/cb'] }))],
      ['localhost redirect', () => json(document({ redirect_uris: ['http://localhost:54321/callback'] }))],
      ['identity scope', () => json(document({ scope: 'openid offline_access' }))],
      ['server error', () => { throw new Error('network down'); }],
    ];
    await id.signup();
    for (const [name, answer] of cases) {
      served.set(clientId, answer);
      const before = fetched.length;
      const authorizeResponse = await authorize();
      expect(authorizeResponse.status, name).toBe(400);
      expect((await authorizeResponse.json() as { error: string }).error, name).toBe('invalid_client');
      expect(authorizeResponse.headers.get('location'), name).toBeNull();
      // One fetch per request: the provider does not fetch the refused document again.
      expect(fetched.length - before, name).toBe(1);
      // A prelogin without a signed query is refused before any client lookup: no fetch.
      const prelogin = await id.request('/api/auth/oauth2/public-client-prelogin', {
        json: { client_id: clientId, oauth_query: `client_id=${encodeURIComponent(clientId)}` },
      });
      expect(prelogin.status, name).toBeGreaterThanOrEqual(400);
      expect(prelogin.status, name).toBeLessThan(500);
      expect(fetched.length - before, name).toBe(1);
      const token = await exchange('not-a-code');
      expect(token.status, name).toBeGreaterThanOrEqual(400);
      expect(token.status, name).toBeLessThan(500);
      expect(fetched.length - before, name).toBe(2);
      expect(await clientRow(), name).toBeNull();
    }
  });

  test('a CIMD client_id never starts a device code and is never fetched for one', async () => {
    serve();
    for (const scope of [attachScopes, 'openid', omniConnectScopes.join(' ')]) {
      const response = await id.request('/api/auth/device/code', {
        session: false, form: { client_id: clientId, scope, resource: mcp },
      });
      expect(response.status, scope).toBe(400);
      expect((await response.json() as { error: string }).error, scope).toBe('invalid_client');
    }
    // Even once the client is stored by an authorization request.
    await id.signup();
    await consented(await authorize());
    const stored = await id.request('/api/auth/device/code', {
      session: false, form: { client_id: clientId, scope: attachScopes, resource: mcp },
    });
    expect(stored.status).toBe(400);
    expect(fetched).toHaveLength(1);
    expect(await (await id.db()).prepare('SELECT COUNT(*) AS n FROM deviceCode').first<number>('n')).toBe(0);
  });

  test('the stored scopes are the document scopes, on registration and on every refresh', async () => {
    serve(document({ scope: 'omni:attachments:read', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'] }));
    await id.signup();
    let consentScope: string | null = null;
    const target = await consented(await authorize({ scope: undefined }), async oauthQuery => {
      consentScope = new URLSearchParams(oauthQuery).get('scope');
    });
    expect(consentScope).toBe('omni:attachments:read');
    expect(fetched).toHaveLength(1);
    expect(await clientRow()).toMatchObject({
      scopes: JSON.stringify(['omni:attachments:read']), tokenEndpointAuthMethod: 'none', clientSecret: null,
    });
    const tokens = await jsonOK<Tokens>(await exchange(target.searchParams.get('code')!));
    expect(tokens.scope).toBe('omni:attachments:read');
    const { payload } = await jwtVerify(tokens.access_token, await id.jwks(), { issuer, audience: mcp });
    expect(payload.scope).toBe('omni:attachments:read');
    expect(await errorOf(await authorize({ scope: 'omni:attachments:write' }))).toBe('invalid_scope');
    expect(await errorOf(await authorize())).toBe('invalid_scope');

    // The refreshed document narrows to write: read is gone, and an omitted scope asks for write.
    serve(document({ scope: 'omni:attachments:write' }));
    await expire();
    consentScope = null;
    await consented(await authorize({ scope: undefined }), async oauthQuery => {
      consentScope = new URLSearchParams(oauthQuery).get('scope');
    });
    expect(consentScope).toBe('omni:attachments:write');
    expect(fetched).toHaveLength(2);
    expect((await clientRow())?.scopes).toBe(JSON.stringify(['omni:attachments:write']));
    expect(await errorOf(await authorize({ scope: 'omni:attachments:read' }))).toBe('invalid_scope');
    expect(fetched).toHaveLength(2);
  });

  test('an expired client is refreshed before the Omni scope binding runs', async () => {
    serve(document({ redirect_uris: [redirectUri] }));
    await id.signup();
    await consented(await authorize());
    expect(fetched).toHaveLength(1);

    // The document moves to a new callback. A resourceless request on it must be bound, not
    // validated against the stale row and then handed to the provider to refresh and issue a code.
    // A new path, not a new port: a loopback redirect matches on any port (RFC 8252 §7.3).
    const moved = 'http://127.0.0.1:60123/moved';
    serve(document({ redirect_uris: [moved] }));
    await expire();
    for (const scope of ['omni:attachments:read', attachScopes]) {
      const response = await authorize({ redirect_uri: moved, resource: undefined, scope });
      expect(response.status, scope).toBeLessThan(500);
      const target = await id.redirect(response);
      expect(target.origin + target.pathname, scope).toBe(moved);
      expect(target.searchParams.get('error'), scope).toBe('invalid_target');
      expect(target.searchParams.get('code'), scope).toBeNull();
    }
    expect(fetched).toHaveLength(2);
    expect((await clientRow())?.redirectUris).toBe(JSON.stringify([moved]));

    // The removed callback never receives an error, with or without a resource.
    for (const resource of [undefined, mcp]) {
      const response = await authorize({ resource });
      expect(response.status, String(resource)).toBeLessThan(500);
      const location = response.headers.get('location') ?? (await response.clone().json() as { url?: string }).url ?? '';
      // The provider answers on this service's own error page instead.
      expect(new URL(location, 'http://unset.invalid').origin, String(resource)).toBe(origin);
      expect(location, String(resource)).not.toContain('/callback');
      expect(location, String(resource)).not.toContain('code=');
    }
    expect(fetched).toHaveLength(2);
    expect(await (await id.db()).prepare('SELECT COUNT(*) AS n FROM oauthAccessToken').first<number>('n')).toBe(0);
  });

  test('an expired client whose document is gone or refused gets invalid_client', async () => {
    serve();
    await id.signup();
    await consented(await authorize());
    expect(fetched).toHaveLength(1);
    const cases: Array<[string, () => Response]> = [
      ['not found', () => new Response('gone', { status: 404 })],
      ['identity scope', () => json(document({ scope: 'openid' }))],
      ['no public auth', () => json(document({ token_endpoint_auth_methods_supported: ['client_secret_basic'] }))],
    ];
    for (const [name, answer] of cases) {
      served.set(clientId, answer);
      await expire();
      const before = fetched.length;
      for (const params of [{}, { resource: undefined }]) {
        const response = await authorize(params);
        expect(response.status, name).toBe(400);
        expect(response.headers.get('location'), name).toBeNull();
        expect((await response.json() as { error: string }).error, name).toBe('invalid_client');
      }
      // Each refused request fetched once; the provider never fetched again on its own.
      expect(fetched.length - before, name).toBe(2);
    }
    expect(await (await id.db()).prepare('SELECT COUNT(*) AS n FROM oauthAccessToken').first<number>('n')).toBe(0);
  });

  test('a late seed or a lost link is recovered on retry without another fetch', async () => {
    const db = await id.db();
    await db.prepare('DELETE FROM oauthResource WHERE identifier = ?').bind(mcp).run();
    serve();
    await id.signup();
    // Before the seed: the client is stored, with no link, and refused.
    expect(await errorOf(await authorize())).toBe('invalid_target');
    expect(fetched).toHaveLength(1);
    expect((await clientRow())?.clientDiscoveryId).toBe('cimd');
    expect(await links()).toEqual([]);

    // The seed lands: the fresh client gets its link on the next request, with no fetch.
    const seed = clientSeedSQL(digest('x'.repeat(32))).split(';').filter(sql => sql.trim());
    await db.batch(seed.map(sql => db.prepare(sql)));
    expect(await links()).toEqual([]);
    expect((await consented(await authorize())).searchParams.get('code')).toBeTruthy();
    expect(await links()).toEqual([mcp]);
    expect(fetched).toHaveLength(1);

    // A link lost after the client was stored comes back the same way.
    await db.prepare('DELETE FROM oauthClientResource WHERE clientId = ?').bind(clientId).run();
    const again = await id.redirect(await authorize());
    expect(again.origin + again.pathname).toBe(redirectUri);
    expect(again.searchParams.get('code')).toBeTruthy();
    expect(await links()).toEqual([mcp]);
    expect(fetched).toHaveLength(1);

    // A disabled resource is still refused, link or not.
    await db.prepare('UPDATE oauthResource SET disabled = 1 WHERE identifier = ?').bind(mcp).run();
    expect(await errorOf(await authorize())).toBe('invalid_target');
    expect(await links()).toEqual([mcp]);
    expect(fetched).toHaveLength(1);
  });

  const authorizePost = (params: Record<string, string> = {}) => id.request('/api/auth/oauth2/authorize', {
    form: {
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state: 'cimd-state',
      scope: attachScopes, resource: mcp, code_challenge: digest(pkceVerifier), code_challenge_method: 'S256',
      ...params,
    },
  });
  const refusedOnce = async (name: string, send: () => Promise<WorkerResponse>) => {
    const before = fetched.length;
    const response = await send();
    expect(response.status, name).toBe(400);
    expect(response.headers.get('location'), name).toBeNull();
    expect((await response.json() as { error: string }).error, name).toBe('invalid_client');
    expect(fetched.length - before, name).toBe(1);
  };

  test('a supported auth methods list never names a shared-secret method: first use stores nothing', async () => {
    await id.signup();
    for (const secret of sharedSecretMethods) {
      serve(document({ token_endpoint_auth_methods_supported: ['none', secret] }));
      for (const [method, send] of [['GET', () => authorize()], ['POST', () => authorizePost()]] as const) {
        await refusedOnce(`${secret} ${method}`, send);
        expect(await clientRow(), `${secret} ${method}`).toBeNull();
      }
    }
    expect(await (await id.db()).prepare('SELECT COUNT(*) AS n FROM oauthClientResource WHERE clientId = ?')
      .bind(clientId).first<number>('n')).toBe(0);
  });

  test('a supported auth methods list never names a shared-secret method: a refresh keeps the expired row', async () => {
    serve();
    await id.signup();
    await consented(await authorize());
    expect(fetched).toHaveLength(1);
    await expire();
    const expired = await clientRow();
    expect(JSON.parse(String(expired?.metadata))).toEqual({ cimdExpiresAt: 0 });
    for (const secret of sharedSecretMethods) {
      serve(document({ client_name: 'Refreshed', token_endpoint_auth_methods_supported: ['none', secret] }));
      for (const [method, send] of [['GET', () => authorize()], ['POST', () => authorizePost()]] as const) {
        await refusedOnce(`${secret} ${method}`, send);
        // Neither refreshed nor given a later expiry: the row is exactly the expired one.
        expect(await clientRow(), `${secret} ${method}`).toEqual(expired);
      }
    }
    expect(await (await id.db()).prepare('SELECT COUNT(*) AS n FROM oauthAccessToken').first<number>('n')).toBe(0);
  });

  test('a seeded client is never taken over or refreshed by CIMD discovery', async () => {
    const db = await id.db();
    // An operator row under a URL client_id (not CIMD-owned) is served as stored, with no fetch.
    await db.prepare(`INSERT INTO oauthClient (id, clientId, redirectUris, disabled, tokenEndpointAuthMethod,
      grantTypes, responseTypes, scopes, name) VALUES ('operator', ?, ?, 0, 'none', '["authorization_code"]',
      '["code"]', ?, 'Operator')`).bind(clientId, JSON.stringify([redirectUri]), JSON.stringify(omniAttachmentScopes)).run();
    serve(document({ client_name: 'Takeover' }));
    await id.signup();
    expect(await errorOf(await authorize())).toBe('invalid_target');
    expect(fetched).toHaveLength(0);
    expect(await clientRow()).toMatchObject({ name: 'Operator', clientDiscoveryId: null });
  });
});
