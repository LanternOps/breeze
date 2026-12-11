-- @no-transaction
-- Device lookups by a presented bearer token's hash
-- (apps/api/src/services/deviceCredentialLookup.ts). The agent certificate
-- renewal routes match agent_token_hash OR previous_token_hash, and every
-- Breeze Helper route matches helper_token_hash OR previous_helper_token_hash
-- OR pending_helper_token_hash, in system context, before any device is known.
-- None of the five columns had an index, so each lookup walked the whole
-- devices table, including for a token that matches nothing.
--
-- One partial btree per column: each arm of the OR gets its own index and the
-- planner combines them with a BitmapOr. Partial (IS NOT NULL) because the
-- previous and pending columns are NULL outside a rotation window; a strict
-- equality on the column implies the predicate, so bound parameters still
-- match. Not UNIQUE: uniqueness on existing data is a separate decision.
--
-- CREATE INDEX CONCURRENTLY: devices takes a write on every heartbeat. IF NOT
-- EXISTS keeps re-application a no-op. No lock_timeout on the builds: a
-- concurrent build waits for older transactions without blocking writers, and
-- cutting that wait short would leave an INVALID index. Each statement is sent
-- on its own (no-transaction file).
--
-- An earlier interrupted build leaves an INVALID index that IF NOT EXISTS would
-- accept, so the statement before each build drops that index. DROP INDEX
-- CONCURRENTLY cannot run inside the DO block that decides whether the index is
-- invalid, so the drop is a plain DROP INDEX: it holds ACCESS EXCLUSIVE on
-- devices only for the catalog change, and a 5 s lock_timeout bounds the wait
-- (on timeout the migration fails and autoMigrate re-runs it). A valid index is
-- never dropped. Same shape as
-- 2027-02-15-100800-discovered-assets-linked-device-idx.sql.
--
-- The last statement fails the migration loudly if any index still ends
-- INVALID; the next run drops and rebuilds it. Only if a drop keeps timing out
-- behind long transactions on devices: DROP INDEX CONCURRENTLY <name> by hand,
-- then let autoMigrate re-run this file.
--
-- No row is written, so no system-scope election is needed. No tenancy change:
-- no new table or column.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.devices'::regclass
       AND c.relname = 'devices_agent_token_hash_idx'
       AND NOT i.indisvalid
  ) THEN
    PERFORM set_config('lock_timeout', '5s', true);
    DROP INDEX public.devices_agent_token_hash_idx;
    RAISE WARNING 'dropped INVALID devices_agent_token_hash_idx left by an interrupted build; rebuilding';
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS devices_agent_token_hash_idx
  ON public.devices (agent_token_hash)
  WHERE agent_token_hash IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.devices'::regclass
       AND c.relname = 'devices_previous_token_hash_idx'
       AND NOT i.indisvalid
  ) THEN
    PERFORM set_config('lock_timeout', '5s', true);
    DROP INDEX public.devices_previous_token_hash_idx;
    RAISE WARNING 'dropped INVALID devices_previous_token_hash_idx left by an interrupted build; rebuilding';
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS devices_previous_token_hash_idx
  ON public.devices (previous_token_hash)
  WHERE previous_token_hash IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.devices'::regclass
       AND c.relname = 'devices_helper_token_hash_idx'
       AND NOT i.indisvalid
  ) THEN
    PERFORM set_config('lock_timeout', '5s', true);
    DROP INDEX public.devices_helper_token_hash_idx;
    RAISE WARNING 'dropped INVALID devices_helper_token_hash_idx left by an interrupted build; rebuilding';
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS devices_helper_token_hash_idx
  ON public.devices (helper_token_hash)
  WHERE helper_token_hash IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.devices'::regclass
       AND c.relname = 'devices_previous_helper_token_hash_idx'
       AND NOT i.indisvalid
  ) THEN
    PERFORM set_config('lock_timeout', '5s', true);
    DROP INDEX public.devices_previous_helper_token_hash_idx;
    RAISE WARNING 'dropped INVALID devices_previous_helper_token_hash_idx left by an interrupted build; rebuilding';
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS devices_previous_helper_token_hash_idx
  ON public.devices (previous_helper_token_hash)
  WHERE previous_helper_token_hash IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.devices'::regclass
       AND c.relname = 'devices_pending_helper_token_hash_idx'
       AND NOT i.indisvalid
  ) THEN
    PERFORM set_config('lock_timeout', '5s', true);
    DROP INDEX public.devices_pending_helper_token_hash_idx;
    RAISE WARNING 'dropped INVALID devices_pending_helper_token_hash_idx left by an interrupted build; rebuilding';
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS devices_pending_helper_token_hash_idx
  ON public.devices (pending_helper_token_hash)
  WHERE pending_helper_token_hash IS NOT NULL;

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(c.relname, ', ')
    INTO bad
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
   WHERE i.indrelid = 'public.devices'::regclass
     AND c.relname IN (
       'devices_agent_token_hash_idx',
       'devices_previous_token_hash_idx',
       'devices_helper_token_hash_idx',
       'devices_previous_helper_token_hash_idx',
       'devices_pending_helper_token_hash_idx'
     )
     AND NOT i.indisvalid;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'device token-hash index build left INVALID index(es): % — DROP INDEX CONCURRENTLY each and re-apply this migration', bad;
  END IF;
END $$;
