CREATE TABLE "enterprise_domain" (
  "domain" text NOT NULL PRIMARY KEY,
  "enabled" integer NOT NULL DEFAULT 1 CHECK ("enabled" IN (0, 1)),
  "createdAt" integer NOT NULL,
  "updatedAt" integer NOT NULL
);

ALTER TABLE "session" ADD COLUMN "verifiedDomain" text;

-- A Google subject and an ID account can each take part in only one Google link.
CREATE UNIQUE INDEX "account_google_subject" ON "account" ("accountId")
  WHERE "providerId" = 'google';
CREATE UNIQUE INDEX "account_google_user" ON "account" ("userId") WHERE "providerId" = 'google';

CREATE TABLE "google_challenge" (
  "stateHash" text NOT NULL PRIMARY KEY,
  "cookieHash" text NOT NULL,
  "nonce" text NOT NULL,
  "verifier" text NOT NULL,
  "expiresAt" integer NOT NULL,
  "oauthQuery" text,
  "admissionJti" text,
  "admissionExpiresAt" integer,
  "sessionId" text REFERENCES "session" ("id") ON DELETE CASCADE
);
CREATE INDEX "google_challenge_expiry" ON "google_challenge" ("expiresAt");
CREATE INDEX "google_challenge_session" ON "google_challenge" ("sessionId")
  WHERE "sessionId" IS NOT NULL;

-- Match the account enrollment guard at the credential write, including races.
-- A fresh Google session can add the first passkey while its Google link exists.
DROP TRIGGER admission_on_passkey;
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
        WHERE userId = NEW.userId AND credentialId = NEW.credentialID
          AND purpose = 'signup' AND expiresAt > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  SELECT RAISE(ABORT, 'passkey authorization refused') WHERE changes() <> 1
    AND NOT EXISTS (SELECT 1 FROM passkey_write_authorization a
      LEFT JOIN session s ON s.id = a.sessionId
      WHERE a.userId = NEW.userId AND a.credentialId = NEW.credentialID
        AND (a.purpose = 'recover' OR (a.purpose = 'add' AND s.userId = a.userId
          AND (s.signInMethod = 'passkey' OR (s.signInMethod = 'google'
            AND EXISTS (SELECT 1 FROM account
              WHERE userId = a.userId AND providerId = 'google')
            AND NOT EXISTS (SELECT 1 FROM passkey WHERE userId = a.userId AND id <> NEW.id)))
          AND min(a.expiresAt, s.expiresAt) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))));
  DELETE FROM passkey_write_authorization
    WHERE userId = NEW.userId AND credentialId = NEW.credentialID;
END;
