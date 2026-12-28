import { and, asc, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import { isEdrStateConfirmedAction, type EdrActionKey, type EdrActionStatus } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { edrActions, edrConnections, edrTenants } from '../../db/schema';
import { createAuditLogAsync } from '../auditService';
import { buildEdrAdapterContext } from './context';
import { decryptEdrSecret } from './credentials';
import { getEdrProvider } from './registry';
import { EdrProviderRequestError } from './types';
import type { EdrActionRequest, EdrAdapterContext, EdrProviderAdapter, EdrReconcileVerdict } from './types';

/*
 * `sync-action-status` (W03, #8167): settles `edr_actions` rows that
 * `dispatchEdrAction` left open — a vendor task still running (`submitted`),
 * or a request whose outcome never came back (`queued`, typically
 * `dispatch_outcome_unknown`, or a crash between insert and vendor call).
 *
 * NEVER RE-SENDS. This file has no path to the adapter send method (pinned by
 * edrActions.chokepoint.contract.test.ts): a `queued` row is settled only from
 * READ-ONLY vendor state (`reconcileAction`), and if that cannot tell, the row
 * is failed for a human to re-issue after a give-up window. A row a remap
 * detached gets only that give-up (`detached_unsettled`), never a vendor read.
 *
 * Three phases, as the sync job: short system tx to load; vendor reads with no
 * DB context; short system tx with compare-and-set writes (a concurrent
 * dispatch outcome write wins).
 *
 * An isolate / un-isolate the vendor ACCEPTED stays `submitted` (#12789): it
 * succeeds only when a LIVE read of the endpoint (`reconcileAction`, taken
 * here, so after the request by construction) shows the requested isolation
 * state, and fails as `isolation_unconfirmed` if none does within the
 * submitted timeout. Stored inventory is never the evidence: a sync stamps
 * `last_inventory_sync_at` when it WRITES, but read the vendor earlier, so a
 * sync that read before the request and wrote after it would speak for a
 * state the request never saw.
 *
 * Every open row is checked each run, not only the oldest page (#12789
 * review): rows are taken least recently checked first (`updated_at`, which a
 * check stamps on a row it leaves open), page by page, until none is left or
 * the run budget is spent. The budget is checked before each row, not only
 * between pages (#12809): one slow vendor read (a 30 s timeout, a rate-limit
 * pause) must not stretch a page of 50 into most of an hour. A run always
 * finishes the row in progress and reads at least one row, then stops; the
 * rows it did not reach are not stamped, so they lead the next run.
 *
 * A connection-wide vendor failure (`EdrProviderRequestError` with scope
 * `connection`: key rejected, rate limited, request budget spent) ends the
 * run instead of repeating the same failure for every row (#12809). The row
 * whose read failed gets the outcome a failed read always gets; the rows
 * behind it are left untouched and unstamped, so they lead the next run. No
 * row is given up on without a read attempt of its own: under a lasting
 * outage each run still makes one real attempt, on the row at the front.
 */

/** A queued row this young may still be mid-dispatch in a request. */
export const EDR_ACTION_UNKNOWN_GRACE_MS = 120_000;
/** A queued row whose vendor state stays unknowable this long is failed for a human to re-issue. */
export const EDR_ACTION_UNKNOWN_GIVEUP_MS = 30 * 60_000;
/** A submitted vendor task (or an isolation inventory never confirmed) still pending this long is failed. */
export const EDR_ACTION_SUBMITTED_TIMEOUT_MS = 24 * 3600_000;
const BATCH = 50;
/** Wall-clock budget for one run's pages (the job lock is 5 min; the tick is 5 min). */
export const EDR_ACTION_STATUS_RUN_BUDGET_MS = 120_000;
const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000000';

interface OpenRow {
  id: string;
  orgId: string;
  tenantId: string | null;
  action: EdrActionKey;
  status: EdrActionStatus;
  vendorActionId: string | null;
  payload: Record<string, unknown> | null;
  requestedAt: Date;
  submittedAt: Date | null;
  requestedBy: string | null;
  detachedAt: Date | null;
  endpointId: string | null;
}

interface Settlement {
  id: string;
  orgId: string;
  observed: EdrActionStatus;
  status: 'succeeded' | 'failed';
  error: string | null;
  requestedBy: string | null;
  confirmedBy?: 'vendor_read';
}

/** Rebuild the vendor request from the ledger row (`payload.target` was written by dispatch). */
export function requestFromRow(row: Pick<OpenRow, 'action' | 'payload'>): EdrActionRequest | null {
  const target = row.payload?.target as Record<string, unknown> | undefined;
  if (!target || typeof target.kind !== 'string') return null;
  return { action: row.action, target } as EdrActionRequest;
}

const ms = (d: Date | string | null): number | null => (d ? new Date(d).getTime() : null);

/** State one run carries across its pages. */
interface RunState {
  connectionId: string;
  /** Epoch ms after which no new row is started. */
  deadline: number;
  /** Rows reached in this run: each is read at most once, even if its stamp did not land. */
  seen: Set<string>;
  /** Set when the budget stopped the run before a row. */
  outOfTime: boolean;
  /** Set by the first connection-wide vendor failure: the run ends after that row. */
  vendorDown: boolean;
}

/**
 * One vendor read. `undefined` when it failed, or when an earlier read of the
 * same row already found the connection down; the caller treats that as "the
 * vendor did not say".
 */
async function readVendor<T>(run: RunState, actionId: string, op: string, read: () => Promise<T>): Promise<T | undefined> {
  if (run.vendorDown) return undefined;
  try {
    return await read();
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    const detail = {
      code: typeof code === 'string' ? code : undefined,
      message: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
    };
    if (err instanceof EdrProviderRequestError && err.scope === 'connection') {
      run.vendorDown = true;
      console.warn(
        `[EdrActionStatus] connection ${run.connectionId}: ${op} failed for action ${actionId} with a connection-wide error; ending this run, the remaining rows lead the next one`,
        detail,
      );
      return undefined;
    }
    // The row stays as it is, but an outage must be visible.
    console.warn(`[EdrActionStatus] ${op} failed for action ${actionId}; left unchanged`, detail);
    return undefined;
  }
}

async function settleOne(
  run: RunState,
  adapter: EdrProviderAdapter,
  ctx: EdrAdapterContext,
  tenant: { vendorTenantId: string; apiHost: string | null } | undefined,
  row: OpenRow,
  now: Date,
): Promise<Omit<Settlement, 'id' | 'orgId' | 'observed' | 'requestedBy'> | null> {
  const age = now.getTime() - (ms(row.requestedAt) ?? now.getTime());

  // A remap detached this row (mapping.ts): its tenant link is gone, so the
  // vendor is not read. It only gets the time-based give-up, for a human to
  // re-issue against the new mapping.
  if (row.detachedAt) {
    return age > EDR_ACTION_UNKNOWN_GIVEUP_MS ? { status: 'failed', error: 'detached_unsettled' } : null;
  }

  if (row.status === 'submitted' && isEdrStateConfirmedAction(row.action)) {
    // Accepted isolate / un-isolate: only the endpoint's state, read live now
    // (after the request), says it took effect. `not_applied` is not a failure:
    // the endpoint may be offline and apply the task when it reconnects.
    const req = requestFromRow(row);
    const reconcile = adapter.reconcileAction;
    if (req && tenant && reconcile) {
      if (await readVendor(run, row.id, 'reconcileAction', () => reconcile(ctx, tenant, req)) === 'applied') {
        return { status: 'succeeded', error: null, confirmedBy: 'vendor_read' };
      }
    }
    const submittedAge = now.getTime() - (ms(row.submittedAt) ?? ms(row.requestedAt) ?? now.getTime());
    // A vendor task id, if the vendor gave one, can only fail the row early: a
    // finished task is still not the endpoint confirming its isolation state.
    const getStatus = adapter.getActionStatus;
    const taskId = row.vendorActionId;
    if (taskId && tenant && getStatus) {
      const result = await readVendor(run, row.id, 'getActionStatus', () => getStatus(ctx, tenant, taskId));
      if (result?.status === 'failed') return { status: 'failed', error: 'vendor_task_failed' };
    }
    return submittedAge > EDR_ACTION_SUBMITTED_TIMEOUT_MS ? { status: 'failed', error: 'isolation_unconfirmed' } : null;
  }

  if (row.status === 'submitted') {
    const submittedAge = now.getTime() - (ms(row.submittedAt) ?? ms(row.requestedAt) ?? now.getTime());
    const timedOut = submittedAge > EDR_ACTION_SUBMITTED_TIMEOUT_MS;
    const getStatus = adapter.getActionStatus;
    const taskId = row.vendorActionId;
    if (!taskId || !tenant || !getStatus) {
      return timedOut ? { status: 'failed', error: 'vendor_status_timeout' } : null;
    }
    const result = await readVendor(run, row.id, 'getActionStatus', () => getStatus(ctx, tenant, taskId));
    // A failed read is transient: unchanged until the timeout (spec §4.3 terminal-vs-transient rule).
    if (!result) return timedOut ? { status: 'failed', error: 'vendor_status_timeout' } : null;
    if (result.status === 'succeeded') return { status: 'succeeded', error: null };
    if (result.status === 'failed') return { status: 'failed', error: 'vendor_task_failed' };
    return timedOut ? { status: 'failed', error: 'vendor_status_timeout' } : null;
  }

  // queued: crash or unknown outcome. Grace first — dispatch may still be in flight.
  if (age < EDR_ACTION_UNKNOWN_GRACE_MS) return null;
  const req = requestFromRow(row);
  const reconcile = adapter.reconcileAction;
  let verdict: EdrReconcileVerdict = 'unknown';
  if (req && tenant && reconcile) {
    verdict = (await readVendor(run, row.id, 'reconcileAction', () => reconcile(ctx, tenant, req))) ?? 'unknown';
  }
  if (verdict === 'applied') return { status: 'succeeded', error: 'reconciled_applied' };
  // Only `applied` settles early. "Not applied yet" is not evidence of "not
  // sent": a vendor task may be pending or the endpoint offline, and failing
  // the row early would release the in-flight slot for a duplicate request.
  if (age <= EDR_ACTION_UNKNOWN_GIVEUP_MS) return null;
  return verdict === 'not_applied'
    ? { status: 'failed', error: 'not_sent_or_rejected' }
    : { status: 'failed', error: 'outcome_unknown_reissue_manually' };
}

export async function pollEdrActionStatus(
  connectionId: string,
  now: Date,
  opts: { budgetMs?: number } = {},
): Promise<{ checked: number; settled: number }> {
  const connection = await withSystemDbAccessContext(async () => {
    const [c] = await db.select().from(edrConnections).where(eq(edrConnections.id, connectionId)).limit(1);
    return c && c.isActive ? c : null;
  }, 'edrActionStatus.connection');
  if (!connection) return { checked: 0, settled: 0 };
  const adapter = getEdrProvider(connection.provider);
  const ctx = buildEdrAdapterContext(adapter, {
    creds: decryptEdrSecret('connection_credentials', connection.id, connection.credentialsEncrypted),
    baseUrl: connection.baseUrl,
    region: connection.region,
  });

  // A row checked in this run is stamped with an `updated_at` at or after this
  // instant (phase 3), so each page reads only rows this run has not reached.
  const runStartedAt = new Date();
  const run: RunState = {
    connectionId,
    deadline: Date.now() + (opts.budgetMs ?? EDR_ACTION_STATUS_RUN_BUDGET_MS),
    seen: new Set<string>(),
    outOfTime: false,
    vendorDown: false,
  };
  let checked = 0;
  let settled = 0;
  for (;;) {
    const page = await pollPage(run, adapter, ctx, now, runStartedAt);
    checked += page.checked;
    settled += page.settled;
    if (run.outOfTime || run.vendorDown || page.loaded < BATCH || page.checked === 0 || Date.now() >= run.deadline) break;
  }
  return { checked, settled };
}

/** One page: load (system tx) -> vendor reads (no DB) -> CAS writes and check stamps (system tx). */
async function pollPage(
  run: RunState,
  adapter: EdrProviderAdapter,
  ctx: EdrAdapterContext,
  now: Date,
  runStartedAt: Date,
): Promise<{ loaded: number; checked: number; settled: number }> {
  const { connectionId, seen } = run;
  // ---- phase 1 (system tx, short) ----
  const { rows, tenants } = await withSystemDbAccessContext(async () => {
    const page = (await db
      .select({
        id: edrActions.id,
        orgId: edrActions.orgId,
        tenantId: edrActions.tenantId,
        action: edrActions.action,
        status: edrActions.status,
        vendorActionId: edrActions.vendorActionId,
        payload: edrActions.payload,
        requestedAt: edrActions.requestedAt,
        submittedAt: edrActions.submittedAt,
        requestedBy: edrActions.requestedBy,
        detachedAt: edrActions.detachedAt,
        endpointId: edrActions.endpointId,
      })
      .from(edrActions)
      .where(and(
        eq(edrActions.connectionId, connectionId),
        inArray(edrActions.status, ['queued', 'submitted']),
        // Not yet checked in this run.
        lt(edrActions.updatedAt, runStartedAt),
        // Detached rows are loaded only once past the give-up window (they get
        // nothing else), matching the sweep in edrProviderSync.ts.
        or(isNull(edrActions.detachedAt), lt(edrActions.requestedAt, new Date(now.getTime() - EDR_ACTION_UNKNOWN_GIVEUP_MS))),
      ))
      // Least recently checked first: an open row's updated_at is its last check
      // (or the dispatch write that opened it), so no row waits behind a backlog.
      .orderBy(asc(edrActions.updatedAt), asc(edrActions.id))
      .limit(BATCH)) as OpenRow[];
    const tenantIds = [...new Set(page.map((r) => r.tenantId).filter((t): t is string => !!t))];
    const tenantRows = tenantIds.length === 0 ? [] : await db
      .select({ id: edrTenants.id, vendorTenantId: edrTenants.vendorTenantId, apiHost: edrTenants.apiHost })
      .from(edrTenants)
      .where(inArray(edrTenants.id, tenantIds));
    return { rows: page, tenants: new Map(tenantRows.map((t) => [t.id, t])) };
  }, 'edrActionStatus.load');
  const loaded = rows.length;
  const fresh = rows.filter((r) => !seen.has(r.id));
  if (fresh.length === 0) return { loaded, checked: 0, settled: 0 };

  // ---- phase 2 (vendor reads, NO DB) ----
  // Only the rows actually reached are marked seen and stamped below.
  const visited: OpenRow[] = [];
  const settlements: Settlement[] = await runOutsideDbContext(async () => {
    const out: Settlement[] = [];
    for (const row of fresh) {
      // The budget is checked before each row. The first row of a run always
      // goes, so a run whose budget is already spent still makes progress.
      if (seen.size > 0 && Date.now() >= run.deadline) {
        run.outOfTime = true;
        console.warn(`[EdrActionStatus] connection ${connectionId}: run budget spent after ${seen.size} rows; the rows not reached lead the next run`);
        break;
      }
      seen.add(row.id);
      visited.push(row);
      const t = row.tenantId ? tenants.get(row.tenantId) : undefined;
      const s = await settleOne(run, adapter, ctx, t && { vendorTenantId: t.vendorTenantId, apiHost: t.apiHost }, row, now);
      if (s) out.push({ ...s, id: row.id, orgId: row.orgId, observed: row.status, requestedBy: row.requestedBy });
      // A connection-wide failure: the rows behind this one are not read.
      if (run.vendorDown) break;
    }
    return out;
  });
  if (visited.length === 0) return { loaded, checked: 0, settled: 0 };

  // ---- phase 3 (system tx, CAS) ----
  const settledRows = await withSystemDbAccessContext(async () => {
    const won: Settlement[] = [];
    for (const s of settlements) {
      const at = new Date();
      const updated = await db.update(edrActions)
        .set({ status: s.status, error: s.error, completedAt: at, updatedAt: at })
        .where(and(eq(edrActions.id, s.id), eq(edrActions.status, s.observed)))
        .returning({ id: edrActions.id });
      if (updated.length > 0) won.push(s);
    }
    // Stamp the rows left open as checked, so the next page and the next run
    // reach the rows behind them. Only rows this run reached (the rest keep
    // their place at the front) and only still-open ones: a concurrent outcome
    // write owns a row it settled.
    const settledIds = new Set(settlements.map((s) => s.id));
    const stillOpen = visited.filter((r) => !settledIds.has(r.id)).map((r) => r.id);
    if (stillOpen.length > 0) {
      await db.update(edrActions)
        .set({ updatedAt: new Date() })
        .where(and(inArray(edrActions.id, stillOpen), inArray(edrActions.status, ['queued', 'submitted'])))
        .returning({ id: edrActions.id });
    }
    return won;
  }, 'edrActionStatus.settle');

  for (const s of settledRows) {
    void createAuditLogAsync({
      orgId: s.orgId,
      actorType: 'system',
      actorId: SYSTEM_ACTOR_ID,
      action: `edr.action.${s.status}`,
      resourceType: 'edr_action',
      resourceId: s.id,
      details: {
        reconciled: true,
        error: s.error,
        requestedBy: s.requestedBy,
        connectionId,
        ...(s.confirmedBy ? { confirmedBy: s.confirmedBy } : {}),
      },
      result: s.status === 'succeeded' ? 'success' : 'failure',
      initiatedBy: 'automation',
    });
  }
  return { loaded, checked: visited.length, settled: settledRows.length };
}
