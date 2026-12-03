-- #12956 / Wisp autonomy ladder W03b: a late failure ends a Wisp promotion
-- (wave map C11, C12, C13; plan D7, B24).
--
-- When a policy-authorized attempt already recorded 'indeterminate' ("could
-- not confirm") later has an accepted 'failed' device result, the
-- stale-executing reaper revokes the org's promotion for the operation, under
-- the operation lock, in system scope: revoked_via = 'late_failure', no
-- person, revoked_at and a reason set. The newest such revocation is also the
-- cutoff for earning the promotion again.
--
--   * wisp_operation_promotions_revoked_via_chk gains 'late_failure'
--     (WISP_PROMOTION_REVOKE_VIAS in @breeze/shared).
--   * wisp_operation_promotions_revoke_shape_chk: a 'late_failure' revoke
--     names no person (revoked_by_user_id IS NULL); revoked_at, revoked_via
--     and revoked_reason are set, as for every revoke.
--   * wisp_operation_promotions_guard(): its newest definition
--     (2027-02-02-140000-wisp-operation-promotions.sql) verbatim, plus a
--     'late_failure' branch: system scope only, no person. It reaches that
--     branch only as a revoke of an unrevoked row that changes nothing but
--     the four revoke columns, as every revoke does. Outside system scope the
--     existing rule already admits only an operator revoke. The trigger
--     binding is unchanged, so only the function is replaced.
--
-- Small table, so both CHECKs are dropped and re-added validated in place
-- (a re-run re-proves them and leaves them validated). lock_timeout bounds
-- the ACCESS EXCLUSIVE wait: behind a long transaction this file fails after
-- 5 s, rolls back and re-runs on the next start.
--
-- Existing rows: every revoke so far is 'operator' or 'org_merge', which both
-- CHECKs still admit unchanged.
--
-- Tenancy: no column is added; the export classification is unchanged.
-- Writes no rows; elects system scope first anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);
SET LOCAL lock_timeout = '5s';

ALTER TABLE wisp_operation_promotions
  DROP CONSTRAINT IF EXISTS wisp_operation_promotions_revoked_via_chk,
  DROP CONSTRAINT IF EXISTS wisp_operation_promotions_revoke_shape_chk,
  ADD CONSTRAINT wisp_operation_promotions_revoked_via_chk
    CHECK (revoked_via IS NULL OR revoked_via IN ('operator', 'org_merge', 'late_failure')),
  ADD CONSTRAINT wisp_operation_promotions_revoke_shape_chk
    CHECK (
      (revoked_at IS NULL AND revoked_by_user_id IS NULL AND revoked_via IS NULL AND revoked_reason IS NULL)
      OR (revoked_at IS NOT NULL AND revoked_via IS NOT NULL AND revoked_reason IS NOT NULL
          AND (revoked_via <> 'operator' OR revoked_by_user_id IS NOT NULL)
          AND (revoked_via <> 'late_failure' OR revoked_by_user_id IS NULL))
    );

-- ---------------------------------------------------------------------------
-- The guard: four writers, nothing else changes.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION wisp_operation_promotions_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_system boolean := public.breeze_current_scope() = 'system';
BEGIN
  -- Only tenant erasure (system scope) deletes a promotion.
  IF TG_OP = 'DELETE' THEN
    IF NOT v_system THEN
      RAISE EXCEPTION 'wisp_operation_promotions: a promotion is deleted only with its tenant'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN OLD;
  END IF;

  -- Only the promotion executor (system scope) grants, and a grant is born
  -- unrevoked.
  IF TG_OP = 'INSERT' THEN
    IF NOT v_system THEN
      RAISE EXCEPTION 'wisp_operation_promotions: only system scope grants a promotion'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.revoked_at IS NOT NULL
       OR NEW.revoked_by_user_id IS NOT NULL
       OR NEW.revoked_via IS NOT NULL
       OR NEW.revoked_reason IS NOT NULL THEN
      RAISE EXCEPTION 'wisp_operation_promotions: a new promotion is not revoked'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE. A revoked promotion is final.
  IF OLD.revoked_at IS NOT NULL
     OR OLD.revoked_by_user_id IS NOT NULL
     OR OLD.revoked_via IS NOT NULL
     OR OLD.revoked_reason IS NOT NULL THEN
    RAISE EXCEPTION 'wisp_operation_promotions: a promotion is revoked once'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  -- Only the four revoke columns change, and only by a revoke.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.agent_id IS DISTINCT FROM OLD.agent_id
     OR NEW.op_key IS DISTINCT FROM OLD.op_key
     OR NEW.promoting_intent_id IS DISTINCT FROM OLD.promoting_intent_id
     OR NEW.requested_by_user_id IS DISTINCT FROM OLD.requested_by_user_id
     OR NEW.approved_by_user_id IS DISTINCT FROM OLD.approved_by_user_id
     OR NEW.promoted_at IS DISTINCT FROM OLD.promoted_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.revoked_at IS NULL THEN
    RAISE EXCEPTION 'wisp_operation_promotions: a promotion changes only by being revoked'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  -- Outside system scope: an operator revoke by the signed-in person.
  IF NOT v_system THEN
    IF NEW.revoked_via IS DISTINCT FROM 'operator'
       OR NEW.revoked_by_user_id IS NULL
       OR NEW.revoked_by_user_id IS DISTINCT FROM public.breeze_current_user_id() THEN
      RAISE EXCEPTION 'wisp_operation_promotions: outside system scope only the signed-in person revokes, as an operator'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- W03b. System scope: a late failure (the stale-executing reaper), with no
  -- person.
  IF NEW.revoked_via = 'late_failure' THEN
    IF NEW.revoked_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION 'wisp_operation_promotions: a late-failure revoke names no person'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- System scope: an operator revoke with its person, or an org merge.
  IF NOT ((NEW.revoked_via = 'operator' AND NEW.revoked_by_user_id IS NOT NULL)
          OR NEW.revoked_via = 'org_merge') THEN
    RAISE EXCEPTION 'wisp_operation_promotions: a system revoke is an operator revoke with its person or an org merge'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
