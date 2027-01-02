-- Remove rows about single remote hosts from stored network context reports.
--
-- macOS makes a route of its own for every remote host that a computer talks to, and
-- on a link that resolves no addresses (a tunnel) Linux keeps a neighbor entry for each
-- host. Agents reported those rows together with the configured routes and the real neighbors; nothing uses them.
-- From this release the API does not store them (services/topology/perHostRows.ts, same
-- rule as below); this removes the stored ones.
--
-- Section digests stay as they are: they name what the agent sent, and the next report
-- is compared with them. A second run finds nothing to change.

SELECT set_config('breeze.scope', 'system', true);

-- An API that still runs takes locks on these two tables in both orders. Waiting for
-- one of them while holding the other could end in a deadlock, so each try that does
-- not get both gives back what it has. A try waits up to 3 s: an automatic vacuum
-- makes room only for a lock request that has waited for deadlock_timeout (1 s).
DO $$
DECLARE
  v_timeout text := current_setting('lock_timeout');
BEGIN
  FOR v_attempt IN 1..40 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '3s', true);
      LOCK TABLE topology_collection_sources, topology_collection_runs IN EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', v_timeout, true);
      EXIT;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      IF v_attempt = 40 THEN
        RAISE EXCEPTION 'topology per-host rows: the topology tables stayed busy for two minutes; start the API again'
          USING ERRCODE = '55P03';
      END IF;
      PERFORM pg_sleep(0.1);
    END;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.breeze_topology_without_per_host_rows(section jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN section->>'kind' IN ('routes', 'neighbors') AND jsonb_typeof(section->'rows') = 'array' THEN (
      SELECT CASE WHEN bool_or(r.per_host) THEN section || jsonb_build_object(
        'rows', COALESCE(jsonb_agg(r.value ORDER BY r.ordinality) FILTER (WHERE NOT r.per_host), '[]'::jsonb),
        'rowCount', count(*) FILTER (WHERE NOT r.per_host))
        ELSE section END
      FROM (
        SELECT e.value, e.ordinality,
          CASE
            WHEN section->>'kind' = 'neighbors'
              THEN COALESCE(section->>'contextKey' LIKE 'linux:%' AND e.value->>'state' = 'unknown', false)
            WHEN jsonb_typeof(e.value->'osFlags') IS DISTINCT FROM 'number' THEN false
            -- RTF_HOST with RTF_WASCLONED or RTF_DYNAMIC
            WHEN section->>'contextKey' LIKE 'darwin:%'
              THEN ((e.value->>'osFlags')::numeric::bigint & 4) <> 0
               AND ((e.value->>'osFlags')::numeric::bigint & (131072 | 16)) <> 0
            -- RTM_F_CLONED
            WHEN section->>'contextKey' LIKE 'linux:%'
              THEN ((e.value->>'osFlags')::numeric::bigint & 512) <> 0
            ELSE false
          END AS per_host
        FROM jsonb_array_elements(section->'rows') WITH ORDINALITY AS e(value, ordinality)
      ) r
    )
    ELSE section
  END
$$;

-- A report with several sections, as the root source keeps it.
CREATE OR REPLACE FUNCTION public.breeze_topology_report_without_per_host_rows(report jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN jsonb_typeof(report->'sections') = 'array' THEN jsonb_set(report, '{sections}', (
      SELECT COALESCE(jsonb_agg(public.breeze_topology_without_per_host_rows(e.value) ORDER BY e.ordinality), '[]'::jsonb)
      FROM jsonb_array_elements(report->'sections') WITH ORDINALITY AS e(value, ordinality)))
    ELSE report END
$$;

-- A row key names its host too: it is a hash of the whole row, and for a neighbor it
-- holds the address. A source keeps the keys that it has seen, to notice when one is
-- gone. Only a key with a published relationship has something to withdraw; the API
-- adds the keys of the current rows again with the next report.
CREATE OR REPLACE FUNCTION public.breeze_topology_keys_with_relationships(row_keys jsonb, relationships jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN jsonb_typeof(row_keys) = 'array' THEN (
      SELECT COALESCE(jsonb_agg(k.value ORDER BY k.ordinality) FILTER (WHERE COALESCE(relationships, '{}'::jsonb) ? (k.value #>> '{}')), '[]'::jsonb)
      FROM jsonb_array_elements(row_keys) WITH ORDINALITY AS k(value, ordinality))
    ELSE row_keys END
$$;

CREATE OR REPLACE FUNCTION public.breeze_topology_misses_with_relationships(misses jsonb, relationships jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN jsonb_typeof(misses) = 'array' THEN (
      SELECT COALESCE(jsonb_agg(jsonb_set(m.value, '{rowKeys}', m.kept) ORDER BY m.ordinality) FILTER (WHERE m.kept <> '[]'::jsonb), '[]'::jsonb)
      FROM (
        SELECT e.value, e.ordinality, COALESCE(public.breeze_topology_keys_with_relationships(e.value->'rowKeys', relationships), '[]'::jsonb) AS kept
        FROM jsonb_array_elements(misses) WITH ORDINALITY AS e(value, ordinality)
      ) m)
    ELSE misses END
$$;

DO $$
DECLARE
  n bigint;
BEGIN
  -- One source per scope: the accepted and the published report, and the seen keys.
  -- The empty report for a context that is gone was stored together with the seen
  -- keys, and published with them. Only those of the accepted report are ever read.
  WITH cleaned AS (
    SELECT s.id,
      CASE WHEN s.current_baseline ? 'section'
        THEN jsonb_set(s.current_baseline, '{section}', public.breeze_topology_without_per_host_rows(s.current_baseline->'section'))
        ELSE s.current_baseline END
      || CASE WHEN s.current_baseline ? '_knownKeys'
        THEN jsonb_build_object('_knownKeys', public.breeze_topology_keys_with_relationships(s.current_baseline->'_knownKeys', s.published_baseline->'_rowRelationships'))
        ELSE '{}'::jsonb END AS current_baseline,
      CASE WHEN s.published_baseline ? 'section'
        THEN jsonb_set(s.published_baseline, '{section}', public.breeze_topology_without_per_host_rows(s.published_baseline->'section'))
        ELSE s.published_baseline END - '_knownKeys' AS published_baseline,
      s.pending_misses
      || CASE WHEN s.pending_misses ? 'active'
        THEN jsonb_build_object('active', public.breeze_topology_misses_with_relationships(s.pending_misses->'active', s.published_baseline->'_rowRelationships'))
        ELSE '{}'::jsonb END
      || CASE WHEN s.pending_misses ? 'transitions'
        THEN jsonb_build_object('transitions', public.breeze_topology_misses_with_relationships(s.pending_misses->'transitions', s.published_baseline->'_rowRelationships'))
        ELSE '{}'::jsonb END AS pending_misses
    FROM topology_collection_sources s
    WHERE s.producer_kind = 'agent'
      AND ((s.protocol = 'routes' AND (s.context_key LIKE 'darwin:%' OR s.context_key LIKE 'linux:%'))
        OR (s.protocol = 'neighbors' AND s.context_key LIKE 'linux:%'))
  )
  UPDATE topology_collection_sources s
  SET current_baseline = c.current_baseline, published_baseline = c.published_baseline, pending_misses = c.pending_misses
  FROM cleaned c
  WHERE c.id = s.id AND (s.current_baseline IS DISTINCT FROM c.current_baseline
    OR s.published_baseline IS DISTINCT FROM c.published_baseline OR s.pending_misses IS DISTINCT FROM c.pending_misses);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN RAISE WARNING 'topology per-host rows: cleaned % route and neighbor sources', n; END IF;

  -- The root source keeps the whole report, and one that waits for its quota.
  UPDATE topology_collection_sources s
  SET current_baseline = public.breeze_topology_report_without_per_host_rows(s.current_baseline),
      retry_candidate = public.breeze_topology_report_without_per_host_rows(s.retry_candidate)
  WHERE s.producer_kind = 'agent' AND s.protocol = 'envelope'
    AND (s.current_baseline IS DISTINCT FROM public.breeze_topology_report_without_per_host_rows(s.current_baseline)
      OR s.retry_candidate IS DISTINCT FROM public.breeze_topology_report_without_per_host_rows(s.retry_candidate));
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN RAISE WARNING 'topology per-host rows: cleaned % whole reports', n; END IF;

  -- The history of accepted reports (kept for 30 days). A trigger keeps this table
  -- immutable; it is off for this one statement, and only when a row needs it.
  IF EXISTS (
    SELECT 1 FROM topology_collection_runs r JOIN topology_collection_sources s ON s.id = r.source_id
    WHERE s.producer_kind = 'agent'
      AND ((s.protocol = 'routes' AND (s.context_key LIKE 'darwin:%' OR s.context_key LIKE 'linux:%'))
        OR (s.protocol = 'neighbors' AND s.context_key LIKE 'linux:%'))
      AND (r.snapshot ? '_knownKeys'
        OR r.snapshot->'section' IS DISTINCT FROM public.breeze_topology_without_per_host_rows(r.snapshot->'section'))
  ) THEN
    ALTER TABLE topology_collection_runs DISABLE TRIGGER topology_evidence_immutable;
    UPDATE topology_collection_runs r
    SET snapshot = jsonb_set(r.snapshot - '_knownKeys', '{section}', public.breeze_topology_without_per_host_rows(r.snapshot->'section')),
        row_count = (public.breeze_topology_without_per_host_rows(r.snapshot->'section')->>'rowCount')::integer
    FROM topology_collection_sources s
    WHERE s.id = r.source_id AND s.producer_kind = 'agent'
      AND ((s.protocol = 'routes' AND (s.context_key LIKE 'darwin:%' OR s.context_key LIKE 'linux:%'))
        OR (s.protocol = 'neighbors' AND s.context_key LIKE 'linux:%'))
      AND (r.snapshot ? '_knownKeys'
        OR r.snapshot->'section' IS DISTINCT FROM public.breeze_topology_without_per_host_rows(r.snapshot->'section'));
    GET DIAGNOSTICS n = ROW_COUNT;
    ALTER TABLE topology_collection_runs ENABLE TRIGGER topology_evidence_immutable;
    RAISE WARNING 'topology per-host rows: cleaned % reports in the history', n;
  END IF;
END $$;

DROP FUNCTION IF EXISTS public.breeze_topology_misses_with_relationships(jsonb, jsonb);
DROP FUNCTION IF EXISTS public.breeze_topology_keys_with_relationships(jsonb, jsonb);
DROP FUNCTION IF EXISTS public.breeze_topology_report_without_per_host_rows(jsonb);
DROP FUNCTION IF EXISTS public.breeze_topology_without_per_host_rows(jsonb);
