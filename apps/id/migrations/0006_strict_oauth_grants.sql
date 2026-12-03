-- Authorization-code families for seed clients with strict refresh and revocation.
CREATE TABLE strictOAuthGrant (
  id TEXT PRIMARY KEY NOT NULL,
  clientId TEXT NOT NULL REFERENCES oauthClient (clientId) ON DELETE CASCADE,
  userId TEXT NOT NULL REFERENCES user (id) ON DELETE CASCADE,
  resource TEXT,
  currentRefreshId TEXT,
  idleExpiresAt INTEGER NOT NULL,
  revokedAt INTEGER
);
CREATE INDEX strictOAuthGrant_client ON strictOAuthGrant (clientId);
CREATE INDEX strictOAuthGrant_user ON strictOAuthGrant (userId);

-- Receipts authenticate status lookups even for signed access tokens. No bearer is stored.
CREATE TABLE strictOAuthAccess (
  digest TEXT PRIMARY KEY NOT NULL,
  grantId TEXT NOT NULL REFERENCES strictOAuthGrant (id) ON DELETE CASCADE,
  expiresAt INTEGER NOT NULL
);
CREATE INDEX strictOAuthAccess_grant ON strictOAuthAccess (grantId);
CREATE INDEX strictOAuthAccess_expiry ON strictOAuthAccess (expiresAt);

-- Consumed strict authorization codes, bounding replay tracking to strict clients.
CREATE TABLE strictOAuthCode (
  id TEXT PRIMARY KEY NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX strictOAuthCode_at ON strictOAuthCode (at);

-- Tombstones serialize concurrent authorization-code replays against strict grant creation.
CREATE TABLE strictOAuthReplay (
  id TEXT PRIMARY KEY NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX strictOAuthReplay_at ON strictOAuthReplay (at);
