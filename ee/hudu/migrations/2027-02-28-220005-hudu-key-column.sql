-- Hudu API key stored encrypted in a column (host secrets seam is
-- encryptForColumn/decryptForColumn, not get/set). api_key_secret_ref
-- kept for compat; relax not-null so inserts using the encrypted column work.
ALTER TABLE hudu_connections ADD COLUMN IF NOT EXISTS api_key_encrypted text;
ALTER TABLE hudu_connections ALTER COLUMN api_key_secret_ref DROP NOT NULL;
