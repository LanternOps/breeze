-- Titles approved from Software Inventory before #7947 W1 become permitted,
-- not required (#7947 W4, owner ruling Q1 = B).
--
-- Since it shipped, Approve wrote `{ name, vendor }` to the organization's
-- "Default Allowlist" and nothing else. An allowlist rule without a marker
-- reads as required: a governed device without the title gets a `missing`
-- violation. W1 made Approve write `permittedOnly: true` (permitted where
-- installed, asked for nowhere); this file gives the rules written before it
-- the same flag.
--
-- Which rules: every element of `rules.software` that is an object with a
-- string `name` and no key other than `name` and `vendor`, in a policy that
-- is the row Approve finds (services/softwareInventoryPolicy.ts and
-- services/softwareInventoryDefaultLists.ts): named exactly
-- 'Default Allowlist', mode allowlist, owned by an organization, not
-- generated from a configuration policy. A rule with a version bound, a
-- catalog item, a reason or any other key keeps its exact JSON and stays
-- required. A plain rule a person typed into that list looks the same and is
-- converted too; the policy editor turns it back.
--
-- No `literalName` is added. A rule written before W1 has always matched its
-- name as a pattern (`*` is a wildcard); adding the flag would change which
-- titles the rule authorizes, which this ruling does not cover. W1 adds the
-- flag only to rules it writes itself.
--
-- Each changed policy gets one approval_generation bump (queued compliance
-- jobs then reload it) and a new updated_at. Policies with nothing to convert
-- are not written. Re-running converts nothing: a converted rule carries
-- `permittedOnly`, a key outside `name` and `vendor`.
--
-- The candidate rows are locked before they are counted, so the reported
-- rule count is the number converted even if an Approve runs alongside.
-- Within an organization they are locked in the order Approve locks them
-- (created_at, id), so the two cannot wait on each other in a cycle.
--
-- software_policies carries no partner-export trigger, so no export locks are
-- taken (migrationPartnerExportLocks.test.ts). Of its UPDATE triggers,
-- aaa_feature_reference_gate_update fires only on UPDATE OF id, org_id or
-- partner_id, and aa_config_policy_feature_ref_software_policies_update acts
-- only when one of those changes. This file changes none of them.

SELECT set_config('breeze.scope', 'system', true);

DO $$
DECLARE
  policy_count integer;
  rule_count integer;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);

  PERFORM 1
     FROM public.software_policies sp
    WHERE sp.name = 'Default Allowlist'
      AND sp.mode = 'allowlist'
      AND sp.org_id IS NOT NULL
      AND sp.managed_by_link_id IS NULL
    ORDER BY sp.org_id, sp.created_at, sp.id
      FOR UPDATE;

  SELECT count(*)
    INTO rule_count
    FROM public.software_policies sp
   CROSS JOIN LATERAL jsonb_array_elements(
           CASE WHEN jsonb_typeof(sp.rules -> 'software') = 'array'
                THEN sp.rules -> 'software' ELSE '[]'::jsonb END
         ) AS e(rule)
   WHERE sp.name = 'Default Allowlist'
     AND sp.mode = 'allowlist'
     AND sp.org_id IS NOT NULL
     AND sp.managed_by_link_id IS NULL
     AND CASE WHEN jsonb_typeof(e.rule) = 'object'
              THEN jsonb_typeof(e.rule -> 'name') = 'string'
                   AND (e.rule - 'name' - 'vendor') = '{}'::jsonb
              ELSE false END;

  UPDATE public.software_policies sp
     SET rules = jsonb_set(
           sp.rules,
           '{software}',
           (SELECT jsonb_agg(
                     CASE WHEN jsonb_typeof(e.rule) <> 'object' THEN e.rule
                          WHEN jsonb_typeof(e.rule -> 'name') = 'string'
                               AND (e.rule - 'name' - 'vendor') = '{}'::jsonb
                          THEN e.rule || '{"permittedOnly": true}'::jsonb
                          ELSE e.rule END
                     ORDER BY e.ord)
              FROM jsonb_array_elements(sp.rules -> 'software') WITH ORDINALITY AS e(rule, ord))
         ),
         approval_generation = sp.approval_generation + 1,
         updated_at = now()
   WHERE sp.name = 'Default Allowlist'
     AND sp.mode = 'allowlist'
     AND sp.org_id IS NOT NULL
     AND sp.managed_by_link_id IS NULL
     AND jsonb_typeof(sp.rules -> 'software') = 'array'
     AND EXISTS (
           SELECT 1
             FROM jsonb_array_elements(
                    CASE WHEN jsonb_typeof(sp.rules -> 'software') = 'array'
                         THEN sp.rules -> 'software' ELSE '[]'::jsonb END
                  ) AS e(rule)
            WHERE CASE WHEN jsonb_typeof(e.rule) = 'object'
                       THEN jsonb_typeof(e.rule -> 'name') = 'string'
                            AND (e.rule - 'name' - 'vendor') = '{}'::jsonb
                       ELSE false END
         );

  GET DIAGNOSTICS policy_count = ROW_COUNT;

  RAISE WARNING 'software_approvals_permitted policies=% rules=%', policy_count, rule_count;
END $$;
