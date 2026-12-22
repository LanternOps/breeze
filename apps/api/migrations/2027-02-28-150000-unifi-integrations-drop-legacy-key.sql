-- Ships in the release after the one that carries #14871.
-- PLACEHOLDER SLOT: the date prefix of this file is chosen when the PR is opened.
-- Rename it then to sort after the newest migration on main, with every reference.
--
-- UniFi Site Manager multi-key W4 step 2 (#12279): drop the legacy single-key column
-- unifi_integrations.api_key_encrypted. unifi_integration_keys holds every key
-- since 2027-01-29-140000; its own api_key_encrypted column stays.
--
-- Step 1 (2027-02-28-140000) stopped every read and write of the column, copied
-- the keys that existed only there, and cleared every value a key row also held.
-- This file repeats the copy, for a connection that a pre-v0.131.0 instance made
-- after step 1 ran.
--
-- The column holds a customer credential and the drop cannot be undone, so a key
-- that exists ONLY here is copied first. That happens when a pre-v0.131.0 API
-- instance made the connection after the W1 backfill had run (a rolling upgrade,
-- or a rollback): it wrote this column and no key row, and nothing later adds
-- one. The ciphertext is copied verbatim; its AAD tag stays
-- 'unifi_integrations.api_key_encrypted' (UNIFI_KEY_COLUMN_SPEC), so it opens
-- unchanged. The copied key starts as 'pending': it has not been synced as a key
-- row, and the parent's last error ("no enabled API key") is not about it.
--
-- NOT copied:
--  * a connection that already has a key row. The key row has been the only key
--    in use since v0.133.0. A legacy value that differs from it, and so was
--    not cleared by step 1, is either the same key re-sealed by a secret rotation,
--    an earlier key that a v0.133.0 instance wrote after step 1 ran, or a
--    reconnect made on a pre-v0.131.0 instance. SQL cannot decrypt, so it cannot tell which, and overwriting a
--    working key would be worse. Those connections are named in a WARNING, so
--    nothing goes silently.
--  * a self-hosted connection: it uses no Site Manager key, and its key rows were
--    deleted on purpose when it left cloud.
--
-- Rollback: one release back (step 1) needs nothing. v0.133.0 and older name this
-- column in their queries; see the release notes for the ADD COLUMN to run first.
--
-- No row, key or ciphertext is ever printed: counts and connection ids only.
-- autoMigrate wraps this file in a transaction, so the copy and the drop commit
-- together. Idempotent: without the column there is nothing to copy or drop.

SELECT set_config('breeze.scope', 'system', true);

DO $$
DECLARE
  copied integer;
  differing integer;
  differing_ids text;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'unifi_integrations' AND column_name = 'api_key_encrypted'
  ) THEN
    RETURN;
  END IF;

  -- The lock the DROP needs anyway, taken before the copy: an older instance
  -- still running must not write a key between the copy and the drop.
  LOCK TABLE public.unifi_integrations IN ACCESS EXCLUSIVE MODE;

  INSERT INTO public.unifi_integration_keys (integration_id, partner_id, label, api_key_encrypted, status)
  SELECT
    i.id,
    i.partner_id,
    COALESCE(NULLIF(btrim(left(btrim(i.account_label), 100)), ''), 'Global'),
    i.api_key_encrypted,
    'pending'
  FROM public.unifi_integrations i
  WHERE i.connection_type = 'cloud'
    AND i.api_key_encrypted <> ''
    AND NOT EXISTS (SELECT 1 FROM public.unifi_integration_keys k WHERE k.integration_id = i.id);
  GET DIAGNOSTICS copied = ROW_COUNT;
  IF copied > 0 THEN
    RAISE WARNING 'unifi_integrations: copied % key(s) that existed only in the legacy column into unifi_integration_keys', copied;
  END IF;

  SELECT count(*), string_agg(i.id::text, ', ' ORDER BY i.id)
    INTO differing, differing_ids
  FROM public.unifi_integrations i
  WHERE i.connection_type = 'cloud'
    AND i.api_key_encrypted <> ''
    AND NOT EXISTS (
      SELECT 1 FROM public.unifi_integration_keys k
       WHERE k.integration_id = i.id AND k.api_key_encrypted = i.api_key_encrypted
    );
  IF differing > 0 THEN
    RAISE WARNING 'unifi_integrations: the dropped legacy value of % connection(s) differs from the stored key row(s), which stay in use (normal after a key change or a secret rotation). If one of these reports a rejected key, enter its key again: %', differing, differing_ids;
  END IF;
END $$;

ALTER TABLE public.unifi_integrations DROP COLUMN IF EXISTS api_key_encrypted;
