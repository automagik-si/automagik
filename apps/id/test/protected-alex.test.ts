import { expect, test } from 'vitest';
import { jwtVerify } from 'jose';
import { issuer, origin, p1aWorker } from './brain-p1a';
// @ts-expect-error Desktop's native PKCE client is plain JavaScript.
import { createProtectedAlexFlow, createSignInFlow, DEFAULT_SIGN_IN_SETTINGS } from '../../desktop/src/sign-in.js';

// @ts-expect-error Desktop account state is plain JavaScript.
import { createAccount } from '../../desktop/src/account.js';

const id = p1aWorker();
const audience = 'https://llm.automagik.si';

function flowFor(subject: string, isCurrent = () => true) {
  return createProtectedAlexFlow({ subject, isCurrent, ...transport(true) });
}

function transport(inference: boolean) {
  return {
    timeoutMs: 5000,
    async fetch(address: string, init: RequestInit) {
      const url = new URL(address);
      expect(url.origin).toBe(origin);
      const form = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : undefined;
      return id.request(url.pathname + url.search, { form, session: false });
    },
    async openExternal(address: string) {
      const url = new URL(address);
      expect(url.origin).toBe(origin);
      expect(url.searchParams.get('resource')).toBe(inference ? audience : null);
      expect(url.searchParams.get('prompt')).toBe(inference ? 'consent' : null);
      const consent = await id.redirect(await id.request(url.pathname + url.search));
      if (inference) expect(consent.pathname).toBe('/consent');
      const callback = !inference ? consent : await id.redirect(await id.request('/api/auth/oauth2/consent', {
        json: { accept: true, oauth_query: consent.search.slice(1) },
      }));
      expect(callback.origin + callback.pathname).toBe(url.searchParams.get('redirect_uri'));
      expect(callback.hostname).toBe('127.0.0.1');
      await fetch(callback, { redirect: 'manual' });
    },
  };
}

test('Desktop PKCE works against ID, without a second account or CLI login', async () => {
  await id.signup();
  const subject = await (await id.db()).prepare('SELECT userId FROM session LIMIT 1').first<string>('userId');
  const settings = DEFAULT_SIGN_IN_SETTINGS;
  const account = createAccount({ settings, flow: createSignInFlow({ settings, ...transport(false) }) });
  expect(account.protectedAlexFlow(transport(true))).toBeNull();
  expect((await account.signIn()).ok).toBe(true);
  const flow = account.protectedAlexFlow(transport(true));
  try {
    const grant = await flow.signIn();
    expect(grant.claims.sub).toBe(subject);
    const renewed = await flow.refresh(grant.refreshToken);
    const { payload } = await jwtVerify(renewed.accessToken, await id.jwks(), { issuer, audience });
    expect(payload.client_id).toBe('automagik-desktop-alex');
    expect(payload.sub).toBe(subject);
    expect(String(payload.scope).split(' ').sort()).toEqual(['llm:inference', 'llm:usage:read', 'offline_access', 'openid', 'profile']);
    await flow.revoke(renewed.refreshToken);
    await expect(flow.refresh(renewed.refreshToken)).rejects.toMatchObject({ code: 'token' });
    expect(account.status().signedIn).toBe(true);
  } finally { flow.close(); account.close(); }
});

test('a different browser account cannot supply the Desktop grant', async () => {
  await id.signup();
  const flow = flowFor('different-person');
  try { await expect(flow.signIn()).rejects.toMatchObject({ code: 'subject' }); }
  finally { flow.close(); }
});

test('a late grant is revoked if the account changes during consent', async () => {
  await id.signup();
  const subject = await (await id.db()).prepare('SELECT userId FROM session LIMIT 1').first<string>('userId');
  let first = true;
  const flow = flowFor(subject!, () => {
    if (!first) return false;
    first = false;
    return true;
  });
  try {
    await expect(flow.signIn()).rejects.toMatchObject({ code: 'subject' });
    const active = await (await id.db()).prepare(
      "SELECT count(*) AS n FROM oauthRefreshToken WHERE clientId = 'automagik-desktop-alex' AND revoked IS NULL"
    ).first<number>('n');
    expect(active).toBe(0);
  } finally { flow.close(); }
});
