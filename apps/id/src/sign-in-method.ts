import type { OAuthProviderExtension } from '@better-auth/oauth-provider';
import { refreshRevocationPolicy } from './client-policy';

export const SIGN_IN_METHOD_CLAIM = 'https://id.automagik.si/sign_in_method';

export function sessionSignInMethod(db: D1Database): OAuthProviderExtension {
  return {
    claims: {
      async idToken({ client, sessionId, user, grantType }) {
        if (grantType !== 'authorization_code' || !sessionId || !user ||
            refreshRevocationPolicy(client) !== 'strict-per-grant') return {};
        const session = await db.prepare('SELECT signInMethod FROM session WHERE id = ? AND userId = ?')
          .bind(sessionId, user.id).first<{ signInMethod: string | null }>();
        // Both paths that record passkey use require successful WebAuthn user verification.
        // Legacy sessions have no recorded method. The provider owns auth_time and nonce.
        const method = session?.signInMethod;
        return method === 'passkey' || method === 'whatsapp' ? { [SIGN_IN_METHOD_CLAIM]: method } : {};
      },
    },
  };
}
