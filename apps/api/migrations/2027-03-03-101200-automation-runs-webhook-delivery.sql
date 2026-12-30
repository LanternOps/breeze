-- @no-transaction
-- A signed webhook delivery is stored with the run it started, so a repeated
-- delivery is recognized from the run itself (createAutomationRunRecord).
--
--   webhook_signature_digest  sha256 of the verified signature. The signature
--                             covers the timestamp and the body, so one
--                             delivery has one digest, and it is unique per
--                             automation.
--   webhook_event_digest      sha256 of the sender's own event id. Senders may
--                             use an id again later, so it is not unique; the
--                             run creation compares it inside the signature
--                             window.
--
-- Both are NULL on every existing run and on runs no webhook started, and a
-- previous version that does not know them writes NULL: nothing changes for
-- either. No data change, no tenancy change (automation_runs has no org_id).
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): a plain CREATE INDEX
-- blocks every write to the table for the whole build. An interrupted build
-- leaves an INVALID index that IF NOT EXISTS would accept, so the DO block
-- drops only such a leftover before the build.

SET lock_timeout = '5s';
ALTER TABLE public.automation_runs ADD COLUMN IF NOT EXISTS webhook_signature_digest varchar(64);
ALTER TABLE public.automation_runs ADD COLUMN IF NOT EXISTS webhook_event_digest varchar(64);
RESET lock_timeout;

DO $$
DECLARE
  leftover text;
BEGIN
  FOR leftover IN
    SELECT i.indexrelid::regclass::text FROM pg_index i
    WHERE i.indrelid = 'public.automation_runs'::regclass
      AND i.indexrelid IN (
        to_regclass('public.automation_runs_webhook_signature_uq'),
        to_regclass('public.automation_runs_webhook_event_idx')
      )
      AND NOT i.indisvalid
  LOOP
    SET LOCAL lock_timeout = '5s';
    EXECUTE format('DROP INDEX %s', leftover);
  END LOOP;
END $$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS automation_runs_webhook_signature_uq
  ON public.automation_runs (automation_id, webhook_signature_digest)
  WHERE automation_id IS NOT NULL AND webhook_signature_digest IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_runs_webhook_event_idx
  ON public.automation_runs (automation_id, webhook_event_digest, created_at)
  WHERE webhook_event_digest IS NOT NULL;
