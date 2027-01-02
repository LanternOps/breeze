-- Consecutive attempt counter for automatic software uninstalls (#14640 W1, bug #14672).
--
-- software_compliance_status.uninstall_remediation_attempts mirrors
-- install_remediation_attempts (2026-10-16-191500-software-compliance-install-remediation.sql)
-- for the uninstall verb: the remediation worker adds one each time an automatic
-- job dispatches at least one uninstall, a verified manual retry resets it, and
-- the compliance pass resets it once no armed unauthorized violation is left.
-- At the limit (SOFTWARE_UNINSTALL_REMEDIATION_MAX_ATTEMPTS, default 5) the pass
-- writes remediation_status = 'gave_up' and stops queueing. Before this a failing
-- uninstall was retried at every cooldown with no end.
--
-- The table has no org_id (it reaches its tenant through device_id), so no org
-- cascade, merge or export-policy registration applies; its RLS is unchanged.
-- This file writes no rows; the scope election keeps it safe to replay raw.

SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE software_compliance_status
  ADD COLUMN IF NOT EXISTS uninstall_remediation_attempts integer NOT NULL DEFAULT 0;
