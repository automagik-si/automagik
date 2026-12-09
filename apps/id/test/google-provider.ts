import { randomUUID, createHash } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { expect } from 'vitest';

export const googleConfig = {
  GOOGLE_CLIENT_ID: 'test-google-web-client',
  GOOGLE_CLIENT_SECRET: 'test-google-secret',
};
export const googleAuthorization = 'https://accounts.google.com/o/oauth2/v2/auth';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const jwksEndpoint = 'https://www.googleapis.com/oauth2/v3/certs';

/** Test only: answer Google's network endpoints while the Worker verifies real signatures. */
export async function googleProvider() {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const wrongKey = (await generateKeyPair('RS256')).privateKey;
  const jwk = { ...await exportJWK(publicKey), kid: 'test-google-key', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, { redirectUri: string; challenge: string; jwt: string }>();
  const images = new Map<string, () => Response>();
  const visited: string[] = [];
  const outbound = async (request: Pick<Request, 'method' | 'url' | 'text'>) => {
    visited.push(request.url);
    if (request.url === jwksEndpoint && request.method === 'GET') {
      return Response.json({ keys: [jwk] });
    }
    if (request.url === tokenEndpoint && request.method === 'POST') {
      const form = new URLSearchParams(await request.text());
      const code = form.get('code') ?? '';
      const record = codes.get(code);
      codes.delete(code);
      const verifier = form.get('code_verifier') ?? '';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      if (!record || record.challenge !== challenge ||
          form.get('grant_type') !== 'authorization_code' ||
          form.get('client_id') !== googleConfig.GOOGLE_CLIENT_ID ||
          form.get('client_secret') !== googleConfig.GOOGLE_CLIENT_SECRET ||
          form.get('redirect_uri') !== record.redirectUri) {
        return new Response(null, { status: 400 });
      }
      return Response.json({
        id_token: record.jwt, access_token: 'google-access-fixture',
        refresh_token: 'google-refresh-fixture',
      });
    }
    return images.get(request.url)?.() ?? new Response(null, { status: 502 });
  };

  async function callback(url: URL, claims: Record<string, unknown> = {}, badSignature = false) {
    expect(url.origin + url.pathname).toBe(googleAuthorization);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe('openid profile email');
    expect(url.searchParams.get('client_id')).toBe(googleConfig.GOOGLE_CLIENT_ID);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    for (const proof of ['nonce', 'state', 'code_challenge']) {
      expect(url.searchParams.get(proof)).toMatch(/^[\w-]{43}$/);
    }
    const redirectUri = url.searchParams.get('redirect_uri')!;
    const target = new URL(redirectUri);
    expect(target.pathname).toBe('/api/auth/callback/google');
    const code = randomUUID();
    const now = Math.floor(Date.now() / 1000);
    const jwt = await new SignJWT({
      iss: 'https://accounts.google.com', aud: googleConfig.GOOGLE_CLIENT_ID,
      sub: 'google-subject-1', nonce: url.searchParams.get('nonce'), exp: now + 300, iat: now,
      hd: 'northwind.example', email_verified: true, name: 'Example User',
      email: 'person@northwind.example', ...claims,
    }).setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
      .sign(badSignature ? wrongKey : privateKey);
    codes.set(code, { jwt, redirectUri, challenge: url.searchParams.get('code_challenge')! });
    target.search = new URLSearchParams({ code, state: url.searchParams.get('state')! }).toString();
    return target;
  }
  return { callback, outbound, visited, images };
}
