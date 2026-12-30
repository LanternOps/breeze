-- CIPP integration: auto-confirm toggles + Microsoft Graph override (2026-12-30).
-- auto_confirm_contacts: contacts the CIPP sync adds are confirmed on arrival
--   (the platform's CIPP contacts have always been machine-added; the badge is
--   noise for them). Backfills existing unconfirmed CIPP-linked contacts.
-- auto_confirm_domains: domains the CIPP sync writes are verified through the
--   CIPP backend (verified_method 'cipp'), same cadence as the contact confirm.
-- graph_override: this partner's mapped orgs read their M365 data through the
--   CIPP backend instead of the native Microsoft Graph implementation. The
--   alias layer (services/cippGraphAlias.ts) redirects the Graph call sites;
--   actions CIPP cannot answer fall through to native Graph.
-- Also widens the two domain-verification constraints shipped in
-- 2027-01-22-233700 (that file is edited in place for fresh installs; this
-- migration drops and re-adds them for databases that already applied it).
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.cipp_integrations
  ADD COLUMN IF NOT EXISTS auto_confirm_contacts boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS auto_confirm_domains boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS graph_override boolean NOT NULL DEFAULT false;

-- Backfill: every contact the CIPP sync added and nobody has confirmed yet.
-- CIPP contacts carry no integration_id on contacts itself; the link lives in
-- contact_external_links (system='cipp'), and the integration comes in through
-- the org's tenant mapping.
UPDATE public.contacts c
SET requester_confirmed_at = now()
FROM public.contact_external_links l
JOIN public.cipp_tenant_mappings m ON m.org_id = l.org_id
JOIN public.cipp_integrations i ON i.id = m.integration_id
WHERE l.system = 'cipp'
  AND l.contact_id = c.id
  AND i.auto_confirm_contacts
  AND c.requester_confirmed_at IS NULL;

-- Widen the shipped constraints (the shipped file's IF NOT EXISTS guards would
-- otherwise skip them on a database that already applied the original bodies).
DO $$
DECLARE t regclass := 'public.customer_email_domains'::regclass;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = t AND conname = 'customer_email_domains_verified_method_chk') THEN
    ALTER TABLE public.customer_email_domains DROP CONSTRAINT customer_email_domains_verified_method_chk;
  END IF;
  ALTER TABLE public.customer_email_domains ADD CONSTRAINT customer_email_domains_verified_method_chk
    CHECK (verified_method IS NULL OR verified_method IN ('dns_txt','entra_tenant','google_directory','cipp'));

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = t AND conname = 'customer_email_domains_evidence_chk') THEN
    ALTER TABLE public.customer_email_domains DROP CONSTRAINT customer_email_domains_evidence_chk;
  END IF;
  ALTER TABLE public.customer_email_domains ADD CONSTRAINT customer_email_domains_evidence_chk
    CHECK (verified_method IS NULL
       OR verified_evidence IS NULL
       OR verified_method NOT IN ('dns_txt','entra_tenant','google_directory','cipp')
       OR (jsonb_typeof(verified_evidence) = 'object'
           AND (verified_evidence->>'via') IS NOT DISTINCT FROM verified_method
           AND ((verified_method = 'dns_txt' AND verified_evidence ? 'recordName')
             OR (verified_method = 'entra_tenant' AND verified_evidence ? 'tenantId' AND verified_evidence ? 'connectionId')
             OR (verified_method = 'google_directory' AND verified_evidence ? 'connectionId')
             OR (verified_method = 'cipp' AND verified_evidence ? 'tenantId' AND verified_evidence ? 'integrationId'))));
END $$;