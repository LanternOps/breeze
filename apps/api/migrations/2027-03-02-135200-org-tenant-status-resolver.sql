-- Script dispatch: read an organization's tenant status on the transaction
-- that holds the run (#15416).
--
-- A manual run and a flow run dispatch inside a tenant-scoped transaction that
-- holds locks on the device and the organization from its first insert on. The
-- tenant status is read again just before each command insert, and that read
-- must not open a second connection. An organization-scoped context cannot read
-- `partners` directly (by design), so this narrow, read-only resolver returns
-- just the statuses the check needs. Same pattern as
-- breeze_org_partner_trust_state (2026-12-06-100100), which explains the
-- in-body save/elevate/restore of `breeze.scope`.
--
-- CONTRACT, one row, always:
--   * the status and deletion time of `target_org_id` and of its partner, when
--     the CALLER's own context has org access to it (breeze_has_org_access,
--     evaluated BEFORE elevation, so it reads the caller's settings);
--   * all NULL when the caller has no access or the organization does not
--     exist. The caller treats a NULL status as not active.
-- The rule (which statuses count as active) stays in services/tenantStatus.ts.
--
-- The body has exactly one RETURN, immediately preceded by the restore; an
-- error rolls the transaction-local setting back with its (sub)transaction.
-- The elevated region is one SELECT: no writes, no dynamic SQL.
--
-- EXECUTE is revoked from PUBLIC and granted only to breeze_app.
--
-- Idempotent (CREATE OR REPLACE; REVOKE/GRANT are repeatable). Writes no rows,
-- so no migration-level system scope is needed. No inner BEGIN/COMMIT.

CREATE OR REPLACE FUNCTION public.breeze_org_tenant_status(
  target_org_id uuid,
  OUT org_status text,
  OUT org_deleted_at timestamp,
  OUT partner_status text,
  OUT partner_deleted_at timestamp
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
  _caller_has_access boolean;
BEGIN
  -- Evaluated in the CALLER's scope, before elevating.
  _caller_has_access := target_org_id IS NOT NULL
    AND COALESCE(public.breeze_has_org_access(target_org_id), false);

  PERFORM set_config('breeze.scope', 'system', true);

  IF _caller_has_access THEN
    SELECT o.status::text, o.deleted_at, p.status::text, p.deleted_at
      INTO org_status, org_deleted_at, partner_status, partner_deleted_at
      FROM public.organizations o
      LEFT JOIN public.partners p ON p.id = o.partner_id
     WHERE o.id = target_org_id;
  END IF;

  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);
  RETURN;
END;
$$;

COMMENT ON FUNCTION public.breeze_org_tenant_status(uuid) IS
  'Status and deletion time of target_org_id and its partner, iff the caller has org access to it; all NULL otherwise. Lets a tenant-scoped transaction check that a tenant is active on its own connection.';

REVOKE ALL ON FUNCTION public.breeze_org_tenant_status(uuid) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT EXECUTE ON FUNCTION public.breeze_org_tenant_status(uuid) TO breeze_app;
  END IF;
END $$;
