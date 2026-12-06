-- RFC 8628 device authorization codes: Better Auth 1.7.21's deviceAuthorization() table with the
-- OAuth provider's device grant fields (resources, oauthClientId), generated from the pinned
-- schema. Two columns are the service's own (src/device-authorization.ts): the passkey session
-- that claimed or approved the code and its sign-in method, written before approval and read when
-- the code is redeemed. Rows go when redeemed or denied, or with the hourly cleanup once expired.
create table "deviceCode" ("id" text not null primary key, "deviceCode" text not null, "userCode" text not null,
  "userId" text references "user" ("id") on delete cascade, "expiresAt" date not null, "status" text not null,
  "lastPolledAt" date, "pollingInterval" integer, "clientId" text, "scope" text, "resources" text,
  "oauthClientId" text references "oauthClient" ("clientId") on delete cascade,
  "approvingSessionId" text, "signInMethod" text);

create unique index "deviceCode_deviceCode_uidx" on "deviceCode" ("deviceCode");

create unique index "deviceCode_userCode_uidx" on "deviceCode" ("userCode");

create index "deviceCode_expiresAt_idx" on "deviceCode" ("expiresAt");
