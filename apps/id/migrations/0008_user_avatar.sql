CREATE TABLE "user_avatar" (
  "id" text NOT NULL PRIMARY KEY,
  "userId" text NOT NULL UNIQUE REFERENCES "user" ("id") ON DELETE CASCADE,
  "contentType" text NOT NULL CHECK ("contentType" IN ('image/png', 'image/jpeg', 'image/webp')),
  "data" blob NOT NULL,
  "updatedAt" integer NOT NULL
);
