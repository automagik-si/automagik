// Cleanup of accounts whose passkey ceremony was abandoned, and of expired device codes.
//
// `GET /api/auth/passkey/generate-register-options` needs no session, so it creates the user row
// before any passkey exists. A person who cancels the authenticator prompt, or a client that only
// asks for options, leaves a user with no way to sign in. The scheduled handler removes them.

/**
 * How old a passkeyless user must be before it is removed. A registration challenge lives for
 * minutes, so a day leaves every ceremony that could still finish untouched, including one
 * delayed by a slow authenticator or a clock that is somewhat off.
 */
export const ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/** At most this many users are removed per run, so one run stays short on a large backlog. */
export const ORPHAN_BATCH_LIMIT = 100;

/** Leave expired access receipts in place for five minutes to allow for clock skew. */
export const STRICT_ACCESS_SWEEP_GRACE_MS = 5 * 60 * 1000;

/** Bound the number of access receipts removed by one sweep. */
export const STRICT_ACCESS_BATCH_LIMIT = 500;

// A user is an orphan only when every condition holds: older than the cutoff, no passkey, no
// verified phone number, no Google account, no OAuth
// client of its own, and no live session. The live-session guard is explicit rather than
// relying on the invariant that a real account always has another sign-in method: an expired
// session row is cleanup's to remove with its user, a live one is in use. The date columns hold
// ISO 8601 strings, which compare in time order.
// The order makes LIMIT pick the same rows in every statement of the batch.
const ORPHANS = `SELECT u.id FROM "user" u
  WHERE u.createdAt < ?1
    AND NOT EXISTS (SELECT 1 FROM passkey p WHERE p.userId = u.id)
    AND u.phoneNumber IS NULL
    AND NOT EXISTS (SELECT 1 FROM account a WHERE a.userId = u.id AND a.providerId = 'google')
    AND NOT EXISTS (SELECT 1 FROM oauthClient c WHERE c.userId = u.id)
    AND NOT EXISTS (SELECT 1 FROM session s WHERE s.userId = u.id AND s.expiresAt > ?2)
  ORDER BY u.createdAt, u.id LIMIT ?3`;

/**
 * Removes up to ORPHAN_BATCH_LIMIT orphan users with their sessions, accounts and passkey
 * registration challenges, in one D1 batch (a single transaction). Returns how many users went.
 */
export async function cleanupOrphanUsers(db: D1Database, now = Date.now()): Promise<number> {
  const cutoff = new Date(now - ORPHAN_MIN_AGE_MS).toISOString();
  const at = new Date(now).toISOString();
  const bind = (sql: string) => db.prepare(sql).bind(cutoff, at, ORPHAN_BATCH_LIMIT);
  // Better Auth keeps a registration challenge in `verification` with the user id inside its JSON
  // value; other verification values need not be JSON, so only valid JSON is inspected.
  const results = await db.batch([
    bind(`DELETE FROM verification WHERE CASE WHEN json_valid(value)
      THEN json_extract(value, '$.userData.id') END IN (${ORPHANS})`),
    bind(`DELETE FROM session WHERE userId IN (${ORPHANS})`),
    bind(`DELETE FROM account WHERE userId IN (${ORPHANS})`),
    bind(`DELETE FROM "user" WHERE id IN (${ORPHANS})`),
  ]);
  return results[3].meta.changes ?? 0;
}

/** At most this many expired device codes are removed per run. */
export const DEVICE_CODE_BATCH_LIMIT = 500;

/**
 * Removes up to DEVICE_CODE_BATCH_LIMIT device authorization codes past their expiry, whatever
 * their state: pending, approved but never redeemed, or denied but never polled again. A redeemed
 * or denied code the client polled is gone already. Returns how many codes went.
 */
export async function cleanupExpiredDeviceCodes(db: D1Database, now = Date.now()): Promise<number> {
  const result = await db.prepare(`DELETE FROM deviceCode WHERE id IN (SELECT id FROM deviceCode
    WHERE expiresAt < ?1 ORDER BY expiresAt, id LIMIT ?2)`)
    .bind(new Date(now).toISOString(), DEVICE_CODE_BATCH_LIMIT).run();
  return result.meta.changes ?? 0;
}

export async function cleanupExpiredStrictAccess(db: D1Database, now = Date.now()): Promise<number> {
  const cutoffSeconds = Math.floor((now - STRICT_ACCESS_SWEEP_GRACE_MS) / 1000);
  const result = await db.prepare(`DELETE FROM strictOAuthAccess WHERE digest IN (
    SELECT digest FROM strictOAuthAccess WHERE expiresAt <= ?1 ORDER BY expiresAt, digest LIMIT ?2
  )`).bind(cutoffSeconds, STRICT_ACCESS_BATCH_LIMIT).run();
  return result.meta.changes ?? 0;
}

export async function cleanupExpiredGoogleChallenges(db: D1Database, now = Date.now()) {
  await db.prepare(`DELETE FROM google_challenge WHERE stateHash IN (
    SELECT stateHash FROM google_challenge
    WHERE expiresAt <= ? ORDER BY expiresAt LIMIT 500)`).bind(now).run();
}

export async function cleanupExpiredWorkloadJtis(db: D1Database, now = Date.now()) {
  await db.prepare(`DELETE FROM workload_jti_replay WHERE (issuer, jti) IN (
    SELECT issuer, jti FROM workload_jti_replay
    WHERE expiresAt <= ?1 ORDER BY expiresAt, issuer, jti LIMIT 500
  )`).bind(Math.floor(now / 1000) - 300).run();
}

export async function cleanupExpiredWorkloadRateLimits(db: D1Database, now = Date.now()) {
  await db.prepare(`DELETE FROM workload_rate_limit WHERE bucketKey IN (
    SELECT bucketKey FROM workload_rate_limit
    WHERE expiresAt <= ?1 ORDER BY expiresAt, bucketKey LIMIT 500
  )`).bind(Math.floor(now / 1000)).run();
}
