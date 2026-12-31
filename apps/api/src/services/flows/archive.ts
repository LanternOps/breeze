/**
 * Archive and unarchive a flow (#14905): POST /flows/:id/archive and
 * /unarchive, and the two bulk actions.
 *
 * An archived flow leaves the lists; its publications, runs and deliveries
 * stay. Only a flow that starts nothing can be archived: `disabled`, or a
 * `draft` with a history (`flowHistory`; a draft without one is deleted
 * instead, deleteDraft.ts). An enabled or paused flow is `flow_not_disabled`
 * and is never switched off here. The database holds the same rule
 * (flows_archived_chk).
 *
 * All in the caller's transaction and RLS context, with disableFlow's rules of
 * reach. The row is locked `FOR UPDATE`, the lock enable and delete take, so
 * of an archive and an enable at the same time exactly one goes through.
 *
 * Neither write moves `updated_at`: it writes no content, and versions.ts
 * `webhookSecretSurvivesEnable` reads a moved `updated_at` as an edit. So an
 * unarchived flow is as it was, switched off.
 */
import { eq } from 'drizzle-orm';
import type { FlowArchiveResultDto } from '@breeze/shared';
import { db } from '../../db';
import { flows, type FlowRow } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import type { AuditEventInput } from '../auditEvents';
import { canManagePartnerWidePolicies } from '../partnerWideAccess';
import { canMutateOrgWideGovernance } from '../siteCeilingAccess';
import { flowHistory } from './deleteDraft';
import { auditFlowState, LIVE_FLOW_STATUSES, partnerWideReach } from './disable';

/** Options of `archiveFlow` and `unarchiveFlow`; as `DisableFlowOptions` (disable.ts). */
export interface ArchiveFlowOptions {
  /** Extra audit details (the bulk route's `batchId`). The service's own keys win. */
  auditDetails?: Record<string, unknown>;
  /** When set, the audit event is handed here instead of written, for a caller that writes it after its commit. */
  onAudit?: (event: AuditEventInput) => void;
}

type ReachRefusal = { ok: false; error: 'flow_not_found' | 'partner_wide_forbidden' | 'delegation_scope_restricted' };
export type UnarchiveFlowResult = FlowArchiveResultDto | ReachRefusal;
export type ArchiveFlowResult = UnarchiveFlowResult | { ok: false; error: 'flow_not_disabled' | 'flow_has_no_history' };

/** The locked row, or why this caller may not archive or unarchive it. */
async function lockReachableFlow(auth: AuthContext, flowId: string): Promise<{ ok: true; row: FlowRow } | ReachRefusal> {
  const [row] = await db.select().from(flows).where(eq(flows.id, flowId)).for('update').limit(1);
  if (!row || partnerWideReach(row, auth) === 'not_found') return { ok: false, error: 'flow_not_found' };
  // Named here as well as in partnerWideReach: this file updates a partner-axis
  // table (partner-wide-write-coverage.test.ts).
  if (!row.orgId && !canManagePartnerWidePolicies(auth)) return { ok: false, error: 'partner_wide_forbidden' };
  // A flow works across its whole organization, so this is no decision of one site.
  if (!canMutateOrgWideGovernance(auth)) return { ok: false, error: 'delegation_scope_restricted' };
  return { ok: true, row };
}

export async function archiveFlow(auth: AuthContext, flowId: string, opts: ArchiveFlowOptions = {}): Promise<ArchiveFlowResult> {
  const locked = await lockReachableFlow(auth, flowId);
  if (!locked.ok) return locked;
  const { row } = locked;
  if (row.archivedAt) return { ok: true, changed: false, archivedAt: row.archivedAt.toISOString() };
  if (LIVE_FLOW_STATUSES.includes(row.status)) return { ok: false, error: 'flow_not_disabled' };
  if (row.status === 'draft' && !(await flowHistory(flowId))) return { ok: false, error: 'flow_has_no_history' };

  const archivedAt = new Date();
  await db.update(flows).set({ archivedAt, archivedByUserId: auth.user.id }).where(eq(flows.id, flowId));
  auditFlowState('flow.archive', row, auth.user, { ...opts.auditDetails, previousStatus: row.status }, opts.onAudit);
  return { ok: true, changed: true, archivedAt: archivedAt.toISOString() };
}

export async function unarchiveFlow(auth: AuthContext, flowId: string, opts: ArchiveFlowOptions = {}): Promise<UnarchiveFlowResult> {
  const locked = await lockReachableFlow(auth, flowId);
  if (!locked.ok) return locked;
  const { row } = locked;
  if (!row.archivedAt) return { ok: true, changed: false, archivedAt: null };

  await db.update(flows).set({ archivedAt: null, archivedByUserId: null }).where(eq(flows.id, flowId));
  auditFlowState('flow.unarchive', row, auth.user, {
    ...opts.auditDetails, status: row.status, archivedAt: row.archivedAt.toISOString(),
  }, opts.onAudit);
  return { ok: true, changed: true, archivedAt: null };
}
