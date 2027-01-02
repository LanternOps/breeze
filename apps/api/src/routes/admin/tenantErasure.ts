/**
 * POST /admin/tenant-erasure  — platform-admin GDPR org-wide erasure
 *
 * Body:  { orgId: uuid, confirmEmail: string }
 * Auth:  platform admin (mounted under adminRoutes) + MFA (this file).
 *
 * Behavior:
 *   1. Validate `confirmEmail` matches the caller's account email
 *      (case-insensitive). This is the second confirmation layer on
 *      top of platform-admin + MFA; pasting the wrong UUID is the
 *      single most-likely operator mistake.
 *   2. Lookup the org so we can surface name/partner in the audit.
 *   3. Record the request (`org_job_requests`, services/orgJobRequests.ts)
 *      and enqueue a BullMQ job naming it to perform the cascade (see
 *      `apps/api/src/jobs/tenantErasure.ts`). Returns 202 immediately;
 *      the cascade walks ~170 tables and can run for minutes on a
 *      large tenant.
 *
 * No org-bypass: the cascade only deletes rows where org_id = the
 * specified UUID. Cross-tenant deletion is impossible by construction.
 */

import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { organizations } from '../../db/schema';
import { requireMfa } from '../../middleware/auth';
import { enqueueTenantErasure } from '../../jobs/tenantErasure';
import {
  createConfirmedErasureRequest, knownMergeIds, OrganizationBusyError, withdrawConfirmedErasure, type ConfirmedErasure,
} from '../../services/orgJobRequests';
import { createAuditLog } from '../../services/auditService';
import { captureException } from '../../services/sentry';
import { getTrustedClientIpOrUndefined } from '../../services/clientIp';
import {
  hasActiveBackupLegalHold,
  hasUnresolvedNetworkIsolations,
  LEGAL_HOLD_ACTIVE_MESSAGE,
} from '../../services/tenantCascade';
import { EVIDENCE_HOLD_DEFERRED_ACTION, findEvidenceHold } from '../../services/orgEvidenceHold';
import { settlesWithin } from '../../utils/settlesWithin';

export const tenantErasureRoutes = new Hono();

/** How long the answer waits for the job queue. */
const ENQUEUE_WAIT_MS = 5_000;

/** In the spelling of the database: lock names, job ids and audit rows are built from it. */
const orgIdSchema = z.string().guid().toLowerCase();

const erasureSchema = z.object({
  orgId: orgIdSchema,
  confirmEmail: z.string().email(),
});

tenantErasureRoutes.post(
  '/',
  requireMfa(),
  zValidator('json', erasureSchema),
  async (c) => {
    const auth = c.get('auth');
    const { orgId, confirmEmail } = c.req.valid('json');

    if (confirmEmail.trim().toLowerCase() !== auth.user.email.trim().toLowerCase()) {
      // Don't audit the failed attempt here — platformAdminMiddleware
      // already audited "platform_admin.tenant-erasure" with the path,
      // and emitting a second failure row on every typo would be noise.
      return c.json(
        { error: 'confirmEmail must match your account email' },
        400,
      );
    }

    // Lookup the org under system scope so we can capture its name in
    // the audit details (the cascade itself drops the org so name
    // would be unrecoverable downstream). The merges are read first: one that
    // ends at any time after that refuses the confirmation.
    const { org, mergesSeen } = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      const mergesSeen = await knownMergeIds(orgId);
      const rows = await db
        .select({
          id: organizations.id,
          name: organizations.name,
          partnerId: organizations.partnerId,
        })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1);
      return { org: rows[0] ?? null, mergesSeen };
    }, 'admin.tenantErasure.orgLookup'));

    if (!org) {
      return c.json({ error: 'org not found' }, 404);
    }

    // The precondition checks below open their own system contexts. Run each
    // outside the request context so they see this org's rows: nested in a
    // partner-scoped request context they would see nothing for another
    // partner's org and let the erasure through (#12299).
    if (await runOutsideDbContext(() => hasUnresolvedNetworkIsolations(orgId))) {
      await createAuditLog({
        orgId: null, actorType: 'user', actorId: auth.user.id, actorEmail: auth.user.email,
        action: 'tenant.erasure.refused_isolation', resourceType: 'organization', resourceId: orgId,
        resourceName: org.name, details: { reason: 'isolation_unresolved' }, result: 'failure',
        errorMessage: 'Release network isolation first',
      });
      return c.json({ error: 'isolation_unresolved', message: 'Release network isolation first' }, 409);
    }

    // Fast-path precondition check so the admin gets an immediate, actionable
    // refusal instead of discovering it minutes later when the queued job
    // (which re-checks this itself, see cascadeDeleteOrg) skips silently.
    // This is a convenience check, not the enforcement point — the worker's
    // own check is what actually protects every erasure entry point.
    if (await runOutsideDbContext(() => hasActiveBackupLegalHold(orgId))) {
      await createAuditLog({
        orgId: null,
        actorType: 'user',
        actorId: auth.user.id,
        actorEmail: auth.user.email,
        action: 'tenant.erasure.refused_legal_hold',
        resourceType: 'organization',
        resourceId: orgId,
        resourceName: org.name,
        details: { reason: 'LEGAL_HOLD_ACTIVE' },
        ipAddress: getTrustedClientIpOrUndefined(c),
        userAgent: c.req.header('user-agent'),
        result: 'failure',
        errorMessage: LEGAL_HOLD_ACTIVE_MESSAGE,
      });
      return c.json(
        { error: LEGAL_HOLD_ACTIVE_MESSAGE, code: 'LEGAL_HOLD_ACTIVE' as const },
        409,
      );
    }

    // A merged-away org kept under an evidence hold (PAM ownership epochs) is
    // erased like any other, but SCOPED (#8746): cascadeDeleteOrg keeps its
    // PAM evidence and its organizations row until the hold is released.
    // Recorded here so the admin's request shows what was deferred, and
    // returned so the caller is not told the org is gone.
    const evidenceHold = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() => findEvidenceHold(orgId), 'admin.tenantErasure.evidenceHold'));

    // Every check above passed: record the request, then hand the job only
    // its id. The worker claims this row (single use, unexpired, this org)
    // and takes the requester from it; it cannot re-derive the second factor
    // or the typed confirmation, so this row is where they are recorded.
    // Committed in its own transaction before the enqueue, so the worker can
    // never pick up the job ahead of the row. The audit rows are in the same
    // transaction: no erasure is accepted without its record.
    const jobId = `tenant-erasure-${orgId}`;
    const auditBase = {
      orgId: null,
      actorType: 'user' as const,
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      resourceType: 'organization',
      resourceId: orgId,
      resourceName: org.name,
      ipAddress: getTrustedClientIpOrUndefined(c),
      userAgent: c.req.header('user-agent'),
      result: 'success' as const,
    };
    let confirmed: ConfirmedErasure;
    try {
      confirmed = await createConfirmedErasureRequest({
        subjectOrgId: orgId,
        // The worker refuses if the organization belongs to another partner by then.
        subjectPartnerId: org.partnerId,
        requestedBy: auth.user.id,
        confirmation: confirmEmail.trim().toLowerCase(),
        mergesSeen,
      }, ({ request, existing }) => [
        ...(evidenceHold && !existing ? [{
          ...auditBase,
          action: EVIDENCE_HOLD_DEFERRED_ACTION,
          details: {
            stage: 'admin_request',
            survivorOrgId: evidenceHold.survivorOrgId,
            mergeEventId: evidenceHold.mergeEventId,
            holdReason: evidenceHold.reason,
            note: 'erasure proceeds for everything except the privileged-access evidence and the organization row the hold retains',
          },
        }] : []),
        // The HTTP-layer accept. The cascade worker writes its own
        // `tenant.erasure.started` + `tenant.erasure.completed` events.
        {
          ...auditBase,
          action: 'tenant.erasure.enqueued',
          details: {
            jobId,
            requestId: request.id,
            partnerId: org.partnerId,
            ...(existing ? { alreadyConfirmed: true } : {}),
            ...(evidenceHold ? { evidenceHoldScoped: true } : {}),
          },
        },
      ]);
    } catch (err) {
      if (!(err instanceof OrganizationBusyError)) throw err;
      return c.json({
        error: 'The organization is being changed right now, for example by a merge. Check it, then confirm again.',
        code: 'ORGANIZATION_BUSY' as const,
      }, 409);
    }

    // The request is committed, so from here on the erasure is accepted. With
    // Redis away a queue call waits until it is back: the answer does not wait
    // that long, and the offboarding sweep offers the request again.
    let queuedNow = false;
    try {
      queuedNow = await settlesWithin(enqueueTenantErasure({
        orgId,
        requestId: confirmed.request.id,
        performedBy: auth.user.id,
        performedByEmail: auth.user.email,
        source: 'platform_admin',
      }), ENQUEUE_WAIT_MS);
    } catch (err) {
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
    if (!queuedNow) {
      console.error(`[TenantErasure] request ${confirmed.request.id} for org ${orgId} is recorded but not queued yet; the sweep offers it again`);
    }

    return c.json(
      {
        status: 'accepted' as const,
        requestId: confirmed.request.id,
        message: queuedNow
          ? 'The erasure is accepted and queued.'
          : 'The erasure is accepted. The job queue does not answer right now. It starts by itself, usually within 10 minutes after the queue is back. Do not confirm it again.',
        jobId,
        orgId,
        orgName: org.name,
        partnerId: org.partnerId,
        ...(evidenceHold
          ? { evidenceHold: { retained: true as const, survivorOrgId: evidenceHold.survivorOrgId } }
          : {}),
      },
      202,
    );
  },
);

/**
 * POST /admin/tenant-erasure/withdraw  — stop a confirmed erasure that has not begun
 *
 * Body:  { orgId: uuid }
 * Auth:  as the confirmation above: platform admin + MFA.
 *
 * 200 withdrawn; 409 ERASURE_BEGUN when it has begun, which nothing can call
 * back; 409 ERASURE_BY_SYSTEM when the state of the organization calls for the
 * erasure; 404 NO_OPEN_ERASURE when there is none.
 */
tenantErasureRoutes.post(
  '/withdraw',
  requireMfa(),
  zValidator('json', z.object({ orgId: orgIdSchema })),
  async (c) => {
    const auth = c.get('auth');
    const { orgId } = c.req.valid('json');
    const { withdrawn, begun, bySystem, partlyErased } = await withdrawConfirmedErasure(orgId, {
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      why: 'withdrawn_by_admin',
      ipAddress: getTrustedClientIpOrUndefined(c),
      userAgent: c.req.header('user-agent'),
    });
    if (begun) {
      return c.json({
        error: 'The erasure of this organization has begun and cannot be withdrawn. Part of its data may be deleted already.',
        code: 'ERASURE_BEGUN' as const,
      }, 409);
    }
    if (bySystem) {
      return c.json({
        error: 'This organization is being erased because it is purged or was merged away. That does not depend on a confirmation and cannot be withdrawn here.',
        code: 'ERASURE_BY_SYSTEM' as const,
      }, 409);
    }
    if (withdrawn.length === 0) {
      return c.json({ error: 'No confirmed erasure of this organization is waiting', code: 'NO_OPEN_ERASURE' as const }, 404);
    }
    return c.json({
      status: 'withdrawn' as const,
      orgId,
      requestIds: withdrawn.map(({ id }) => id),
      message: partlyErased
        ? 'The erasure is withdrawn and deleted nothing. An earlier erasure of this organization was interrupted, so part of its data may be deleted already.'
        : 'The erasure is withdrawn. Nothing was deleted.',
    });
  },
);
