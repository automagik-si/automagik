import type { OAuthProviderExtension } from '@better-auth/oauth-provider';

export const SIGN_IN_METHOD_CLAIM = 'https://id.automagik.si/sign_in_method';

export function sessionSignInMethod(db: D1Database): OAuthProviderExtension {
  return {
    claims: {
      async idToken({ sessionId, user, grantType }) {
        if (grantType !== 'authorization_code' || !sessionId || !user) return {};
        const session = await db.prepare('SELECT signInMethod FROM session WHERE id = ? AND userId = ?')
          .bind(sessionId, user.id).first<{ signInMethod: string | null }>();
        // Both paths that record passkey use require successful WebAuthn user verification.
        // Legacy sessions have no recorded method. The provider owns auth_time and nonce.
        if (session?.signInMethod === 'passkey') {
          // The pinned provider patch carries this extension's WebAuthn proof into the signed ID token.
          return { amr: ['webauthn'], [SIGN_IN_METHOD_CLAIM]: 'passkey' };
        }
        if (session?.signInMethod === 'whatsapp') return { [SIGN_IN_METHOD_CLAIM]: 'whatsapp' };
        return {};
      },
    },
  };
}
