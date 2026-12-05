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
-- Also creates the owner-only ledger that records each change to a policy's
-- stored text (section 2).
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

-- ---------------------------------------------------------------------------
-- 2. Ledger of policy text changes
--
-- One row per policy whose stored text has been switched between the
-- one-argument helper call and the three-argument call above. It keeps the
-- text as it was before the first change (deparsed under a pinned search
-- path), a hex sha256 of the text as stored after the change
-- (coalesce(qual,'') || chr(31) || coalesce(with_check,'')), and the outcome
-- of the last attempt.
--
-- Owner-only. No tenant column. breeze_app holds no privilege on it: a
-- breeze_app session can claim system scope, so the grant, not RLS, is the
-- barrier. ensureAppRole.ts re-revokes it after its blanket boot grant.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.breeze_policy_predicate_ledger (
  table_schema        text        NOT NULL,
  table_name          text        NOT NULL,
  policy_name         text        NOT NULL,
  state               text        NOT NULL,
  original_qual       text,
  original_with_check text,
  installed_hash      text,
  attempts            integer     NOT NULL DEFAULT 0,
  last_sqlstate       text,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT breeze_policy_predicate_ledger_pkey PRIMARY KEY (table_schema, table_name, policy_name),
  CONSTRAINT breeze_policy_predicate_ledger_state_chk CHECK (
    state IN ('per_statement', 'per_row', 'unsupported_argument', 'lock_skipped', 'verify_failed', 'conflict', 'error')
  )
);

ALTER TABLE public.breeze_policy_predicate_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.breeze_policy_predicate_ledger FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_system_only ON public.breeze_policy_predicate_ledger;
CREATE POLICY breeze_system_only ON public.breeze_policy_predicate_ledger
  USING (public.breeze_current_scope() = 'system')
  WITH CHECK (public.breeze_current_scope() = 'system');

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    REVOKE ALL ON public.breeze_policy_predicate_ledger FROM breeze_app;
  END IF;
END $$;
REVOKE ALL ON public.breeze_policy_predicate_ledger FROM PUBLIC;
