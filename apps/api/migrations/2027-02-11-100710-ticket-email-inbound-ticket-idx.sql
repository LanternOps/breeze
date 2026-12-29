-- @no-transaction
-- ticket_email_inbound: newest inbound mail per ticket (#4176 W07, sub-issue
-- #12390).
--
-- The AI reply release gate reads the newest created/matched inbound row of
-- one ticket (services/inboundEmail/loopFacts.ts loadLatestCustomerInbound)
-- for its sender and loop signals. The table has no ticket_id index (only
-- (partner_id, provider_message_id) and (partner_id, parse_status,
-- created_at)), and it grows with every message a partner receives.
--
-- CONCURRENTLY: inbound intake writes this table continuously, and a plain
-- CREATE INDEX would block those writes. IF NOT EXISTS keeps re-application a
-- no-op. No lock_timeout: a concurrent build waits for older transactions
-- without blocking writers, and cutting that wait short would leave an INVALID
-- index. Each statement is sent on its own (no-transaction file).
--
-- Recovery from an INVALID index: DROP INDEX CONCURRENTLY
-- ticket_email_inbound_ticket_created_idx, then let autoMigrate re-run this
-- file.
--
-- Tenancy: index only. No row is written, so no system-scope election
-- (precedent 2027-02-10-100410-ticket-comments-ai-note-purpose-uq.sql).

CREATE INDEX CONCURRENTLY IF NOT EXISTS ticket_email_inbound_ticket_created_idx
  ON public.ticket_email_inbound (ticket_id, created_at)
  WHERE ticket_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.ticket_email_inbound'::regclass
       AND c.relname = 'ticket_email_inbound_ticket_created_idx'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'ticket_email_inbound_ticket_created_idx build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;
