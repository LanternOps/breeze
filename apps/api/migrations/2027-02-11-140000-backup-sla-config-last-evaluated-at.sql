-- A scoped SLA config has no breach events until the worker has looked at it,
-- so "no events" cannot tell "compliant" from "never evaluated". The worker
-- stamps this column after checking a config's targets; NULL = never evaluated.
ALTER TABLE backup_sla_configs
  ADD COLUMN IF NOT EXISTS last_evaluated_at timestamp;
