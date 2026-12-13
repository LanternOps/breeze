-- Scan after the column migration releases its exclusive lock so writers can continue.
ALTER TABLE public.ticket_comments
  VALIDATE CONSTRAINT ticket_comments_channel_chk,
  VALIDATE CONSTRAINT ticket_comments_author_role_chk;
