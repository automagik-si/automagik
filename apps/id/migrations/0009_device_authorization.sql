-- RFC 8628 device authorization codes: Better Auth 1.7.21's deviceAuthorization() table with the
-- OAuth provider's device grant fields (resources, oauthClientId), generated from the pinned
-- schema. Two columns are the service's own (src/device-authorization.ts): the passkey session
-- that approved the code and its sign-in method, written by the approval itself. The provider
-- hands the approving session to token issuance when it consumes the code; ending that session
-- (sign-out, revocation, recovery) deletes an approved code that was not redeemed yet. Rows also
-- go when redeemed or denied, or with the hourly cleanup once expired.
create table "deviceCode" ("id" text not null primary key, "deviceCode" text not null, "userCode" text not null,
  "userId" text references "user" ("id") on delete cascade, "expiresAt" date not null, "status" text not null,
  "lastPolledAt" date, "pollingInterval" integer, "clientId" text, "scope" text, "resources" text,
  "oauthClientId" text references "oauthClient" ("clientId") on delete cascade,
  "approvingSessionId" text references "session" ("id") on delete cascade, "signInMethod" text);

create unique index "deviceCode_deviceCode_uidx" on "deviceCode" ("deviceCode");

create unique index "deviceCode_userCode_uidx" on "deviceCode" ("userCode");

create index "deviceCode_expiresAt_idx" on "deviceCode" ("expiresAt");

create index "deviceCode_userId_idx" on "deviceCode" ("userId");

create index "deviceCode_approvingSessionId_idx" on "deviceCode" ("approvingSessionId");

-- Staff recovery ends every device code of the recovered account, pending or approved, in the
-- same transaction as 0005's admission_on_recovery trigger: none can mint a token afterwards.
CREATE TRIGGER device_code_on_recovery AFTER INSERT ON admission_ticket
WHEN NEW.purpose = 'recover'
BEGIN
  DELETE FROM "deviceCode" WHERE userId = NEW.userId;
END;
