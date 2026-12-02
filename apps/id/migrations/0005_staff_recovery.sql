ALTER TABLE admission_ticket ADD COLUMN purpose TEXT NOT NULL DEFAULT 'signup'
  CHECK (purpose IN ('signup', 'recover'));

-- Preserve in-progress authorizations while adding the recovery purpose.
DROP TRIGGER admission_on_passkey;
ALTER TABLE passkey_write_authorization RENAME TO previous_passkey_write_authorization;
DROP INDEX passkey_write_expiry;
CREATE TABLE passkey_write_authorization (
  userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  credentialId TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('signup', 'add', 'recover')),
  sessionId TEXT REFERENCES session(id) ON DELETE CASCADE,
  expiresAt TEXT NOT NULL,
  recoveryJti TEXT,
  recoveryExpiresAt INTEGER,
  CHECK ((purpose = 'add') = (sessionId IS NOT NULL)),
  CHECK ((purpose = 'recover') = (recoveryJti IS NOT NULL)
    AND (purpose = 'recover') = (recoveryExpiresAt IS NOT NULL)),
  PRIMARY KEY (userId, credentialId)
);
CREATE INDEX passkey_write_expiry ON passkey_write_authorization(expiresAt);
INSERT INTO passkey_write_authorization (userId, credentialId, purpose, sessionId, expiresAt)
  SELECT userId, credentialId, purpose, sessionId, expiresAt FROM previous_passkey_write_authorization;
DROP TABLE previous_passkey_write_authorization;

-- The credential insert, the ticket claim and both revocations commit together.
CREATE TRIGGER admission_on_recovery AFTER INSERT ON admission_ticket
WHEN NEW.purpose = 'recover'
BEGIN
  DELETE FROM "oauthRefreshToken" WHERE userId = NEW.userId;
  DELETE FROM session WHERE userId = NEW.userId;
END;

CREATE TRIGGER admission_on_passkey AFTER INSERT ON passkey
BEGIN
  INSERT INTO admission_ticket (jti, userId, state, ceremonies, expiresAt, createdAt, purpose)
    SELECT recoveryJti, userId, 'used', 0, recoveryExpiresAt, unixepoch() * 1000, 'recover'
      FROM passkey_write_authorization
      WHERE userId = NEW.userId AND credentialId = NEW.credentialID AND purpose = 'recover'
        AND recoveryExpiresAt > (SELECT cutoff FROM admission_clock)
        AND expiresAt > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    ON CONFLICT(jti) DO NOTHING;
  SELECT RAISE(ABORT, 'passkey recovery refused') WHERE changes() <> 1
    AND EXISTS (SELECT 1 FROM passkey_write_authorization
      WHERE userId = NEW.userId AND credentialId = NEW.credentialID AND purpose = 'recover');
  UPDATE admission_ticket SET state = 'used'
    WHERE userId = NEW.userId AND state = 'pending' AND ceremonies > 0
      AND expiresAt > (SELECT cutoff FROM admission_clock)
      AND EXISTS (SELECT 1 FROM passkey_write_authorization
        WHERE userId = NEW.userId AND credentialId = NEW.credentialID AND purpose = 'signup'
          AND expiresAt > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  SELECT RAISE(ABORT, 'passkey authorization refused') WHERE changes() <> 1
    AND NOT EXISTS (SELECT 1 FROM passkey_write_authorization a LEFT JOIN session s ON s.id = a.sessionId
      WHERE a.userId = NEW.userId AND a.credentialId = NEW.credentialID
        AND (a.purpose = 'recover' OR (a.purpose = 'add' AND s.userId = a.userId AND s.signInMethod = 'passkey'
          AND min(a.expiresAt, s.expiresAt) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))));
  DELETE FROM passkey_write_authorization WHERE userId = NEW.userId AND credentialId = NEW.credentialID;
END;

-- A request that was already rotating a refresh token when recovery deleted it
-- must not restore its grant. A session-bound insert has a foreign key to the
-- deleted session. A sessionless rotation must still have its old grant in D1.
CREATE TRIGGER recovery_guard_refresh_insert BEFORE INSERT ON "oauthRefreshToken"
WHEN NEW.sessionId IS NULL
  AND EXISTS (SELECT 1 FROM admission_ticket WHERE userId = NEW.userId AND purpose = 'recover')
  AND NOT EXISTS (SELECT 1 FROM "oauthRefreshToken"
    WHERE userId = NEW.userId AND clientId = NEW.clientId AND authorizationCodeId = NEW.authorizationCodeId)
BEGIN
  SELECT RAISE(ABORT, 'refresh grant ended');
END;
