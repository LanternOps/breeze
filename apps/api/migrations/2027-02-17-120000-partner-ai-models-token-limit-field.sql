-- The token-limit field per model on OpenAI-compatible connections (#13800).
--
--   token_limit_field                 'max_tokens' | 'max_completion_tokens',
--                                     learned from the endpoint's rejection of
--                                     the other one. NULL = nothing learned.
--   token_limit_field_config_version  the connection config_version it was
--                                     learned under; an older value is ignored.
--
-- Both nullable, so existing rows are valid as they stand.
--
-- Tenancy: partner_ai_models is shape 3 (partner axis) with its existing
-- policies (partner_ai_models_partner_access FOR ALL +
-- partner_ai_models_org_read_enabled FOR SELECT). New columns inherit them.
-- The table is not in CORE_ORG_CASCADE_DELETE_ORDER nor
-- CORE_TENANT_EXPORT_POLICY, so the columns need no export classification.
--
-- Writes no rows, so no breeze.scope election. Idempotent: ADD COLUMN IF NOT
-- EXISTS and a pg_constraint-guarded CHECK.

ALTER TABLE public.partner_ai_models
  ADD COLUMN IF NOT EXISTS token_limit_field text,
  ADD COLUMN IF NOT EXISTS token_limit_field_config_version integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'partner_ai_models_token_limit_field_chk'
       AND conrelid = 'public.partner_ai_models'::regclass
  ) THEN
    ALTER TABLE public.partner_ai_models
      ADD CONSTRAINT partner_ai_models_token_limit_field_chk CHECK (
        num_nulls(token_limit_field, token_limit_field_config_version) IN (0, 2)
        AND (token_limit_field IS NULL OR token_limit_field IN ('max_tokens', 'max_completion_tokens'))
      );
  END IF;
END $$;
