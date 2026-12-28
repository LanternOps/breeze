-- Start the clock of the updates that are pending now at the row's creation: the
-- oldest date that Breeze has for them (#15191). For a row that was installed in
-- between this is too early. Nothing stored says when it came back.
--
-- Other rows stay NULL: they are not pending, and the scan that reports them again
-- sets the column. Only NULL rows are written, so a re-run changes nothing.
SELECT set_config('breeze.scope', 'system', true);

DO $$
DECLARE
  n bigint;
BEGIN
  UPDATE public.device_patches
     SET pending_since = created_at
   WHERE status = 'pending'
     AND pending_since IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE WARNING 'set pending_since on % pending device_patches rows', n;
  END IF;
END $$;
