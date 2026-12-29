-- #4176 W05 (sub-issue #12388): validates ticket_comments_sender_contact_id_fkey,
-- which 2027-02-11-100500-ticket-comment-sender-contact.sql added NOT VALID.
-- A separate file, so the scan of ticket_comments runs in this file's own
-- short transaction instead of inside the 100500 transaction's ALTERs.
--
-- Locks (held only for the scan): ticket_comments SHARE UPDATE EXCLUSIVE and
-- contacts ROW SHARE, neither of which conflicts with a writer's ROW
-- EXCLUSIVE, so replies, notes, inbound email, imports and contact edits keep
-- writing (same as 2027-02-05-100200-ticket-comments-source-draft-fk-validate.sql).
--
-- No existing row can fail: sender_contact_id is new, so NULL on every row
-- that predates it.
--
-- Transactional, not -- @no-transaction: it keeps the file replayable by the
-- integration replayMigration helper. Idempotent: validating an already valid
-- constraint is a no-op. Writes no rows; elects system scope first anyway.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.ticket_comments VALIDATE CONSTRAINT ticket_comments_sender_contact_id_fkey;
