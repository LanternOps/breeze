-- #12956 / Wisp autonomy ladder W02: validates the seven CHECKs that
-- 2027-02-02-130000-action-intents-wisp-lifecycle.sql added NOT VALID. A
-- separate file, so the scan runs in this file's own transaction under
-- VALIDATE's SHARE UPDATE EXCLUSIVE lock, which lets reads and writes to
-- action_intents continue while the existing rows are checked.
-- No existing row can fail: the eight columns are new, so NULL on every row
-- that predates them, and every CHECK accepts all-NULL.
--
-- No lock_timeout: SHARE UPDATE EXCLUSIVE does not conflict with the ROW
-- EXCLUSIVE lock writers take, so a queued VALIDATE never stalls intent
-- writes (same as 2027-02-02-120300-validate-wisp-assessment-trigger-kind-checks.sql).
--
-- Idempotent: validating an already valid constraint is a no-op.
-- Writes no rows; elects system scope first anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE action_intents VALIDATE CONSTRAINT action_intents_wisp_columns_origin_chk;
ALTER TABLE action_intents VALIDATE CONSTRAINT action_intents_wisp_op_key_chk;
ALTER TABLE action_intents VALIDATE CONSTRAINT action_intents_wisp_effect_key_chk;
ALTER TABLE action_intents VALIDATE CONSTRAINT action_intents_wisp_dispatch_chk;
ALTER TABLE action_intents VALIDATE CONSTRAINT action_intents_wisp_verification_chk;
ALTER TABLE action_intents VALIDATE CONSTRAINT action_intents_wisp_ack_shape_chk;
ALTER TABLE action_intents VALIDATE CONSTRAINT action_intents_wisp_ack_adverse_chk;
