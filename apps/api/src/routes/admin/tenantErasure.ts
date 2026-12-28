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
import { createOrgJobRequest } from '../../services/orgJobRequests';
import { createAuditLog } from '../../services/auditService';
import { getTrustedClientIpOrUndefined } from '../../services/clientIp';
import {
  hasActiveBackupLegalHold,
  hasUnresolvedNetworkIsolations,
  LEGAL_HOLD_ACTIVE_MESSAGE,
} from '../../services/tenantCascade';
import { EVIDENCE_HOLD_DEFERRED_ACTION, findEvidenceHold } from '../../services/orgEvidenceHold';

export const tenantErasureRoutes = new Hono();

const erasureSchema = z.object({
  orgId: z.string().guid(),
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
    // would be unrecoverable downstream).
    const org = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      const rows = await db
        .select({
          id: organizations.id,
          name: organizations.name,
          partnerId: organizations.partnerId,
        })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1);
      return rows[0] ?? null;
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
    // never pick up the job ahead of the row.
    const request = await createOrgJobRequest({
      kind: 'tenant_erasure',
      subjectOrgId: orgId,
      requestedBy: auth.user.id,
      basis: 'platform_admin',
      confirmation: confirmEmail.trim().toLowerCase(),
    });

    const enqueued = await enqueueTenantErasure({
      orgId,
      requestId: request.id,
      performedBy: auth.user.id,
      performedByEmail: auth.user.email,
      source: 'platform_admin',
    });

    // Written after the enqueue so it never claims an erasure that failed to queue.
    if (evidenceHold) {
      await createAuditLog({
        orgId: null,
        actorType: 'user',
        actorId: auth.user.id,
        actorEmail: auth.user.email,
        action: EVIDENCE_HOLD_DEFERRED_ACTION,
        resourceType: 'organization',
        resourceId: orgId,
        resourceName: org.name,
        details: {
          stage: 'admin_request',
          survivorOrgId: evidenceHold.survivorOrgId,
          mergeEventId: evidenceHold.mergeEventId,
          holdReason: evidenceHold.reason,
          note: 'erasure proceeds for everything except the privileged-access evidence and the organization row the hold retains',
        },
        ipAddress: getTrustedClientIpOrUndefined(c),
        userAgent: c.req.header('user-agent'),
        result: 'success',
      });
    }

    // Audit the enqueue event explicitly. The cascade worker will write
    // its own `tenant.erasure.started` + `tenant.erasure.completed`
    // events; this row captures the HTTP-layer accept.
    await createAuditLog({
      orgId: null,
      actorType: 'user',
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      action: 'tenant.erasure.enqueued',
      resourceType: 'organization',
      resourceId: orgId,
      resourceName: org.name,
      details: {
        jobId: enqueued.id,
        partnerId: org.partnerId,
        ...(evidenceHold ? { evidenceHoldScoped: true } : {}),
      },
      ipAddress: getTrustedClientIpOrUndefined(c),
      userAgent: c.req.header('user-agent'),
      result: 'success',
    });

    return c.json(
      {
        status: 'accepted' as const,
        jobId: enqueued.id,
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
