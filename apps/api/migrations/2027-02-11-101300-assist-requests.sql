-- The ticket determines the current org. The origin identifies the sending OS account and install.
CREATE TABLE IF NOT EXISTS public.assist_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  ticket_id uuid NOT NULL UNIQUE,
  origin_device_id uuid REFERENCES public.devices(id) ON DELETE SET NULL,
  origin_agent_id varchar(64) NOT NULL,
  origin_ownership_epoch integer NOT NULL,
  owner_key varchar(200) NOT NULL,
  owner_kind varchar(20) NOT NULL,
  owner_display_name varchar(256),
  entry_point varchar(10) NOT NULL,
  ai_session_id uuid REFERENCES public.ai_sessions(id) ON DELETE SET NULL,
  wants_person boolean NOT NULL DEFAULT false,
  blocking boolean NOT NULL DEFAULT false,
  contact_hint varchar(200),
  client_nonce uuid NOT NULL,
  folded_into_request_id uuid REFERENCES public.assist_requests(id) ON DELETE SET NULL,
  staff_activity_seq bigint NOT NULL DEFAULT 0,
  read_seq bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assist_requests_ticket_org_fk FOREIGN KEY (ticket_id, org_id)
    REFERENCES public.tickets(id, org_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT assist_requests_entry_point_chk CHECK (entry_point IN ('form', 'chat')),
  CONSTRAINT assist_requests_owner_kind_chk CHECK (owner_kind IN ('windows_sid', 'macos_guid', 'linux_uid')),
  CONSTRAINT assist_requests_key_kind_chk CHECK (
    (owner_kind = 'windows_sid' AND owner_key LIKE 'win:_%')
    OR (owner_kind = 'macos_guid' AND owner_key LIKE 'mac:_%')
    OR (owner_kind = 'linux_uid' AND owner_key LIKE 'lin:_%')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS assist_requests_nonce_uq
  ON public.assist_requests (origin_agent_id, origin_ownership_epoch, owner_key, client_nonce);
CREATE INDEX IF NOT EXISTS assist_requests_owner_idx
  ON public.assist_requests (origin_device_id, origin_agent_id, origin_ownership_epoch, owner_key);
CREATE INDEX IF NOT EXISTS assist_requests_org_idx ON public.assist_requests (org_id);
CREATE INDEX IF NOT EXISTS assist_requests_folded_idx ON public.assist_requests (folded_into_request_id)
  WHERE folded_into_request_id IS NOT NULL;
CREATE SEQUENCE IF NOT EXISTS public.assist_request_activity_seq AS bigint;

ALTER TABLE public.assist_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assist_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS breeze_org_isolation_select ON public.assist_requests;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON public.assist_requests;
DROP POLICY IF EXISTS breeze_org_isolation_update ON public.assist_requests;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON public.assist_requests;
CREATE POLICY breeze_org_isolation_select ON public.assist_requests FOR SELECT
  USING (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_insert ON public.assist_requests FOR INSERT
  WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_update ON public.assist_requests FOR UPDATE
  USING (public.breeze_has_org_access(org_id)) WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_delete ON public.assist_requests FOR DELETE
  USING (public.breeze_has_org_access(org_id));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.assist_requests TO breeze_app;
    GRANT USAGE ON SEQUENCE public.assist_request_activity_seq TO breeze_app;
  END IF;
END $$;
