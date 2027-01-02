-- #16022: the order in which the commands of a device were queued, kept by the
-- database. Commands of one transaction have the same created_at (the start of
-- the transaction), and ctid, which decided between them, is the place of a row:
-- a place that was freed is used again, so a start could go out before the stop
-- that was queued ahead of it. queue_seq decides between equal created_at only;
-- services/commandOlderInFlight.ts reads it.
--
-- Not created_at from clock_timestamp(): age limits, lists and comparisons with
-- the transaction's own now() read created_at, two rows can still have the same
-- microsecond, and a clock can be set back.
--
-- Steps that change the catalog only, so no row is read or written. ADD
-- COLUMN with the nextval() default in it would rewrite the table. Rows from
-- before stay NULL and sort first. No index: a claim already sorts what it reads
-- and keeps its plan. The table is locked until this file commits; lock_timeout
-- as in 2027-01-02-120100.
--
-- No row is written, so no system-scope election is needed. device_commands is
-- system-scoped (no org_id, no RLS): no policy, cascade or export change. The
-- sequence is not OWNED BY the column: for that both must have the same owner,
-- and a sequence made here belongs to the role that migrates.
-- Idempotent.

SET LOCAL lock_timeout = '5s';

CREATE SEQUENCE IF NOT EXISTS public.device_commands_queue_seq_seq AS bigint;

ALTER TABLE public.device_commands ADD COLUMN IF NOT EXISTS queue_seq bigint;
ALTER TABLE public.device_commands
  ALTER COLUMN queue_seq SET DEFAULT nextval('public.device_commands_queue_seq_seq'::regclass);

COMMENT ON COLUMN public.device_commands.queue_seq IS
  '#16022: order of writing, for commands with the same created_at. NULL on rows written before the column. Not an age, and not for a client: it counts the commands of every tenant.';

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT USAGE ON SEQUENCE public.device_commands_queue_seq_seq TO breeze_app;
  END IF;
END $$;
