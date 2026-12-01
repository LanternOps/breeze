-- Bound LLM classification retries: count failed attempts and keep the failure class.
-- Idempotent; autoMigrate wraps the file in a transaction.
ALTER TABLE workspace_file_enrichment
  ADD COLUMN IF NOT EXISTS classify_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE workspace_file_enrichment
  ADD COLUMN IF NOT EXISTS classify_error text;
