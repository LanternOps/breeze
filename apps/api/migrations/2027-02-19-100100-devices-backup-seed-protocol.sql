-- #13550: the devices column lock is taken in its own transaction, never while backup table locks are held.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.devices ADD COLUMN IF NOT EXISTS backup_seed_protocol_version integer;
