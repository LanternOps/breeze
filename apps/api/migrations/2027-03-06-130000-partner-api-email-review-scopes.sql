-- Partner API email-review:read / email-review:write (#15065): opt-in scopes for
-- the inbound email review queue (list; convert or dismiss) and the read-only
-- list of customer email domains.
--
-- Schema-only: updates the scope allowlist without writing rows.
--
-- Keep the SQL scope allowlist exact-set-equal with
-- PARTNER_SERVICE_PRINCIPAL_SCOPES (partnerServicePrincipalScopes.ts).
-- src/services/partnerServicePrincipalScopes.test.ts parses the ARRAY below
-- from whichever migration most recently replaces this function.
CREATE OR REPLACE FUNCTION public.breeze_valid_partner_service_principal_scopes(
  candidate_scopes text[]
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT
    candidate_scopes IS NOT NULL
    AND cardinality(candidate_scopes) > 0
    AND cardinality(candidate_scopes) = (
      SELECT count(DISTINCT scope_value)
      FROM unnest(candidate_scopes) AS scope_value
    )
    AND candidate_scopes <@ ARRAY[
      'organizations:read',
      'sites:read',
      'devices:read',
      'inventory:read',
      'configuration:read',
      'scripts:read',
      'backup-configuration:read',
      'custom-fields:read',
      'alerts:read',
      'tickets:read',
      'device-status:read',
      'email-review:read',
      'organizations:write',
      'sites:write',
      'enrollment-keys:write',
      'contracts:write',
      'tickets:write',
      'alerts:write',
      'email-review:write',
      'ai:read',
      'ai:write',
      'ai:execute',
      'ai:execute_admin'
    ]::text[];
$$;
