-- Rows that name an organization need access to that organization.
--
-- These tables let one row carry both partner_id and org_id (an org-owned
-- script also records its partner; an invite names its partner and the org it
-- enrolls into; a software-policy audit row for a device names the device's org
-- and the partner-wide policy's partner). Their policies were a plain
-- `partner access OR org access`, so any caller holding the partner axis
-- reached every organization's rows: a partner member with access to selected
-- organizations only, a partner-scope OAuth client an organization has blocked,
-- and an org API key from the retired MCP provisioning flow (the only key
-- source that carries its owner's partner on the partner axis).
--
-- New shape, the one the wisp and flow tables already use:
--
--   system
--   OR (org_id IS NOT NULL AND breeze_has_org_access(org_id))
--   OR (org_id IS NULL     AND breeze_has_partner_access(partner_id))
--
-- Child tables that inherit through a parent (role_permissions,
-- script_versions, script_to_tags) apply the same rule to the parent's
-- columns. Link and delivery rows of a partner-wide parent
-- (ticket_routing_rule_org_links, webhook_deliveries) additionally need access
-- to the organization the row names.
--
-- Each table keeps its existing policy names and read-only branches (the
-- global system roles, system scripts, and the own-partner partner-wide read
-- branch of the catalog tables). For rows that name exactly one owner, which
-- is every row the application writes for roles, nothing changes.
--
-- Deliberately left as they are:
--  * `users` (and user_sso_identities, mobile_devices): partner staff of the
--    partner's own internal organization carry that org_id, so the row does
--    not identify organization-owned data.
--  * `ticket_form_org_links`: a partner-wide form with no link rows is visible
--    to every organization, so hiding a link from a writer would change what
--    its next save means (clearing the allowlist would leave only the hidden
--    links). The form service applies the organization rule to these links
--    instead.
--
-- Policy DDL only; no rows are written. Idempotent: every policy is dropped if
-- present and recreated.

-- ---------------------------------------------------------------------------
-- deployment_invites (org_id and partner_id are both NOT NULL)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS deployment_invites_dual_axis_access ON public.deployment_invites;
CREATE POLICY deployment_invites_dual_axis_access ON public.deployment_invites
  FOR ALL
  USING (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  )
  WITH CHECK (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  );

-- ---------------------------------------------------------------------------
-- roles
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS breeze_role_isolation_select ON public.roles;
CREATE POLICY breeze_role_isolation_select ON public.roles
  FOR SELECT
  USING (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
    OR (
      is_system = true AND partner_id IS NULL AND org_id IS NULL
      AND public.breeze_current_scope() IS NOT NULL
      AND public.breeze_current_scope() <> 'none'
    )
  );

DROP POLICY IF EXISTS breeze_role_isolation_insert ON public.roles;
CREATE POLICY breeze_role_isolation_insert ON public.roles
  FOR INSERT
  WITH CHECK (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  );

DROP POLICY IF EXISTS breeze_role_isolation_update ON public.roles;
CREATE POLICY breeze_role_isolation_update ON public.roles
  FOR UPDATE
  USING (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  )
  WITH CHECK (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  );

DROP POLICY IF EXISTS breeze_role_isolation_delete ON public.roles;
CREATE POLICY breeze_role_isolation_delete ON public.roles
  FOR DELETE
  USING (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  );

-- ---------------------------------------------------------------------------
-- role_permissions (through roles)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS breeze_org_isolation_select ON public.role_permissions;
CREATE POLICY breeze_org_isolation_select ON public.role_permissions
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.roles r
       WHERE r.id = role_permissions.role_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (r.org_id IS NOT NULL AND public.breeze_has_org_access(r.org_id))
           OR (r.org_id IS NULL AND public.breeze_has_partner_access(r.partner_id))
           OR (
             r.is_system = true AND r.partner_id IS NULL AND r.org_id IS NULL
             AND public.breeze_current_scope() IS NOT NULL
             AND public.breeze_current_scope() <> 'none'
           )
         )
    )
  );

DROP POLICY IF EXISTS breeze_org_isolation_insert ON public.role_permissions;
CREATE POLICY breeze_org_isolation_insert ON public.role_permissions
  FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.roles r
       WHERE r.id = role_permissions.role_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (r.org_id IS NOT NULL AND public.breeze_has_org_access(r.org_id))
           OR (r.org_id IS NULL AND public.breeze_has_partner_access(r.partner_id))
         )
    )
  );

DROP POLICY IF EXISTS breeze_org_isolation_update ON public.role_permissions;
CREATE POLICY breeze_org_isolation_update ON public.role_permissions
  FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM public.roles r
       WHERE r.id = role_permissions.role_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (r.org_id IS NOT NULL AND public.breeze_has_org_access(r.org_id))
           OR (r.org_id IS NULL AND public.breeze_has_partner_access(r.partner_id))
         )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.roles r
       WHERE r.id = role_permissions.role_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (r.org_id IS NOT NULL AND public.breeze_has_org_access(r.org_id))
           OR (r.org_id IS NULL AND public.breeze_has_partner_access(r.partner_id))
         )
    )
  );

DROP POLICY IF EXISTS breeze_org_isolation_delete ON public.role_permissions;
CREATE POLICY breeze_org_isolation_delete ON public.role_permissions
  FOR DELETE
  USING (
    EXISTS (
      SELECT 1 FROM public.roles r
       WHERE r.id = role_permissions.role_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (r.org_id IS NOT NULL AND public.breeze_has_org_access(r.org_id))
           OR (r.org_id IS NULL AND public.breeze_has_partner_access(r.partner_id))
         )
    )
  );

-- ---------------------------------------------------------------------------
-- scripts, script_categories, script_tags
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS breeze_dual_axis_select ON public.scripts;
CREATE POLICY breeze_dual_axis_select ON public.scripts
  FOR SELECT
  USING (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
    OR is_system
    OR (org_id IS NULL AND partner_id = public.breeze_current_partner_id())
  );

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['scripts', 'script_categories', 'script_tags'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS breeze_dual_axis_insert ON public.%I', t);
    EXECUTE format($p$
      CREATE POLICY breeze_dual_axis_insert ON public.%I
        FOR INSERT
        WITH CHECK (
          public.breeze_current_scope() = 'system'
          OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
          OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
        )
    $p$, t);

    EXECUTE format('DROP POLICY IF EXISTS breeze_dual_axis_update ON public.%I', t);
    EXECUTE format($p$
      CREATE POLICY breeze_dual_axis_update ON public.%I
        FOR UPDATE
        USING (
          public.breeze_current_scope() = 'system'
          OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
          OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
        )
        WITH CHECK (
          public.breeze_current_scope() = 'system'
          OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
          OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
        )
    $p$, t);

    EXECUTE format('DROP POLICY IF EXISTS breeze_dual_axis_delete ON public.%I', t);
    EXECUTE format($p$
      CREATE POLICY breeze_dual_axis_delete ON public.%I
        FOR DELETE
        USING (
          public.breeze_current_scope() = 'system'
          OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
          OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
        )
    $p$, t);
  END LOOP;

  FOREACH t IN ARRAY ARRAY['script_categories', 'script_tags'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS breeze_dual_axis_select ON public.%I', t);
    EXECUTE format($p$
      CREATE POLICY breeze_dual_axis_select ON public.%I
        FOR SELECT
        USING (
          public.breeze_current_scope() = 'system'
          OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
          OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
          OR (org_id IS NULL AND partner_id = public.breeze_current_partner_id())
        )
    $p$, t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- script_versions (through scripts; no UPDATE/DELETE policy, unchanged)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS breeze_org_isolation_select ON public.script_versions;
CREATE POLICY breeze_org_isolation_select ON public.script_versions
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.scripts s
       WHERE s.id = script_versions.script_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (s.org_id IS NOT NULL AND public.breeze_has_org_access(s.org_id))
           OR (s.org_id IS NULL AND public.breeze_has_partner_access(s.partner_id))
           OR s.is_system
           OR (s.org_id IS NULL AND s.partner_id = public.breeze_current_partner_id())
         )
    )
  );

DROP POLICY IF EXISTS breeze_org_isolation_insert ON public.script_versions;
CREATE POLICY breeze_org_isolation_insert ON public.script_versions
  FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.scripts s
       WHERE s.id = script_versions.script_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (s.org_id IS NOT NULL AND public.breeze_has_org_access(s.org_id))
           OR (s.org_id IS NULL AND public.breeze_has_partner_access(s.partner_id))
         )
    )
  );

-- ---------------------------------------------------------------------------
-- script_to_tags (through scripts and script_tags)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS breeze_org_isolation_select ON public.script_to_tags;
CREATE POLICY breeze_org_isolation_select ON public.script_to_tags
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.scripts s
       WHERE s.id = script_to_tags.script_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (s.org_id IS NOT NULL AND public.breeze_has_org_access(s.org_id))
           OR (s.org_id IS NULL AND public.breeze_has_partner_access(s.partner_id))
           OR s.is_system
           OR (s.org_id IS NULL AND s.partner_id = public.breeze_current_partner_id())
         )
    )
    AND EXISTS (
      SELECT 1 FROM public.script_tags t
       WHERE t.id = script_to_tags.tag_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (t.org_id IS NOT NULL AND public.breeze_has_org_access(t.org_id))
           OR (t.org_id IS NULL AND public.breeze_has_partner_access(t.partner_id))
           OR (t.org_id IS NULL AND t.partner_id = public.breeze_current_partner_id())
         )
    )
  );

DROP POLICY IF EXISTS breeze_org_isolation_insert ON public.script_to_tags;
CREATE POLICY breeze_org_isolation_insert ON public.script_to_tags
  FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.scripts s
       WHERE s.id = script_to_tags.script_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (s.org_id IS NOT NULL AND public.breeze_has_org_access(s.org_id))
           OR (s.org_id IS NULL AND public.breeze_has_partner_access(s.partner_id))
         )
    )
    AND EXISTS (
      SELECT 1 FROM public.script_tags t
       WHERE t.id = script_to_tags.tag_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (t.org_id IS NOT NULL AND public.breeze_has_org_access(t.org_id))
           OR (t.org_id IS NULL AND public.breeze_has_partner_access(t.partner_id))
           OR (t.org_id IS NULL AND t.partner_id = public.breeze_current_partner_id())
         )
    )
  );

DROP POLICY IF EXISTS breeze_org_isolation_update ON public.script_to_tags;
CREATE POLICY breeze_org_isolation_update ON public.script_to_tags
  FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM public.scripts s
       WHERE s.id = script_to_tags.script_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (s.org_id IS NOT NULL AND public.breeze_has_org_access(s.org_id))
           OR (s.org_id IS NULL AND public.breeze_has_partner_access(s.partner_id))
         )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.scripts s
       WHERE s.id = script_to_tags.script_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (s.org_id IS NOT NULL AND public.breeze_has_org_access(s.org_id))
           OR (s.org_id IS NULL AND public.breeze_has_partner_access(s.partner_id))
         )
    )
    AND EXISTS (
      SELECT 1 FROM public.script_tags t
       WHERE t.id = script_to_tags.tag_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (t.org_id IS NOT NULL AND public.breeze_has_org_access(t.org_id))
           OR (t.org_id IS NULL AND public.breeze_has_partner_access(t.partner_id))
           OR (t.org_id IS NULL AND t.partner_id = public.breeze_current_partner_id())
         )
    )
  );

DROP POLICY IF EXISTS breeze_org_isolation_delete ON public.script_to_tags;
CREATE POLICY breeze_org_isolation_delete ON public.script_to_tags
  FOR DELETE
  USING (
    EXISTS (
      SELECT 1 FROM public.scripts s
       WHERE s.id = script_to_tags.script_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (s.org_id IS NOT NULL AND public.breeze_has_org_access(s.org_id))
           OR (s.org_id IS NULL AND public.breeze_has_partner_access(s.partner_id))
         )
    )
  );

-- ---------------------------------------------------------------------------
-- software_remediation_requests
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS breeze_srr_isolation_select ON public.software_remediation_requests;
CREATE POLICY breeze_srr_isolation_select ON public.software_remediation_requests
  FOR SELECT
  USING (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  );

DROP POLICY IF EXISTS breeze_srr_isolation_insert ON public.software_remediation_requests;
CREATE POLICY breeze_srr_isolation_insert ON public.software_remediation_requests
  FOR INSERT
  WITH CHECK (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  );

DROP POLICY IF EXISTS breeze_srr_isolation_update ON public.software_remediation_requests;
CREATE POLICY breeze_srr_isolation_update ON public.software_remediation_requests
  FOR UPDATE
  USING (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  )
  WITH CHECK (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  );

DROP POLICY IF EXISTS breeze_srr_isolation_delete ON public.software_remediation_requests;
CREATE POLICY breeze_srr_isolation_delete ON public.software_remediation_requests
  FOR DELETE
  USING (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  );

-- ---------------------------------------------------------------------------
-- software_policy_audit
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS software_policy_audit_isolation ON public.software_policy_audit;
CREATE POLICY software_policy_audit_isolation ON public.software_policy_audit
  FOR ALL
  USING (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  )
  WITH CHECK (
    public.breeze_current_scope() = 'system'
    OR (org_id IS NOT NULL AND public.breeze_has_org_access(org_id))
    OR (org_id IS NULL AND public.breeze_has_partner_access(partner_id))
  );

-- ---------------------------------------------------------------------------
-- ticket_routing_rule_org_links: the parent's rule, plus access to the
-- organization the link names. The separate parent-visible SELECT policy
-- already requires org access and is unchanged.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS ticket_routing_rule_org_links_isolation ON public.ticket_routing_rule_org_links;
CREATE POLICY ticket_routing_rule_org_links_isolation ON public.ticket_routing_rule_org_links
  FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM public.ticket_routing_rules r
       WHERE r.id = ticket_routing_rule_org_links.rule_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (r.org_id IS NOT NULL AND public.breeze_has_org_access(r.org_id))
           OR (r.partner_id IS NOT NULL AND public.breeze_has_partner_access(r.partner_id))
         )
    )
    AND (
      public.breeze_current_scope() = 'system'
      OR public.breeze_has_org_access(ticket_routing_rule_org_links.org_id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.ticket_routing_rules r
       WHERE r.id = ticket_routing_rule_org_links.rule_id
         AND (
           public.breeze_current_scope() = 'system'
           OR (r.org_id IS NOT NULL AND public.breeze_has_org_access(r.org_id))
           OR (r.partner_id IS NOT NULL AND public.breeze_has_partner_access(r.partner_id))
         )
    )
    AND (
      public.breeze_current_scope() = 'system'
      OR public.breeze_has_org_access(ticket_routing_rule_org_links.org_id)
    )
  );

-- ---------------------------------------------------------------------------
-- webhook_deliveries: the webhook's rule, plus access to the organization the
-- delivery names (a test delivery names none).
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS webhook_deliveries_isolation ON public.webhook_deliveries;
CREATE POLICY webhook_deliveries_isolation ON public.webhook_deliveries
  FOR ALL
  USING (
    public.breeze_current_scope() = 'system'
    OR (
      EXISTS (
        SELECT 1 FROM public.webhooks w
         WHERE w.id = webhook_deliveries.webhook_id
           AND (
             (w.org_id IS NOT NULL AND public.breeze_has_org_access(w.org_id))
             OR (w.partner_id IS NOT NULL AND public.breeze_has_partner_access(w.partner_id))
           )
      )
      AND (webhook_deliveries.org_id IS NULL OR public.breeze_has_org_access(webhook_deliveries.org_id))
    )
  )
  WITH CHECK (
    public.breeze_current_scope() = 'system'
    OR (
      EXISTS (
        SELECT 1 FROM public.webhooks w
         WHERE w.id = webhook_deliveries.webhook_id
           AND (
             (w.org_id IS NOT NULL AND public.breeze_has_org_access(w.org_id))
             OR (w.partner_id IS NOT NULL AND public.breeze_has_partner_access(w.partner_id))
           )
      )
      AND (webhook_deliveries.org_id IS NULL OR public.breeze_has_org_access(webhook_deliveries.org_id))
    )
  );
