import { PERMISSION_GRANTS } from '@breeze/shared';
import type { OrgReadOrOwnOrgReadOptions } from '../../middleware/orgReadOrOwnOrgRead';

/**
 * Options for the backup reads' `requireOrgReadOrOwnOrgRead` gate (#13578):
 * organizations:read, or an organization-scope user with backup:read reading
 * its own organization (an `?orgId=` naming another org keeps the strict
 * organizations:read gate). Every route using it applies the caller's site
 * restriction from `c.get('permissions')`; see ownOrgReadGate.test.ts for the
 * list and for the reads that stay on organizations:read.
 *
 * The gate is called inline at each route (not through an imported alias) so
 * the AI-tool route-binding contract can read it from the route source.
 */
export const BACKUP_OWN_ORG_READ: OrgReadOrOwnOrgReadOptions = {
  orgIdFrom: { query: 'orgId' },
  orgScopeGrant: PERMISSION_GRANTS.BACKUP_READ,
};
