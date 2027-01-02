/**
 * Who may read a device group's review list, and who may decide on it
 * (#13824, contract C6): one check for the admission routes
 * (`routes/groupsAdmissions.ts`) and the device list's `admission` projection
 * (`deviceListQuery/projections/admission.ts`), so the list shows a state
 * exactly where the route serves the review list.
 *
 * Unknown and unreadable ids give the same 404 and a group outside the
 * caller's sites 403. A partner-wide group is resolved in a partner session of
 * its partner or in system scope (an organization user who can see it gets
 * 403); a decision on one also needs access to every organization of the
 * partner. Whether the group is reviewed at all is `isReviewableGroup`.
 */
import type { AuthContext } from '../middleware/auth';
import { canListGroupMembers, canReadGroup, type GroupReadAuth } from './deviceGroupReadAccess';
import { readAdmissionGroup, type AdmissionGroup } from './groupAdmissions';
import { groupSiteAllowed } from './groupSiteAccess';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from './partnerWideAccess';
import type { UserPermissions } from './permissions';

/** Review lists of partner-wide groups are read by the partner's operators. */
const PARTNER_GROUP_REVIEW_DENIED_MESSAGE = 'A partner-wide group\'s members are reviewed by the partner\'s operators';

export type ResolvedAdmissionGroup =
  | { ok: true; group: AdmissionGroup; revision: number }
  | { ok: false; status: 403 | 404; error: string };

const notFound = (): ResolvedAdmissionGroup => ({ ok: false, status: 404, error: 'Group not found' });

export async function resolveAdmissionGroup(
  auth: GroupReadAuth & Pick<AuthContext, 'scope' | 'partnerOrgAccess'>,
  permissions: Pick<UserPermissions, 'allowedSiteIds'> | undefined,
  id: string,
  purpose: 'read' | 'decide',
): Promise<ResolvedAdmissionGroup> {
  const row = await readAdmissionGroup(id);
  if (!row) return notFound();
  if (!(await canReadGroup(row, auth))) {
    // An organization user sees its partner's groups (the group read view);
    // their review belongs to the partner.
    if (row.orgId === null && (await canListGroupMembers(row, auth))) {
      return { ok: false, status: 403, error: PARTNER_GROUP_REVIEW_DENIED_MESSAGE };
    }
    return notFound();
  }
  if (!groupSiteAllowed(row, permissions)) return { ok: false, status: 403, error: 'Access to this site denied' };
  const common = { id: row.id, name: row.name, type: row.type, filterConditions: row.filterConditions };
  if (row.orgId === null) {
    if (row.partnerId === null) return notFound();
    if (purpose === 'decide' && !canManagePartnerWidePolicies(auth)) {
      return { ok: false, status: 403, error: PARTNER_WIDE_WRITE_DENIED_MESSAGE };
    }
    return { ok: true, revision: row.filterRevision, group: { ...common, orgId: null, partnerId: row.partnerId, siteId: null } };
  }
  return { ok: true, revision: row.filterRevision, group: { ...common, orgId: row.orgId, siteId: row.siteId } };
}
