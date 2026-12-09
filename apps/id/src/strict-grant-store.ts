import type { Confirmation } from '@better-auth/oauth-provider';

type DbValue = string | number | null;
export type Grant = {
  id: string;
  clientId: string;
  userId: string;
  resource: string | null;
  currentRefreshId: string | null;
  idleExpiresAt: number;
  revokedAt: number | null;
};
export type StoredRefresh = {
  id: string;
  token: string;
  clientId: string;
  clientRowId: string;
  sessionId: string | null;
  userId: string;
  referenceId: string | null;
  authorizationCodeId: string | null;
  authTime: string | null;
  scopes: string;
  confirmation: string | null;
  requestedUserInfoClaims: string | null;
  createdAt: string;
  expiresAt: string;
};
export type DraftToken = {
  id: string;
  token: string;
  clientId: string;
  userId: string;
  sessionId?: string;
  referenceId?: string;
  scopes: string[];
  resources?: string[];
  confirmation?: Confirmation;
  requestedUserInfoClaims?: string[];
  refreshId?: string;
  createdAt: Date;
  expiresAt: Date;
};

// Better Auth 1.7.21 authorization codes live for 600s; retain replay tracking for 1h (code lifetime + 50m margin).
export const REPLAY_SWEEP_AGE_SECONDS = 60 * 60;
export const REPLAY_SWEEP_BATCH_LIMIT = 20;

export const epochSeconds = () => Math.floor(Date.now() / 1000);

export class StrictGrantStore {
  constructor(private readonly db: D1Database) {}

  private sql(query: string, ...values: DbValue[]) {
    return this.db.prepare(query).bind(...values);
  }

  client(clientId: string) {
    return this.sql('SELECT id, clientId FROM oauthClient WHERE clientId = ?', clientId)
      .first<{ id: string; clientId: string }>();
  }

  refresh(digest: string) {
    return this.sql(`SELECT t.*, c.id AS clientRowId FROM oauthRefreshToken t
      JOIN oauthClient c ON c.clientId = t.clientId WHERE t.token = ?`, digest).first<StoredRefresh>();
  }

  grant(id: string) {
    return this.sql('SELECT * FROM strictOAuthGrant WHERE id = ?', id).first<Grant>();
  }

  access(digest: string, now: number) {
    return this.sql(`SELECT g.*,
      (g.revokedAt IS NULL AND g.idleExpiresAt > ?2 AND ${clientAndResourceActive}
        AND (g.currentRefreshId IS NULL OR EXISTS (
          SELECT 1 FROM oauthRefreshToken t WHERE t.id = g.currentRefreshId AND t.revoked IS NULL
        ))) AS active
      FROM strictOAuthAccess a JOIN strictOAuthGrant g ON a.grantId = g.id
      WHERE a.digest = ?1 AND a.expiresAt > ?2`, digest, now).first<Grant & { active: number }>();
  }

  opaqueAccessOwner(digest: string) {
    return this.sql(`SELECT t.clientId, c.id AS clientRowId,
        EXISTS (SELECT 1 FROM strictOAuthGrant g WHERE g.id = t.authorizationCodeId) AS strictGrant
      FROM oauthAccessToken t LEFT JOIN oauthClient c ON c.clientId = t.clientId
      WHERE t.token = ?`, digest).first<{ clientId: string; clientRowId: string | null; strictGrant: number }>();
  }

  async open(grant: Grant, accessDigest: string, accessExpiry: number, approvingSessionId?: string) {
    const { id, clientId, userId, resource, currentRefreshId, idleExpiresAt } = grant;
    const [created] = await this.db.batch([
      // A concurrent code replay may commit its tombstone before this batch, or delete
      // the provider's refresh row after issuance and before this batch.
      // A device approval must also survive recovery through the grant write, even without a refresh row.
      this.sql(`INSERT INTO strictOAuthGrant (id, clientId, userId, resource, currentRefreshId, idleExpiresAt)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6
        WHERE NOT EXISTS (SELECT 1 FROM strictOAuthReplay WHERE id = ?1)
          AND (?5 IS NULL OR EXISTS (
            SELECT 1 FROM oauthRefreshToken WHERE id = ?5 AND authorizationCodeId = ?1
              AND clientId = ?2 AND userId = ?3
          ))
          AND (?7 IS NULL OR EXISTS (SELECT 1 FROM session WHERE id = ?7 AND userId = ?3))`,
      id, clientId, userId, resource, currentRefreshId, idleExpiresAt, approvingSessionId ?? null),
      this.receipt(accessDigest, id, accessExpiry, currentRefreshId),
      this.sql(`DELETE FROM strictOAuthCode WHERE id = ?1
        AND EXISTS (SELECT 1 FROM strictOAuthGrant WHERE id = ?1)`, id),
    ]);
    return created.meta.changes === 1;
  }

  discardProviderTokens(grantId: string) {
    return this.db.batch([
      this.sql('DELETE FROM oauthAccessToken WHERE authorizationCodeId = ?', grantId),
      this.sql('DELETE FROM oauthRefreshToken WHERE authorizationCodeId = ?', grantId),
    ]);
  }

  private receipt(digest: string, grantId: string, expiresAt: number, refreshId: string | null) {
    return this.sql(`INSERT INTO strictOAuthAccess (digest, grantId, expiresAt)
      SELECT ?, id, ? FROM strictOAuthGrant WHERE id = ? AND currentRefreshId IS ? AND revokedAt IS NULL`,
    digest, expiresAt, grantId, refreshId);
  }

  async rotate(grant: Grant, previous: StoredRefresh, next: DraftToken, access: DraftToken | undefined,
    accessDigest: string, accessExpiry: number) {
    const now = epochSeconds();
    const guard = `id = ?2 AND clientId = ?3 AND userId = ?4
      AND idleExpiresAt > ?1 AND revokedAt IS NULL AND ${clientAndResourceActive}`;
    const owner = [now, grant.id, grant.clientId, grant.userId, previous.id] as const;
    const [, rotated] = await this.db.batch([
      this.sql(`UPDATE strictOAuthGrant AS g SET revokedAt = ?1 WHERE ${guard}
        AND currentRefreshId <> ?5`, ...owner),
      this.sql(`UPDATE strictOAuthGrant AS g SET currentRefreshId = ?6, idleExpiresAt = ?7
        WHERE ${guard} AND currentRefreshId = ?5
        AND EXISTS (SELECT 1 FROM oauthRefreshToken t WHERE t.id = ?5 AND t.revoked IS NULL)`,
      ...owner, next.id, Math.floor(next.expiresAt.getTime() / 1000)),
      this.sql(`UPDATE oauthRefreshToken SET revoked = ?1, rotatedAt = ?1 WHERE id = ?2 AND EXISTS (
        SELECT 1 FROM strictOAuthGrant WHERE id = ?3 AND currentRefreshId = ?4 AND revokedAt IS NULL
      )`, next.createdAt.toISOString(), previous.id, grant.id, next.id),
      this.writeToken('oauthRefreshToken', grant.id, next, next.id, previous.authTime),
      ...(access ? [this.writeToken('oauthAccessToken', grant.id, access, next.id, null)] : []),
      this.receipt(accessDigest, grant.id, accessExpiry, next.id),
      this.markTokensRevoked('oauthRefreshToken', grant.id, grant.clientId),
      this.markTokensRevoked('oauthAccessToken', grant.id, grant.clientId),
    ]);
    return rotated.meta.changes === 1;
  }

  private writeToken(model: 'oauthRefreshToken' | 'oauthAccessToken', grantId: string, token: DraftToken,
    refreshId: string, authTime: string | null) {
    const extra = model === 'oauthRefreshToken' ? 'authTime' : 'refreshId';
    return this.sql(`INSERT INTO ${model} (id, token, clientId, userId, sessionId, referenceId,
        authorizationCodeId, scopes, resources, confirmation, requestedUserInfoClaims, createdAt, expiresAt, ${extra})
      SELECT ?, ?, ?, ?, ?, ?, id, ?, ?, ?, ?, ?, ?, ? FROM strictOAuthGrant
      WHERE id = ? AND currentRefreshId = ? AND revokedAt IS NULL`,
    token.id, token.token, token.clientId, token.userId, token.sessionId ?? null, token.referenceId ?? null,
    JSON.stringify(token.scopes), json(token.resources), json(token.confirmation), json(token.requestedUserInfoClaims),
    token.createdAt.toISOString(), token.expiresAt.toISOString(), model === 'oauthRefreshToken' ? authTime : refreshId,
    grantId, refreshId);
  }

  private sweep(table: 'strictOAuthReplay' | 'strictOAuthCode', cutoff: number, guard?: string, ...guardValues: DbValue[]) {
    if (guard) {
      return this.sql(`DELETE FROM ${table}
        WHERE (${guard}) AND rowid IN (SELECT rowid FROM ${table} WHERE at < ? LIMIT ?)`,
      ...guardValues, cutoff, REPLAY_SWEEP_BATCH_LIMIT);
    }
    return this.sql(`DELETE FROM ${table} WHERE rowid IN
      (SELECT rowid FROM ${table} WHERE at < ? LIMIT ?)`, cutoff, REPLAY_SWEEP_BATCH_LIMIT);
  }

  recordStrictCode(id: string, clientId: string, clientRowId: string) {
    const now = epochSeconds();
    const cutoff = now - REPLAY_SWEEP_AGE_SECONDS;
    const owned = 'EXISTS (SELECT 1 FROM oauthClient WHERE clientId = ? AND id = ?)';
    return this.db.batch([
      this.sweep('strictOAuthCode', cutoff, owned, clientId, clientRowId),
      this.sweep('strictOAuthReplay', cutoff, owned, clientId, clientRowId),
      this.sql(`INSERT OR IGNORE INTO strictOAuthCode (id, at)
        SELECT ?1, ?2 FROM oauthClient WHERE clientId = ?3 AND id = ?4`, id, now, clientId, clientRowId),
    ]);
  }

  async isStrictCode(id: string) {
    const row = await this.sql(`SELECT 1 AS strict FROM strictOAuthCode WHERE id = ?1
      UNION ALL SELECT 1 AS strict FROM strictOAuthGrant WHERE id = ?1 LIMIT 1`, id).first<{ strict: number }>();
    return row !== null;
  }

  recordCodeReplay(id: string) {
    const now = epochSeconds();
    const cutoff = now - REPLAY_SWEEP_AGE_SECONDS;
    const iso = new Date().toISOString();
    return this.db.batch([
      this.sweep('strictOAuthReplay', cutoff),
      this.sweep('strictOAuthCode', cutoff),
      this.sql(`INSERT OR IGNORE INTO strictOAuthReplay (id, at)
        SELECT ?1, ?2
        WHERE EXISTS (SELECT 1 FROM strictOAuthCode WHERE id = ?1)
           OR EXISTS (SELECT 1 FROM strictOAuthGrant WHERE id = ?1)`, id, now),
      this.sql('UPDATE strictOAuthGrant SET revokedAt = ? WHERE id = ? AND revokedAt IS NULL', now, id),
      this.sql(`UPDATE oauthRefreshToken SET revoked = ? WHERE authorizationCodeId = ? AND revoked IS NULL
        AND EXISTS (SELECT 1 FROM strictOAuthGrant g WHERE g.id = ? AND g.clientId = oauthRefreshToken.clientId
          AND g.revokedAt IS NOT NULL)`, iso, id, id),
      this.sql(`UPDATE oauthAccessToken SET revoked = ? WHERE authorizationCodeId = ? AND revoked IS NULL
        AND EXISTS (SELECT 1 FROM strictOAuthGrant g WHERE g.id = ? AND g.clientId = oauthAccessToken.clientId
          AND g.revokedAt IS NOT NULL)`, iso, id, id),
    ]);
  }

  revoke(id: string, clientId: string) {
    return this.db.batch([
      this.sql('UPDATE strictOAuthGrant SET revokedAt = ? WHERE id = ? AND clientId = ? AND revokedAt IS NULL',
        epochSeconds(), id, clientId),
      this.markTokensRevoked('oauthRefreshToken', id, clientId),
      this.markTokensRevoked('oauthAccessToken', id, clientId),
    ]);
  }

  private markTokensRevoked(model: 'oauthRefreshToken' | 'oauthAccessToken', id: string, clientId: string) {
    return this.sql(`UPDATE ${model} SET revoked = ? WHERE authorizationCodeId = ? AND clientId = ?
      AND revoked IS NULL AND EXISTS (SELECT 1 FROM strictOAuthGrant WHERE id = ? AND revokedAt IS NOT NULL)`,
    new Date().toISOString(), id, clientId, id);
  }
}

const json = (value: unknown) => value === undefined ? null : JSON.stringify(value);

const clientAndResourceActive = `EXISTS (SELECT 1 FROM oauthClient c
    WHERE c.clientId = g.clientId AND c.id = 'seed:' || g.clientId AND COALESCE(c.disabled, 0) = 0) AND (
    g.resource IS NULL OR EXISTS (SELECT 1 FROM oauthClientResource l
      JOIN oauthResource r ON r.identifier = l.resourceId
      WHERE l.clientId = g.clientId AND l.resourceId = g.resource AND COALESCE(r.disabled, 0) = 0)
  )`;
