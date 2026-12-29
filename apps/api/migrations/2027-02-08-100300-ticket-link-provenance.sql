-- AI-run helpdesk loop W03 (#4176, sub-issue #12386): how a ticket's device
-- was chosen, how its requester was identified, and how a contact was created.
--
-- tickets gains (W00 C5):
--   * device_link_source        technician | alert | requester_assignment | ai
--                               | api | import | merge | unknown
--   * device_link_confirmed_by  the technician who confirmed THIS device
--   * device_link_confirmed_at
--   * requester_verification    matched_contact | portal_user | created_contact
--                               | staff_selected | none
-- contacts gains (W00 C5, decided 2026-11-24 (b)):
--   * created_via               staff | import | portal | email | ai | unknown
--   * requester_confirmed_by    a one-time staff confirmation as a requester
--   * requester_confirmed_at
--
-- The trigger breeze_tickets_link_provenance (below) is the backstop behind the
-- writers, which stamp these columns explicitly:
--   * the device-link source and its confirmation describe the CURRENT
--     device_id only. A write that changes the device without re-attesting
--     drops the confirmation, and a trusted source (technician, alert) on it
--     becomes unknown; a technician's re-attestation (a new confirmed_at in the
--     same statement) is kept. A technician link inserted without its
--     technician's confirmation is unknown too;
--   * the source cannot change while the device stays the same, except from
--     NULL (a legacy row being backfilled);
--   * matched_contact and portal_user are written at INSERT only, and any
--     change of the requester person demotes a verified (or created_contact)
--     value to none unless the same statement restamps it.
--
-- File layout. This file adds the columns, the CHECKs (NOT VALID), the
-- foreign keys (NOT VALID) and the trigger, under one short transaction that
-- reads no existing row of tickets or contacts. The backfill is
-- 2027-02-08-100310-ticket-link-provenance-backfill.sql (row locks only), and
-- every constraint is validated in
-- 2027-02-08-100320-ticket-link-provenance-validate.sql, whose scans take
-- SHARE UPDATE EXCLUSIVE and let ticket writes continue. A NOT VALID CHECK or
-- FK is still enforced for every row inserted or updated after this file.
--
-- Tenancy: no new table and no policy change. The new columns inherit the
-- tickets and contacts policies. Both tables are already in the org cascade
-- and merge registries; the seven columns are classified `included` in
-- CORE_TENANT_EXPORT_POLICY in the same PR (none is json, jsonb or bytea).
-- The two user FKs are single-column references to users(id), like
-- tickets.merged_by_user_id, so the composite org FK rule does not apply.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS, constraints added only when missing
-- (so a re-run never turns a validated constraint back into a NOT VALID one),
-- CREATE OR REPLACE FUNCTION, DROP TRIGGER IF EXISTS then CREATE.
-- Writes no rows; elects system scope first anyway, per the migrations README.

SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS device_link_source text;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS device_link_confirmed_by uuid;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS device_link_confirmed_at timestamptz;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS requester_verification text;

-- The DEFAULT exists only so an older API process still running during a
-- deploy cannot fail a contact insert; every current writer passes the value
-- explicitly, and 'unknown' is unverified.
ALTER TABLE public.contacts ADD COLUMN IF NOT EXISTS created_via text NOT NULL DEFAULT 'unknown';
ALTER TABLE public.contacts ADD COLUMN IF NOT EXISTS requester_confirmed_by uuid;
ALTER TABLE public.contacts ADD COLUMN IF NOT EXISTS requester_confirmed_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'tickets_device_link_confirmed_by_fk'
                    AND conrelid = 'public.tickets'::regclass) THEN
    ALTER TABLE public.tickets
      ADD CONSTRAINT tickets_device_link_confirmed_by_fk
      FOREIGN KEY (device_link_confirmed_by) REFERENCES public.users (id)
      ON DELETE SET NULL NOT VALID;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'tickets_device_link_source_chk'
                    AND conrelid = 'public.tickets'::regclass) THEN
    ALTER TABLE public.tickets
      ADD CONSTRAINT tickets_device_link_source_chk CHECK (
        device_link_source IS NULL
        OR device_link_source IN ('technician', 'alert', 'requester_assignment', 'ai', 'api', 'import', 'merge', 'unknown')
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'tickets_requester_verification_chk'
                    AND conrelid = 'public.tickets'::regclass) THEN
    ALTER TABLE public.tickets
      ADD CONSTRAINT tickets_requester_verification_chk CHECK (
        requester_verification IS NULL
        OR requester_verification IN ('matched_contact', 'portal_user', 'created_contact', 'staff_selected', 'none')
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'tickets_device_link_needs_device_chk'
                    AND conrelid = 'public.tickets'::regclass) THEN
    ALTER TABLE public.tickets
      ADD CONSTRAINT tickets_device_link_needs_device_chk CHECK (
        device_id IS NOT NULL
        OR (device_link_source IS NULL AND device_link_confirmed_by IS NULL AND device_link_confirmed_at IS NULL)
      ) NOT VALID;
  END IF;

  -- One-way on purpose: deleting the confirming user nulls only confirmed_by,
  -- and that confirmation then stops counting.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'tickets_device_link_confirmed_at_chk'
                    AND conrelid = 'public.tickets'::regclass) THEN
    ALTER TABLE public.tickets
      ADD CONSTRAINT tickets_device_link_confirmed_at_chk CHECK (
        device_link_confirmed_by IS NULL OR device_link_confirmed_at IS NOT NULL
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'contacts_requester_confirmed_by_fk'
                    AND conrelid = 'public.contacts'::regclass) THEN
    ALTER TABLE public.contacts
      ADD CONSTRAINT contacts_requester_confirmed_by_fk
      FOREIGN KEY (requester_confirmed_by) REFERENCES public.users (id)
      ON DELETE SET NULL NOT VALID;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'contacts_created_via_chk'
                    AND conrelid = 'public.contacts'::regclass) THEN
    ALTER TABLE public.contacts
      ADD CONSTRAINT contacts_created_via_chk CHECK (
        created_via IN ('staff', 'import', 'portal', 'email', 'ai', 'unknown')
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'contacts_requester_confirmed_at_chk'
                    AND conrelid = 'public.contacts'::regclass) THEN
    ALTER TABLE public.contacts
      ADD CONSTRAINT contacts_requester_confirmed_at_chk CHECK (
        requester_confirmed_by IS NULL OR requester_confirmed_at IS NOT NULL
      ) NOT VALID;
  END IF;
END $$;

-- BEFORE triggers on one table fire in name order, so this one runs before
-- breeze_tickets_partner_feed_xid; neither reads the other's columns.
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
      -- Without a re-attestation a new device is never technician (that stamp
      -- carries its confirmation) nor alert (only an alert's own create sets
      -- it), whether the write forgot to restamp or wrote either value.
      IF NEW.device_link_source IS NULL OR NEW.device_link_source IN ('technician', 'alert') THEN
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

DROP TRIGGER IF EXISTS breeze_tickets_link_provenance ON public.tickets;
CREATE TRIGGER breeze_tickets_link_provenance
  BEFORE INSERT OR UPDATE ON public.tickets
  FOR EACH ROW EXECUTE FUNCTION public.breeze_tickets_link_provenance();
