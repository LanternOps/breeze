-- @no-transaction
-- The nullable column keeps existing comments unchanged. Build the partial
-- index concurrently so technicians and requesters can post during the scan.
SET lock_timeout = '5s';
ALTER TABLE public.ticket_comments ADD COLUMN IF NOT EXISTS client_nonce uuid;
RESET lock_timeout;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ticket_comments_client_nonce_uq
  ON public.ticket_comments (ticket_id, client_nonce)
  WHERE client_nonce IS NOT NULL;

-- Report an interrupted concurrent build before recording the migration.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = 'public.ticket_comments_client_nonce_uq'::regclass
      AND indisvalid
  ) THEN
    RAISE EXCEPTION 'Drop the invalid ticket_comments_client_nonce_uq index concurrently and reapply this migration';
  END IF;
END $$;
