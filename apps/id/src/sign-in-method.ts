import type { OAuthProviderExtension } from '@better-auth/oauth-provider';
import { DEVICE_CODE_GRANT, type DeviceCodeProof } from './device-authorization';

export const SIGN_IN_METHOD_CLAIM = 'https://id.automagik.si/sign_in_method';

type ClaimInput = { sessionId?: string; user?: { id: string } | null; grantType?: string };

/**
 * The sign-in method behind a grant, signed into its ID token and its access token (RFC 9068).
 * Only a grant a person just made says how they signed in: a code exchange names the session
 * that authorized it, an approved device code names the passkey session that approved it. A
 * refresh never does, and an unknown or legacy session says nothing.
 */
export function sessionSignInMethod(db: D1Database, proof: DeviceCodeProof = {}): OAuthProviderExtension {
  const known = new Map<string, Promise<string | null>>();
  async function method({ sessionId, user, grantType }: ClaimInput): Promise<string | null> {
    if (!user) return null;
    if (grantType === DEVICE_CODE_GRANT) {
      // Written only when a passkey session claimed or approved this code (device-authorization.ts).
      return proof.userId === user.id && proof.signInMethod === 'passkey' ? 'passkey' : null;
    }
    if (grantType !== 'authorization_code' || !sessionId) return null;
    const key = `${sessionId}:${user.id}`;
    if (!known.has(key)) {
      known.set(key, db.prepare('SELECT signInMethod FROM session WHERE id = ? AND userId = ?')
        .bind(sessionId, user.id).first<{ signInMethod: string | null }>().then(row => row?.signInMethod ?? null));
    }
    return known.get(key)!;
  }
  async function claims(input: ClaimInput) {
    const signedInWith = await method(input);
    // Both paths that record passkey use require successful WebAuthn user verification.
    // The pinned provider patch carries this extension's WebAuthn proof into the signed tokens.
    if (signedInWith === 'passkey') return { amr: ['webauthn'], [SIGN_IN_METHOD_CLAIM]: 'passkey' };
    if (signedInWith === 'whatsapp') return { [SIGN_IN_METHOD_CLAIM]: 'whatsapp' };
    return {};
  }
  return { claims: { idToken: claims, accessToken: claims } };
}
