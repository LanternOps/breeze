-- Receipts for the agent's BitLocker restart events (#12321, wave #13202).
--
-- The agent sends restartBitLockerEvents on the heartbeat and deletes each one
-- when the server acknowledges it. One receipt per (device, event id) makes the
-- acknowledgement idempotent: a resent event finds its receipt, is acknowledged
-- again and writes no second audit row. A malformed event whose id is readable
-- gets a receipt with rejected_reason so it cannot block the agent's queue.
--
-- restart_bitlocker_event_receipts  shape 5: device-scoped hot agent-write table
--                                   with a denormalized org_id and a direct
--                                   breeze_has_org_access(org_id) policy, like
--                                   endpoint_message_receipts.
--
-- FK timing: the device FK is DEFERRABLE INITIALLY DEFERRED, like
-- endpoint_message_receipts: breeze_cascade_device_org_id() restamps org_id on a
-- device org move in a separate statement, so the pair is consistent only at
-- COMMIT. A forged row still fails, at COMMIT. DEFERRABLE also lets org merge
-- (SET CONSTRAINTS ALL DEFERRED) re-point parents and children separately.
--
-- Insert-only by application convention; no immutability trigger.
CREATE TABLE IF NOT EXISTS public.restart_bitlocker_event_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  device_id uuid NOT NULL,
  event_id varchar(32) NOT NULL,
  outcome varchar(32) NOT NULL,
  rejected_reason varchar(64),
  received_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.restart_bitlocker_event_receipts
  DROP CONSTRAINT IF EXISTS restart_bitlocker_event_receipts_device_org_fk;
ALTER TABLE public.restart_bitlocker_event_receipts
  ADD CONSTRAINT restart_bitlocker_event_receipts_device_org_fk
  FOREIGN KEY (device_id, org_id)
  REFERENCES public.devices (id, org_id)
  ON DELETE CASCADE
  DEFERRABLE INITIALLY DEFERRED;

CREATE UNIQUE INDEX IF NOT EXISTS restart_bitlocker_event_receipts_device_event_uq
  ON public.restart_bitlocker_event_receipts (device_id, event_id);
CREATE INDEX IF NOT EXISTS restart_bitlocker_event_receipts_org_received_idx
  ON public.restart_bitlocker_event_receipts (org_id, received_at);

-- RLS: enabled + forced + four policies, in this same migration.
ALTER TABLE public.restart_bitlocker_event_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.restart_bitlocker_event_receipts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_org_isolation_select ON public.restart_bitlocker_event_receipts;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON public.restart_bitlocker_event_receipts;
DROP POLICY IF EXISTS breeze_org_isolation_update ON public.restart_bitlocker_event_receipts;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON public.restart_bitlocker_event_receipts;
CREATE POLICY breeze_org_isolation_select ON public.restart_bitlocker_event_receipts
  FOR SELECT USING (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_insert ON public.restart_bitlocker_event_receipts
  FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_update ON public.restart_bitlocker_event_receipts
  FOR UPDATE USING (public.breeze_has_org_access(org_id)) WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_delete ON public.restart_bitlocker_event_receipts
  FOR DELETE USING (public.breeze_has_org_access(org_id));

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.restart_bitlocker_event_receipts TO breeze_app;
  END IF;
END $$;
