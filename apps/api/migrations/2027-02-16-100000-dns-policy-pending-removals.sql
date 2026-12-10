-- dns_policies.pending_removals: the server's record of domains this policy
-- held and has since dropped, still to be removed from the DNS provider.
--
-- The policy edit paths (REST route and AI tool) append each domain they drop,
-- as {"domain": text, "removedAt": iso-8601}, in the same UPDATE that rewrites
-- `domains`; a re-added domain leaves the record. The policy sync job removes
-- from the provider only what this record lists (and is not back in the
-- policy), then clears exactly the entries it read once the provider calls
-- succeed. The queued job carries no removal authority of its own.
--
-- Existing rows start empty: a removal queued before this migration and not
-- yet synced is not replayed.
--
-- Tenancy: no new table, no policy change. dns_policies is already org-scoped
-- with RLS; the column is classified excludedOpen (jsonb) in
-- CORE_TENANT_EXPORT_POLICY and needs no cascade or merge change (the row is
-- already registered).
--
-- Idempotent: ADD COLUMN IF NOT EXISTS, constraint dropped then re-added.
-- No inner BEGIN/COMMIT. DDL only; system scope is elected anyway, per the
-- migrations README.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.dns_policies
  ADD COLUMN IF NOT EXISTS pending_removals jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.dns_policies DROP CONSTRAINT IF EXISTS dns_policies_pending_removals_array_chk;
ALTER TABLE public.dns_policies ADD CONSTRAINT dns_policies_pending_removals_array_chk
  CHECK (jsonb_typeof(pending_removals) = 'array');

COMMENT ON COLUMN public.dns_policies.pending_removals IS
  'Domains dropped from this policy and not yet removed from the DNS provider: [{domain, removedAt}]. Written by the policy edit paths, cleared by the policy sync job.';
