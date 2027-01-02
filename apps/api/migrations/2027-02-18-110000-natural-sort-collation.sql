-- Natural text order for list sorts (feature #13852 W1c, #13890).
--
-- `POST /devices/query` orders its text sort keys (device name, organization,
-- site, IP, serial, ...) under this collation, so `host-2` sorts before
-- `host-10` and case and accents are folded, matching the browser list it
-- replaces (`Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })`)
-- in locales without their own collation rules: the server has one order for
-- everyone.
--
-- ICU root locale, numeric digit runs (`kn`), primary strength (`ks-level1`).
-- Nondeterministic: strings equal at primary strength (`host-2`, `HOST-02`,
-- `hóst-2`) compare equal, so the query's own tie-breakers (class, id) order
-- them; a deterministic collation would break those ties bytewise instead.
--
-- The collation is applied only to sort values in ORDER BY, never to a column
-- or an index: Postgres refuses ILIKE (and LIKE before 18) under a
-- nondeterministic collation, and no index means an ICU upgrade (a
-- `collversion` change) has nothing to rebuild;
-- `ALTER COLLATION public.natural_sort REFRESH VERSION` clears the warning.
--
-- Needs a server built with ICU (the official postgres and pgvector images,
-- Debian and Alpine, and the major managed services are). No row writes, no
-- tenant data. Idempotent.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_collation WHERE collprovider = 'i') THEN
    RAISE EXCEPTION 'Breeze needs PostgreSQL built with ICU support (the official postgres and pgvector images are): this server has no ICU collations';
  END IF;
END $$;

CREATE COLLATION IF NOT EXISTS public.natural_sort (
  provider = icu,
  locale = 'und-u-kn-ks-level1',
  deterministic = false
);

-- IF NOT EXISTS keeps a collation of this name that was created differently:
-- refuse one that does not order naturally or is not nondeterministic.
DO $$
BEGIN
  IF NOT ('host-2' < 'host-10' COLLATE public.natural_sort
      AND 'HOST-02' = 'host-2' COLLATE public.natural_sort
      AND 'Café' = 'cafe' COLLATE public.natural_sort) THEN
    RAISE EXCEPTION 'collation public.natural_sort exists but does not order text naturally (expected ICU und-u-kn-ks-level1, deterministic = false)';
  END IF;
END $$;
