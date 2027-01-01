/**
 * Platform review of instance advisories for third-party patch versions (#14129, plan W4a Task 4,
 * spec §9 and §11).
 *
 *   GET  /admin/patch-advisories[?state=]      every advisory, any state, with counts computed now;
 *                                              with limit, offset, sort, order or search, one page and the total
 *   POST /admin/patch-advisories/:id/activate  candidate → active (MFA, audited)
 *   POST /admin/patch-advisories/:id/withdraw  candidate | active → withdrawn, reason required (MFA, audited)
 *   GET  /admin/patch-advisories/feed-status   the signed feed's configuration (never a key) and cursor
 *   POST /admin/patch-advisories/feed-sync     queue one feed sync now (MFA, audited) (#14137)
 *   POST /admin/patch-advisories/:id/publish-approval  approve or revoke publication in the signed feed (MFA, audited) (#14138)
 *   GET  /admin/patch-advisories/export        what the feed publisher would read from this instance (MFA) (#14138)
 *
 * Mounted under `platformAdminMiddleware` (routes/admin/index.ts). `patch_advisories` is
 * instance-level and system-only for everything but active and withdrawn rows, so every read and
 * write here runs in a fresh system context (a system context nested in the request's would keep
 * the request's scope, #12299).
 *
 * Exact counts exist only here, computed on demand from bound install rows of eligible partners in
 * the aggregation window: distinct partners and devices, install attempts, and distinct devices per
 * outcome. No table stores them, and no tenant route returns them.
 */
import { Hono, type Context } from 'hono';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { VERSION_FAULT_FAILURE_CLASSES } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { auditLogs } from '../../db/schema';
import { PATCH_ADVISORY_STATES, type PatchAdvisoryState } from '../../db/schema/patchAdvisories';
import { zValidator } from '../../lib/validation';
import { requireMfa } from '../../middleware/auth';
import { buildAuditLogParams } from '../../services/auditEvents';
import { markRequestAuditWritten } from '../../services/auditRequestTracking';
import { eligiblePartnerPredicate } from '../../services/patchAdvisories/eligibility';
import { advisoryThresholds } from '../../services/patchAdvisories/thresholds';
import { readPatchAdvisoryFeedConfig } from '../../services/patchAdvisories/feedConfig';
import { readPatchAdvisoryFeedStatus } from '../../services/patchAdvisories/feedSync';
import { enqueuePatchAdvisoryFeedSyncNow } from '../../jobs/patchAdvisoryFeedSync';
import { loadFeedExport } from '../../services/patchAdvisories/feedEntry';
import { chosenOrder, listSortParams } from '../../utils/listSort';
import { escapeLike } from '../../utils/sql';

export const patchAdvisoryAdminRoutes = new Hono();

/** Most rows one list returns. */
export const PATCH_ADVISORY_ADMIN_LIST_LIMIT = 500;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What the list can be sorted by. The counts are not among them: they are computed for the rows of
 * the page alone. A version is ordered by its numbers (1.9 before 1.10), and severity and state by
 * their rank.
 */
const STATE_RANK = sql`CASE a.state WHEN 'candidate' THEN 0 WHEN 'active' THEN 1 WHEN 'withdrawn' THEN 2 ELSE 3 END`;
const SORT_COLUMNS = {
  package: sql`lower(a.package_id)`,
  version: sql`string_to_array(btrim(regexp_replace(a.version, '[^0-9]+', '.', 'g'), '.'), '.')::numeric[]`,
  severity: sql`CASE a.severity WHEN 'removes_app' THEN 1 ELSE 0 END`,
  state: STATE_RANK,
  expires: sql`a.expires_at`,
};

const listQuerySchema = z.object({
  state: z.enum(PATCH_ADVISORY_STATES).optional(),
  search: z.string().trim().min(1).max(255).optional(),
  limit: z.coerce.number().int().min(1).max(PATCH_ADVISORY_ADMIN_LIST_LIMIT).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  ...listSortParams(['package', 'version', 'severity', 'state', 'expires']),
}).strict();
const idParamSchema = z.object({ id: z.string().guid() });
export const withdrawBodySchema = z.strictObject({ reason: z.string().trim().min(3).max(500) });
export const publishApprovalBodySchema = z.strictObject({ approved: z.boolean() });

function withAdminSystemScope<T>(fn: () => Promise<T>, label: string): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, label));
}

type AdminRow = {
  id: string;
  origin: 'instance' | 'feed';
  source: string;
  package_id: string;
  version: string;
  severity: 'removes_app' | 'fails_to_install';
  failure_class: string | null;
  state: PatchAdvisoryState;
  first_flagged_at: Date | string;
  activated_at: Date | string | null;
  expires_at: Date | string;
  withdrawn_at: Date | string | null;
  withdrawal_reason: string | null;
  publish_state: 'none' | 'approved';
  reviewed_by: string | null;
  reviewed_by_name: string | null;
  partners: number | string;
  devices: number | string;
  attempts: number | string;
  missing_partners: number | string;
  failing_partners: number | string;
  failing_devices: number | string;
  updated_devices: number | string;
  unchanged_devices: number | string;
  missing_devices: number | string;
  other_devices: number | string;
  unverified_devices: number | string;
};

function iso(value: Date | string | null): string | null {
  if (value == null) return null;
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function toAdminAdvisory(row: AdminRow, windowDays: number) {
  return {
    id: row.id,
    origin: row.origin,
    provider: row.source,
    packageId: row.package_id,
    version: row.version,
    severity: row.severity,
    failureClass: row.failure_class,
    state: row.state,
    firstFlaggedAt: iso(row.first_flagged_at),
    activatedAt: iso(row.activated_at),
    expiresAt: iso(row.expires_at),
    withdrawnAt: iso(row.withdrawn_at),
    withdrawalReason: row.withdrawal_reason,
    publishState: row.publish_state,
    reviewedBy: row.reviewed_by ? { id: row.reviewed_by, name: row.reviewed_by_name ?? null } : null,
    counts: {
      windowDays,
      partners: Number(row.partners),
      devices: Number(row.devices),
      attempts: Number(row.attempts),
      missingPartners: Number(row.missing_partners),
      failingPartners: Number(row.failing_partners),
      failingDevices: Number(row.failing_devices),
      byOutcome: {
        updated: Number(row.updated_devices),
        unchanged: Number(row.unchanged_devices),
        missing: Number(row.missing_devices),
        other: Number(row.other_devices),
        unverified: Number(row.unverified_devices),
      },
    },
  };
}

// GET /admin/patch-advisories
patchAdvisoryAdminRoutes.get('/', zValidator('query', listQuerySchema), async (c) => {
  const { state, search, limit = PATCH_ADVISORY_ADMIN_LIST_LIMIT, offset = 0, sort, order } = c.req.valid('query');
  // Who asks for none of these gets the answer without a total, as it was before there were pages.
  const paged = Object.keys(c.req.valid('query')).some((key) => key !== 'state');
  const pattern = search ? `%${escapeLike(search)}%` : null;
  const where = sql.join([
    state ? sql`a.state = ${state}` : sql`true`,
    ...(pattern ? [sql`(a.package_id ILIKE ${pattern} OR a.version ILIKE ${pattern})`] : []),
  ], sql` AND `);
  const orderBy = sql.join(
    [...chosenOrder(SORT_COLUMNS, { sort, order }), STATE_RANK, sql`a.first_flagged_at DESC`, sql`a.id`],
    sql`, `,
  );
  const now = new Date();
  const t = advisoryThresholds();
  const since = new Date(now.getTime() - t.windowDays * DAY_MS).toISOString();
  const eligible = eligiblePartnerPredicate(now, { alias: 'p', minPartnerAgeDays: t.minPartnerAgeDays });
  const versionFault = sql.join(VERSION_FAULT_FAILURE_CLASSES.map((v) => sql`${v}`), sql`, `);
  const { rows, total } = await withAdminSystemScope(async () => {
    const counted = paged
      ? [...await db.execute<{ total: number | string }>(sql`SELECT count(*) AS total FROM patch_advisories a WHERE ${where}`)]
      : [];
    const page = await db.execute<AdminRow>(sql`
    WITH a AS (
      SELECT a.*
        FROM patch_advisories a
       WHERE ${where}
       ORDER BY ${orderBy}
       LIMIT ${limit} OFFSET ${offset}
    ),
    ev AS (
      SELECT a.id AS advisory_id, o.device_id, org.partner_id, o.outcome,
             (o.failure_class IN (${versionFault})) AS fault
        FROM a
        JOIN patch_install_outcomes o
          ON o.source = a.source
         AND lower(o.package_id) = lower(a.package_id)
         AND lower(o.acted_version) = lower(a.version)
        JOIN organizations org ON org.id = o.org_id
        JOIN partners p ON p.id = org.partner_id
       WHERE o.kind = 'install'
         AND o.bound
         AND o.created_at >= ${since}::timestamptz
         AND ${eligible}
    ),
    c AS (
      SELECT advisory_id,
             count(DISTINCT partner_id) AS partners,
             count(DISTINCT device_id) AS devices,
             count(*) AS attempts,
             count(DISTINCT partner_id) FILTER (WHERE outcome = 'missing') AS missing_partners,
             count(DISTINCT partner_id) FILTER (WHERE fault) AS failing_partners,
             count(DISTINCT device_id) FILTER (WHERE fault) AS failing_devices,
             count(DISTINCT device_id) FILTER (WHERE outcome = 'updated') AS updated_devices,
             count(DISTINCT device_id) FILTER (WHERE outcome = 'unchanged') AS unchanged_devices,
             count(DISTINCT device_id) FILTER (WHERE outcome = 'missing') AS missing_devices,
             count(DISTINCT device_id) FILTER (WHERE outcome = 'other') AS other_devices,
             count(DISTINCT device_id) FILTER (WHERE outcome = 'unverified') AS unverified_devices
        FROM ev
       GROUP BY advisory_id
    )
    SELECT a.id, a.origin, a.source, a.package_id, a.version, a.severity, a.failure_class, a.state,
           a.first_flagged_at, a.activated_at, a.expires_at, a.withdrawn_at, a.withdrawal_reason,
           a.publish_state, a.reviewed_by, u.name AS reviewed_by_name,
           COALESCE(c.partners, 0) AS partners, COALESCE(c.devices, 0) AS devices,
           COALESCE(c.attempts, 0) AS attempts, COALESCE(c.missing_partners, 0) AS missing_partners,
           COALESCE(c.failing_partners, 0) AS failing_partners, COALESCE(c.failing_devices, 0) AS failing_devices,
           COALESCE(c.updated_devices, 0) AS updated_devices, COALESCE(c.unchanged_devices, 0) AS unchanged_devices,
           COALESCE(c.missing_devices, 0) AS missing_devices, COALESCE(c.other_devices, 0) AS other_devices,
           COALESCE(c.unverified_devices, 0) AS unverified_devices
      FROM a
      LEFT JOIN c ON c.advisory_id = a.id
      LEFT JOIN users u ON u.id = a.reviewed_by
     ORDER BY ${orderBy}
  `);
    return { rows: [...page], total: Number(counted[0]?.total ?? 0) };
  }, 'patchAdvisoryAdminList');
  return c.json({
    data: rows.map((r) => toAdminAdvisory(r, t.windowDays)),
    ...(paged ? { pagination: { total, limit, offset } } : {}),
  });
});

type Transitioned = {
  id: string;
  source: string;
  package_id: string;
  version: string;
  severity: string;
  state: PatchAdvisoryState;
  expires_at: Date | string;
  activated_at: Date | string | null;
  withdrawn_at: Date | string | null;
  withdrawal_reason: string | null;
};

type TransitionOutcome =
  | { ok: true; row: Transitioned; from: PatchAdvisoryState }
  | { ok: false; status: 404 | 409; error: string; code: string };

/**
 * Locks the row, checks the move is allowed, applies it and writes the audit row in the same system
 * transaction, so a change never commits unaudited and an audit row never records a change that
 * rolled back.
 */
async function transition(
  c: Context,
  id: string,
  kind: 'activate' | 'withdraw',
  reason: string | null,
): Promise<TransitionOutcome> {
  const auth = c.get('auth');
  return withAdminSystemScope(async () => {
    const [current] = [...await db.execute<Transitioned>(sql`
      SELECT id, source, package_id, version, severity, state, expires_at, activated_at, withdrawn_at, withdrawal_reason
        FROM patch_advisories WHERE id = ${id}::uuid FOR UPDATE
    `)];
    if (!current) return { ok: false, status: 404, error: 'Advisory not found', code: 'not_found' };

    if (kind === 'activate') {
      if (current.state !== 'candidate') {
        return { ok: false, status: 409, error: `Only a candidate can be activated; this advisory is ${current.state}`, code: 'not_candidate' };
      }
      if (new Date(iso(current.expires_at)!).getTime() <= Date.now()) {
        return { ok: false, status: 409, error: 'This candidate has expired', code: 'expired' };
      }
    } else if (current.state !== 'candidate' && current.state !== 'active') {
      return { ok: false, status: 409, error: `Only a candidate or an active advisory can be withdrawn; this advisory is ${current.state}`, code: 'not_withdrawable' };
    }

    const [row] = [...await db.execute<Transitioned>(kind === 'activate'
      ? sql`
        UPDATE patch_advisories
           SET state = 'active', activated_at = now(), reviewed_by = ${auth.user.id}::uuid, updated_at = now()
         WHERE id = ${id}::uuid
        RETURNING id, source, package_id, version, severity, state, expires_at, activated_at, withdrawn_at, withdrawal_reason`
      : sql`
        UPDATE patch_advisories
           SET state = 'withdrawn', withdrawn_at = now(), withdrawal_reason = ${reason},
               reviewed_by = ${auth.user.id}::uuid, updated_at = now()
         WHERE id = ${id}::uuid
        RETURNING id, source, package_id, version, severity, state, expires_at, activated_at, withdrawn_at, withdrawal_reason`)];
    if (!row) throw new Error('patch advisory update returned no row');

    const { actorType = 'user', partnerId: _partnerId, trigger: _trigger, ...audit } = buildAuditLogParams(c, {
      orgId: null,
      action: kind === 'activate' ? 'patch.advisory.activate' : 'patch.advisory.withdraw',
      resourceType: 'patch_advisory',
      resourceId: row.id,
      resourceName: `${row.package_id} ${row.version}`,
      actorType: 'user',
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      result: 'success',
      details: {
        provider: row.source,
        packageId: row.package_id,
        version: row.version,
        severity: row.severity,
        from: current.state,
        to: row.state,
        ...(kind === 'withdraw' ? { reason } : {}),
      },
    });
    await db.insert(auditLogs).values({ actorType, ...audit, orgId: null, partnerId: null });
    return { ok: true, row, from: current.state };
  }, `patchAdvisory.${kind}`);
}

function toTransitionResponse(row: Transitioned) {
  return {
    id: row.id,
    provider: row.source,
    packageId: row.package_id,
    version: row.version,
    severity: row.severity,
    state: row.state,
    expiresAt: iso(row.expires_at),
    activatedAt: iso(row.activated_at),
    withdrawnAt: iso(row.withdrawn_at),
    withdrawalReason: row.withdrawal_reason,
  };
}

// POST /admin/patch-advisories/:id/activate
patchAdvisoryAdminRoutes.post('/:id/activate', requireMfa(), zValidator('param', idParamSchema), async (c) => {
  const { id } = c.req.valid('param');
  const outcome = await transition(c, id, 'activate', null);
  if (!outcome.ok) return c.json({ error: outcome.error, code: outcome.code }, outcome.status);
  markRequestAuditWritten();
  return c.json({ data: toTransitionResponse(outcome.row) });
});

// POST /admin/patch-advisories/:id/withdraw
patchAdvisoryAdminRoutes.post(
  '/:id/withdraw',
  requireMfa(),
  zValidator('param', idParamSchema),
  zValidator('json', withdrawBodySchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const { reason } = c.req.valid('json');
    const outcome = await transition(c, id, 'withdraw', reason);
    if (!outcome.ok) return c.json({ error: outcome.error, code: outcome.code }, outcome.status);
    markRequestAuditWritten();
    return c.json({ data: toTransitionResponse(outcome.row) });
  },
);

// GET /admin/patch-advisories/feed-status (#14137, spec §10.3)
patchAdvisoryAdminRoutes.get('/feed-status', async (c) => {
  return c.json({ data: await readPatchAdvisoryFeedStatus() });
});

// POST /admin/patch-advisories/feed-sync (#14137, spec §10.3). Queues one run on the sync job's
// queue rather than fetching here, so the feed's network time is never spent inside this request's
// transaction. The result appears in feed-status.
patchAdvisoryAdminRoutes.post('/feed-sync', requireMfa(), async (c) => {
  const config = readPatchAdvisoryFeedConfig();
  if (!config.enabled) {
    return c.json({ error: 'The patch advisory feed is switched off (PATCH_ADVISORY_FEED_ENABLED)', code: 'feed_disabled' }, 409);
  }
  if (!config.configured) {
    return c.json({ error: 'No patch advisory feed URL or feed key is configured', code: 'feed_not_configured' }, 409);
  }
  try {
    if (!(await enqueuePatchAdvisoryFeedSyncNow())) {
      return c.json({ error: 'The patch advisory feed is off or not configured', code: 'feed_not_configured' }, 409);
    }
  } catch (err) {
    console.error('[patchAdvisories] could not queue a feed sync', err);
    return c.json({ error: 'Could not queue the feed sync; try again', code: 'queue_unavailable' }, 503);
  }

  const auth = c.get('auth');
  await withAdminSystemScope(async () => {
    const { actorType = 'user', partnerId: _partnerId, trigger: _trigger, ...audit } = buildAuditLogParams(c, {
      orgId: null,
      action: 'patch.advisory.feed_sync',
      resourceType: 'patch_advisory',
      resourceName: 'Signed patch advisory feed',
      actorType: 'user',
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      result: 'success',
      details: { queued: true },
    });
    await db.insert(auditLogs).values({ actorType, ...audit, orgId: null, partnerId: null });
  }, 'patchAdvisory.feedSync');
  markRequestAuditWritten();
  return c.json({ data: { queued: true } }, 202);
});

type PublishRow = {
  id: string;
  origin: 'instance' | 'feed';
  source: string;
  package_id: string;
  version: string;
  severity: string;
  state: PatchAdvisoryState;
  expires_at: Date | string;
  publish_state: 'none' | 'approved';
};

type PublishOutcome =
  | { ok: true; row: PublishRow }
  | { ok: false; status: 404 | 409; error: string; code: string };

function toPublishResponse(row: PublishRow) {
  return {
    id: row.id,
    origin: row.origin,
    provider: row.source,
    packageId: row.package_id,
    version: row.version,
    severity: row.severity,
    state: row.state,
    expiresAt: iso(row.expires_at),
    publishState: row.publish_state,
  };
}

// POST /admin/patch-advisories/:id/publish-approval (#14138, spec §10.1). The first of two people:
// a platform admin approves an advisory for the signed feed; the publisher workflow's protected
// deployment is the second. Only an active, unexpired advisory this instance computed can be
// approved: a feed row is never re-published. Revoking is allowed in any state and drops the row
// from the export. `reviewed_by` is left alone (it records who activated or withdrew the row); the
// audit row records who approved or revoked.
patchAdvisoryAdminRoutes.post(
  '/:id/publish-approval',
  requireMfa(),
  zValidator('param', idParamSchema),
  zValidator('json', publishApprovalBodySchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const { approved } = c.req.valid('json');
    const auth = c.get('auth');
    const target = approved ? 'approved' : 'none';
    let audited = false;
    const outcome = await withAdminSystemScope<PublishOutcome>(async () => {
      const [current] = [...await db.execute<PublishRow>(sql`
        SELECT id, origin, source, package_id, version, severity, state, expires_at, publish_state
          FROM patch_advisories WHERE id = ${id}::uuid FOR UPDATE
      `)];
      if (!current) return { ok: false, status: 404, error: 'Advisory not found', code: 'not_found' };
      if (current.publish_state === target) return { ok: true, row: current };
      if (approved) {
        if (current.origin !== 'instance') {
          return { ok: false, status: 409, error: 'An advisory received from the feed cannot be published again', code: 'feed_origin' };
        }
        if (current.state !== 'active') {
          return { ok: false, status: 409, error: `Only an active advisory can be approved for publication; this advisory is ${current.state}`, code: 'not_active' };
        }
        if (new Date(iso(current.expires_at)!).getTime() <= Date.now()) {
          return { ok: false, status: 409, error: 'This advisory has expired', code: 'expired' };
        }
      }

      const [row] = [...await db.execute<PublishRow>(sql`
        UPDATE patch_advisories SET publish_state = ${target}, updated_at = now()
         WHERE id = ${id}::uuid
        RETURNING id, origin, source, package_id, version, severity, state, expires_at, publish_state
      `)];
      if (!row) throw new Error('patch advisory update returned no row');

      const { actorType = 'user', partnerId: _partnerId, trigger: _trigger, ...audit } = buildAuditLogParams(c, {
        orgId: null,
        action: approved ? 'patch.advisory.publish_approve' : 'patch.advisory.publish_revoke',
        resourceType: 'patch_advisory',
        resourceId: row.id,
        resourceName: `${row.package_id} ${row.version}`,
        actorType: 'user',
        actorId: auth.user.id,
        actorEmail: auth.user.email,
        result: 'success',
        details: {
          provider: row.source,
          packageId: row.package_id,
          version: row.version,
          state: row.state,
          from: current.publish_state,
          to: row.publish_state,
        },
      });
      await db.insert(auditLogs).values({ actorType, ...audit, orgId: null, partnerId: null });
      audited = true;
      return { ok: true, row };
    }, 'patchAdvisory.publishApproval');
    if (!outcome.ok) return c.json({ error: outcome.error, code: outcome.code }, outcome.status);
    if (audited) markRequestAuditWritten();
    return c.json({ data: toPublishResponse(outcome.row) });
  },
);

// GET /admin/patch-advisories/export (#14138, spec §10.1): the same body the publisher reads through
// the token-gated internal route, for a platform admin to check before running the workflow.
patchAdvisoryAdminRoutes.get('/export', requireMfa(), async (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json(await loadFeedExport());
});
