-- An event handler that fails runs again.
--
-- event_delivery_receipts already holds one row per (event, subscriber) for the
-- queued delivery modes. The same row now also carries a delivery that is still
-- owed in the default mode, where handlers run in the publishing process:
--
--   event            the event as it was published, kept only while the delivery
--                    is still owed and cleared when it is settled. The handler
--                    runs again with exactly this event, under the same id.
--   next_attempt_at  when the regular pass takes the row. While a pass runs the
--                    handler this is the time after which another worker may take
--                    over. NULL: nothing is owed.
--
-- subscriber_id '*' stands for the whole event: a row stored together with the
-- data it announces, and settled once the event has been published.
--
-- ticket_outbox.next_attempt_at does the same for a ticket event: while a worker
-- publishes the row no other worker takes it, and a failed publish waits longer
-- each time. NULL: due now.
--
-- Idempotent; no inner BEGIN/COMMIT; writes no rows. Both columns are nullable
-- without a default, so nothing is rewritten and rows from before stay as they
-- are. The previous version does not know the columns: it neither reads nor
-- writes them, and its own rows have no delivery owed here.

ALTER TABLE event_delivery_receipts
  ADD COLUMN IF NOT EXISTS event jsonb;
ALTER TABLE event_delivery_receipts
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;

ALTER TABLE ticket_outbox
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;
