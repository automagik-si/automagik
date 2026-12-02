// Bundled directly by Vitest into disposable workerd. No Wrangler registration.
import { calculateJwkThumbprint, importJWK, jwtVerify, SignJWT } from 'jose';
import { GrantStore, issuer, methodClaim, remoteResource, reviewed, type Binding } from './store';

interface Env {
  DB: D1Database;
  SIGNING_PRIVATE: string;
  SIGNING_PUBLIC: string;
}
interface Input {
  binding: Binding;
  id: string;
  token: string;
  proof: string;
  sub: string;
  installation: string;
  peer: string;
  instance: string;
  lane: string;
  action: string;
  nonce: string;
  now: number;
}

async function prove(env: Env, input: Input, operation: string, reference: string) {
  if (!input.proof) return false;
  try {
    const [encoded] = input.proof.split('.');
    const { jwk } = JSON.parse(Buffer.from(encoded, 'base64url').toString());
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || jwk.d ||
        await calculateJwkThumbprint(jwk) !== input.binding.jkt) return false;
    const { payload } = await jwtVerify(input.proof, await importJWK(jwk, 'ES256'), {
      algorithms: ['ES256'], audience: issuer, currentDate: new Date(input.now * 1000),
      requiredClaims: ['exp', 'iat', 'jti'], maxTokenAge: 60,
    });
    if (payload.operation !== operation || payload.reference !== reference || payload.resource !== input.binding.aud ||
        payload.client !== input.binding.client || payload.org !== input.binding.org || payload.scope !== input.binding.scope) return false;
    const inserted = await env.DB.prepare('INSERT OR IGNORE INTO proof_use VALUES (?,?)')
      .bind(payload.jti!, payload.exp!).run();
    return inserted.meta.changes === 1;
  } catch {
    return false;
  }
}

async function issued(env: Env, result: NonNullable<Awaited<ReturnType<GrantStore['exchange']>>>, now: number) {
  const { grant, token } = result;
  const access = await new SignJWT({ grant_id: grant.id, client_id: grant.client,
    cnf: { jkt: grant.jkt }, scope: grant.scope })
    .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid: 'fixture' })
    .setIssuer(issuer).setSubject(grant.sub).setAudience(grant.aud)
    .setIssuedAt(now).setExpirationTime(now + 300).sign(await importJWK(JSON.parse(env.SIGNING_PRIVATE), 'ES256'));
  return Response.json({ grant, token, access });
}

async function verifyAccess(env: Env, input: Input, store: GrantStore, route: string) {
  const { payload } = await jwtVerify(input.token, await importJWK(JSON.parse(env.SIGNING_PUBLIC), 'ES256'), {
    issuer, audience: route === '/remote' ? remoteResource : input.binding.aud,
    algorithms: ['ES256'], typ: 'at+jwt', currentDate: new Date(input.now * 1000),
  });
  if (typeof payload.grant_id !== 'string' || typeof payload.aud !== 'string') return false;
  const grant = await store.active(payload.grant_id, input.now);
  if (!grant || grant.sub !== payload.sub || grant.aud !== payload.aud || grant.aud !== input.binding.aud ||
      grant.client !== payload.client_id || grant.client !== input.binding.client ||
      grant.scope !== payload.scope || grant.jkt !== input.binding.jkt ||
      (payload.cnf as { jkt?: string } | undefined)?.jkt !== grant.jkt) return false;
  if (!await prove(env, input, route, input.token)) return false;
  if (route === '/remote') return true;
  return !!await env.DB.prepare(`SELECT 1 FROM enrolled WHERE installation = ? AND org = ? AND
    aud = ? AND sub = ? AND jkt = ? AND peer = ? AND instance = ? AND lane = ?`)
    .bind(grant.installation, grant.org, grant.aud, grant.sub, grant.jkt, input.peer, input.instance, input.lane).first();
}

async function stepUp(env: Env, input: Input) {
  const { payload } = await jwtVerify(input.token, await importJWK(JSON.parse(env.SIGNING_PUBLIC), 'ES256'), {
    algorithms: ['ES256'], issuer, audience: 'brain-cli-fixture', currentDate: new Date(input.now * 1000),
    requiredClaims: ['sub', 'exp', 'iat', 'nonce', 'auth_time'],
  });
  if (payload.nonce !== input.nonce || payload[methodClaim] !== 'passkey' ||
      payload.flow !== 'authorization_code' || typeof payload.auth_time !== 'number' ||
      !Number.isInteger(payload.auth_time) || payload.auth_time > input.now + 5) return false;
  const accepted = await env.DB.prepare(`UPDATE local_nonce SET used = 1 WHERE nonce = ?
    AND sub = ? AND installation = ? AND action = ? AND used = 0 AND issued <= ?
    AND issued + 300 > ? AND issued - 5 <= ?`)
    .bind(input.nonce, payload.sub!, input.installation, input.action, input.now, input.now, payload.auth_time).run();
  return accepted.meta.changes === 1;
}

const refused = () => Response.json({ error: 'invalid_grant' }, { status: 400 });

export default {
  async fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    const input = await request.json<Input>();
    const { binding, id, now } = input;
    const store = new GrantStore(env.DB);
    try {
      switch (path) {
        case '/code': {
          if (!await prove(env, input, path, '')) return refused();
          const code = await store.createCode(binding, now);
          return code ? Response.json({ code }) : refused();
        }
        case '/approve':
          return await store.approve(id, binding, input.sub, input.installation, now)
            ? new Response(null, { status: 204 }) : refused();
        case '/exchange': {
          if (!await prove(env, input, path, id)) return refused();
          const result = await store.exchange(id, binding, now);
          return result ? issued(env, result, now) : refused();
        }
        case '/oauth2/token':
        case '/oauth2/revoke': {
          const grant = await store.lookup(input.token);
          // Explicit marker for this fixture's dispatch test. The real non-Brain handler is
          // exercised separately by the unchanged RFC 0032 refresh suite.
          if (!grant || grant.client !== binding.client) return refused();
          if (!reviewed.has(grant.client)) return Response.json({ path: 'rfc0032' });
          if (!await prove(env, input, path, input.token)) return refused();
          if (path === '/oauth2/revoke') {
            return await store.revoke(input.token, binding) ? new Response(null, { status: 204 }) : refused();
          }
          const result = await store.rotate(input.token, binding, now);
          return result ? issued(env, result, now) : refused();
        }
        case '/local':
        case '/remote':
          return new Response(null, { status: await verifyAccess(env, input, store, path) ? 204 : 401 });
        case '/step-up':
          return new Response(null, { status: await stepUp(env, input) ? 204 : 401 });
        case '/cleanup':
          return Response.json(await store.cleanup(now));
        default:
          return new Response(null, { status: 404 });
      }
    } catch {
      if (['/local', '/remote', '/step-up'].includes(path)) return new Response(null, { status: 401 });
      return Response.json({ error: 'storage_unavailable' }, { status: 503 });
    }
  },
};
