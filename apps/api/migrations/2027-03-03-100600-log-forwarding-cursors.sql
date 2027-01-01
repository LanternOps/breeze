-- How far the event logs of an organization have been forwarded.
--
-- device_event_logs keeps the events, so forwarding needs only a position in it.
-- One row for each organization that forwards its logs, however long the
-- destination is away: nothing is stored a second time, here or in Redis.
--
--   position_at / position_id  created_at and id of the last event that is done.
--                              Events are read in this order.
--   claim_token / claimed_until  the worker that forwards for this organization,
--                              and when another one may take over
--   failures / next_attempt_at / last_error  the destination could not be reached
--                              or refused: tried again after a growing wait
--   last_success_at            the last batch the destination took
--   behind_reported_at         when it was reported that events have waited for more
--                              than two days; cleared by the next success
--
-- The row is created with the first events that are stored while forwarding is
-- switched on, and removed when forwarding is found switched off. Which events are
-- sent is marked on the events (2027-03-03-101700). Every transaction that stores
-- such events locks the row as its last step, and moves the position back when it
-- is past them, so the position never passes an event that commits late.
--
-- Tenancy: shape 1 (org_id). Written by the agent's log route in its
-- organization's context and by the worker in system context.
--
-- Idempotent; no inner BEGIN/COMMIT; writes no rows. The previous version does not
-- know the table and forwards on its own until it is stopped.

CREATE TABLE IF NOT EXISTS log_forwarding_cursors (
  org_id          uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  position_at     timestamp NOT NULL,
  position_id     uuid NOT NULL,
  claim_token     uuid,
  claimed_until   timestamptz,
  failures        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  last_success_at timestamptz,
  behind_reported_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT log_forwarding_cursors_claim_chk
    CHECK ((claim_token IS NULL) = (claimed_until IS NULL))
);

ALTER TABLE log_forwarding_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE log_forwarding_cursors FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_org_isolation_select ON log_forwarding_cursors;
CREATE POLICY breeze_org_isolation_select ON log_forwarding_cursors
  FOR SELECT USING (public.breeze_has_org_access(org_id));
DROP POLICY IF EXISTS breeze_org_isolation_insert ON log_forwarding_cursors;
CREATE POLICY breeze_org_isolation_insert ON log_forwarding_cursors
  FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id));
DROP POLICY IF EXISTS breeze_org_isolation_update ON log_forwarding_cursors;
CREATE POLICY breeze_org_isolation_update ON log_forwarding_cursors
  FOR UPDATE USING (public.breeze_has_org_access(org_id)) WITH CHECK (public.breeze_has_org_access(org_id));
DROP POLICY IF EXISTS breeze_org_isolation_delete ON log_forwarding_cursors;
CREATE POLICY breeze_org_isolation_delete ON log_forwarding_cursors
  FOR DELETE USING (public.breeze_has_org_access(org_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON log_forwarding_cursors TO breeze_app;
