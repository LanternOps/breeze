-- Hyper-V checkpoint backup W05a (#13125, sub-issue #13226): records whether a
-- device's backup helper supports the Hyper-V checkpoint backup method.
--
-- A separate capability column, not write protocol 3: an API that predates a
-- write protocol reads it as 0 and refuses every S3 backup from that helper,
-- so the write protocol stays at 2 and the checkpoint capability travels in
-- its own heartbeat field (services/backupHelperProtocols.ts).
--
-- Nullable, no default: NULL means "not reported yet" (or the last probe of
-- the helper got no answer) and is never read as 0. Writes no rows, so no
-- breeze.scope election. Idempotent. `devices` already has RLS and cascade
-- registration; the export policy lists the column as `included`.

ALTER TABLE public.devices
  ADD COLUMN IF NOT EXISTS backup_hyperv_checkpoint_protocol_version integer;

COMMENT ON COLUMN public.devices.backup_hyperv_checkpoint_protocol_version IS
  'Current-heartbeat Hyper-V checkpoint backup capability reported by the backup helper: 1 = supported, 0 = not supported, NULL = not reported yet or the last probe got no answer.';
