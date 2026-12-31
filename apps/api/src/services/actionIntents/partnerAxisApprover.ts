/**
 * Approver scope for partner-wide intents (registry and reasoning:
 * `partnerWideEffect.ts`). Three questions, one answer each, so the fan-out and the
 * two re-checks cannot drift:
 *
 *  - does this intent need a partner-axis approver? Deny by default: only a row proved
 *    to sit in the intent's own org keeps the org's approver set;
 *  - who holds that axis? Full-partner members (`org_access = 'all'`) of the partner
 *    that owns the intent's org, whose role grants `approvals:decide`. Same bar as
 *    `canManagePartnerWidePolicies`, the gate on raising it: a `selected` member cannot
 *    delete a baseline, so cannot be the second person on one;
 *  - does this user hold it now? A live read at decide and at release, because a queued
 *    row is a durable capability and membership can change while it waits.
 *
 * The partner is always the one owning the intent's org, never one named by the row or
 * the session, so a foreign id cannot route an approval to another tenant.
 */
import { eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { aiAgentSchedules, organizations } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { canManagePartnerWidePolicies } from '../partnerWideAccess';
import { captureException } from '../sentry';
import { resolvePartnerUsersWithPermission } from '../usersWithPermission';
import { resolveIntentRowTarget } from './intentRowTarget';
import { isPartnerSideAction, mayHavePartnerWideEffect, OWNER_DECIDES, partnerStaffOrgIds, type ApproverAudience } from './partnerWideEffect';

const APPROVALS_DECIDE = { resource: 'approvals', action: 'decide' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The escape is load-bearing: a nested system context inside a request context keeps
// the request's scope (db/index.ts), and these rows may be outside it.
const asSystem = <T>(fn: () => Promise<T>): Promise<T> => runOutsideDbContext(() => withSystemDbAccessContext(fn));

async function scheduleStaysInOrg(args: Record<string, unknown>, orgId: string): Promise<boolean> {
  const { scheduleId } = args;
  if (typeof scheduleId !== 'string' || !UUID_RE.test(scheduleId)) return false;
  const [row] = await asSystem(() =>
    db
      .select({ orgId: aiAgentSchedules.orgId, partnerId: aiAgentSchedules.partnerId })
      .from(aiAgentSchedules)
      .where(eq(aiAgentSchedules.id, scheduleId))
      .limit(1),
  );
  return row?.orgId === orgId && !row.partnerId;
}

/**
 * True when the intent's approver must hold the partner axis. A row that is gone, an
 * override in another org, a malformed id and a failed read all answer true: the
 * effect could not be shown to stay in the intent's org.
 */
export async function intentRequiresPartnerAxisApprover(intent: {
  actionName: string;
  arguments: Record<string, unknown> | null | undefined;
  orgId: string;
}): Promise<boolean> {
  if (!mayHavePartnerWideEffect(intent.actionName, intent.arguments)) return false;
  const args = intent.arguments ?? {};
  try {
    if (intent.actionName === 'manage_ai_agent_schedules') return !(await scheduleStaysInOrg(args, intent.orgId));
    // The guardrail's own rule: only the literal 'partner' creates a partner-wide policy.
    if (intent.actionName === 'manage_security_policies') return args.ownerScope === 'partner';
    if (OWNER_DECIDES.has(intent.actionName)) return (await resolveIntentRowTarget(intent.actionName, args))?.orgId !== intent.orgId;
    // Every other registered action reaches the partner by definition.
    return true;
  } catch (err) {
    console.error('[partnerAxisApprover] could not read an intent target; requiring a partner-axis approver', err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return true;
  }
}

async function partnerOfOrg(orgId: string): Promise<string | null> {
  const [org] = await asSystem(() =>
    db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1),
  );
  return org?.partnerId ?? null;
}

/** The whole eligible population for an org's partner. Empty when the org has none. */
export async function resolvePartnerAxisApprovers(orgId: string): Promise<string[]> {
  const partnerId = await partnerOfOrg(orgId);
  if (!partnerId) return [];
  // No orgId: this resolver then counts `org_access = 'all'` only.
  return resolvePartnerUsersWithPermission(partnerId, APPROVALS_DECIDE);
}

/**
 * Whether this user holds the partner axis for the org, read live. At decide, pass the
 * `session` too: a full-partner member signed in on an org-only session is refused, as
 * is a partner session on another partner. A release has no session, so the live
 * membership decides.
 */
export async function isPartnerAxisApprover(
  userId: string,
  orgId: string,
  session?: Pick<AuthContext, 'scope' | 'partnerId' | 'partnerOrgAccess'>,
): Promise<boolean> {
  const partnerId = await partnerOfOrg(orgId);
  if (!partnerId) return false;
  if (session) {
    if (!canManagePartnerWidePolicies(session)) return false;
    if (session.scope !== 'system' && session.partnerId !== partnerId) return false;
  }
  const approvers = await resolvePartnerUsersWithPermission(partnerId, APPROVALS_DECIDE);
  return approvers.includes(userId);
}

/**
 * The partner's `approvals:decide` holders who reach every one of these organizations, without
 * the organizations' own members. Empty when the organizations are not one partner's.
 */
export async function resolvePartnerStaffApprovers(orgIds: readonly string[]): Promise<string[]> {
  let partnerId: string | null = null;
  let staff: string[] | null = null;
  for (const orgId of orgIds) {
    const owner = UUID_RE.test(orgId) ? await partnerOfOrg(orgId) : null;
    if (!owner || (partnerId && owner !== partnerId)) return [];
    partnerId = owner;
    const reaching = await resolvePartnerUsersWithPermission(owner, APPROVALS_DECIDE, { orgId });
    staff = staff ? staff.filter((userId) => reaching.includes(userId)) : reaching;
  }
  return staff ?? [];
}

/** The staff twin of `isPartnerAxisApprover`: same live read and session rule, access to these organizations is enough. */
export async function isPartnerStaffApprover(
  userId: string,
  orgIds: readonly string[],
  session?: Pick<AuthContext, 'scope' | 'partnerId'>,
): Promise<boolean> {
  if (session && session.scope !== 'system') {
    const partnerId = orgIds[0] && UUID_RE.test(orgIds[0]) ? await partnerOfOrg(orgIds[0]) : null;
    if (!partnerId || session.scope !== 'partner' || session.partnerId !== partnerId) return false;
  }
  return (await resolvePartnerStaffApprovers(orgIds)).includes(userId);
}

/**
 * The one question fan-out, decide and release ask: who must the second person be? A
 * supervised intent has none, its requester decides it.
 */
export async function resolveApproverAudience(intent: {
  actionName: string;
  arguments: Record<string, unknown> | null | undefined;
  orgId: string;
  approvalScope: string | null | undefined;
}): Promise<ApproverAudience | null> {
  if (intent.approvalScope === 'supervised') return null;
  if (await intentRequiresPartnerAxisApprover(intent)) return 'full_partner';
  return isPartnerSideAction(intent.actionName, intent.arguments) ? 'partner_staff' : null;
}

export function isApproverInAudience(
  audience: ApproverAudience,
  userId: string,
  intent: { actionName: string; arguments: Record<string, unknown> | null | undefined; orgId: string },
  session?: Pick<AuthContext, 'scope' | 'partnerId' | 'partnerOrgAccess'>,
): Promise<boolean> {
  return audience === 'full_partner'
    ? isPartnerAxisApprover(userId, intent.orgId, session)
    : isPartnerStaffApprover(userId, partnerStaffOrgIds(intent), session);
}
