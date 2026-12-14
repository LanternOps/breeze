-- @no-transaction
-- Each DDL statement releases its locks before validation and the index scan.
SET lock_timeout = '5s';
ALTER TABLE public.ticket_attachments ADD COLUMN IF NOT EXISTS assist_request_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.ticket_attachments'::regclass
      AND conname = 'ticket_attachments_assist_request_id_assist_requests_id_fk'
  ) THEN
    ALTER TABLE public.ticket_attachments ADD CONSTRAINT ticket_attachments_assist_request_id_assist_requests_id_fk
      FOREIGN KEY (assist_request_id) REFERENCES public.assist_requests(id)
      ON DELETE SET NULL NOT VALID;
  END IF;
END $$;

ALTER TABLE public.ticket_attachments VALIDATE CONSTRAINT ticket_attachments_assist_request_id_assist_requests_id_fk;
RESET lock_timeout;

DROP INDEX CONCURRENTLY IF EXISTS public.ticket_attachments_pending_request_idx;

CREATE INDEX CONCURRENTLY IF NOT EXISTS ticket_attachments_pending_request_idx
  ON public.ticket_attachments (assist_request_id, created_at) WHERE comment_id IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = 'public.ticket_attachments_pending_request_idx'::regclass AND indisvalid
  ) THEN
    RAISE EXCEPTION 'A valid ticket_attachments_pending_request_idx is required to record this migration';
  END IF;
END $$;
