SET LOCAL lock_timeout = '5s';

ALTER TABLE public.devices ADD COLUMN IF NOT EXISTS backup_manifest_protocol_version integer;
