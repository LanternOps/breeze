-- Limit lock waits to 5s so a busy table cannot stall the migration.
SET LOCAL lock_timeout = '5s';

-- Existing comments and writers can leave either field unset. Add each
-- check only once so replay preserves validation by the next migration.
ALTER TABLE public.ticket_comments
  ADD COLUMN IF NOT EXISTS channel varchar(16),
  ADD COLUMN IF NOT EXISTS author_role varchar(16);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.ticket_comments'::regclass
       AND conname = 'ticket_comments_channel_chk'
  ) THEN
    ALTER TABLE public.ticket_comments
      ADD CONSTRAINT ticket_comments_channel_chk
      CHECK (channel IS NULL OR channel IN ('assist', 'email', 'portal', 'console')) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.ticket_comments'::regclass
       AND conname = 'ticket_comments_author_role_chk'
  ) THEN
    ALTER TABLE public.ticket_comments
      ADD CONSTRAINT ticket_comments_author_role_chk
      CHECK (author_role IS NULL OR author_role IN ('requester', 'participant', 'technician', 'ai_assistant', 'system')) NOT VALID;
  END IF;
END $$;
