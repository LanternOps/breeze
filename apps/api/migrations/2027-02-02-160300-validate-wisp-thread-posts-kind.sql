-- #12956 / Wisp autonomy ladder W03b: validates the widened kind CHECK that
-- 2027-02-02-160200-wisp-thread-posts-action-report.sql added NOT VALID, in
-- this file's own transaction under VALIDATE's SHARE UPDATE EXCLUSIVE lock,
-- which lets reads and writes to wisp_thread_posts continue during the scan.
-- Every existing row carries a previously admitted kind, so none can fail.
--
-- No lock_timeout (SHARE UPDATE EXCLUSIVE does not conflict with writers).
-- Idempotent: validating an already valid constraint is a no-op.
-- Writes no rows; elects system scope first anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE wisp_thread_posts VALIDATE CONSTRAINT wisp_thread_posts_kind_chk;
