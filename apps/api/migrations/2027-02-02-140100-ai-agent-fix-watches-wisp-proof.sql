-- #12956 / Wisp autonomy ladder W03a: the proof of a held Wisp restart, on its
-- fix watch (wave map C7 "Proof (W03a)", C12; plan D4, requirement A4).
--
-- Three nullable columns, no default, no FK:
--
--   * wisp_proof_reserved_at, wisp_proof_ownership_epoch: the reservation of
--     the one single-service read the fix-watch worker sends after wave 2
--     graded the restart `held`, and the device's ownership_epoch at that
--     moment. Written together, once, before the read is sent, so a second
--     sweep, a second worker or a recreated job never sends another. The time
--     is the database's (clock_timestamp()); a caller-supplied value is
--     replaced.
--   * wisp_proof_command_id: the device_commands row of that read, written
--     once, only when the agent's answer proved the service running. Reserved
--     without a command id is "no proof". No FK: device_commands rows are
--     pruned on their own schedule, and the proof is a historical record.
--
-- ai_agent_fix_watches_wisp_proof_guard() (BEFORE INSERT OR UPDATE):
--   * a new watch carries none of the three;
--   * the reservation (time and epoch, together, from NULL) is written by
--     system scope, on a `held_qualified` watch whose intent is a Wisp attempt
--     (trigger_kind 'wisp_assessment') in the same org graded `held`;
--   * the command id (from NULL) is written by system scope after the
--     reservation, and only when device_commands holds that id as a
--     `get_service` command for the watch's own device, created after the
--     reservation;
--   * any other change to the three raises
--     'ai_agent_fix_watches: wisp proof is write-once'.
--   An UPDATE that leaves the three unchanged returns at once, so every other
--   writer of the watch is unaffected.
--
-- device_commands.created_at is `timestamp without time zone` from DEFAULT
-- now(): the writing session's wall clock in the database's default TimeZone
-- (wave map C7, "Verification evidence"). It is compared in that frame:
-- CAST(created_at AS timestamptz) against the timestamptz reservation, and
-- only when the zone's UTC offset is the same at both instants (a stamp read
-- across a daylight-saving change cannot be ordered; such a command is
-- refused, which leaves "no proof").
--
-- The shape CHECK (time and epoch together; a command id only with a
-- reservation) backs the trigger for any writer that bypasses it. The table
-- is not one of the hot tables whose CHECKs are added NOT VALID; the three
-- columns are new, so every existing row passes and the validating scan reads
-- the table once under the ALTER's lock (precedent: the subject CHECKs added
-- to this table in 2026-10-16-190300-sweep-condition-fix-watches.sql).
--
-- The sweep's partial index is built CONCURRENTLY by
-- 2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql.
--
-- Lock cost: the columns are nullable with no default (a catalog change
-- only). lock_timeout bounds the wait for the ALTER's lock: if a long
-- transaction holds the table, this file fails after 5 s instead of queueing
-- every watch write behind it, rolls back, and re-runs on the next start.
--
-- Tenancy: columns on an already-registered table (shape 1). No policy,
-- cascade or merge change; the three columns are `included` in
-- CORE_TENANT_EXPORT_POLICY. Writes no rows; elects system scope first anyway,
-- per the migrations README.
SELECT set_config('breeze.scope', 'system', true);
SET LOCAL lock_timeout = '5s';

-- 1. Columns and the shape CHECK ---------------------------------------------
ALTER TABLE ai_agent_fix_watches
  ADD COLUMN IF NOT EXISTS wisp_proof_reserved_at timestamptz,
  ADD COLUMN IF NOT EXISTS wisp_proof_ownership_epoch integer,
  ADD COLUMN IF NOT EXISTS wisp_proof_command_id uuid,
  DROP CONSTRAINT IF EXISTS ai_agent_fix_watches_wisp_proof_shape_chk,
  ADD CONSTRAINT ai_agent_fix_watches_wisp_proof_shape_chk
    CHECK (
      (wisp_proof_reserved_at IS NULL) = (wisp_proof_ownership_epoch IS NULL)
      AND (wisp_proof_command_id IS NULL OR wisp_proof_reserved_at IS NOT NULL)
    );

-- 2. The write-once guard ------------------------------------------------------
-- Every refusal is SQLSTATE 23000 (integrity_constraint_violation), like
-- action_intents_wisp_lifecycle_guard().
CREATE OR REPLACE FUNCTION ai_agent_fix_watches_wisp_proof_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_system boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.wisp_proof_reserved_at IS NOT NULL
       OR NEW.wisp_proof_ownership_epoch IS NOT NULL
       OR NEW.wisp_proof_command_id IS NOT NULL THEN
      RAISE EXCEPTION 'ai_agent_fix_watches: a new watch carries no wisp proof'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- Every other writer of the watch: nothing to check.
  IF NEW.wisp_proof_reserved_at IS NOT DISTINCT FROM OLD.wisp_proof_reserved_at
     AND NEW.wisp_proof_ownership_epoch IS NOT DISTINCT FROM OLD.wisp_proof_ownership_epoch
     AND NEW.wisp_proof_command_id IS NOT DISTINCT FROM OLD.wisp_proof_command_id THEN
    RETURN NEW;
  END IF;

  v_system := public.breeze_current_scope() = 'system';

  -- The reservation: time and epoch together, from nothing, before any read is
  -- sent.
  IF OLD.wisp_proof_reserved_at IS NULL
     AND OLD.wisp_proof_ownership_epoch IS NULL
     AND OLD.wisp_proof_command_id IS NULL THEN
    IF NEW.wisp_proof_command_id IS NOT NULL THEN
      RAISE EXCEPTION 'ai_agent_fix_watches: a wisp proof command follows its reservation'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.wisp_proof_reserved_at IS NULL OR NEW.wisp_proof_ownership_epoch IS NULL THEN
      RAISE EXCEPTION 'ai_agent_fix_watches: wisp proof is write-once'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT v_system THEN
      RAISE EXCEPTION 'ai_agent_fix_watches: a wisp proof is written by system scope'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.state IS DISTINCT FROM 'held_qualified'
       OR NOT EXISTS (
         SELECT 1
           FROM action_intents ai
          WHERE ai.id = NEW.intent_id
            AND ai.org_id = NEW.org_id
            AND ai.trigger_kind = 'wisp_assessment'
            AND ai.wisp_verification = 'held'
       ) THEN
      RAISE EXCEPTION 'ai_agent_fix_watches: a wisp proof is reserved only on a held wisp watch'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    NEW.wisp_proof_reserved_at := clock_timestamp();
    RETURN NEW;
  END IF;

  -- The proving command: once, after the reservation, which it leaves as it
  -- is.
  IF OLD.wisp_proof_reserved_at IS NOT NULL
     AND OLD.wisp_proof_ownership_epoch IS NOT NULL
     AND OLD.wisp_proof_command_id IS NULL
     AND NEW.wisp_proof_reserved_at IS NOT DISTINCT FROM OLD.wisp_proof_reserved_at
     AND NEW.wisp_proof_ownership_epoch IS NOT DISTINCT FROM OLD.wisp_proof_ownership_epoch
     AND NEW.wisp_proof_command_id IS NOT NULL THEN
    IF NOT v_system THEN
      RAISE EXCEPTION 'ai_agent_fix_watches: a wisp proof is written by system scope'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT EXISTS (
         SELECT 1
           FROM device_commands dc
          WHERE dc.id = NEW.wisp_proof_command_id
            AND dc.device_id = NEW.device_id
            AND dc.type = 'get_service'
            AND CAST(dc.created_at AS timestamptz) > NEW.wisp_proof_reserved_at
            -- The same UTC offset at the stamp and at the reservation (wave
            -- map C7, as wispZoneSteadySql): across an offset change a wall
            -- clock cannot be ordered, so such a command is refused.
            AND (CAST(NEW.wisp_proof_reserved_at AS timestamp) - dc.created_at)
                = (NEW.wisp_proof_reserved_at - CAST(dc.created_at AS timestamptz))
       ) THEN
      RAISE EXCEPTION 'ai_agent_fix_watches: a wisp proof names a get_service command for the watch''s device created after its reservation'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'ai_agent_fix_watches: wisp proof is write-once'
    USING ERRCODE = 'integrity_constraint_violation';
END $$;

DROP TRIGGER IF EXISTS ai_agent_fix_watches_wisp_proof_guard ON ai_agent_fix_watches;
CREATE TRIGGER ai_agent_fix_watches_wisp_proof_guard
  BEFORE INSERT OR UPDATE ON ai_agent_fix_watches
  FOR EACH ROW
  EXECUTE FUNCTION ai_agent_fix_watches_wisp_proof_guard();
