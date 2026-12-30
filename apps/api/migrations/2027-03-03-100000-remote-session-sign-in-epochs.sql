-- The sign-in a remote session was opened from.
--
-- remote_sessions / tunnel_sessions .auth_epoch_snapshot, .mfa_epoch_snapshot
--   users.auth_epoch and users.mfa_epoch as carried by the access token that
--   created the session. The periodic check of a live terminal, relayed
--   desktop, VNC relay or web tunnel compares them with the live users row, so
--   a sign-out, password change or factor change ends the session from
--   Postgres alone. Every access token is already checked the same way
--   (middleware/auth.ts).
--
--   NULL for rows created before this migration, and for rows the previous
--   release creates while both releases run. Those keep the Redis
--   sign-out cutoff, compared with created_at, until they end.
--
-- users.permissions_epoch
--   The four trigger functions that advance it are replaced (second half of
--   this file).
--
-- Expansion only: four nullable columns, no default, no rows written, no policy
-- change (both tables already carry their org_id policies). The previous
-- release neither reads nor writes the columns, and reads permissions_epoch as
-- before.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS and CREATE OR REPLACE only.

ALTER TABLE remote_sessions
  ADD COLUMN IF NOT EXISTS auth_epoch_snapshot integer,
  ADD COLUMN IF NOT EXISTS mfa_epoch_snapshot integer;

ALTER TABLE tunnel_sessions
  ADD COLUMN IF NOT EXISTS auth_epoch_snapshot integer,
  ADD COLUMN IF NOT EXISTS mfa_epoch_snapshot integer;

-- ---------------------------------------------------------------------------
-- permissions_epoch: advance it for every member the change concerns.
--
-- The members are named by the changed row itself, whatever the tenant context
-- of the statement that changes it. So each function holds system scope for
-- exactly one UPDATE:
--   * The rows are named by the changed row's own keys (OLD / NEW user_id or
--     role_id) and the memberships of that role and of the roles that inherit
--     from it. Nothing in the statement comes from the caller, and only
--     permissions_epoch + 1 is written.
--   * The previous scope is restored right after it. The setting is
--     transaction-local, so an error undoes it together with the statement,
--     the savepoint or the PL/pgSQL block that failed.
--   * They stay SECURITY INVOKER: they need the scope, not another privilege.
--     Being trigger functions they cannot be called directly. search_path is
--     fixed.
--
-- Lock order is unchanged: the role, grant or membership row first (locked by
-- the caller's own statement), then users. Within users the rows are now locked
-- in id order, so two role changes that share members cannot wait for each
-- other in a circle; before, the scan order decided.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.breeze_bump_organization_user_permissions_epoch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
  affected uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    affected := ARRAY[NEW.user_id];
  ELSIF TG_OP = 'DELETE' THEN
    affected := ARRAY[OLD.user_id];
  ELSIF OLD.user_id IS DISTINCT FROM NEW.user_id
     OR OLD.role_id IS DISTINCT FROM NEW.role_id
     OR OLD.site_ids IS DISTINCT FROM NEW.site_ids THEN
    affected := ARRAY[OLD.user_id, NEW.user_id];
  ELSE
    RETURN NULL;
  END IF;

  PERFORM set_config('breeze.scope', 'system', true);
  UPDATE public.users u
  SET permissions_epoch = u.permissions_epoch + 1
  FROM (
    SELECT id FROM public.users WHERE id = ANY (affected) ORDER BY id FOR NO KEY UPDATE
  ) member
  WHERE u.id = member.id;
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.breeze_bump_partner_user_permissions_epoch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
  affected uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    affected := ARRAY[NEW.user_id];
  ELSIF TG_OP = 'DELETE' THEN
    affected := ARRAY[OLD.user_id];
  ELSIF OLD.user_id IS DISTINCT FROM NEW.user_id
     OR OLD.role_id IS DISTINCT FROM NEW.role_id
     OR OLD.org_access IS DISTINCT FROM NEW.org_access
     OR OLD.org_ids IS DISTINCT FROM NEW.org_ids THEN
    affected := ARRAY[OLD.user_id, NEW.user_id];
  ELSE
    RETURN NULL;
  END IF;

  PERFORM set_config('breeze.scope', 'system', true);
  UPDATE public.users u
  SET permissions_epoch = u.permissions_epoch + 1
  FROM (
    SELECT id FROM public.users WHERE id = ANY (affected) ORDER BY id FOR NO KEY UPDATE
  ) member
  WHERE u.id = member.id;
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);

  RETURN NULL;
END;
$$;

-- The descendant walk is bounded at 8 levels (MAX_ROLE_INHERITANCE_DEPTH in
-- services/roleInheritance.ts), as in 2027-01-23-235000. It follows a child only
-- inside the parent's own tenant or below a built-in template, the hops that
-- isPermittedParentRole allows: a child elsewhere inherits nothing.
CREATE OR REPLACE FUNCTION public.breeze_bump_role_permission_users_epoch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
  old_role_id uuid;
  new_role_id uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_role_id := OLD.role_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_role_id := NEW.role_id;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.role_id IS NOT DISTINCT FROM NEW.role_id
     AND OLD.permission_id IS NOT DISTINCT FROM NEW.permission_id
     AND OLD.constraints IS NOT DISTINCT FROM NEW.constraints THEN
    RETURN NULL;
  END IF;

  PERFORM set_config('breeze.scope', 'system', true);
  WITH RECURSIVE affected_roles(role_id, any_tenant, partner_id, org_id, depth) AS (
    -- A role deleted by the same statement has no row any more; its children
    -- lose what they inherited, whoever owns them.
    SELECT seed.role_id,
           r.id IS NULL OR (r.is_system AND r.partner_id IS NULL AND r.org_id IS NULL),
           r.partner_id, r.org_id, 0
    FROM unnest(ARRAY[old_role_id, new_role_id]) AS seed(role_id)
    LEFT JOIN public.roles r ON r.id = seed.role_id
    WHERE seed.role_id IS NOT NULL
    UNION
    SELECT child.id,
           child.is_system AND child.partner_id IS NULL AND child.org_id IS NULL,
           child.partner_id, child.org_id, parent.depth + 1
    FROM public.roles child
    JOIN affected_roles parent ON child.parent_role_id = parent.role_id
    WHERE parent.depth < 8
      AND (parent.any_tenant OR child.org_id = parent.org_id OR child.partner_id = parent.partner_id)
  )
  UPDATE public.users u
  SET permissions_epoch = u.permissions_epoch + 1
  FROM (
    SELECT id FROM public.users
    WHERE id IN (
      SELECT ou.user_id
      FROM public.organization_users ou
      WHERE ou.role_id IN (SELECT role_id FROM affected_roles)
      UNION
      SELECT pu.user_id
      FROM public.partner_users pu
      WHERE pu.role_id IN (SELECT role_id FROM affected_roles)
    )
    ORDER BY id FOR NO KEY UPDATE
  ) member
  WHERE u.id = member.id;
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.breeze_bump_role_definition_users_epoch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
BEGIN
  IF OLD.partner_id IS NOT DISTINCT FROM NEW.partner_id
     AND OLD.org_id IS NOT DISTINCT FROM NEW.org_id
     AND OLD.parent_role_id IS NOT DISTINCT FROM NEW.parent_role_id
     AND OLD.scope IS NOT DISTINCT FROM NEW.scope
     AND OLD.is_system IS NOT DISTINCT FROM NEW.is_system
     AND OLD.force_mfa IS NOT DISTINCT FROM NEW.force_mfa THEN
    RETURN NULL;
  END IF;

  PERFORM set_config('breeze.scope', 'system', true);
  WITH RECURSIVE affected_roles(role_id, any_tenant, partner_id, org_id, depth) AS (
    -- Both owners, for a change of the owner itself.
    SELECT NEW.id, OLD.is_system AND OLD.partner_id IS NULL AND OLD.org_id IS NULL, OLD.partner_id, OLD.org_id, 0
    UNION
    SELECT NEW.id, NEW.is_system AND NEW.partner_id IS NULL AND NEW.org_id IS NULL, NEW.partner_id, NEW.org_id, 0
    UNION
    SELECT child.id,
           child.is_system AND child.partner_id IS NULL AND child.org_id IS NULL,
           child.partner_id, child.org_id, parent.depth + 1
    FROM public.roles child
    JOIN affected_roles parent ON child.parent_role_id = parent.role_id
    WHERE parent.depth < 8
      AND (parent.any_tenant OR child.org_id = parent.org_id OR child.partner_id = parent.partner_id)
  )
  UPDATE public.users u
  SET permissions_epoch = u.permissions_epoch + 1
  FROM (
    SELECT id FROM public.users
    WHERE id IN (
      SELECT ou.user_id
      FROM public.organization_users ou
      WHERE ou.role_id IN (SELECT role_id FROM affected_roles)
      UNION
      SELECT pu.user_id
      FROM public.partner_users pu
      WHERE pu.role_id IN (SELECT role_id FROM affected_roles)
    )
    ORDER BY id FOR NO KEY UPDATE
  ) member
  WHERE u.id = member.id;
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);

  RETURN NULL;
END;
$$;
