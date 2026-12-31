-- device_event_logs.to_forward: the log store of the organization receives this
-- event. Decided once, by the transaction that stores the event: true when log
-- forwarding is switched on at that moment (routes/agents/eventlogs.ts). The
-- forwarding sends only such events (services/logForwardingCursor.ts), so it does
-- not have to conclude from times what was stored while it was off.
--
-- The events of a device follow it to another organization, by a move or by a
-- merge. They were not stored for the log store of that one: the trigger takes the
-- mark away, whoever changes org_id, also a version of the API that does not know
-- the column.
--
-- Events that are there already, and those the previous version stores while it
-- still runs, are false. That version forwards its own.
--
-- Constant default: a metadata-only ADD COLUMN, no rewrite. The table is written
-- all the time; lock_timeout bounds the wait, and on timeout the file rolls back
-- and runs again on the next start. No tenancy change: the policies are on org_id.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.device_event_logs ADD COLUMN IF NOT EXISTS to_forward boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.breeze_device_event_logs_org_changed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  NEW.to_forward := false;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS breeze_device_event_logs_org_changed ON public.device_event_logs;
CREATE TRIGGER breeze_device_event_logs_org_changed
  BEFORE UPDATE OF org_id ON public.device_event_logs
  FOR EACH ROW
  WHEN (OLD.to_forward AND NEW.org_id IS DISTINCT FROM OLD.org_id)
  EXECUTE FUNCTION public.breeze_device_event_logs_org_changed();

-- Trigger-only body; nobody calls it directly.
REVOKE ALL ON FUNCTION public.breeze_device_event_logs_org_changed() FROM PUBLIC;
