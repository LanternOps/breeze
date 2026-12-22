-- AI-run helpdesk loop W03 (#4176, sub-issue #12386): backfill the provenance
-- columns added by 2027-02-08-100300-ticket-link-provenance.sql.
--
-- A separate file so the backfill holds row locks only, not the ACCESS
-- EXCLUSIVE locks the ALTERs in the 100300 file take on tickets and contacts.
--
-- tickets.device_link_source, existing rows with a device only (W00 C5):
--   * 'alert' where the ticket came from an alert, its field_provenance has no
--     deviceId key (no person or AI changed the device since; both
--     updateTicketFields and link_device stamp that key), and no ticket was
--     merged into it (a merge survivor may have taken the merged ticket's
--     device, and the merge stamps no field_provenance);
--   * 'unknown' for every other row with a device.
--   Rows without a device stay NULL. requester_verification is not backfilled:
--   NULL reads as unverified. device_link_confirmed_by/at stay NULL.
--
--   The breeze_tickets_link_provenance trigger allows this write: the device
--   is unchanged and the source moves from NULL. Every UPDATE also restamps
--   partner_feed_xid through breeze_tickets_partner_feed_xid, so Partner API
--   feed consumers receive each backfilled ticket once more. The feed does not
--   carry the new column, so the content they receive is unchanged. This
--   one-time re-delivery is accepted, as
--   2027-01-02-190200-ticket-sla-deadlines-backfill.sql accepted it.
--
-- contacts.created_via, rows still 'unknown', first match wins:
--   * a contact_external_links row                          -> 'import'
--   * else the oldest caller_verification_destinations row set within one
--     minute of the contact's creation (the row the creating call wrote):
--     technician -> 'staff', import -> 'import', inbound_email -> 'email',
--     ai_tool -> 'ai', portal_self_service -> 'portal'
--   * else roles holds 'site' or 'billing', which only the compat projection
--     of the legacy site/billing contact creates               -> 'staff'
--   * else created_by is set                                  -> 'staff'
--   * else it stays 'unknown' (unverified until staff confirm it).
--   contacts has no trigger, so this write re-delivers nothing.
--
-- Neither table carries a breeze_partner_export_* trigger, so no partner-export
-- pre-locks are needed. Idempotent: each UPDATE touches only rows still
-- unstamped.

SELECT set_config('breeze.scope', 'system', true);

DO $$
DECLARE
  n integer;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);

  UPDATE public.tickets t
     SET device_link_source = CASE
           WHEN t.source = 'alert'
            AND NOT (COALESCE(t.field_provenance, '{}'::jsonb) ? 'deviceId')
            AND NOT EXISTS (SELECT 1 FROM public.tickets m WHERE m.merged_into_ticket_id = t.id)
           THEN 'alert'
           ELSE 'unknown'
         END
   WHERE t.device_id IS NOT NULL
     AND t.device_link_source IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RAISE NOTICE 'ticket link provenance backfill: % ticket row(s)', n;

  UPDATE public.contacts c
     SET created_via = derived.created_via
    FROM (
      SELECT c2.id,
             COALESCE(
               CASE WHEN EXISTS (SELECT 1 FROM public.contact_external_links l
                                  WHERE l.contact_id = c2.id AND l.org_id = c2.org_id)
                    THEN 'import' END,
               (SELECT CASE d.source::text
                         WHEN 'technician' THEN 'staff'
                         WHEN 'import' THEN 'import'
                         WHEN 'inbound_email' THEN 'email'
                         WHEN 'ai_tool' THEN 'ai'
                         WHEN 'portal_self_service' THEN 'portal'
                       END
                  FROM public.caller_verification_destinations d
                 WHERE d.contact_id = c2.id
                   AND d.org_id = c2.org_id
                   AND d.set_at BETWEEN c2.created_at - interval '1 minute' AND c2.created_at + interval '1 minute'
                 ORDER BY d.set_at, d.id
                 LIMIT 1),
               CASE WHEN c2.roles && ARRAY['site', 'billing']::text[] THEN 'staff' END,
               CASE WHEN c2.created_by IS NOT NULL THEN 'staff' END,
               'unknown') AS created_via
        FROM public.contacts c2
       WHERE c2.created_via = 'unknown'
    ) derived
   WHERE c.id = derived.id
     AND derived.created_via <> 'unknown';
  GET DIAGNOSTICS n = ROW_COUNT;
  RAISE NOTICE 'contact origin backfill: % contact row(s)', n;
END $$;
