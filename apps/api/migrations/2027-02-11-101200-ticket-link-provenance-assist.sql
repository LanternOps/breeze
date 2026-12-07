-- Assist identifies the originating device when creating a request.
ALTER TABLE public.tickets DROP CONSTRAINT IF EXISTS tickets_device_link_source_chk;
ALTER TABLE public.tickets ADD CONSTRAINT tickets_device_link_source_chk CHECK (
  device_link_source IS NULL
  OR device_link_source IN ('technician', 'alert', 'requester_assignment', 'ai', 'api', 'import', 'merge', 'unknown', 'assist')
) NOT VALID;

CREATE OR REPLACE FUNCTION public.breeze_tickets_link_provenance()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  reattested boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.device_id IS NULL THEN
      NEW.device_link_source := NULL;
      NEW.device_link_confirmed_by := NULL;
      NEW.device_link_confirmed_at := NULL;
    ELSIF NEW.device_link_source IS NULL THEN
      NEW.device_link_source := 'unknown';
    ELSIF NEW.device_link_source = 'technician' AND NEW.device_link_confirmed_by IS NULL THEN
      -- A technician link always carries its technician's confirmation.
      NEW.device_link_source := 'unknown';
    END IF;
    NEW.requester_verification := COALESCE(NEW.requester_verification, 'none');
    RETURN NEW;
  END IF;

  -- Device link: the source and the confirmation describe THIS device_id only.
  IF NEW.device_id IS NULL THEN
    NEW.device_link_source := NULL;
    NEW.device_link_confirmed_by := NULL;
    NEW.device_link_confirmed_at := NULL;
  ELSIF NEW.device_id IS DISTINCT FROM OLD.device_id THEN
    -- A technician who sets a new device restamps confirmed_by/at in the same
    -- statement; anything else loses the old device's confirmation.
    reattested := NEW.device_link_confirmed_by IS NOT NULL
      AND NEW.device_link_confirmed_at IS DISTINCT FROM OLD.device_link_confirmed_at;
    IF NOT reattested THEN
      NEW.device_link_confirmed_by := NULL;
      NEW.device_link_confirmed_at := NULL;
      -- A replacement device needs a fresh attestation. The alert or Assist
      -- credential that identified the original device applied at creation.
      IF NEW.device_link_source IS NULL OR NEW.device_link_source IN ('technician', 'alert', 'assist') THEN
        NEW.device_link_source := 'unknown';
      END IF;
    END IF;
  ELSIF OLD.device_link_source IS NOT NULL
        AND NEW.device_link_source IS DISTINCT FROM OLD.device_link_source THEN
    RAISE EXCEPTION 'tickets.device_link_source changes only together with device_id'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tickets_device_link_source_with_device';
  END IF;

  -- Requester: verified values are written at INSERT only; any change of the
  -- person demotes them unless the same statement restamps the value.
  IF NEW.requester_verification IS DISTINCT FROM OLD.requester_verification
     AND NEW.requester_verification IN ('matched_contact', 'portal_user') THEN
    RAISE EXCEPTION 'tickets.requester_verification may be set to a verified value only at insert'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tickets_requester_verification_insert_only';
  END IF;
  IF (NEW.requester_contact_id IS DISTINCT FROM OLD.requester_contact_id
      OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
      OR NEW.submitter_email IS DISTINCT FROM OLD.submitter_email)
     AND NEW.requester_verification IS NOT DISTINCT FROM OLD.requester_verification
     AND NEW.requester_verification IN ('matched_contact', 'portal_user', 'created_contact') THEN
    NEW.requester_verification := 'none';
  END IF;
  RETURN NEW;
END
$$;
