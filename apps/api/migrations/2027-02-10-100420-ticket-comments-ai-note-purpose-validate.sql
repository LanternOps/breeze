-- #4176 W04 (sub-issue #12387): validates ticket_comments_ai_note_purpose_chk,
-- which 2027-02-10-100400-ticket-work-profile.sql added NOT VALID. A separate
-- file, so the scan of ticket_comments runs in this file's own short
-- transaction under SHARE UPDATE EXCLUSIVE, which does not conflict with the
-- ROW EXCLUSIVE lock writers take: ticket replies, notes, inbound email and
-- imports keep writing during the scan. No lock_timeout, for the same reason
-- (precedent 2027-02-05-100200-ticket-comments-source-draft-fk-validate.sql).
--
-- No existing row can fail: ai_note_purpose is new, so NULL on every row that
-- predates it.
--
-- Transactional (no no-transaction directive): VALIDATE needs only to run
-- outside the transaction holding the ALTERs.
--
-- Idempotent: validating an already valid constraint is a no-op.
-- Writes no rows; elects system scope first anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.ticket_comments VALIDATE CONSTRAINT ticket_comments_ai_note_purpose_chk;
