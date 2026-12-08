import { PERMISSION_GRANTS } from '@breeze/shared';
import { requireOrgReadOrOwnOrgRead } from '../../middleware/orgReadOrOwnOrgRead';

/**
 * Backup reads (#13578): organizations:read, or an organization-scope user with
 * backup:read reading its own organization (an `?orgId=` naming another org
 * keeps the strict organizations:read gate). Every route using it applies the
 * caller's site restriction from `c.get('permissions')`; see
 * ownOrgReadGate.test.ts for the list and for the reads that stay on
 * organizations:read.
 */
export const requireBackupOwnOrgRead = requireOrgReadOrOwnOrgRead({
  orgIdFrom: { query: 'orgId' },
  orgScopeGrant: PERMISSION_GRANTS.BACKUP_READ,
});
