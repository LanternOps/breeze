-- Limit lock waits to 5s so a busy table cannot stall the migration.
SET LOCAL lock_timeout = '5s';

-- Scan after the column migration releases its exclusive lock so writers can continue.
ALTER TABLE public.ticket_comments
  VALIDATE CONSTRAINT ticket_comments_channel_chk,
  VALIDATE CONSTRAINT ticket_comments_author_role_chk;
