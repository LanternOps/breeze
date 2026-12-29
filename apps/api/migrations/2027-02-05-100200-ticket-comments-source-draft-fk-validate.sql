-- #4176 W01 (sub-issue #12384): validates ticket_comments_source_draft_fk,
-- which 2027-02-05-100000-ticket-draft-outcomes.sql added NOT VALID. A
-- separate file, so the scan of ticket_comments runs in this file's own short
-- transaction instead of inside the 100000 transaction's ALTERs.
--
-- Locks (held only for the scan):
--   * ticket_comments: SHARE UPDATE EXCLUSIVE. It does not conflict with the
--     ROW EXCLUSIVE lock writers take, so ticket replies, notes, inbound email
--     and imports keep writing during the scan.
--   * ticket_drafts (the referenced table): ROW SHARE. It conflicts only with
--     EXCLUSIVE and ACCESS EXCLUSIVE, so draft writes continue too.
--   * Both tables also get ACCESS SHARE for the check query itself.
--   (Observed in pg_locks on Postgres 16.)
-- No lock_timeout: neither lock conflicts with a writer's, so a queued
-- VALIDATE never stalls writes (same as
-- 2027-02-02-130100-validate-action-intents-wisp-lifecycle-checks.sql).
--
-- No existing row can fail: source_draft_id is new, so NULL on every row that
-- predates it.
--
-- Transactional, not -- @no-transaction: VALIDATE does not need to run outside
-- a transaction, only outside the one holding the ALTERs. It also keeps the
-- file replayable: integration replayMigration re-applies it after replaying
-- the 100000 file (both name this constraint) and refuses @no-transaction files.
--
-- Idempotent: validating an already valid constraint is a no-op.
-- Writes no rows; elects system scope first anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.ticket_comments VALIDATE CONSTRAINT ticket_comments_source_draft_fk;
