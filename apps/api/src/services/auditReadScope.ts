import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import { auditLogs } from '../db/schema';
import type { AuthContext } from '../middleware/auth';

export type AuditReadAuth = Pick<AuthContext, 'scope' | 'partnerId' | 'orgCondition' | 'partnerOrgAccess' | 'user' | 'principal' | 'wispGrant'>;

/**
 * The partner id whose partner-scoped audit rows (`org_id IS NULL AND
 * partner_id = P`, #7696) this caller may read, or null.
 *
 * Gated on `auth.scope === 'partner'`, never on `auth.partnerId` alone: an
 * organization-scope token carries its MSP's partnerId too, but an org user must
 * not see the MSP's partner-level change history. RLS agrees — the
 * `audit_logs_partner_scope_select` policy keys on `breeze_has_partner_access`,
 * which is false for every org-scope session.
 */
export function auditPartnerScopeId(auth: Pick<AuthContext, 'scope' | 'partnerId'>): string | null {
  return auth.scope === 'partner' && auth.partnerId ? auth.partnerId : null;
}

/** Rows of `aiRecordOwner.ts`: the arguments of a call that may concern any of the partner's organizations. */
const AI_CALL_ACTION = '^(ai\\.(tool|security|external_tool)\\.|mcp\\.tools?\\.|wisp\\.ceiling_refused$)';

/**
 * Which of the partner's own rows this partner-scope caller may read, beside `partner_id`:
 * every one with access to all of its organizations; otherwise no record of an AI call, except
 * that a signed-in person sees their own. A key or a client (whose user is only the person who
 * made it) and a Wisp grant reach less than that person does, so they get none. A caller whose
 * access is not stated is treated as limited. Undefined = no further limit.
 */
export function auditPartnerRowCondition(
  auth: Pick<AuthContext, 'partnerOrgAccess' | 'user' | 'principal' | 'wispGrant'>,
): SQL | undefined {
  if (auth.partnerOrgAccess === 'all') return undefined;
  if (auth.principal?.kind !== 'user_session' || auth.wispGrant) return sql`${auditLogs.action} !~ ${AI_CALL_ACTION}`;
  return sql`(${auditLogs.action} !~ ${AI_CALL_ACTION} OR ${auditLogs.actorId}::text = ${auth.user.id})`;
}

/**
 * App-layer tenancy predicate for every Audit Trail read of `audit_logs`.
 *
 * - system scope: undefined (no filter; RLS lets system read everything).
 * - organization scope: the accessible-org condition only.
 * - partner scope: accessible orgs OR the caller's own partner-scoped rows
 *   (`auditPartnerRowCondition`).
 *
 * Platform-wide NULL-org rows (`partner_id IS NULL`: system-scope actions,
 * pre-#7696 history) match neither branch for a non-system caller.
 */
export function auditLogReadCondition(auth: AuditReadAuth): SQL | undefined {
  const orgCond = auth.orgCondition(auditLogs.orgId);
  // undefined = unrestricted (system scope); nothing to widen.
  if (!orgCond) return undefined;
  const partnerId = auditPartnerScopeId(auth);
  if (!partnerId) return orgCond;
  return or(orgCond, and(isNull(auditLogs.orgId), eq(auditLogs.partnerId, partnerId), auditPartnerRowCondition(auth)));
}
