// Translate ticket checks and D1 reservation state into Better Auth's JSON API errors.
import { APIError } from 'better-auth/api';
import {
  AdmissionRefused, admissionExpired, reserveSignup, verifyAdmission, ADMISSION_MESSAGES,
  type Admission, type AdmissionCode, type AdmissionEnv, type RecoveryAdmission,
} from './admission';

/** A refused ticket: HTTP 403 with `{code, message}`. */
export function refusal(code: AdmissionCode): APIError {
  return new APIError('FORBIDDEN', { code, message: ADMISSION_MESSAGES[code] });
}

const RECOVERY_ERRORS = {
  INVITATION_REQUIRED: { code: 'RECOVERY_REQUIRED', message: 'Recovering an account needs a recovery link' },
  INVITATION_INVALID: { code: 'RECOVERY_INVALID', message: 'This recovery link is not valid or has expired' },
  INVITATION_USED: { code: 'RECOVERY_USED', message: 'This recovery link has already been used' },
} satisfies Record<AdmissionCode, { code: string; message: string }>;

export function recoveryRefusal(code: AdmissionCode): APIError {
  return new APIError('FORBIDDEN', RECOVERY_ERRORS[code]);
}

/** Verify the named account and the shared ticket claim before a ceremony can write anything. */
export async function checkRecovery(env: AdmissionEnv & { DB: D1Database }, token: string | null) {
  let ticket: RecoveryAdmission;
  try {
    ticket = await verifyAdmission(env, token, 'recover');
  } catch (error) {
    if (error instanceof AdmissionRefused) throw recoveryRefusal(error.code);
    throw error;
  }
  const { code, user } = await recoveryState(env.DB, ticket);
  if (!user || code) throw recoveryRefusal(code ?? 'INVITATION_INVALID');
  return { ticket, name: user.name };
}

export async function recoveryState(db: D1Database, ticket: RecoveryAdmission) {
  const user = await db.prepare(`SELECT name, EXISTS (SELECT 1 FROM admission_ticket WHERE jti = ?1) AS claimed
    FROM "user" WHERE id = ?2`).bind(ticket.jti, ticket.sub).first<{ name: string; claimed: number }>();
  const code: AdmissionCode | null = !user || admissionExpired(ticket.expiresAt) ? 'INVITATION_INVALID' :
    user.claimed ? 'INVITATION_USED' : null;
  return { code, user };
}

/** Checks a sign-up ticket without writing anything. */
export async function checkTicket(env: AdmissionEnv, token: string | null | undefined): Promise<Admission> {
  try {
    return await verifyAdmission(env, token, 'signup');
  } catch (error) {
    if (error instanceof AdmissionRefused) throw refusal(error.code);
    throw error;
  }
}

/** A valid, unused ticket's reserved user id, jti and optional display name; refuses before any row is written otherwise. */
export async function admitSignup(env: AdmissionEnv & { DB: D1Database },
  token: string | null | undefined): Promise<{ id: string; jti: string; name?: string }> {
  const admission = await checkTicket(env, token);
  try {
    const id = await reserveSignup(env.DB, admission);
    return admission.name ? { id, jti: admission.jti, name: admission.name } : { id, jti: admission.jti };
  } catch (error) {
    if (error instanceof AdmissionRefused) throw refusal(error.code);
    throw error;
  }
}

/** Updates a pending signup user's display name atomically; refuses if the ticket was spent concurrently. */
export async function setPendingSignupName(db: D1Database, userId: string, jti: string, name: string): Promise<string> {
  const row = await db.prepare(`UPDATE "user" SET name = ?1, updatedAt = ?2
    WHERE id = ?3
      AND EXISTS (SELECT 1 FROM admission_ticket WHERE jti = ?4 AND userId = ?3 AND state = 'pending' AND purpose = 'signup')
      AND NOT EXISTS (SELECT 1 FROM passkey WHERE userId = ?3)
      AND phoneNumber IS NULL
    RETURNING name`).bind(name, new Date().toISOString(), userId, jti).first<{ name: string }>();
  if (!row) throw refusal('INVITATION_USED');
  return row.name;
}

/** Inspect the reservation at verification. After a storage error, an already persisted
 * credential means a later operation failed: preserve the original provider error. */
export async function passkeyAdmissionFailure(db: D1Database, userId: string, savedCredentialId?: string):
  Promise<AdmissionCode | null> {
  const row = await db.prepare(`SELECT state, expiresAt <= cutoff AS expired,
    EXISTS (SELECT 1 FROM passkey WHERE userId = ?1 AND credentialID = ?2) AS saved
    FROM admission_ticket, admission_clock WHERE userId = ?1 AND ceremonies > 0`).bind(userId, savedCredentialId ?? null)
    .first<{ state: string; expired: number; saved: number }>();
  if (row?.saved) return null;
  if (!row || row.state !== 'pending') return 'INVITATION_USED';
  return row.expired ? 'INVITATION_INVALID' : null;
}

/** A short-lived authorization for this verified (user, credential) pair. The INSERT trigger
 * checks the invitation or live owner session again and consumes this row atomically. */
export async function authorizeCredential(db: D1Database, userId: string, credentialId: string,
  authorization: { purpose: 'signup' } | { purpose: 'add'; sessionId: string; freshUntil: number } |
    { purpose: 'recover'; ticket: RecoveryAdmission }) {
  const now = Date.now();
  const deadline = now + 60_000;
  const expiresAt = authorization.purpose === 'add' ? Math.min(deadline, authorization.freshUntil) : deadline;
  const issued = await db.batch([
    // A failed write or interrupted Worker can leave a short-lived authorization behind.
    db.prepare(`DELETE FROM passkey_write_authorization WHERE rowid IN
      (SELECT rowid FROM passkey_write_authorization WHERE expiresAt <= ? LIMIT 20)`).bind(new Date(now).toISOString()),
    db.prepare(`INSERT INTO passkey_write_authorization
      (userId, credentialId, purpose, sessionId, expiresAt, recoveryJti, recoveryExpiresAt)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(userId, credentialId) DO UPDATE
      SET purpose = excluded.purpose, sessionId = excluded.sessionId, expiresAt = excluded.expiresAt,
        recoveryJti = excluded.recoveryJti, recoveryExpiresAt = excluded.recoveryExpiresAt
      WHERE passkey_write_authorization.expiresAt <= ?
        OR (passkey_write_authorization.purpose = excluded.purpose
          AND passkey_write_authorization.sessionId IS excluded.sessionId
          AND passkey_write_authorization.recoveryJti IS excluded.recoveryJti)`)
      .bind(userId, credentialId, authorization.purpose, authorization.purpose === 'add' ? authorization.sessionId : null,
        new Date(expiresAt).toISOString(), authorization.purpose === 'recover' ? authorization.ticket.jti : null,
        authorization.purpose === 'recover' ? authorization.ticket.expiresAt : null, new Date(now).toISOString()),
  ]);
  if (!issued[1].meta.changes) throw new APIError('CONFLICT', { message: 'Please start again' });
}
