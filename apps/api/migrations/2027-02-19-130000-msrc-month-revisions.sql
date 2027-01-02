-- #14110: the MSRC sync re-reads the current and previous month so revised
-- documents are ingested. This remembers which revision of each month was last
-- ingested (update id -> revision) so an unchanged document writes nothing.
-- NULL = never recorded; the next run ingests and records it.
ALTER TABLE vulnerability_sources
  ADD COLUMN IF NOT EXISTS month_revisions jsonb;
