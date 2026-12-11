import type { OAuthProviderExtension } from '@better-auth/oauth-provider';
import { DB_NOW, DEVICE_CODE_GRANT } from './device-authorization';
import { freshLinkedGoogleDomain, LINKED_GOOGLE_DOMAIN_JOIN, type LinkedGoogleDomain } from './google';

export const SIGN_IN_METHOD_CLAIM = 'https://id.automagik.si/sign_in_method';
export const VERIFIED_DOMAIN_CLAIM = 'https://id.automagik.si/verified_domain';
export const LINKED_VERIFIED_DOMAIN_CLAIM = 'https://id.automagik.si/linked_verified_domain';
export const LINKED_DOMAIN_VERIFIED_AT_CLAIM = 'https://id.automagik.si/linked_domain_verified_at';

type SessionProof = {
  signInMethod: string | null;
  verifiedDomain: string | null;
  linkedDomain: ReturnType<typeof freshLinkedGoogleDomain>;
};

type ClaimInput = { sessionId?: string; user?: { id: string } | null; grantType?: string };

/**
 * The sign-in method behind a grant, signed into its ID token and its access token (RFC 9068).
 * Only a grant a person just made says how they signed in: a code exchange names the session
 * that authorized it, and a redeemed device code names the passkey session that approved it,
 * read from the code the provider consumed (patches/oauth-provider-webauthn.patch). Either way
 * the session must still be the account's and unexpired: a session that has ended or expired, a
 * refresh, an unknown or a legacy session says nothing.
 */
export function sessionSignInMethod(db: D1Database): OAuthProviderExtension {
  const known = new Map<string, Promise<SessionProof | null>>();
  async function method({ sessionId, user, grantType }: ClaimInput): Promise<SessionProof | null> {
    if (!user || !sessionId) return null;
    if (grantType !== 'authorization_code' && grantType !== DEVICE_CODE_GRANT) return null;
    const key = `${sessionId}:${user.id}`;
    if (!known.has(key)) {
      // The session must also be unexpired by the database's own clock: an expired row can outlive
      // its expiry until something deletes it, and it proves nothing (Better Auth stores ISO 8601 UTC).
      known.set(key, db.prepare(`SELECT session.signInMethod, session.verifiedDomain,
        enterprise.domain AS linkedVerifiedDomain, google.domainVerifiedAt AS linkedDomainVerifiedAt
        FROM session ${LINKED_GOOGLE_DOMAIN_JOIN}
        WHERE session.id = ? AND session.userId = ? AND expiresAt > ${DB_NOW}`)
        .bind(sessionId, user.id).first<Omit<SessionProof, 'linkedDomain'> & LinkedGoogleDomain>()
        .then(row => row && { ...row, linkedDomain: freshLinkedGoogleDomain(row) }));
    }
    return known.get(key)!;
  }
  async function claims(input: ClaimInput) {
    const { signInMethod, verifiedDomain, linkedDomain } = await method(input) ?? {};
    // Both paths that record passkey use require successful WebAuthn user verification.
    // The pinned provider patch carries this extension's WebAuthn proof into the signed tokens.
    if (signInMethod === 'passkey') return {
      amr: ['webauthn'], [SIGN_IN_METHOD_CLAIM]: 'passkey',
      ...(linkedDomain ? {
        [LINKED_VERIFIED_DOMAIN_CLAIM]: linkedDomain.linkedVerifiedDomain,
        [LINKED_DOMAIN_VERIFIED_AT_CLAIM]: Math.floor(linkedDomain.linkedDomainVerifiedAt / 1000),
      } : {}),
    };
    if (signInMethod === 'whatsapp') return { [SIGN_IN_METHOD_CLAIM]: 'whatsapp' };
    if (signInMethod === 'google') return {
      [SIGN_IN_METHOD_CLAIM]: 'google',
      ...(verifiedDomain ? { [VERIFIED_DOMAIN_CLAIM]: verifiedDomain } : {}),
    };
    return {};
  }
  return { claims: { idToken: claims, accessToken: claims } };
}
