-- UniFi Site Manager multi-key W4 step 1 (#12279): copy any key that exists ONLY
-- in the legacy column unifi_integrations.api_key_encrypted into
-- unifi_integration_keys, then clear every legacy value that a key row of the same
-- connection also holds. Data only, no DDL.
--
-- From this release on no code reads or writes the legacy column. It is NOT
-- dropped here: v0.133.0 names it in its queries, so it stays for one release and
-- a rollback by one version, or a v0.133.0 instance still running during a
-- rolling deploy, keeps working. It is already nullable and
-- unifi_integrations_cloud_key_chk is gone (2027-01-29-140000), so an insert that
-- omits it is accepted.
--
-- A key only in the legacy column happens when a pre-v0.131.0 API instance made
-- the connection after the W1 backfill had run (a rolling upgrade, or a
-- rollback): it wrote this column and no key row, and nothing later adds one. The
-- ciphertext is copied verbatim; its AAD tag stays
-- 'unifi_integrations.api_key_encrypted' (UNIFI_KEY_COLUMN_SPEC), so it opens
-- unchanged. The copied key starts as 'pending': it has not been synced as a key
-- row, and the parent's last error ("no enabled API key") is not about it.
--
-- A pre-v0.131.0 instance can still do this until the column is gone, so the drop
-- migration, one release later, repeats this copy right before the drop.
--
-- WHY CLEAR. Nothing updates the legacy value any more, so a key replaced from now
-- on would leave its old value there, and v0.131.x and v0.132.x, after a rollback,
-- copy a differing legacy value over the connection's only key: the customer's
-- current key would be lost. Only a value that a key row of the same connection
-- holds byte for byte is cleared, so nothing is lost. A differing value stays: it
-- may be a newer reconnect by a pre-v0.131.0 instance. v0.133.0 never reads the
-- value. v0.130.x and older read only the legacy column, so going back to them
-- always needs the SQL in the release notes.
--
-- LOCK ORDER: both statements lock the unifi_integrations row before anything in
-- unifi_integration_keys, as every reconnect, key change and disconnect does. The
-- clear reads the key rows without locking them.
--
-- NOT copied: a connection that already has a key row (the key row is the one in
-- use), and a self-hosted connection (it uses no Site Manager key).
--
-- Never prints a key: only a count. autoMigrate wraps this file in a transaction.
-- Idempotent: a second run finds a key row for every connection it copied and no
-- legacy value left to clear, and without the column there is nothing to do.

SELECT set_config('breeze.scope', 'system', true);

DO $$
DECLARE
  copied integer;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'unifi_integrations' AND column_name = 'api_key_encrypted'
  ) THEN
    RETURN;
  END IF;

  -- FOR UPDATE: a reconnect locks the same row first, so it either waits and then
  -- updates the copied key row, or finishes first and its own key row (same label)
  -- makes the copy a no-op through ON CONFLICT.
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
    AND NOT EXISTS (SELECT 1 FROM public.unifi_integration_keys k WHERE k.integration_id = i.id)
  FOR UPDATE OF i
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS copied = ROW_COUNT;
  IF copied > 0 THEN
    RAISE WARNING 'unifi_integrations: copied % key(s) that existed only in the legacy column into unifi_integration_keys', copied;
  END IF;

  UPDATE public.unifi_integrations i SET api_key_encrypted = NULL
   WHERE EXISTS (SELECT 1 FROM public.unifi_integration_keys k
    WHERE k.integration_id = i.id AND k.api_key_encrypted = i.api_key_encrypted);
END $$;
