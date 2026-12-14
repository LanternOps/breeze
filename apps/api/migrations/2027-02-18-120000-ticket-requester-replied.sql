-- 2027-02-18-120000: "a person replied" (#13966, W03 of #13963).
--
-- ticket_outbox admits the internal event `ticket.requester_replied`. It reaches
-- the ticket notify worker only; the outbox publisher never puts it on the public
-- event bus (webhooks, automations, Partner API). The CHECK is re-added NOT VALID
-- and then validated so the ACCESS EXCLUSIVE window stays short.
--
-- ticket_push_preferences gains `replies_enabled` ("A person replies", default on).
-- The table is user-scoped (no org_id): no cascade or export registration applies.
--
-- Writes no rows, so no system scope is elected. Idempotent: the constraint is
-- dropped and re-added, the column is added only when missing.

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.ticket_outbox
  DROP CONSTRAINT IF EXISTS ticket_outbox_event_type_check,
  ADD CONSTRAINT ticket_outbox_event_type_check
    CHECK (event_type IN (
      'ticket.created', 'ticket.status_changed', 'ticket.updated',
      'ticket.assigned', 'ticket.commented', 'ticket.restored',
      'ticket.merged', 'ticket.requester_replied'
    )) NOT VALID;
ALTER TABLE public.ticket_outbox VALIDATE CONSTRAINT ticket_outbox_event_type_check;

ALTER TABLE public.ticket_push_preferences
  ADD COLUMN IF NOT EXISTS replies_enabled boolean NOT NULL DEFAULT true;
