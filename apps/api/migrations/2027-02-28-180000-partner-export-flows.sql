-- Partner API read-only flows export (#12444): the `flows` configuration
-- material clock.
--
-- Every desired-configuration export joins partner_export_configuration_org_state
-- for its resource, so a resource without state rows returns nothing and one
-- without triggers misses changes in an incremental read. This file registers
-- `flows` beside the resources of
-- 2026-07-24-partner-export-configuration-material-state.sql. It only ADDS: no
-- shared function is redefined.
--   * the resource CHECK also admits 'flows';
--   * a second AFTER INSERT trigger on organizations creates the new org's row
--     (breeze_partner_export_initialize_configuration_state is left alone);
--   * a backfill gives every existing org its row;
--   * statement triggers on flows and flow_versions advance the clock through the
--     shared breeze_partner_export_touch_configuration_orgs (latest definition:
--     2026-07-24), so flows take the export locks in the siblings' order:
--     partner exclusive, then orgs ascending.
--
-- The UPDATE triggers compare an ALLOWLIST of the exported columns
-- (routes/partnerApi/configurationFlows.ts; configurationFlows.test.ts pins the two
-- lists to each other). The schedule cursor, webhook secret and
-- authentication-failure columns, admission-refusal columns, chat provenance and
-- updated_at are written at run time and are not exported: a write to those alone
-- resolves no organization, so it advances no clock and takes no export lock.

SELECT set_config('breeze.scope', 'system', true);

-- Every table this file locks, up front, each wait bounded at 5 s. A lock that is
-- queued for makes later writers of that table queue behind it, so the tables
-- others need most come last: organizations is held only while the export state
-- table, which every configuration write and export needs, is waited for.
--
-- No single order matches every writer. A flow enable writes flows, then
-- flow_versions, and reaches the state table through the export triggers; an
-- organization insert reaches the state table after organizations. But a
-- conversion switch with generated scripts writes scripts, and so the state
-- table, BEFORE it updates flows (an org merge moves other configuration first
-- too). Against such a writer one side can lose with a deadlock.
--
-- What an operator sees when a wait runs out: the API stops during start with
-- "canceling statement due to lock timeout" (55P03; "deadlock detected", 40P01,
-- in the case above) after "[auto-migrate] Applying:
-- 2027-02-28-180000-partner-export-flows.sql". Nothing of this file is kept, and
-- the next start tries it again.
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.flows, public.flow_versions, public.organizations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.partner_export_configuration_org_state IN ACCESS EXCLUSIVE MODE;

ALTER TABLE public.partner_export_configuration_org_state
  DROP CONSTRAINT IF EXISTS partner_export_configuration_org_state_resource_check;
ALTER TABLE public.partner_export_configuration_org_state
  ADD CONSTRAINT partner_export_configuration_org_state_resource_check CHECK (resource IN (
    'configuration-policies', 'configuration-assignments', 'scripts',
    'automations', 'backup-configurations', 'custom-fields', 'flows'
  ));

CREATE OR REPLACE FUNCTION public.breeze_partner_export_initialize_flow_state()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  INSERT INTO public.partner_export_configuration_org_state(resource, org_id, updated_at)
  VALUES ('flows', NEW.id, public.breeze_partner_export_next_timestamp(NEW.partner_export_updated_at))
  ON CONFLICT (resource, org_id) DO NOTHING;
  RETURN NEW;
END;
$$;

-- Before the backfill: CREATE TRIGGER waits for in-flight organization inserts,
-- so an org is covered by the trigger or by the backfill, never by neither.
DROP TRIGGER IF EXISTS breeze_partner_export_flow_state_insert ON public.organizations;
CREATE TRIGGER breeze_partner_export_flow_state_insert AFTER INSERT ON public.organizations
FOR EACH ROW EXECUTE FUNCTION public.breeze_partner_export_initialize_flow_state();

INSERT INTO public.partner_export_configuration_org_state(resource, org_id, updated_at)
SELECT 'flows', o.id, public.breeze_partner_export_next_timestamp(o.partner_export_updated_at)
FROM public.organizations o
ON CONFLICT (resource, org_id) DO NOTHING;

CREATE OR REPLACE FUNCTION public.breeze_partner_export_flows_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE org_ids uuid[];
BEGIN
  SELECT array_agg(DISTINCT o.id ORDER BY o.id) INTO org_ids
  FROM new_rows flow
  JOIN public.organizations o
    ON o.id = flow.org_id OR (flow.org_id IS NULL AND o.partner_id = flow.partner_id);
  PERFORM public.breeze_partner_export_touch_configuration_orgs(org_ids, ARRAY['flows']);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.breeze_partner_export_flows_delete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE org_ids uuid[];
BEGIN
  SELECT array_agg(DISTINCT o.id ORDER BY o.id) INTO org_ids
  FROM old_rows flow
  JOIN public.organizations o
    ON o.id = flow.org_id OR (flow.org_id IS NULL AND o.partner_id = flow.partner_id);
  PERFORM public.breeze_partner_export_touch_configuration_orgs(org_ids, ARRAY['flows']);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.breeze_partner_export_flows_update()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE org_ids uuid[];
BEGIN
  SELECT array_agg(DISTINCT o.id ORDER BY o.id) INTO org_ids
  FROM old_rows old_flow
  JOIN new_rows new_flow USING (id)
  CROSS JOIN LATERAL (VALUES
    (old_flow.org_id, old_flow.partner_id), (new_flow.org_id, new_flow.partner_id)
  ) owner(org_id, partner_id)
  JOIN public.organizations o
    ON o.id = owner.org_id OR (owner.org_id IS NULL AND o.partner_id = owner.partner_id)
  WHERE old_flow.org_id IS DISTINCT FROM new_flow.org_id
     OR old_flow.partner_id IS DISTINCT FROM new_flow.partner_id
     OR old_flow.name IS DISTINCT FROM new_flow.name
     OR old_flow.description IS DISTINCT FROM new_flow.description
     OR old_flow.definition IS DISTINCT FROM new_flow.definition
     OR old_flow.definition_version IS DISTINCT FROM new_flow.definition_version
     OR old_flow.status IS DISTINCT FROM new_flow.status
     OR old_flow.enabled_publication_seq IS DISTINCT FROM new_flow.enabled_publication_seq
     OR old_flow.enabled_at IS DISTINCT FROM new_flow.enabled_at;
  -- NULL when no exported value changed: touch returns before any lock.
  PERFORM public.breeze_partner_export_touch_configuration_orgs(org_ids, ARRAY['flows']);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS breeze_partner_export_configuration_insert ON public.flows;
CREATE TRIGGER breeze_partner_export_configuration_insert AFTER INSERT ON public.flows
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.breeze_partner_export_flows_insert();
DROP TRIGGER IF EXISTS breeze_partner_export_configuration_update ON public.flows;
CREATE TRIGGER breeze_partner_export_configuration_update AFTER UPDATE ON public.flows
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.breeze_partner_export_flows_update();
DROP TRIGGER IF EXISTS breeze_partner_export_configuration_delete ON public.flows;
CREATE TRIGGER breeze_partner_export_configuration_delete AFTER DELETE ON public.flows
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.breeze_partner_export_flows_delete();

-- flow_versions holds every publication, but only the live one
-- (flows.enabled_publication_seq) is exported, so only a live row counts. A
-- cascade from a deleted flow finds no flow here; the flows trigger covers it.
CREATE OR REPLACE FUNCTION public.breeze_partner_export_flow_versions_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE org_ids uuid[];
BEGIN
  SELECT array_agg(DISTINCT o.id ORDER BY o.id) INTO org_ids
  FROM new_rows version
  JOIN public.flows live
    ON live.id = version.flow_id AND live.enabled_publication_seq = version.publication_seq
  JOIN public.organizations o
    ON o.id = version.org_id OR (version.org_id IS NULL AND o.partner_id = version.partner_id);
  PERFORM public.breeze_partner_export_touch_configuration_orgs(org_ids, ARRAY['flows']);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.breeze_partner_export_flow_versions_delete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE org_ids uuid[];
BEGIN
  SELECT array_agg(DISTINCT o.id ORDER BY o.id) INTO org_ids
  FROM old_rows version
  JOIN public.flows live
    ON live.id = version.flow_id AND live.enabled_publication_seq = version.publication_seq
  JOIN public.organizations o
    ON o.id = version.org_id OR (version.org_id IS NULL AND o.partner_id = version.partner_id);
  PERFORM public.breeze_partner_export_touch_configuration_orgs(org_ids, ARRAY['flows']);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.breeze_partner_export_flow_versions_update()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE org_ids uuid[];
BEGIN
  SELECT array_agg(DISTINCT o.id ORDER BY o.id) INTO org_ids
  FROM old_rows old_version
  JOIN new_rows new_version USING (id)
  CROSS JOIN LATERAL (VALUES
    (old_version.flow_id, old_version.publication_seq, old_version.org_id, old_version.partner_id),
    (new_version.flow_id, new_version.publication_seq, new_version.org_id, new_version.partner_id)
  ) version(flow_id, publication_seq, org_id, partner_id)
  JOIN public.flows live
    ON live.id = version.flow_id AND live.enabled_publication_seq = version.publication_seq
  JOIN public.organizations o
    ON o.id = version.org_id OR (version.org_id IS NULL AND o.partner_id = version.partner_id)
  WHERE old_version.org_id IS DISTINCT FROM new_version.org_id
     OR old_version.partner_id IS DISTINCT FROM new_version.partner_id
     OR old_version.flow_id IS DISTINCT FROM new_version.flow_id
     OR old_version.publication_seq IS DISTINCT FROM new_version.publication_seq
     OR old_version.definition IS DISTINCT FROM new_version.definition
     OR old_version.enabled_by_user_id IS DISTINCT FROM new_version.enabled_by_user_id;
  PERFORM public.breeze_partner_export_touch_configuration_orgs(org_ids, ARRAY['flows']);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS breeze_partner_export_configuration_insert ON public.flow_versions;
CREATE TRIGGER breeze_partner_export_configuration_insert AFTER INSERT ON public.flow_versions
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.breeze_partner_export_flow_versions_insert();
DROP TRIGGER IF EXISTS breeze_partner_export_configuration_update ON public.flow_versions;
CREATE TRIGGER breeze_partner_export_configuration_update AFTER UPDATE ON public.flow_versions
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.breeze_partner_export_flow_versions_update();
DROP TRIGGER IF EXISTS breeze_partner_export_configuration_delete ON public.flow_versions;
CREATE TRIGGER breeze_partner_export_configuration_delete AFTER DELETE ON public.flow_versions
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.breeze_partner_export_flow_versions_delete();

REVOKE ALL ON FUNCTION public.breeze_partner_export_initialize_flow_state() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breeze_partner_export_flows_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breeze_partner_export_flows_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breeze_partner_export_flows_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breeze_partner_export_flow_versions_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breeze_partner_export_flow_versions_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breeze_partner_export_flow_versions_delete() FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'breeze_app') THEN
    REVOKE ALL ON FUNCTION public.breeze_partner_export_initialize_flow_state() FROM breeze_app;
    REVOKE ALL ON FUNCTION public.breeze_partner_export_flows_insert() FROM breeze_app;
    REVOKE ALL ON FUNCTION public.breeze_partner_export_flows_update() FROM breeze_app;
    REVOKE ALL ON FUNCTION public.breeze_partner_export_flows_delete() FROM breeze_app;
    REVOKE ALL ON FUNCTION public.breeze_partner_export_flow_versions_insert() FROM breeze_app;
    REVOKE ALL ON FUNCTION public.breeze_partner_export_flow_versions_update() FROM breeze_app;
    REVOKE ALL ON FUNCTION public.breeze_partner_export_flow_versions_delete() FROM breeze_app;
  END IF;
END $$;
