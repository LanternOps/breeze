-- Make cipp_integrations.partner_id unique so the PUT /cipp/connection
-- upsert's ON CONFLICT (partner_id) has an arbiter index. The original
-- migration created a plain index; ON CONFLICT (partner_id) needs a unique
-- one. Rebuilding the index is idempotent on fresh installs.
DROP INDEX IF EXISTS idx_cipp_integrations_partner_id;
CREATE UNIQUE INDEX idx_cipp_integrations_partner_id ON cipp_integrations (partner_id);
