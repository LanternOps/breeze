-- AI-run helpdesk loop W06 (#4176, sub-issue #12389): validates the two
-- CHECKs that 2027-02-09-100600-ticket-reply-intent.sql added NOT VALID, then
-- drops the constraint they replace.
--
--   * ticket_comments_agent_public_needs_reply_intent_chk is the narrowed
--     successor of ticket_comments_agent_note_private_chk
--     (2026-10-16-183100): an AI-origin public row now needs a reply intent
--     instead of being refused outright. The old CHECK is dropped only after
--     the new one is validated, in this transaction, so the backstop is
--     narrowed and never absent.
--   * ticket_comments_reply_intent_shape_chk admits reply_intent_id only on an
--     AI-origin public row.
--
-- A separate file, so each scan runs in this file's own short transaction
-- instead of under the 100600 file's ACCESS EXCLUSIVE locks. VALIDATE
-- CONSTRAINT takes SHARE UPDATE EXCLUSIVE, which does not conflict with the
-- ROW EXCLUSIVE lock writers take, so ticket comment writes continue during
-- the scans. The DROP takes ACCESS EXCLUSIVE briefly and reads no row.
--
-- No existing row can fail: the old CHECK guarantees every ai_agent row is
-- private, and reply_intent_id is new (NULL on every row). If a VALIDATE fails
-- on a real database, that failure is the finding: investigate the rows, do
-- not downgrade the constraint.
--
-- Transactional (no no-transaction directive): VALIDATE needs only to run
-- outside the transaction holding the ALTERs, and integration replayMigration
-- refuses files that carry the directive. Idempotent: validating a valid
-- constraint is a no-op, and the DROP is IF EXISTS.
-- Writes no rows; elects system scope first anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.ticket_comments VALIDATE CONSTRAINT ticket_comments_agent_public_needs_reply_intent_chk;
ALTER TABLE public.ticket_comments VALIDATE CONSTRAINT ticket_comments_reply_intent_shape_chk;

ALTER TABLE public.ticket_comments DROP CONSTRAINT IF EXISTS ticket_comments_agent_note_private_chk;
