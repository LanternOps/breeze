SELECT set_config('breeze.scope', 'system', true);

-- Webhook deliveries recorded before deliveries carried the webhook's approval
-- generation have NULL webhook_generation. Decide each such row that is still
-- waiting to be sent (pending, scheduled or retrying), so the delivery worker
-- never sends one to a webhook configuration it was not recorded for:
--
-- * Its webhook was changed after the row was recorded: close it as
--   superseded, in the form the delivery worker writes when it supersedes a
--   delivery (status failed, the same error text, failed_at now as a UTC wall
--   clock, no next retry).
--   Its generation stays NULL: which one it was recorded for is unknown.
--   webhooks.updated_at moves on every edit of the webhook, including one
--   that changes only its name, so such a row is closed too; a manual retry
--   sends it again with the current configuration.
-- * Otherwise: pin it to the webhook's current generation, which is the one
--   it was recorded for, so a later edit or disable supersedes it like any
--   other queued delivery.
--
-- "Changed after the row was recorded" compares two clocks. webhooks.updated_at
-- is the API's UTC wall clock. A fan-out delivery's created_at is the column
-- default now(): the wall clock of the session's time zone, so it is converted
-- to UTC before the comparison (a no-op on a UTC database). A delivery the
-- test-send or retry route recorded carries the API's UTC clock instead, in
-- whole milliseconds; now() almost never lands on one. A row whose created_at
-- is a whole millisecond is therefore also compared as written, and closed if
-- either reading puts the edit after it: in doubt it is closed, never sent.
-- The two clocks differ in precision (milliseconds against microseconds) and
-- can drift apart, so an edit up to one second before the recorded time also
-- counts as after it. A row closed this way is sent again, with the current
-- configuration, only by a manual retry.
--
-- Rows in a final state (delivered, failed) are never sent again by the worker
-- and are left as they are. One statement; idempotent (a second run finds no
-- unsent row without a generation). webhook_deliveries carries no
-- partner-export material triggers, so no partner-export pre-locks are needed.
DO $$
DECLARE
  n_pinned bigint;
  n_closed bigint;
BEGIN
  WITH decided AS (
    UPDATE webhook_deliveries d
       SET (webhook_generation, status, error_message, failed_at, next_retry_at) = (
             SELECT CASE WHEN e.edited THEN NULL ELSE w.approval_generation END,
                    CASE WHEN e.edited THEN 'failed'::webhook_delivery_status ELSE d.status END,
                    CASE WHEN e.edited
                      THEN 'superseded_by_edit: webhook was edited or disabled after this delivery was queued'
                      ELSE d.error_message END,
                    CASE WHEN e.edited THEN (now() AT TIME ZONE 'UTC') ELSE d.failed_at END,
                    CASE WHEN e.edited THEN NULL ELSE d.next_retry_at END
               FROM (SELECT w.updated_at > ((d.created_at AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'UTC') - interval '1 second'
                            OR (extract(microseconds FROM d.created_at)::bigint % 1000 = 0
                                AND w.updated_at > d.created_at - interval '1 second') AS edited) e)
      FROM webhooks w
     WHERE w.id = d.webhook_id
       AND d.webhook_generation IS NULL
       AND d.status IN ('pending', 'scheduled', 'retrying')
    RETURNING d.status = 'failed' AS closed
  )
  SELECT count(*) FILTER (WHERE NOT closed), count(*) FILTER (WHERE closed)
    INTO n_pinned, n_closed
    FROM decided;
  IF n_pinned > 0 OR n_closed > 0 THEN
    RAISE WARNING 'backfilled webhook_deliveries.webhook_generation: % pinned, % closed as superseded', n_pinned, n_closed;
  END IF;
END $$;
