-- #4176 W07 (sub-issue #12390): validates ticket_comments_ai_note_purpose_chk,
-- which 2027-02-11-100700-ticket-reply-review-send.sql re-added NOT VALID with
-- 'reply' admitted. A separate file, so the scan of ticket_comments runs in
-- this file's own short transaction under SHARE UPDATE EXCLUSIVE, which does
-- not conflict with the ROW EXCLUSIVE lock writers take: ticket replies,
-- notes, inbound email and imports keep writing during the scan. No
-- lock_timeout, for the same reason (precedent
-- 2027-02-10-100420-ticket-comments-ai-note-purpose-validate.sql).
--
-- No existing row can fail: the new CHECK admits a superset of the old one,
-- which was already validated.
--
-- Idempotent: validating an already valid constraint is a no-op.
-- Writes no rows; elects system scope first anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.ticket_comments VALIDATE CONSTRAINT ticket_comments_ai_note_purpose_chk;
