-- #4176 W07 (sub-issue #12390): ticket_email_inbound.sender_verified boolean.
--
-- Whether the message's sender authenticated for its From domain, as intake's
-- sender gate decides it (senderVerdictFor in
-- services/inboundEmail/inboundEmailService.ts). Intake writes it on every row,
-- including rows written before that gate runs, so the AI reply release gate
-- can rest on the newest inbound row only when its sender authenticated
-- (services/ticketReply/releaseGate.ts, check 5). NULL on every existing row:
-- the verdict was not kept, and an AI reply reads NULL as unknown and holds
-- (reply_requester_unverified), the same way NULL loop_headers hold.
--
-- No default and no backfill: the verdict cannot be recomputed from `raw`
-- for polled mailboxes, and a guessed value would be evidence nobody checked.
--
-- Tenancy: no new table, no policy change. ticket_email_inbound is
-- partner-axis (PARTNER_TENANT_TABLES) with no org_id: it is in no cascade,
-- merge or export registry.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS. No inner BEGIN/COMMIT. DDL only;
-- system scope is elected anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.ticket_email_inbound ADD COLUMN IF NOT EXISTS sender_verified boolean;
COMMENT ON COLUMN public.ticket_email_inbound.sender_verified IS
  'W07 (#4176): true when the sender authenticated for its From domain at intake; NULL = not recorded (treated as unknown).';
