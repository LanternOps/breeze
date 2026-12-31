-- The agent reports ping times in fractions of a millisecond (for example 1.952),
-- and last_probe_response_ms was an INTEGER, so writing the result of a
-- successful "Check now" failed with 22P02 and the answer was lost. REAL matches
-- discovered_assets.response_time_ms and the network monitor columns.
--
-- The type change rewrites the table under an ACCESS EXCLUSIVE lock. The table
-- holds one row per discovered asset, so the rewrite is short.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'discovered_assets'
       AND column_name = 'last_probe_response_ms'
       AND data_type <> 'real'
  ) THEN
    ALTER TABLE public.discovered_assets
      ALTER COLUMN last_probe_response_ms TYPE real;
  END IF;
END $$;
