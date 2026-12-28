-- #12956 / Wisp autonomy ladder W03b: validates the five CHECKs that
-- 2027-02-02-160000-action-intents-wisp-unattended.sql added NOT VALID. A
-- separate file, so the scan runs in this file's own transaction under
-- VALIDATE's SHARE UPDATE EXCLUSIVE lock, which lets reads and writes to
-- action_intents continue while the existing rows are checked.
-- No existing row can fail: the four columns are new, so NULL on every row
-- that predates them, and every CHECK accepts all-NULL.
--
-- No lock_timeout: SHARE UPDATE EXCLUSIVE does not conflict with the ROW
-- EXCLUSIVE lock writers take, so a queued VALIDATE never stalls intent
-- writes (same as 2027-02-02-130100-validate-action-intents-wisp-lifecycle-checks.sql).
--
-- One ALTER TABLE with five VALIDATE subcommands: Postgres proves them in a
-- single pass over action_intents.
--
-- Idempotent: validating an already valid constraint is a no-op.
-- Writes no rows; elects system scope first anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE action_intents
  VALIDATE CONSTRAINT action_intents_wisp_unattended_origin_chk,
  VALIDATE CONSTRAINT action_intents_wisp_unattended_reason_chk,
  VALIDATE CONSTRAINT action_intents_wisp_unattended_promotion_chk,
  VALIDATE CONSTRAINT action_intents_wisp_unattended_command_chk,
  VALIDATE CONSTRAINT action_intents_wisp_unattended_reported_chk;
