-- The person's language. "locale" is their own choice; "detectedLocale" is the last supported
-- language their browser asked for at sign-in, used only while no choice is set.
-- Null means automatic, and nothing detected yet: every existing account starts there.
ALTER TABLE "user" ADD COLUMN "locale" text CHECK ("locale" IN ('en', 'pt-BR', 'es'));
ALTER TABLE "user" ADD COLUMN "detectedLocale" text CHECK ("detectedLocale" IN ('en', 'pt-BR', 'es'));
