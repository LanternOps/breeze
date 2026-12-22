ALTER TABLE public.sso_providers
  ADD COLUMN IF NOT EXISTS step_up_acr varchar(255);
