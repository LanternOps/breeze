-- #13033: a device with an AI fix watch can be moved to another org, and its
-- org can be merged.
--
-- What failed. breeze_cascade_device_org_id() re-stamps org_id on every table
-- breeze_device_child_orgid_tables() returns, and ai_agent_fix_watches was one
-- of them. An intent-anchored watch names its intent through the composite
-- (intent_id, org_id) -> action_intents(id, org_id) key, and the intent stays
-- in the source org (intents never follow a device). So:
--   * a device move failed at its UPDATE devices SET org_id statement with
--     23503 on ai_agent_fix_watches_intent_org_fk (the key is DEFERRABLE
--     INITIALLY IMMEDIATE);
--   * an org merge failed at COMMIT on the same key (the merge runs SET
--     CONSTRAINTS ALL DEFERRED), rolling the whole merge back;
--   * an act-run watch (no intent) moved silently to the device's new org,
--     away from its run, which stays in the source org.
--
-- The rule. A watch belongs with the org that owns its intent, its run and its
-- evidence, so a device move or an org merge never re-stamps it:
--   1. breeze_device_child_orgid_tables() excludes ai_agent_fix_watches. Body
--      copied VERBATIM from the newest prior definition,
--      2027-01-31-120000-backup-tree-checkpoints.sql, with only that name (and
--      its comment) added to the NOT IN list
--      (deviceOwnershipEpochs.integration.test.ts pins the full exclusion set).
--      Its one runtime caller, breeze_cascade_device_org_id(), is not changed
--      (a shipped one-time backfill also called it; integration tests read it).
--   2. breeze_fix_watches_device_moved(), run by a new AFTER UPDATE OF org_id
--      trigger on devices, ends every watch of the moved device that is still
--      live (pending or watching) in another org as 'inconclusive' (the
--      existing "could not be told" outcome; no evidence, and a Wisp attempt's
--      verdict is 'unknown', as the watch job stamps for it): it can
--      no longer be graded for the org it belongs to, and the device's
--      readings in its new org must never grade it. It also clears alert_id
--      and recurrence_alert_id where that alert is no longer in the watch's org
--      (the device's alerts follow the device), as the move already does for
--      ai_agent_runs. device_id is kept: it is NOT NULL, has no foreign key,
--      and is the watch's historical subject; RLS on devices hides the device
--      from the old org. It fires on every path that changes a device's org:
--      the app move, an org merge (not fenced: the losing org's watches are
--      left for erasure with its intents, orgMergeRegistry 'leave-for-erasure')
--      and a raw UPDATE.
--   3. Repair, idempotent, counted: a live watch whose device (or, for an
--      act-run watch, whose run) is in another org ends inconclusive; an
--      act-run watch that an earlier build re-stamped away from its run returns
--      to its run's org, with any alert pointer not in that org cleared. An
--      intent-anchored watch can never have been re-stamped (its key refused
--      every move), so it needs no repair. Evidence rows already written are
--      not touched.
--
-- Locks. CREATE TRIGGER takes SHARE ROW EXCLUSIVE on devices (blocks writers,
-- not readers) for the rest of this file's transaction; the repair updates
-- only mismatched ai_agent_fix_watches rows. lock_timeout bounds the wait: if a
-- long transaction holds devices, this file fails after 5 s, rolls back, and
-- runs again on the next start. ai_agent_fix_watches carries no partner-export
-- triggers, so the repair needs no partner-export pre-locks.
--
-- Roll. An API instance built before this file has no code that depends on
-- it: the app move never wrote this table itself (the database did). Once this
-- file has run, an old instance's move and merge succeed too, through the
-- trigger.
--
-- Tenancy: no table, column or policy change. CORE_ORG_CASCADE_DELETE_ORDER,
-- orgMergeRegistry ('leave-for-erasure'), CORE_TENANT_EXPORT_POLICY and the
-- device-move coverage list (INTENTIONALLY_NO_ORG_ID) already describe this
-- table as staying with its org.
SELECT set_config('breeze.scope', 'system', true);
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Generic device-move restamp: exclude ai_agent_fix_watches.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.breeze_device_child_orgid_tables()
  RETURNS SETOF text
  LANGUAGE sql
  STABLE
  AS $$
  SELECT t.relname::text
  FROM pg_class t
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'public'
    AND t.relkind = 'r'
    AND t.relname <> 'devices'
    -- ai_agent_runs: agent-run history stays with the SOURCE org on a device
    -- move (owner decision 2026-08-23); its org_id is trigger-immutable.
    -- PAM lifecycle and result evidence is likewise source-frozen, but unlike
    -- agent runs its existence blocks the device move entirely.
    -- invoice_line_devices: billing evidence stays in its INVOICE's org on a
    -- device move. The invoice and its lines do not move, so restamping the
    -- evidence row's org_id here trips invoice_line_devices_line_org_fk /
    -- invoice_line_devices_invoice_org_fk (DEFERRABLE INITIALLY IMMEDIATE) at
    -- the end of the trigger's own statement. moveOrg.ts detaches device_id
    -- instead, and that statement is LOAD-BEARING, not a mirror of this loop
    -- (#3205 W07).
    -- ai_operator_tasks: AI Operator task history stays with the SOURCE org
    -- (#5205 W03, #5208). org_id is immutable and anchors composite
    -- (x, org_id) FKs, so a re-stamp aborts the move as soon as the task has
    -- an operation, an outbox wake, a target, a step, an event, a linked run
    -- or a linked intent. moveOrg.ts and this trigger both detach device_id
    -- and fence the task instead.
    -- ai_operator_task_targets (recipe library E2): same rule one level down.
    -- The target's org_id is its TASK's org_id and anchors
    -- ai_operator_task_targets_task_org_fk, so re-stamping it to the
    -- destination org while the task stays behind aborts the move with 23503.
    -- Section 9 detaches device_id and stamps the reason instead.
    -- fix_outcomes (AI Suggested Fixes W1): attempt history stays with the org
    -- the attempt ran in; (org_id, partner_id) composite FK would 23503 on a
    -- cross-partner move. The outcome sweeper cancels in-flight rows whose
    -- device left the org.
    -- device_ownership_epochs / device_ownership_epoch_closures: ownership
    -- lineage is append-only; an org change appends a new epoch through
    -- breeze_device_ownership_epoch_advance() instead (PAM ownership epochs
    -- #8203, spec §4). pam_ledger_retirements has no org_id; listed for clarity.
    -- elevation_requests (PAM ownership epochs W6-pre, #8746): an ACTUATED
    -- request is PAM-chain evidence frozen at its (org_id, device_epoch);
    -- breeze_pam_chain_epoch_guard() refuses (42501) any restamp of it, so a
    -- move of a device whose earlier epoch holds one aborted here. Un-actuated
    -- requests still follow the device: breeze_restamp_unactuated_elevation_
    -- requests() (its own AFTER UPDATE OF org_id trigger on devices) restamps
    -- exactly those, and the guard re-anchors them into the new epoch.
    -- backup_tree_checkpoints (#11736): (config_id, org_id) names a SOURCE-org
    -- backup config, so a restamp here would 23503 at the end of this
    -- statement. Instead the AFTER UPDATE OF org_id trigger
    -- breeze_device_moved_backup_tree_checkpoints (2027-01-31-120000) deletes the
    -- device's headers once this loop has restamped its snapshots (the snapshot
    -- tenancy reset clears every pointer to them); the app move's delete list
    -- (CORE_DEVICE_ORG_MOVE_DELETE_TABLES) is the fallback. A BEFORE UPDATE
    -- delete (the learned-networks shape) cannot work: the snapshots still point
    -- at the header until their own restamp, and ON DELETE RESTRICT refuses it.
    -- ai_agent_fix_watches (#13033): a watch stays with the org that owns its
    -- intent, its run and its evidence. (intent_id, org_id) names a SOURCE-org
    -- action intent, so a restamp here aborted the move with 23503
    -- (ai_agent_fix_watches_intent_org_fk), and an act-run watch was moved away
    -- from its run. The AFTER UPDATE OF org_id trigger
    -- breeze_device_moved_fix_watches (2027-02-02-135000) ends a live watch
    -- instead.
    AND t.relname NOT IN (
      'ai_agent_runs',
      'ai_operator_tasks',
      'ai_operator_task_targets',
      'pam_actuations',
      'pam_actuation_results',
      'invoice_line_devices',
      'offline_transition_effects',
      'fix_outcomes',
      'device_ownership_epochs',
      'device_ownership_epoch_closures',
      'pam_ledger_retirements',
      'elevation_requests',
      'backup_tree_checkpoints',
      'ai_agent_fix_watches'
    )
    AND EXISTS (
      SELECT 1 FROM pg_attribute a
      WHERE a.attrelid = t.oid AND a.attname = 'device_id'
        AND NOT a.attisdropped AND a.atttypid = 'uuid'::regtype
    )
    AND EXISTS (
      SELECT 1 FROM pg_attribute a
      WHERE a.attrelid = t.oid AND a.attname = 'org_id'
        AND NOT a.attisdropped AND a.atttypid = 'uuid'::regtype
    );
$$;

-- ---------------------------------------------------------------------------
-- 2. End a moved device's live watches; clear alert pointers that left the
--    watch's org.
--
-- The trigger is named to sort after breeze_cascade_device_org_id (AFTER ROW
-- triggers on one event fire in name order), whose generic loop re-stamps the
-- device's alerts first, so the alert test below reads the alerts' new org.
--
-- SECURITY DEFINER with in-body system scope, saved and restored (precedent:
-- breeze_backup_tree_checkpoints_device_moved()), so it does not depend on the
-- mover's RLS context: a mover that cannot read the source org still ends the
-- watch. It writes only watches of the device whose UPDATE fired it.
-- Trigger-only; it cannot be called directly.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.breeze_fix_watches_device_moved()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  UPDATE public.ai_agent_fix_watches w
     SET state = CASE WHEN w.state IN ('pending', 'watching') THEN 'inconclusive' ELSE w.state END,
         evaluated_at = CASE WHEN w.state IN ('pending', 'watching') THEN now() ELSE w.evaluated_at END,
         alert_id = CASE
           WHEN EXISTS (SELECT 1 FROM public.alerts a WHERE a.id = w.alert_id AND a.org_id = w.org_id)
           THEN w.alert_id END,
         recurrence_alert_id = CASE
           WHEN EXISTS (SELECT 1 FROM public.alerts a WHERE a.id = w.recurrence_alert_id AND a.org_id = w.org_id)
           THEN w.recurrence_alert_id END
   WHERE w.device_id = NEW.id
     AND w.org_id IS DISTINCT FROM NEW.org_id
     AND (w.state IN ('pending', 'watching')
          OR (w.alert_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM public.alerts a WHERE a.id = w.alert_id AND a.org_id = w.org_id))
          OR (w.recurrence_alert_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM public.alerts a WHERE a.id = w.recurrence_alert_id AND a.org_id = w.org_id)));
  -- A Wisp attempt whose watch this just ended gets the verdict the watch job
  -- would have stamped for 'inconclusive': 'unknown' (wispVerdictForWatchState).
  -- action_intents_wisp_lifecycle_guard() accepts it in system scope on a
  -- completed attempt whose watch is already inconclusive, which the UPDATE
  -- above has just made true. Without it the attempt would keep holding its
  -- effect (wispEffectGuard.ts) until the watch's latest deadline.
  UPDATE public.action_intents i
     SET wisp_verification = 'unknown'
    FROM public.ai_agent_fix_watches w
   WHERE w.device_id = NEW.id
     AND w.org_id IS DISTINCT FROM NEW.org_id
     AND w.state = 'inconclusive'
     AND i.id = w.intent_id
     AND i.org_id = w.org_id
     AND i.trigger_kind = 'wisp_assessment'
     AND i.status = 'completed'
     AND i.wisp_verification IS NULL;
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.breeze_fix_watches_device_moved() IS
  '#13033: after a device''s org_id changes, ends its live ai_agent_fix_watches left in another org as inconclusive and clears their alert pointers that are no longer in the watch''s org. Watches are never re-stamped.';

REVOKE ALL ON FUNCTION public.breeze_fix_watches_device_moved() FROM PUBLIC;

-- Guarded CREATE, not DROP TRIGGER IF EXISTS: DROP TRIGGER takes ACCESS
-- EXCLUSIVE on devices (blocking its readers) even when the trigger does not
-- exist; CREATE TRIGGER takes SHARE ROW EXCLUSIVE.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = 'public.devices'::regclass
       AND tgname = 'breeze_device_moved_fix_watches'
       AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER breeze_device_moved_fix_watches
      AFTER UPDATE OF org_id ON public.devices FOR EACH ROW
      WHEN (NEW.org_id IS DISTINCT FROM OLD.org_id)
      EXECUTE FUNCTION public.breeze_fix_watches_device_moved();
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Repair rows an earlier build left behind. Idempotent: each statement
--    matches only rows still in the shape it repairs.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  n_ended integer;
  n_returned integer;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);

  -- (a) A live watch whose device is in another org, or an act-run watch
  -- whose run is in another org: it can no longer be graded for its own org.
  UPDATE public.ai_agent_fix_watches w
     SET state = 'inconclusive', evaluated_at = now()
   WHERE w.state IN ('pending', 'watching')
     AND (EXISTS (SELECT 1 FROM public.devices d WHERE d.id = w.device_id AND d.org_id <> w.org_id)
          OR (w.intent_id IS NULL
              AND EXISTS (SELECT 1 FROM public.ai_agent_runs r WHERE r.id = w.run_id AND r.org_id <> w.org_id)));
  GET DIAGNOSTICS n_ended = ROW_COUNT;
  IF n_ended > 0 THEN
    RAISE WARNING '#13033: ended % live ai_agent_fix_watches row(s) whose device or run is in another org', n_ended;
  END IF;

  -- (b) An act-run watch re-stamped away from its run returns to the run's org
  -- (and that org's partner, for the (org_id, partner_id) key). An alert
  -- pointer not in that org is cleared.
  UPDATE public.ai_agent_fix_watches w
     SET org_id = r.org_id,
         partner_id = o.partner_id,
         alert_id = CASE
           WHEN EXISTS (SELECT 1 FROM public.alerts a WHERE a.id = w.alert_id AND a.org_id = r.org_id)
           THEN w.alert_id END,
         recurrence_alert_id = CASE
           WHEN EXISTS (SELECT 1 FROM public.alerts a WHERE a.id = w.recurrence_alert_id AND a.org_id = r.org_id)
           THEN w.recurrence_alert_id END
    FROM public.ai_agent_runs r
    JOIN public.organizations o ON o.id = r.org_id
   WHERE r.id = w.run_id
     AND w.intent_id IS NULL
     AND w.org_id <> r.org_id;
  GET DIAGNOSTICS n_returned = ROW_COUNT;
  IF n_returned > 0 THEN
    RAISE WARNING '#13033: returned % act-run ai_agent_fix_watches row(s) to their run''s org', n_returned;
  END IF;
END $$;
