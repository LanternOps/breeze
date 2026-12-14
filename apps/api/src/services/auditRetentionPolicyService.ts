// Owns the per-org audit-log retention policy (audit_retention_policies —
// issue #4633). The daily prune worker (jobs/auditRetention.ts) only acts on
// orgs that have a row here; before this service existed nothing ever wrote
// one, so retention was a silent no-op on every fresh install.

import { eq, sql } from 'drizzle-orm';
import type { OrgAuditRetentionPolicy } from '@breeze/shared';
import { auditRetentionPolicies } from '../db/schema';
import { db, runAfterDbContextCommit } from '../db';
import { notifyAuditRetentionReduction } from './auditRetentionNotice';

const DEFAULT_RETENTION_DAYS = 365; // matches the column default in the schema
const MAX_RETENTION_DAYS = 3650; // the validator's upper bound

/**
 * Floor below which an org-scoped caller may not set its OWN retention. Org
 * Admin is a lower-trust principal than the partner/MSP that services the
 * org: `audit:manage` is seeded onto the customer-side Org Admin role
 * (`db/seed.ts`), and the org's own audit trail records the MSP technicians'
 * actions on that org just as much as the org's own users'. With no floor,
 * that principal could set `retentionDays: 1` and have the whole trail —
 * including everyone else's actions recorded under it — pruned within the
 * next `jobs/auditRetention.ts` run. A partner- or system-scope caller
 * acting on the SAME route is unaffected by this floor (see
 * `enforceOrgFloor` below) — the higher-trust principal keeps the full
 * 1..3650 range the validator already allows.
 *
 * 90 days is the recommended default. A partner- or system-scope caller has
 * no floor, but its REDUCTIONS wait out a grace period with partner notice —
 * see `AUDIT_RETENTION_REDUCTION_GRACE_DAYS`.
 */
export const AUDIT_RETENTION_ORG_FLOOR_DAYS = 90;

/**
 * How long a shortened retention set by a partner- or system-scope caller
 * waits before the prune job applies it. Until then `retention_days` keeps
 * the old, longer window and the new one sits in `pending_retention_days`;
 * the partner's admins are emailed when the cut is saved and again when it
 * takes effect (services/auditRetentionNotice.ts). The job applies it on its
 * first daily pass after `pending_effective_at` (jobs/auditRetention.ts).
 */
export const AUDIT_RETENTION_REDUCTION_GRACE_DAYS = 7;

export class AuditRetentionFloorError extends Error {
  constructor(public readonly floorDays: number) {
    super(`retentionDays must be at least ${floorDays} for an organization-scoped caller`);
    this.name = 'AuditRetentionFloorError';
  }
}

/**
 * Reads the caller's org policy under its own RLS context. Returns a
 * "virtual" unconfigured row (configured: false) when none exists yet, so the
 * UI can tell the operator retention is not actually running rather than
 * silently showing the column default as if it were active.
 */
type PolicyRow = {
  retentionDays: number;
  lastCleanupAt: Date | null;
  pendingRetentionDays?: number | null;
  pendingEffectiveAt?: Date | null;
};

function toPolicy(orgId: string, row: PolicyRow): OrgAuditRetentionPolicy {
  return {
    orgId,
    configured: true,
    retentionDays: row.retentionDays,
    lastCleanupAt: row.lastCleanupAt ? row.lastCleanupAt.toISOString() : null,
    pendingRetentionDays: row.pendingRetentionDays ?? null,
    pendingEffectiveAt: row.pendingEffectiveAt ? new Date(row.pendingEffectiveAt).toISOString() : null,
  };
}

export async function getOrgAuditRetentionPolicy(orgId: string): Promise<OrgAuditRetentionPolicy> {
  const rows = await db
    .select({
      retentionDays: auditRetentionPolicies.retentionDays,
      lastCleanupAt: auditRetentionPolicies.lastCleanupAt,
      pendingRetentionDays: auditRetentionPolicies.pendingRetentionDays,
      pendingEffectiveAt: auditRetentionPolicies.pendingEffectiveAt,
    })
    .from(auditRetentionPolicies)
    .where(eq(auditRetentionPolicies.orgId, orgId))
    .limit(1);

  const row = rows[0];
  if (!row) {
    return {
      orgId,
      configured: false,
      retentionDays: DEFAULT_RETENTION_DAYS,
      lastCleanupAt: null,
      pendingRetentionDays: null,
      pendingEffectiveAt: null,
    };
  }
  return toPolicy(orgId, row);
}

/**
 * Creates or updates the caller's org policy.
 *
 * Uses a real `INSERT ... ON CONFLICT (org_id) DO UPDATE`, backed by the
 * unique constraint added in migration 2026-10-08-100700. An earlier version
 * of this function used `SELECT ... FOR UPDATE` inside a transaction instead,
 * reasoning that the row lock made concurrent saves for the same org safe —
 * that reasoning was wrong for an org with NO row yet (the exact case #4633
 * exists to fix): `SELECT ... FOR UPDATE` only locks rows that already
 * exist, so two concurrent requests both see "no row" and both INSERT,
 * producing duplicates with nothing to prevent it. `ON CONFLICT` is atomic
 * regardless of whether a row already exists, so it closes that gap.
 *
 * `delayReduction` (partner- and system-scope callers): a value shorter than
 * the stored window is not applied; it is saved as a pending reduction that
 * the prune job applies after `AUDIT_RETENTION_REDUCTION_GRACE_DAYS`, and the
 * partner's admins are emailed. A value at least as long as the stored window
 * applies at once and cancels any pending reduction. Every branch is a CASE
 * over the stored row inside the same ON CONFLICT statement, so two
 * concurrent saves never decide from a stale read. An org with no row yet
 * prunes nothing today, so a first delayed save is itself a reduction: it
 * stores the longest allowed window (`MAX_RETENTION_DAYS`) with the requested
 * one pending. A first save of that longest window is stored directly, with
 * nothing pending and no notice.
 *
 * Without `delayReduction` (organization-scope callers, already held to the
 * floor above) the value applies at once, as before, and clears any pending
 * reduction.
 */
export async function upsertOrgAuditRetentionPolicy(
  orgId: string,
  retentionDays: number,
  opts?: {
    enforceOrgFloor?: boolean;
    delayReduction?: boolean;
    requestedBy?: { email?: string | null };
  },
): Promise<OrgAuditRetentionPolicy> {
  if (opts?.enforceOrgFloor && retentionDays < AUDIT_RETENTION_ORG_FLOOR_DAYS) {
    throw new AuditRetentionFloorError(AUDIT_RETENTION_ORG_FLOOR_DAYS);
  }

  if (!opts?.delayReduction) {
    const [saved] = await db
      .insert(auditRetentionPolicies)
      .values({ orgId, retentionDays })
      .onConflictDoUpdate({
        target: auditRetentionPolicies.orgId,
        set: { retentionDays, pendingRetentionDays: null, pendingEffectiveAt: null, updatedAt: new Date() },
      })
      .returning({
        retentionDays: auditRetentionPolicies.retentionDays,
        lastCleanupAt: auditRetentionPolicies.lastCleanupAt,
        pendingRetentionDays: auditRetentionPolicies.pendingRetentionDays,
        pendingEffectiveAt: auditRetentionPolicies.pendingEffectiveAt,
      });
    return toPolicy(orgId, saved!);
  }

  // `now()` is the transaction timestamp, so the RETURNING comparison below
  // sees exactly the value this statement wrote when it scheduled a new cut.
  const effectiveAt = sql`(now() + make_interval(days => ${AUDIT_RETENTION_REDUCTION_GRACE_DAYS}::int))`;
  const requested = sql`${retentionDays}::int`;
  const stored = sql.raw('audit_retention_policies.retention_days');
  const storedPending = sql.raw('audit_retention_policies.pending_retention_days');
  const storedEffectiveAt = sql.raw('audit_retention_policies.pending_effective_at');

  const [saved] = await db
    .insert(auditRetentionPolicies)
    .values(retentionDays >= MAX_RETENTION_DAYS
      ? { orgId, retentionDays }
      : {
        orgId,
        retentionDays: MAX_RETENTION_DAYS,
        pendingRetentionDays: retentionDays,
        pendingEffectiveAt: effectiveAt,
      })
    .onConflictDoUpdate({
      target: auditRetentionPolicies.orgId,
      set: {
        retentionDays: sql`CASE WHEN ${requested} >= ${stored} THEN ${requested} ELSE ${stored} END`,
        pendingRetentionDays: sql`CASE WHEN ${requested} >= ${stored} THEN NULL ELSE ${requested} END`,
        pendingEffectiveAt: sql`CASE
          WHEN ${requested} >= ${stored} THEN NULL
          WHEN ${storedPending} = ${requested} THEN ${storedEffectiveAt}
          ELSE ${effectiveAt} END`,
        updatedAt: new Date(),
      },
    })
    .returning({
      retentionDays: auditRetentionPolicies.retentionDays,
      lastCleanupAt: auditRetentionPolicies.lastCleanupAt,
      pendingRetentionDays: auditRetentionPolicies.pendingRetentionDays,
      pendingEffectiveAt: auditRetentionPolicies.pendingEffectiveAt,
      reductionScheduled: sql<boolean>`(${auditRetentionPolicies.pendingEffectiveAt} IS NOT DISTINCT FROM ${effectiveAt}
        AND ${auditRetentionPolicies.pendingRetentionDays} IS NOT NULL)`,
    });

  const row = saved!;
  if (row.reductionScheduled && row.pendingRetentionDays != null && row.pendingEffectiveAt) {
    const notice = {
      stage: 'scheduled' as const,
      orgId,
      previousRetentionDays: row.retentionDays,
      retentionDays: row.pendingRetentionDays,
      effectiveAt: new Date(row.pendingEffectiveAt),
      requestedByEmail: opts.requestedBy?.email ?? null,
    };
    runAfterDbContextCommit('audit-retention.reduction-notice', () => notifyAuditRetentionReduction(notice));
  }
  return toPolicy(orgId, row);
}
