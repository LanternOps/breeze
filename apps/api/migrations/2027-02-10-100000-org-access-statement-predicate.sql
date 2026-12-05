-- Org-access predicate that takes the caller's tenant context as arguments.
--
-- A policy can call
--   public.breeze_has_org_access(org_id,
--     (SELECT public.breeze_current_scope()),
--     (SELECT public.breeze_accessible_org_ids()))
-- so that PostgreSQL evaluates the caller's tenant context once per statement.
-- Given those two lookups, it answers exactly like the one-argument
-- breeze_has_org_access(uuid).
--
-- Idempotent. Safe to re-apply.

SELECT set_config('breeze.scope', 'system', true);

-- ---------------------------------------------------------------------------
-- 1. Three-argument org-access predicate
--
-- A plain SQL expression over its arguments, so the planner inlines it into
-- the policy. No SET clause, not STRICT, not SECURITY DEFINER: any of those
-- would stop the inlining. It keeps the default EXECUTE privileges, the same
-- as the one-argument helper.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.breeze_has_org_access(target_org_id uuid, caller_scope text, caller_org_ids uuid[])
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT (caller_scope = 'system') OR COALESCE(target_org_id = ANY (caller_org_ids), false)
$$;
