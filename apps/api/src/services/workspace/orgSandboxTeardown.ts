/**
 * Destroy every live AI workspace sandbox of one organization.
 *
 * Tenant erasure deletes `ai_run_workspaces` rows, and the workspace reaper
 * finds sandboxes only through those rows (`provider_ref`). Erasing the rows
 * first would leave each live sandbox running, with nothing in Breeze able to
 * reach it, until its provider-side deadline. So the erasure walk calls this
 * before it deletes anything, and stops before the `ai_run_workspaces` step
 * while `countOrgSandboxesPendingDestroy` finds one it could not destroy.
 *
 * Per sandbox: a destroy that succeeds marks the row destroyed and records the
 * usage it reports, as the reaper does. A destroy that fails marks the row
 * `destroy_failed` and starts the back-off clock the reaper applies
 * (destroyRetryPolicy.ts), so the reaper and a later erasure can retry it.
 * The attempt is not counted: the ceiling counts the reaper's own attempts
 * only, so requesting the erasure again and again (during a provider outage,
 * say) cannot use it up and leave a running sandbox with no retry. Each
 * database read and write is its own short system transaction; the vendor
 * calls run outside any transaction.
 */
import { sql } from 'drizzle-orm';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import type { AiWorkspaceBackend, AiWorkspaceRegion } from '../../db/schema/aiWorkspace';
import { calculateComputeCents } from '../aiComputePricing';
import { captureException } from '../sentry';
import { MAX_DESTROY_ATTEMPTS } from './destroyRetryPolicy';
import { getSandboxBackendByName } from './sandboxBackend';

type LiveWorkspaceRow = {
  id: string;
  backend: AiWorkspaceBackend;
  provider_ref: string;
  region: AiWorkspaceRegion;
  status: string;
  created_at: string | Date;
};

function rowsOf<T>(result: unknown): T[] {
  const maybe = result as { rows?: T[] } | T[];
  const rows = Array.isArray(maybe) ? maybe : maybe?.rows;
  return Array.isArray(rows) ? rows : [];
}

function inSystemContext<T>(label: string, fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, label));
}

/**
 * The org's sandboxes still to destroy: not destroyed, and not past the
 * destroy attempt ceiling. Only the reaper counts attempts, and it claims a
 * row only after its deadline, so a row past the ceiling was abandoned and
 * reported by the reaper after its provider deadline had stopped it.
 */
const pendingDestroy = (orgId: string) => sql`
  org_id = ${orgId}::uuid
  AND status <> 'destroyed'
  AND destroy_attempts < ${MAX_DESTROY_ATTEMPTS}
`;

/**
 * Tries every sandbox of the org that is not destroyed, a row past the
 * attempt ceiling included (one more try costs nothing; only the pending
 * count below ignores it). A row still `creating` is skipped: it holds only
 * the `(creating)` placeholder ref, so a destroy could not reach its sandbox.
 * It stays in the pending count, so the erasure stops before deleting it.
 */
export async function destroyOrgLiveSandboxes(
  orgId: string,
  /** Throws, in the transaction that lists the sandboxes, when the erasure may not go on. */
  mayDestroy?: (tx: Pick<typeof db, 'execute'>) => Promise<void>,
): Promise<{ destroyed: number; failed: number }> {
  const rows = rowsOf<LiveWorkspaceRow>(await inSystemContext('orgSandboxTeardown.select', async () => {
    await mayDestroy?.(db);
    return db.execute(sql`
    SELECT id, backend, provider_ref, region, status, created_at
    FROM ai_run_workspaces
    WHERE org_id = ${orgId}::uuid
      AND status <> 'destroyed'
      AND status <> 'creating'
  `);
  }));

  let destroyed = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      // Idempotent: a sandbox already stopped by its deadline, or by the
      // reaper at the same moment, counts as destroyed.
      const backend = getSandboxBackendByName(row.backend);
      const usage = await backend.destroy({
        backend: row.backend,
        providerRef: row.provider_ref,
        region: row.region,
        createdAt: new Date(row.created_at),
      });
      let computeCents: number | null = null;
      if (usage) {
        try {
          computeCents = calculateComputeCents(row.backend, usage, usage.memAllocatedMb / 1024);
        } catch (priceErr) {
          console.error(`[OrgSandboxTeardown] pricing failed for workspace ${row.id}:`, priceErr);
        }
      }
      // Same usage columns as the reaper's destroy: the run's compute is read
      // from here until the erasure walk deletes the row. Only while the row
      // still has the status and ref that were destroyed: a row that moved on
      // in between (another ref, or the reaper's claim) is left as it is.
      await inSystemContext('orgSandboxTeardown.markDestroyed', () => db.execute(sql`
        UPDATE ai_run_workspaces
        SET status = 'destroyed',
            destroyed_at = now(),
            cpu_ms = ${usage?.cpuMs ?? null},
            wall_ms = ${usage?.wallMs ?? null},
            mem_allocated_mb = ${usage?.memAllocatedMb ?? null},
            compute_cents = ${computeCents},
            last_error = ${usage ? null : 'usage unrecoverable — settle at reservation'}
        WHERE id = ${row.id}::uuid
          AND status = ${row.status}
          AND provider_ref = ${row.provider_ref}
      `));
      destroyed += 1;
    } catch (err) {
      failed += 1;
      const message = err instanceof Error ? err.message : String(err);
      // Keep the handle: the row stays, marked for the reaper's retry, with
      // the back-off clock started. The attempt count is left to the reaper.
      await inSystemContext('orgSandboxTeardown.markFailed', () => db.execute(sql`
        UPDATE ai_run_workspaces
        SET status = 'destroy_failed',
            destroying_since = now(),
            last_error = ${message.slice(0, 2000)}
        WHERE id = ${row.id}::uuid
          AND status <> 'destroyed'
      `)).catch((updateErr: unknown) => {
        console.error(`[OrgSandboxTeardown] failed to record destroy_failed for workspace ${row.id}:`, updateErr);
      });
      console.error(
        `[OrgSandboxTeardown] destroy failed for workspace ${row.id} (${row.backend}) of org ${orgId} during erasure; `
          + 'the row is kept for the reaper and the erasure stops before deleting it',
        err,
      );
      captureException(err instanceof Error ? err : new Error(message), undefined, {
        job: 'tenantErasure',
        backend: row.backend,
        region: row.region,
      });
    }
  }
  return { destroyed, failed };
}

/** How many of the org's sandboxes are still to destroy (see `pendingDestroy`). */
export async function countOrgSandboxesPendingDestroy(orgId: string): Promise<number> {
  const rows = rowsOf<{ n: number | string }>(await inSystemContext('orgSandboxTeardown.pending', () => db.execute(sql`
    SELECT count(*)::int AS n
    FROM ai_run_workspaces
    WHERE ${pendingDestroy(orgId)}
  `)));
  const n = Number(rows[0]?.n);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`[OrgSandboxTeardown] pending sandbox count for org ${orgId} came back unreadable`);
  }
  return n;
}
