-- Preview features per partner (#13604 W1; spec docs/superpowers/specs/api-platform/
-- 2026-12-08-partner-preview-features-design.md §4.1). A row means "this hidden feature is
-- switched on for this partner"; switching it off deletes the row (history is the audit log).
-- RLS shape 3 (partner-axis). NO org_id: registered in PARTNER_TENANT_TABLES only; partner
-- purge finds it via information_schema (cascadeDeletePartner). This migration writes no rows,
-- so no breeze.scope election.
--
-- RLS: partner-axis READ, system-only WRITE. Only a platform administrator switches a preview
-- on or off, and that has to hold in the database, not only in app code: a partner-scoped
-- context passes breeze_has_partner_access(partner_id) for its OWN rows, so a single FOR ALL
-- partner policy would let it write them. Two permissive policies instead (same form as
-- partner_entitlements):
--   * partner_feature_previews_partner_read  (FOR SELECT): system, or the row's partner.
--   * partner_feature_previews_system_write  (FOR ALL): system scope only. Postgres ORs
--     permissive policies per command, and the read policy is SELECT-only, so INSERT/DELETE
--     are governed by this policy alone (partner INSERT → 42501, partner DELETE → 0 rows).
--     The breeze_has_partner_access conjunct is a no-op under system scope; it keeps the
--     write policy on the partner axis the rls-coverage contract checks.
-- No UPDATE grant: rows are only inserted and deleted.
-- Every production write goes through services/partnerFeaturePreviews.ts, which elects system
-- scope (runOutsideDbContext + withSystemDbAccessContext); partner purge runs in system scope.
CREATE TABLE IF NOT EXISTS partner_feature_previews (
  partner_id   uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  feature_key  text NOT NULL,
  reason       text NOT NULL,
  enabled_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  enabled_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT partner_feature_previews_pkey PRIMARY KEY (partner_id, feature_key),
  CONSTRAINT partner_feature_previews_key_len_chk CHECK (char_length(feature_key) BETWEEN 1 AND 64),
  CONSTRAINT partner_feature_previews_reason_len_chk CHECK (char_length(reason) BETWEEN 10 AND 500)
);

ALTER TABLE partner_feature_previews ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_feature_previews FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
                 AND tablename = 'partner_feature_previews' AND policyname = 'partner_feature_previews_partner_read') THEN
    CREATE POLICY partner_feature_previews_partner_read ON partner_feature_previews
      FOR SELECT TO breeze_app
      USING (public.breeze_current_scope() = 'system' OR public.breeze_has_partner_access(partner_id));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
                 AND tablename = 'partner_feature_previews' AND policyname = 'partner_feature_previews_system_write') THEN
    CREATE POLICY partner_feature_previews_system_write ON partner_feature_previews
      FOR ALL TO breeze_app
      USING      (public.breeze_current_scope() = 'system' AND public.breeze_has_partner_access(partner_id))
      WITH CHECK (public.breeze_current_scope() = 'system' AND public.breeze_has_partner_access(partner_id));
  END IF;
END $$;
GRANT SELECT, INSERT, DELETE ON partner_feature_previews TO breeze_app;
-- The schema's default privileges grant UPDATE to breeze_app at CREATE TABLE; take it back.
-- ensureAppRole.ts step 5 re-revokes it on every boot (its blanket GRANT re-permits it).
REVOKE UPDATE, TRUNCATE ON partner_feature_previews FROM breeze_app;
