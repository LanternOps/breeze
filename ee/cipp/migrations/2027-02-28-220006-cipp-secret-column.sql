-- The v2 migration ran with client_secret_secret_ref (pre-rename); the
-- code now uses client_secret_encrypted. Add it and drop the old name.
ALTER TABLE cipp_connections ADD COLUMN IF NOT EXISTS client_secret_encrypted text;
ALTER TABLE cipp_connections DROP COLUMN IF EXISTS client_secret_secret_ref;
ALTER TABLE cipp_connections ALTER COLUMN api_key_secret_ref DROP NOT NULL;
