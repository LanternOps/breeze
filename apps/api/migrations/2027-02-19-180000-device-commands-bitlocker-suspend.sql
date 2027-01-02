-- Suspend BitLocker before a restart (#12321, wave #13202): the server-only
-- marker on a restart the server's own decision asked to suspend BitLocker
-- (services/restartBitLocker.ts). Set only by queueCommand's server option and
-- the mobile quick action's insert, never from a caller's input. At claim time
-- a row whose payload carries the suspend key is delivered only when this is
-- true, it is a restart, the device is Windows and its current agent can
-- suspend (services/restartSuspendFence.ts restartSuspendClaimRefusal);
-- otherwise it is cancelled.
--
-- device_commands is intentionally system-scoped (no org_id, no RLS), so no
-- policy, cascade or export-policy change applies.
--
-- A constant default: metadata-only on PostgreSQL 11+, no table rewrite.
-- Idempotent: ADD COLUMN IF NOT EXISTS. DDL only: no scope line.

ALTER TABLE device_commands ADD COLUMN IF NOT EXISTS bitlocker_suspend boolean NOT NULL DEFAULT false;
