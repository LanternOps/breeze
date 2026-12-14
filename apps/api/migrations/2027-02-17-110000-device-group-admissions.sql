-- #13824 wave A2a: device_group_admissions, a person's decision about one
-- device in one device group, kept beside the rule's memberships. Nothing
-- inserts or reads these rows yet; this change adds only the paths that end
-- them. A later wave adds the admission routes and the member reader that
-- honours them.
--
-- Tenancy shape 1 (direct org_id, the DEVICE's organization, as on
-- device_group_memberships): RLS enabled and forced, breeze_has_org_access for
-- every command. org_id is NOT NULL because each row is per-device state, not
-- configuration; partner-wide groups work because the group FK is by id.
--
-- Foreign keys:
--  * group_id -> device_groups(id) ON DELETE CASCADE: deleting a group ends its
--    admissions.
--  * (device_id, org_id) -> devices(id, org_id) DEFERRABLE INITIALLY DEFERRED,
--    the documented exception for a composite device FK whose rows a
--    device-move trigger deletes (docs/agents/tenancy-rls.md, step 1): the
--    check runs at COMMIT, after breeze_cascade_device_org_id() has removed
--    the moved device's rows. Same shape as
--    device_group_memberships_device_org_fk.
--  * decided_by -> users(id) ON DELETE SET NULL: a user's erasure never
--    blocks; the decision's audit row (written by the admission routes of a
--    later wave) names who decided.
--
-- Owner integrity, deferred to COMMIT like the membership checks in
-- 2027-01-12-200100-device-group-membership-owner-integrity.sql: an org
-- group's admission carries that org; a partner group's carries an org of that
-- partner. A group whose owner changes while admissions of another owner remain
-- fails at COMMIT.
--
-- Server-controlled ends, without review:
--  * device delete: deviceDeletion.ts (CORE_DEVICE_CASCADE_DELETE_TABLES);
--  * device org move: breeze_cascade_device_org_id() (redefined below, the
--    body of 2027-01-12-200100 verbatim plus the admissions statements), with
--    the app move deleting them first;
--  * decommission: devices_decommission_clears_admissions (below), for every
--    writer of devices.status;
--  * an organization leaving a partner: breeze_detach_partner_group_
--    memberships_on_reparent() (redefined below, the body of 2027-01-12-200100
--    verbatim plus the admissions DELETE).
-- An org merge is not a move: admissions are repointed with their group and
-- device (orgMergeRegistry.ts) and the device-org trigger's merge fence keeps
-- them.
--
-- DDL and function definitions only; no rows are written by applying it.

SELECT set_config('breeze.scope', 'system', true);

DO $$
BEGIN
  CREATE TYPE public.device_group_admission_state AS ENUM ('admitted', 'dismissed');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS public.device_group_admissions (
  group_id       uuid NOT NULL REFERENCES public.device_groups(id) ON DELETE CASCADE,
  device_id      uuid NOT NULL,
  org_id         uuid NOT NULL,
  state          public.device_group_admission_state NOT NULL,
  decided_by     uuid NULL REFERENCES public.users(id) ON DELETE SET NULL,
  decided_at     timestamptz NOT NULL DEFAULT now(),
  -- device_groups.filter_revision the person saw when deciding.
  group_revision integer NOT NULL,
  -- A person chose to keep the admission while the rule does not match.
  kept_at        timestamptz NULL,
  CONSTRAINT device_group_admissions_pkey PRIMARY KEY (group_id, device_id),
  CONSTRAINT device_group_admissions_device_org_fk FOREIGN KEY (device_id, org_id)
    REFERENCES public.devices (id, org_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX IF NOT EXISTS device_group_admissions_device_idx ON public.device_group_admissions (device_id);
CREATE INDEX IF NOT EXISTS device_group_admissions_org_idx ON public.device_group_admissions (org_id);

ALTER TABLE public.device_group_admissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.device_group_admissions FORCE ROW LEVEL SECURITY;

-- RLS shape 1: the four standard org-isolation policies.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
      AND tablename = 'device_group_admissions' AND policyname = 'breeze_org_isolation_select') THEN
    CREATE POLICY breeze_org_isolation_select ON public.device_group_admissions
      FOR SELECT USING (breeze_has_org_access(org_id));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
      AND tablename = 'device_group_admissions' AND policyname = 'breeze_org_isolation_insert') THEN
    CREATE POLICY breeze_org_isolation_insert ON public.device_group_admissions
      FOR INSERT WITH CHECK (breeze_has_org_access(org_id));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
      AND tablename = 'device_group_admissions' AND policyname = 'breeze_org_isolation_update') THEN
    CREATE POLICY breeze_org_isolation_update ON public.device_group_admissions
      FOR UPDATE USING (breeze_has_org_access(org_id)) WITH CHECK (breeze_has_org_access(org_id));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
      AND tablename = 'device_group_admissions' AND policyname = 'breeze_org_isolation_delete') THEN
    CREATE POLICY breeze_org_isolation_delete ON public.device_group_admissions
      FOR DELETE USING (breeze_has_org_access(org_id));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.device_group_admissions TO breeze_app;
  END IF;
END $$;

-- Owner check on the admission row (pattern of
-- breeze_check_device_group_membership_owner in 2027-01-12-200100).
CREATE OR REPLACE FUNCTION public.breeze_check_device_group_admission_owner()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
  _prev_org_ids text := current_setting('breeze.accessible_org_ids', true);
  _prev_partner_ids text := current_setting('breeze.accessible_partner_ids', true);
  current_org_id uuid;
  group_org_id uuid;
  group_partner_id uuid;
  member_partner_id uuid;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  PERFORM set_config('breeze.accessible_org_ids', '', true);
  PERFORM set_config('breeze.accessible_partner_ids', '', true);
  -- Re-read the CURRENT row by its primary key: a deferred trigger holds the
  -- NEW of its own event, and the row may since have been deleted (skip) or
  -- updated (check its current org; the later UPDATE queued its own event).
  SELECT a.org_id INTO current_org_id
    FROM public.device_group_admissions a
   WHERE a.group_id = NEW.group_id AND a.device_id = NEW.device_id;
  IF NOT FOUND THEN
    PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);
    PERFORM set_config('breeze.accessible_org_ids', COALESCE(_prev_org_ids, ''), true);
    PERFORM set_config('breeze.accessible_partner_ids', COALESCE(_prev_partner_ids, ''), true);
    RETURN NULL;
  END IF;
  -- KEY SHARE, as the membership owner check takes: a concurrent group repoint
  -- or org reparent either commits first (and is re-read here) or waits for
  -- this commit and then fails its own revalidation.
  SELECT g.org_id, g.partner_id INTO group_org_id, group_partner_id
    FROM public.device_groups g WHERE g.id = NEW.group_id FOR KEY SHARE;
  SELECT o.partner_id INTO member_partner_id
    FROM public.organizations o WHERE o.id = current_org_id FOR KEY SHARE;
  -- IS NOT TRUE: plain NOT (...) is NULL, and passes, for a foreign-partner group.
  IF (group_org_id = current_org_id
      OR (group_org_id IS NULL AND group_partner_id = member_partner_id)) IS NOT TRUE THEN
    RAISE EXCEPTION 'device group admission org % does not belong to the owner of group %', current_org_id, NEW.group_id
      USING ERRCODE = '23503', CONSTRAINT = 'device_group_admissions_group_owner_check';
  END IF;
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);
  PERFORM set_config('breeze.accessible_org_ids', COALESCE(_prev_org_ids, ''), true);
  PERFORM set_config('breeze.accessible_partner_ids', COALESCE(_prev_partner_ids, ''), true);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.breeze_check_device_group_admission_owner() FROM PUBLIC;
DROP TRIGGER IF EXISTS device_group_admissions_group_owner_check ON public.device_group_admissions;
CREATE CONSTRAINT TRIGGER device_group_admissions_group_owner_check
  AFTER INSERT OR UPDATE OF group_id, org_id ON public.device_group_admissions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.breeze_check_device_group_admission_owner();

-- Owner check from the group side (pattern of
-- breeze_revalidate_device_group_memberships in 2027-01-12-200100).
CREATE OR REPLACE FUNCTION public.breeze_revalidate_device_group_admissions()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
  _prev_org_ids text := current_setting('breeze.accessible_org_ids', true);
  _prev_partner_ids text := current_setting('breeze.accessible_partner_ids', true);
  current_org_id uuid;
  current_partner_id uuid;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  PERFORM set_config('breeze.accessible_org_ids', '', true);
  PERFORM set_config('breeze.accessible_partner_ids', '', true);
  SELECT g.org_id, g.partner_id INTO current_org_id, current_partner_id
    FROM public.device_groups g WHERE g.id = NEW.id;
  IF FOUND AND EXISTS (
       SELECT 1
         FROM public.device_group_admissions a
         LEFT JOIN public.organizations o ON o.id = a.org_id
        WHERE a.group_id = NEW.id
          AND (current_org_id = a.org_id
               OR (current_org_id IS NULL AND current_partner_id = o.partner_id)) IS NOT TRUE) THEN
    RAISE EXCEPTION 'device group % changed owner while admissions in another organization remain', NEW.id
      USING ERRCODE = '23503', CONSTRAINT = 'device_group_admissions_group_owner_check';
  END IF;
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);
  PERFORM set_config('breeze.accessible_org_ids', COALESCE(_prev_org_ids, ''), true);
  PERFORM set_config('breeze.accessible_partner_ids', COALESCE(_prev_partner_ids, ''), true);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.breeze_revalidate_device_group_admissions() FROM PUBLIC;
DROP TRIGGER IF EXISTS device_groups_admission_owner_revalidate ON public.device_groups;
CREATE CONSTRAINT TRIGGER device_groups_admission_owner_revalidate
  AFTER UPDATE OF org_id, partner_id ON public.device_groups
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.org_id IS DISTINCT FROM NEW.org_id OR OLD.partner_id IS DISTINCT FROM NEW.partner_id)
  EXECUTE FUNCTION public.breeze_revalidate_device_group_admissions();

-- Decommission is a status change, not a delete. Every writer of
-- devices.status that decommissions a device ends its admissions here; the
-- service paths delete them first and audit what they removed, so this finds
-- nothing left on those paths. Any other writer ends them here without an
-- audit row of their own.
CREATE OR REPLACE FUNCTION public.breeze_device_decommission_clears_admissions()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
  _prev_org_ids text := current_setting('breeze.accessible_org_ids', true);
  _prev_partner_ids text := current_setting('breeze.accessible_partner_ids', true);
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  PERFORM set_config('breeze.accessible_org_ids', '', true);
  PERFORM set_config('breeze.accessible_partner_ids', '', true);
  DELETE FROM public.device_group_admissions WHERE device_id = NEW.id;
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);
  PERFORM set_config('breeze.accessible_org_ids', COALESCE(_prev_org_ids, ''), true);
  PERFORM set_config('breeze.accessible_partner_ids', COALESCE(_prev_partner_ids, ''), true);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.breeze_device_decommission_clears_admissions() FROM PUBLIC;
DROP TRIGGER IF EXISTS devices_decommission_clears_admissions ON public.devices;
CREATE TRIGGER devices_decommission_clears_admissions
  AFTER UPDATE OF status ON public.devices
  FOR EACH ROW
  WHEN (NEW.status = 'decommissioned' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.breeze_device_decommission_clears_admissions();

-- An organization leaving a partner. Body of 2027-01-12-200100 verbatim, plus
-- the admissions DELETE after the membership DELETE. The trigger
-- organizations_detach_partner_group_memberships (2027-01-12-200100) already
-- calls this function and is not recreated.
CREATE OR REPLACE FUNCTION public.breeze_detach_partner_group_memberships_on_reparent()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
  _prev_org_ids text := current_setting('breeze.accessible_org_ids', true);
  _prev_partner_ids text := current_setting('breeze.accessible_partner_ids', true);
  partner_ids uuid[];
  detached integer;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  PERFORM set_config('breeze.accessible_org_ids', '', true);
  PERFORM set_config('breeze.accessible_partner_ids', '', true);
  partner_ids := ARRAY(
    SELECT DISTINCT p FROM unnest(ARRAY[OLD.partner_id, NEW.partner_id]) AS ids(p)
     WHERE p IS NOT NULL ORDER BY p);
  PERFORM public.breeze_partner_export_lock_partners_exclusive(partner_ids);
  PERFORM public.breeze_partner_export_lock_orgs_under_exclusive_partners(ARRAY[NEW.id], partner_ids);
  DELETE FROM public.device_group_memberships m
   USING public.device_groups g
   WHERE g.id = m.group_id
     AND m.org_id = NEW.id
     AND g.org_id IS NULL
     AND g.partner_id IS DISTINCT FROM NEW.partner_id;
  GET DIAGNOSTICS detached = ROW_COUNT;
  IF detached > 0 THEN
    RAISE WARNING 'organization % changed partner: detached % membership(s) in the previous partner''s device groups', NEW.id, detached;
  END IF;
  -- Admissions in the previous partner's groups end with the memberships: the
  -- organization no longer belongs to the partner that owns those groups.
  DELETE FROM public.device_group_admissions a
   USING public.device_groups g
   WHERE g.id = a.group_id
     AND a.org_id = NEW.id
     AND g.org_id IS NULL
     AND g.partner_id IS DISTINCT FROM NEW.partner_id;
  GET DIAGNOSTICS detached = ROW_COUNT;
  IF detached > 0 THEN
    RAISE WARNING 'organization % changed partner: ended % admission(s) in the previous partner''s device groups', NEW.id, detached;
  END IF;
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);
  PERFORM set_config('breeze.accessible_org_ids', COALESCE(_prev_org_ids, ''), true);
  PERFORM set_config('breeze.accessible_partner_ids', COALESCE(_prev_partner_ids, ''), true);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.breeze_detach_partner_group_memberships_on_reparent() FROM PUBLIC;

-- The device-org trigger. Body of 2027-01-12-200100 verbatim, plus the
-- admissions DELETE beside the membership detach (inside its merge fence) and
-- the admissions second pass beside the membership one after the generic loop.
CREATE OR REPLACE FUNCTION public.breeze_cascade_device_org_id()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_catalog
  AS $$
DECLARE
  child_table text;
BEGIN
  -- #3182 -- a device that has LEFT org A cannot remain a member of org A's
  -- device group, and the deferred device_group_memberships_group_owner_check
  -- trigger now enforces the group's organization or partner owner. Delete,
  -- never re-point: org groups nest and can be site-bound, and there is no
  -- deterministic source-group -> target-group mapping. Partner-group
  -- memberships are detached too; dynamic groups re-materialize on their
  -- own next evaluation.
  --
  -- It has to precede the generic loop below, which would otherwise re-stamp
  -- these rows' org_id to NEW.org_id while their group_id still names a
  -- SOURCE-org group -- 23503 against the deferred owner check at COMMIT.
  -- Same class as the action_intents tombstones, but placed FIRST rather than
  -- beside them, for a reason specific to this table: deleting a membership
  -- fires breeze_touch_devices_after_membership_delete, which acquires the
  -- partner-export EXCLUSIVE org lock for the deleted rows' org (the SOURCE
  -- org) before touching devices.partner_export_updated_at. Those locks must
  -- be taken in ascending UUID order across the whole transaction, and
  -- breeze_partner_export_devices_update -- an AFTER STATEMENT trigger on this
  -- same devices UPDATE -- goes on to request BOTH orgs. Letting the touch
  -- trigger set the high-water mark to the source org alone would then abort
  -- the move with 'partner export organization locks must be acquired in
  -- ascending UUID order' whenever the TARGET org's uuid happens to sort
  -- lower: a coin-flip per move. So take both orgs up front, in the order the
  -- helper itself sorts them into, before anything else in this function
  -- acquires one. Every later request for either org then hits the helper's
  -- already-held short-circuit and is a no-op.
  --
  -- Note for a future bulk-move feature: this runs PER ROW, so it sorts one
  -- (OLD, NEW) pair at a time, whereas breeze_partner_export_devices_update
  -- sorts the whole statement's distinct org set in one pass and is therefore
  -- order-independent. Every devices.org_id writer today carries a SINGLE org
  -- pair per statement -- moveOrg.ts updates exactly one device, and the org
  -- merge's bulk repoint is always (loser -> survivor) and is skipped by the
  -- fence below anyway -- so per-row sorting is equivalent. A statement that
  -- moved devices between SEVERAL different org pairs at once could visit rows
  -- in an order that violates the ascending rule; such a feature must either
  -- keep one org pair per statement or pre-acquire the whole set here.
  --
  -- Skipped while the SOURCE org is fenced for a merge: a merge moves the
  -- devices AND their groups to the same survivor together (orgMerge.ts /
  -- orgMergeRegistry.ts REPOINT_TABLES lists devices, device_groups and
  -- device_group_memberships) under SET CONSTRAINTS ALL DEFERRED, so the
  -- memberships stay valid and MUST survive. Same fence, and same reason, as
  -- the tickets requester_contact_id detach below.
  IF NOT EXISTS (
    SELECT 1 FROM public.organizations o
     WHERE o.id = OLD.org_id AND o.status::text = 'merging'
  ) THEN
    PERFORM public.breeze_partner_export_lock_orgs_exclusive(ARRAY[OLD.org_id, NEW.org_id]);
    DELETE FROM public.device_group_memberships WHERE device_id = NEW.id;
    -- A person admitted this device record in its SOURCE org. A move, also
    -- within the same partner, ends every admission: coming back is a new
    -- proposal. Same placement and merge fence as the membership detach (a
    -- merge repoints admissions with their groups and devices instead), and
    -- before the generic loop, which would otherwise re-stamp them onto a
    -- source-org group.
    DELETE FROM public.device_group_admissions WHERE device_id = NEW.id;
  END IF;
  -- Agent-run history stays with the SOURCE org (design decision 2026-08-23):
  -- sever the moved device's lineage links instead of re-stamping org_id.
  UPDATE public.ai_agent_runs
    SET device_id = NULL, alert_id = NULL, session_id = NULL, anomaly_incident_id = NULL
    WHERE device_id = NEW.id;
  -- ticket_id is device-lineage too, but unreachable from `WHERE device_id`:
  -- ticket-triggered runs carry a ticket_id with a NULL device_id. Key off the
  -- ticket's device_id instead (#4215).
  UPDATE public.ai_agent_runs
    SET ticket_id = NULL
    WHERE ticket_id IN (SELECT id FROM public.tickets WHERE device_id = NEW.id);
  -- AI Operator task history stays with the SOURCE org (#5205 W03, #5208):
  -- ai_operator_tasks.org_id is immutable and anchors four composite
  -- (x, org_id) FKs, so the generic re-stamp loop below deliberately excludes
  -- it. Sever the device pointer and fence any live task, mirroring
  -- moveOrg.ts's explicit statement so a DIRECT `devices.org_id` UPDATE that
  -- bypasses the route cannot strand a task pointing across tenants.
  UPDATE public.ai_operator_tasks
    SET device_id = NULL,
        target_detached_at = COALESCE(target_detached_at, now()),
        target_detached_reason = COALESCE(target_detached_reason, 'device_moved'),
        state = CASE WHEN state IN ('queued', 'running', 'waiting', 'paused') THEN 'stopping' ELSE state END,
        updated_at = now()
    WHERE device_id = NEW.id;
  -- AI Operator task TARGET history stays with the SOURCE org (recipe
  -- library E2), same rule and same convergence properties as the task
  -- statement above: COALESCE on the detach stamp so whichever of (this
  -- trigger, moveOrg.ts, deviceDeletion.ts, the merge fence) runs first wins
  -- the reason and the others are no-ops. Nulling device_id here also makes
  -- the generic loop below a no-op for these rows — though the table's
  -- exclusion from the device-child org_id table list (section 8) is the
  -- real guarantee, not this.
  -- device_id is the target's only pointer (one_pointer_chk), so the detach
  -- stamp is written in the same statement.
  UPDATE public.ai_operator_task_targets
    SET device_id = NULL,
        detached_at = COALESCE(detached_at, now()),
        detached_reason = COALESCE(detached_reason, 'device_moved'),
        state = 'detached',
        updated_at = now()
    WHERE device_id = NEW.id;
  -- The ticket-axis twin, keyed off the ticket's device_id exactly like the
  -- ai_agent_runs.ticket_id sever above: a ticket bound to this device is
  -- re-stamped to NEW.org_id by the generic loop below, while a target naming
  -- it stays with its source-org task. ai_operator_task_targets.ticket_id is a
  -- PLAIN FK (no composite), so without this the stale cross-tenant pointer
  -- would survive in silence rather than 23503.
  UPDATE public.ai_operator_task_targets
    SET ticket_id = NULL,
        detached_at = COALESCE(detached_at, now()),
        detached_reason = COALESCE(detached_reason, 'scope_invalidated'),
        state = 'detached',
        updated_at = now()
    WHERE ticket_id IN (SELECT id FROM public.tickets WHERE device_id = NEW.id);
  -- #5022 W01: script_executions IS re-stamped to the target org (it is in
  -- CORE_DEVICE_ORG_DENORMALIZED_TABLES), but ai_agent_runs deliberately is
  -- NOT, and ai_sessions is re-stamped only when it is device-bound -- a
  -- device-less chat session stays behind. Either way a moved execution can
  -- end up pointing at a session or run in a DIFFERENT tenant. Sever both
  -- pointers and RETAIN ai_initiator_kind: the fact that an AI did the work
  -- survives the move; the cross-tenant pointer does not. Mirrored in
  -- moveOrg.ts; both copies are convergent -- the second to run matches
  -- nothing. This copy additionally covers a DIRECT devices.org_id UPDATE that
  -- bypasses the route.
  UPDATE public.script_executions
    SET ai_session_id = NULL, ai_agent_run_id = NULL
    WHERE device_id = NEW.id
      AND (ai_session_id IS NOT NULL OR ai_agent_run_id IS NOT NULL);
  -- Reverse pointer: the incident's back-link to the (now-detached) run must
  -- not keep naming a source-org run once the incident itself is re-stamped
  -- to the destination org by the generic loop below.
  UPDATE public.metric_anomaly_incidents
    SET agent_run_id = NULL
    WHERE device_id = NEW.id;
  -- Reverse pointer: ticket_comments.agent_run_id (#4644). ticket_comments has
  -- no org_id of its own (child-via-parent tenancy through tickets), so a
  -- comment on a ticket bound to this device travels to the target org via the
  -- generic loop below while the run it names stays with the SOURCE org —
  -- same class as the metric_anomaly_incidents reverse pointer above, and the
  -- device-axis mirror of moveTicketOrg's ticket_comments detach
  -- (ticketService.ts, #4642) on the ticket axis.
  UPDATE public.ticket_comments
    SET agent_run_id = NULL
    WHERE agent_run_id IS NOT NULL
      AND ticket_id IN (SELECT id FROM public.tickets WHERE device_id = NEW.id);
  -- Typed target scope of a LIVE intent must not keep naming a device that has
  -- just left the intent's org (#4454). Mirrors moveOrg.ts; see the header for
  -- the live-status gate, the immutability-trigger transition, and why this one
  -- takes no merge fence.
  UPDATE public.action_intents
    SET scope_device_id = NULL
    WHERE scope_device_id = NEW.id
      AND status IN ('pending_approval', 'approved', 'executing');
  -- The requester CONTACT is org-pinned and does not travel with the device
  -- (#3258 W03). Skipped while the source org is fenced for a merge, where the
  -- contact moves to the survivor alongside the ticket — see the header of
  -- 2026-10-04-100000-ticket-requester-contact.sql.
  IF NOT EXISTS (
    SELECT 1 FROM public.organizations o
     WHERE o.id = OLD.org_id AND o.status::text = 'merging'
  ) THEN
    UPDATE public.tickets
      SET requester_contact_id = NULL
      WHERE device_id = NEW.id
        AND requester_contact_id IS NOT NULL
        AND org_id IS DISTINCT FROM NEW.org_id;
  END IF;
  -- Typed target scope of an intent scoped to a TICKET bound to this device
  -- (#4792) must not keep naming a (ticket, OLD org_id) pair once the ticket
  -- is re-stamped to the destination org by the generic loop below — every
  -- status, not just live ones, since action_intents_scope_ticket_org_fk does
  -- not gate on status and would 23503 the loop's own tickets UPDATE
  -- otherwise. See this migration's header for the full mechanism; mirrors
  -- moveOrg.ts and moveTicketOrg (ticketService.ts). Placed after the
  -- requester-contact detach immediately above (order between the two is not
  -- itself load-bearing — they touch disjoint tables — but this makes the
  -- trigger's statement order match moveOrg.ts's exactly, not just
  -- "before the loop").
  UPDATE public.action_intents
    SET scope_ticket_id = NULL
    WHERE scope_ticket_id IN (SELECT id FROM public.tickets WHERE device_id = NEW.id);
  -- device_function_assessments.run_id anchors
  -- device_function_assessments_run_org_fk ((run_id, org_id) ->
  -- ai_agent_runs(id, org_id)), DEFERRABLE INITIALLY IMMEDIATE (checked at
  -- the end of EACH statement, not deferred to commit). ai_agent_runs stays
  -- with the SOURCE org on a device move (design decision 2026-08-23, same
  -- rule as the ai_agent_runs statements above), so the moment the generic
  -- loop below re-stamps this table's org_id to NEW.org_id (it IS a member
  -- of breeze_device_child_orgid_tables() — nothing excludes it), the
  -- composite pair no longer resolves and the loop's own UPDATE statement
  -- 23503s before it can complete, aborting the whole move. Sever the
  -- pointer first, same class and same fix as every other run_id / agent-run
  -- reverse-pointer in this trigger. Mirrored in moveOrg.ts's own copy of
  -- this statement, placed at the same point relative to its loop.
  UPDATE public.device_function_assessments
    SET run_id = NULL
    WHERE device_id = NEW.id AND run_id IS NOT NULL;
  FOR child_table IN SELECT public.breeze_device_child_orgid_tables() LOOP
    EXECUTE format(
      'UPDATE public.%I SET org_id = $1 WHERE device_id = $2 AND org_id IS DISTINCT FROM $1',
      child_table
    ) USING NEW.org_id, NEW.id;
  END LOOP;
  -- #3182 safety net, same merge fence as the detach above. The generic loop
  -- just above blindly re-stamped device_group_memberships.org_id to
  -- NEW.org_id for every row naming this device -- normally none, since the
  -- detach at the top of this function already deleted them all, but the
  -- detach and this loop are two SEPARATE statements (two separate MVCC
  -- snapshots under READ COMMITTED), so a row that gets inserted for this
  -- device in the gap between them survives the detach and is instead
  -- re-stamped by the loop into exactly the forged shape the owner check
  -- rejects: org_id = NEW.org_id (target), group_id still naming a group
  -- owned by another org or partner. device_group_memberships_group_owner_check
  -- is DEFERRABLE INITIALLY DEFERRED (see the migration header) precisely so
  -- that mid-statement re-stamp does not abort the move outright, and this
  -- cleanup gets the chance to delete the row before COMMIT ever checks the
  -- deferred constraint. Same fence as the detach: during a merge the loop's
  -- re-stamp IS how this table's rows correctly follow the survivor (its
  -- group is repointed to the same survivor by a separate REPOINT_TABLES
  -- statement elsewhere in the merge transaction, not by this trigger), so
  -- this cleanup must stay out of that transition exactly like the detach
  -- does.
  IF NOT EXISTS (
    SELECT 1 FROM public.organizations o
     WHERE o.id = OLD.org_id AND o.status::text = 'merging'
  ) THEN
    DELETE FROM public.device_group_memberships dgm
     WHERE dgm.device_id = NEW.id
       AND NOT EXISTS (
             SELECT 1
               FROM public.device_groups g
               LEFT JOIN public.organizations o ON o.id = dgm.org_id
              WHERE g.id = dgm.group_id
                AND (g.org_id = dgm.org_id OR (g.org_id IS NULL AND g.partner_id = o.partner_id))
           );
    -- The same second pass for admissions, which the generic loop also
    -- re-stamps; device_group_admissions_group_owner_check is deferred for the
    -- same reason.
    DELETE FROM public.device_group_admissions dga
     WHERE dga.device_id = NEW.id
       AND NOT EXISTS (
             SELECT 1
               FROM public.device_groups g
               LEFT JOIN public.organizations o ON o.id = dga.org_id
              WHERE g.id = dga.group_id
                AND (g.org_id = dga.org_id OR (g.org_id IS NULL AND g.partner_id = o.partner_id))
           );
  END IF;
  -- device_vulnerabilities.ticket_id (#4645): must run AFTER the generic loop
  -- above, not before — see this migration's header for why the ordering is
  -- load-bearing here (it is not for any of the tombstones above, which all
  -- run before the loop precisely because THEIR FK would 23503 otherwise).
  -- device_vulnerabilities.org_id has just been re-stamped to NEW.org_id by
  -- that loop (device_vulnerabilities IS a member of
  -- breeze_device_child_orgid_tables()), so a finding's ticket_id is
  -- compared against the ticket's own (possibly also just re-stamped) org_id
  -- rather than the finding's — a ticket bound to this same device was ALSO
  -- just moved to NEW.org_id by the loop and is correctly left alone; a
  -- ticket that stayed in the source org (the common case: vulnerability
  -- remediation tickets are created org-scoped only, never device-bound) is
  -- correctly detached. Plain FK (`ticket_id` -> `tickets.id` ON DELETE SET
  -- NULL, not composite), so this can never 23503.
  UPDATE public.device_vulnerabilities dv
    SET ticket_id = NULL
    FROM public.tickets t
    WHERE dv.device_id = NEW.id
      AND dv.ticket_id = t.id
      AND t.org_id IS DISTINCT FROM NEW.org_id;
  RETURN NULL; -- AFTER trigger; return value ignored
END;
$$;
