import { and, eq, isNull, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { auditLogs } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { AUDIT_CORRECTION_ACTION } from './auditCorrectionAction';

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

type PartnerRowAuth = Pick<AuthContext, 'partnerOrgAccess' | 'user' | 'principal' | 'wispGrant'>;

/** Rows of `aiRecordOwner.ts`: the arguments of a call that may concern any of the partner's organizations. */
const AI_CALL_ACTION = '^(ai\\.(tool|security|external_tool)\\.|mcp\\.tools?\\.|wisp\\.ceiling_refused$)';

/**
 * Which of the partner's own rows this partner-scope caller may read, beside `partner_id`:
 * every one with access to all of its organizations; otherwise no record of an AI call, except
 * that a signed-in person sees their own. A key or a client (whose user is only the person who
 * made it) and a Wisp grant reach less than that person does, so they get none. A caller whose
 * access is not stated is treated as limited. Undefined = no further limit.
 * `action` is the action to judge; by default the row's own.
 */
export function auditPartnerRowCondition(
  auth: PartnerRowAuth,
  action: SQLWrapper = auditLogs.action,
): SQL | undefined {
  if (auth.partnerOrgAccess === 'all') return undefined;
  if (auth.principal?.kind !== 'user_session' || auth.wispGrant) return sql`${action} !~ ${AI_CALL_ACTION}`;
  return sql`(${action} !~ ${AI_CALL_ACTION} OR ${auditLogs.actorId}::text = ${auth.user.id})`;
}

/**
 * `auditPartnerRowCondition` for a read that can return correcting entries (#14783): one is
 * readable by exactly the callers who can read the entry it corrects, so it is judged by the
 * action it corrects. One that names no action is readable only without a further limit.
 */
export function auditPartnerReadCondition(auth: PartnerRowAuth): SQL | undefined {
  const correctsAction = sql`${auditLogs.details}->>'correctsAction'`;
  const rowCondition = auditPartnerRowCondition(
    auth,
    sql`CASE WHEN ${auditLogs.action} = ${AUDIT_CORRECTION_ACTION} THEN ${correctsAction} ELSE ${auditLogs.action} END`,
  );
  return rowCondition
    && and(rowCondition, sql`(${auditLogs.action} <> ${AUDIT_CORRECTION_ACTION} OR ${correctsAction} IS NOT NULL)`);
}

/**
 * App-layer tenancy predicate for every Audit Trail read of `audit_logs`.
 *
 * - system scope: undefined (no filter; RLS lets system read everything).
 * - organization scope: the accessible-org condition only.
 * - partner scope: accessible orgs OR the caller's own partner-scoped rows
 *   (`auditPartnerReadCondition`).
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
  return or(orgCond, and(isNull(auditLogs.orgId), eq(auditLogs.partnerId, partnerId), auditPartnerReadCondition(auth)));
}
