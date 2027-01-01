-- RLS + grants for the contact- and org-scoped custom-field value tables.
--
-- contact_custom_field_values (2027-02-28-230001) and org_custom_field_values
-- (2027-03-03-120300) were created without row security, unlike their device
-- counterpart device_custom_field_values (2026-10-11-160000). This brings both
-- in line: ENABLE + FORCE row level security and the four breeze_org_isolation
-- policies, in the three-argument breeze_has_org_access form that
-- 2027-02-18-130000-org-access-statement-predicate.sql made the convergence
-- target. Both tables carry org_id, so the policy keys on it directly.
--
-- The GRANT matches device_custom_field_values: ensureAppRole.ts re-grants every
-- public table to breeze_app at boot, but the explicit grant keeps the table
-- usable the moment the migration lands.
--
-- Idempotent; autoMigrate wraps the file in a transaction — no inner BEGIN/COMMIT.
-- DDL only, no row writes, so no system-scope election is needed.

ALTER TABLE contact_custom_field_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_custom_field_values FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS breeze_org_isolation_select ON contact_custom_field_values;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON contact_custom_field_values;
DROP POLICY IF EXISTS breeze_org_isolation_update ON contact_custom_field_values;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON contact_custom_field_values;
CREATE POLICY breeze_org_isolation_select ON contact_custom_field_values FOR SELECT
  USING (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())));
CREATE POLICY breeze_org_isolation_insert ON contact_custom_field_values FOR INSERT
  WITH CHECK (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())));
CREATE POLICY breeze_org_isolation_update ON contact_custom_field_values FOR UPDATE
  USING (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())))
  WITH CHECK (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())));
CREATE POLICY breeze_org_isolation_delete ON contact_custom_field_values FOR DELETE
  USING (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())));
GRANT SELECT, INSERT, UPDATE, DELETE ON contact_custom_field_values TO breeze_app;

ALTER TABLE org_custom_field_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_custom_field_values FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS breeze_org_isolation_select ON org_custom_field_values;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON org_custom_field_values;
DROP POLICY IF EXISTS breeze_org_isolation_update ON org_custom_field_values;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON org_custom_field_values;
CREATE POLICY breeze_org_isolation_select ON org_custom_field_values FOR SELECT
  USING (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())));
CREATE POLICY breeze_org_isolation_insert ON org_custom_field_values FOR INSERT
  WITH CHECK (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())));
CREATE POLICY breeze_org_isolation_update ON org_custom_field_values FOR UPDATE
  USING (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())))
  WITH CHECK (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())));
CREATE POLICY breeze_org_isolation_delete ON org_custom_field_values FOR DELETE
  USING (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())));
GRANT SELECT, INSERT, UPDATE, DELETE ON org_custom_field_values TO breeze_app;
