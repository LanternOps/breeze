-- Fleet-scope software deployments (#13183, wave W1 #14686).
--
--   software_deployments.request_id   the id that joins the deployments one fleet request
--                                     created, one or more per organization. Client-made
--                                     (UUID), NULL for every deployment made any other way.
--
-- Not unique: one organization can hold two rows of one request (a package-manager item on
-- Windows and macOS devices makes one deployment per platform), and org merge repoints
-- org_id, so two organizations' rows can end up in one organization.
--
-- org_id stays NOT NULL: one row per organization is the fan-out. The table is already
-- registered for org cascade and merge; the new column is classified `included` in
-- CORE_TENANT_EXPORT_POLICY (a plain identifier).
--
-- No RLS change. This file writes no rows; the scope election keeps it safe to replay raw.

SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE software_deployments ADD COLUMN IF NOT EXISTS request_id uuid;

CREATE INDEX IF NOT EXISTS software_deployments_request_id_idx
  ON software_deployments (request_id) WHERE request_id IS NOT NULL;
