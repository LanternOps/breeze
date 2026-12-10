-- Rows that name an organization need access to that organization, on tables
-- whose policy grants the partner axis alone.
--
-- These tables carry partner_id NOT NULL and an org_id that some rows set:
--
--  * wisp_thread_sessions: the link from a partner-wide Wisp thread to an AI
--    session names that session's organization;
--  * legacy_labour_pricing_archive and ai_model_registry_legacy_archive: rows
--    archived from organization-level settings name their organization.
--
-- Their policy was `breeze_has_partner_access(partner_id)` alone, so a caller
-- holding the partner axis reached every organization's rows, including a
-- partner member limited to selected organizations and a partner-scope OAuth
-- client that an organization has blocked.
--
-- New shape:
--
--   system
--   OR (breeze_has_partner_access(partner_id)
--       AND (org_id IS NULL OR breeze_has_org_access(org_id)))
--
-- The partner axis stays required, so no caller (an organization user in
-- particular, who holds no partner axis) reaches a row it could not reach
-- before. Each policy keeps the role it had (TO breeze_app where the policy it
-- replaces named it). Wisp thread links are written in the system context and
-- read in the caller's context only joined to the AI session, whose own policy
-- already needs the organization, or filtered by the caller's organization
-- list. No code reads or writes the two archive tables.
--
-- Partner-axis-only tables deliberately left as they are, because a service
-- or a background job depends on reaching their org-named rows with the
-- partner axis alone: ticket_mailbox_connections (mailbox administration runs
-- in the caller's context, and a partner-wide administrator must still list,
-- retest and disable the mailbox of an organization that is no longer active,
-- which is outside its organization list), the Pax8 tables,
-- ticket_import_org_maps, migration_window_orgs, time_entries,
-- org_billing_profile_assignments, customer_email_domains, the vendor mapping
-- tables (huntress_org_mappings, s1_org_mappings, edr_tenants,
-- backup_provider_customers), huntress and s1 integrations (their org_id is a
-- legacy column) and wisp_grants.
--
-- Policy DDL only; no rows are written. Idempotent: every policy is dropped if
-- present and recreated with its existing name.

-- ---------------------------------------------------------------------------
-- wisp_thread_sessions (org_id is NOT NULL)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS wisp_thread_sessions_partner_access ON public.wisp_thread_sessions;
CREATE POLICY wisp_thread_sessions_partner_access ON public.wisp_thread_sessions
  FOR ALL TO breeze_app
  USING (
    public.breeze_current_scope() = 'system'
    OR (
      public.breeze_has_partner_access(partner_id)
      AND (org_id IS NULL OR public.breeze_has_org_access(org_id))
    )
  )
  WITH CHECK (
    public.breeze_current_scope() = 'system'
    OR (
      public.breeze_has_partner_access(partner_id)
      AND (org_id IS NULL OR public.breeze_has_org_access(org_id))
    )
  );

-- ---------------------------------------------------------------------------
-- legacy_labour_pricing_archive
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS legacy_labour_pricing_archive_partner_access ON public.legacy_labour_pricing_archive;
CREATE POLICY legacy_labour_pricing_archive_partner_access ON public.legacy_labour_pricing_archive
  FOR ALL TO breeze_app
  USING (
    public.breeze_current_scope() = 'system'
    OR (
      public.breeze_has_partner_access(partner_id)
      AND (org_id IS NULL OR public.breeze_has_org_access(org_id))
    )
  )
  WITH CHECK (
    public.breeze_current_scope() = 'system'
    OR (
      public.breeze_has_partner_access(partner_id)
      AND (org_id IS NULL OR public.breeze_has_org_access(org_id))
    )
  );

-- ---------------------------------------------------------------------------
-- ai_model_registry_legacy_archive
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS ai_model_registry_legacy_archive_partner_access ON public.ai_model_registry_legacy_archive;
CREATE POLICY ai_model_registry_legacy_archive_partner_access ON public.ai_model_registry_legacy_archive
  FOR ALL
  USING (
    public.breeze_current_scope() = 'system'
    OR (
      public.breeze_has_partner_access(partner_id)
      AND (org_id IS NULL OR public.breeze_has_org_access(org_id))
    )
  )
  WITH CHECK (
    public.breeze_current_scope() = 'system'
    OR (
      public.breeze_has_partner_access(partner_id)
      AND (org_id IS NULL OR public.breeze_has_org_access(org_id))
    )
  );
