-- Preserve an optional display name from a signup admission ticket until WhatsApp creates the user.
ALTER TABLE whatsapp_challenge ADD COLUMN admissionName TEXT;
