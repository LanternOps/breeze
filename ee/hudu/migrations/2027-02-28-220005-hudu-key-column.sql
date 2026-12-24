-- Hudu API key stored encrypted in a column (host secrets seam is
-- encryptForColumn/decryptForColumn, not get/set). api_key_secret_ref
-- kept for compat.
ALTER TABLE hudu_connections ADD COLUMN IF NOT EXISTS api_key_encrypted text;
