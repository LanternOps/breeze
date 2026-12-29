/**
 * Request records for organization erasure and merge jobs.
 *
 * An erasure or a merge runs in a background job, and the job's payload lives
 * in the queue. The payload is not authority: the request that asked for the
 * operation is a row in `org_job_requests`, written by the producer after its
 * own checks passed, and the job carries only the row's id. The worker claims
 * the row (`claimOrgJobRequest`) before any destructive step and takes the
 * requester from the row.
 *
 * Producers and the request each writes:
 *   - POST /admin/tenant-erasure        platform_admin   requester = the admin
 *   - POST /organizations/:id/merge     org_merge        requester = the user
 *   - merge job, after the merge commits merge_shell    requester = merge requester
 *   - offboarding sweeper               merge_shell / archive_purge /
 *                                       evidence_hold_release, no requester,
 *                                       chosen from the organizations row
 *
 * Every write here commits in its own system transaction before it returns,
 * on purpose: the producer enqueues the job right after, and a row still
 * inside the caller's uncommitted request transaction would be invisible to a
 * worker that picks the job up first. The table is system-only (forced RLS),
 * so a tenant-scoped request context could not write it anyway.
 */
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { users } from '../db/schema/users';
import {
  orgJobRequests,
  type OrgJobRequestBasis,
  type OrgJobRequestKind,
  type OrgJobRequestOutcome,
} from '../db/schema/orgJobRequests';

/** How long a request stays claimable. Covers a long queue behind one-at-a-time erasures. */
export const ORG_JOB_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long after its first claim the claiming job id may claim the row again.
 * The only legitimate re-run of an erasure or merge job is BullMQ's
 * stalled-job recovery (both queues run `attempts: 1`), which picks the job up
 * again within minutes of the worker that held it going away. An erasure of a
 * large tenant runs for minutes and a merge is one transaction, so six hours
 * covers the longest honest run plus a re-run after a worker outage. After the
 * window a row that was never closed (its worker died and nothing re-ran it)
 * is dead: the same job id cannot revive it, and asking again needs a new row.
 */
export const ORG_JOB_REQUEST_CLAIM_WINDOW_SECONDS = 6 * 60 * 60;

export type OrgJobRequest = typeof orgJobRequests.$inferSelect;

export interface CreateOrgJobRequestInput {
  kind: OrgJobRequestKind;
  subjectOrgId: string;
  survivorOrgId?: string | null;
  subjectPartnerId?: string | null;
  requestedBy?: string | null;
  basis: OrgJobRequestBasis;
  confirmation?: string | null;
  ttlMs?: number;
}

function inOwnSystemTransaction<T>(fn: () => Promise<T>, label: string): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, label));
}

/** Write one request and commit it. Throws when the row violates the table's shape checks. */
export async function createOrgJobRequest(input: CreateOrgJobRequestInput): Promise<OrgJobRequest> {
  const ttlMs = input.ttlMs ?? ORG_JOB_REQUEST_TTL_MS;
  const [row] = await inOwnSystemTransaction(() => db
    .insert(orgJobRequests)
    .values({
      kind: input.kind,
      subjectOrgId: input.subjectOrgId,
      survivorOrgId: input.survivorOrgId ?? null,
      subjectPartnerId: input.subjectPartnerId ?? null,
      requestedBy: input.requestedBy ?? null,
      basis: input.basis,
      confirmation: input.confirmation ?? null,
      expiresAt: sql`now() + make_interval(secs => ${Math.max(1, Math.floor(ttlMs / 1000))})`,
    })
    .returning(), 'orgJobRequests.create');
  if (!row) throw new Error('org job request insert returned no row');
  return row;
}

/**
 * A system-initiated erasure request (no requester). The sweeper calls this
 * every pass for an organization whose database state calls for erasure, so
 * an unclaimed, unexpired request for the same organization and basis is
 * re-used rather than a new one written each time.
 */
export async function ensureSystemErasureRequest(
  subjectOrgId: string,
  basis: Exclude<OrgJobRequestBasis, 'platform_admin' | 'org_merge'>,
  requestedBy: string | null = null,
): Promise<OrgJobRequest> {
  const [existing] = await inOwnSystemTransaction(() => db
    .select()
    .from(orgJobRequests)
    .where(and(
      eq(orgJobRequests.kind, 'tenant_erasure'),
      eq(orgJobRequests.subjectOrgId, subjectOrgId),
      eq(orgJobRequests.basis, basis),
      requestedBy ? eq(orgJobRequests.requestedBy, requestedBy) : isNull(orgJobRequests.requestedBy),
      isNull(orgJobRequests.claimedAt),
      gt(orgJobRequests.expiresAt, sql`now() + interval '1 hour'`),
    ))
    .limit(1), 'orgJobRequests.findSystem');
  if (existing) return existing;
  return createOrgJobRequest({ kind: 'tenant_erasure', subjectOrgId, basis, requestedBy });
}

export interface ClaimOrgJobRequestInput {
  requestId: string | null | undefined;
  kind: OrgJobRequestKind;
  subjectOrgId: string;
  /** Merge only: must equal the row's survivor. */
  survivorOrgId?: string | null;
  /** Merge only: must equal the row's partner. */
  subjectPartnerId?: string | null;
  /** The queue job id; a later run of the same job re-uses its own claim. */
  jobId: string;
}

export type ClaimOrgJobRequestResult =
  | { ok: true; request: OrgJobRequest }
  | { ok: false; reason: 'not_claimable' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Claim a request in one UPDATE. Succeeds only when the row exists, is of this
 * kind, names exactly this organization (and survivor and partner for a
 * merge), is not closed, and is either unclaimed and unexpired or claimed by
 * this same job within the claim window (`ORG_JOB_REQUEST_CLAIM_WINDOW_SECONDS`
 * after the first claim). Two workers racing for one row: the row lock makes
 * the second UPDATE re-check after the first commits, so exactly one wins.
 * The reason is deliberately not broken down further for the caller.
 */
export async function claimOrgJobRequest(input: ClaimOrgJobRequestInput): Promise<ClaimOrgJobRequestResult> {
  if (!input.requestId || !UUID_RE.test(input.requestId) || !UUID_RE.test(input.subjectOrgId)) {
    return { ok: false, reason: 'not_claimable' };
  }
  if (input.kind === 'org_merge'
    && (!input.survivorOrgId || !input.subjectPartnerId
      || !UUID_RE.test(input.survivorOrgId) || !UUID_RE.test(input.subjectPartnerId))) {
    return { ok: false, reason: 'not_claimable' };
  }
  const requestId = input.requestId;
  const conditions = [
    eq(orgJobRequests.id, requestId),
    eq(orgJobRequests.kind, input.kind),
    eq(orgJobRequests.subjectOrgId, input.subjectOrgId),
    isNull(orgJobRequests.closedAt),
    sql`(
      (${orgJobRequests.claimedAt} IS NULL AND ${orgJobRequests.expiresAt} > now())
      OR (${orgJobRequests.claimedByJob} = ${input.jobId}
          AND ${orgJobRequests.claimedAt} > now() - make_interval(secs => ${ORG_JOB_REQUEST_CLAIM_WINDOW_SECONDS}))
    )`,
  ];
  if (input.kind === 'org_merge') {
    conditions.push(eq(orgJobRequests.survivorOrgId, input.survivorOrgId!));
    conditions.push(eq(orgJobRequests.subjectPartnerId, input.subjectPartnerId!));
  } else {
    conditions.push(isNull(orgJobRequests.survivorOrgId));
  }
  const [row] = await inOwnSystemTransaction(() => db
    .update(orgJobRequests)
    .set({
      claimedAt: sql`COALESCE(${orgJobRequests.claimedAt}, now())`,
      claimedByJob: input.jobId,
    })
    .where(and(...conditions))
    .returning(), 'orgJobRequests.claim');
  return row ? { ok: true, request: row } : { ok: false, reason: 'not_claimable' };
}

/**
 * Close a claimed request with how the job ended: `completed`, `refused`
 * (a guard said no) or `failed` (the destructive step threw). Only the job
 * holding the claim can close it. A closed request is never claimable again,
 * not even by its own job, so asking again always needs a new request row and,
 * for a person's request, a new confirmation. The typed confirmation text is
 * cleared here: the audit log keeps what an operator needs afterwards.
 * `reason` is a short code, never an error message.
 */
export async function closeOrgJobRequest(
  requestId: string,
  jobId: string,
  outcome: OrgJobRequestOutcome,
  reason: string | null = null,
): Promise<void> {
  await inOwnSystemTransaction(() => db
    .update(orgJobRequests)
    .set({
      closedAt: sql`now()`,
      outcome,
      outcomeReason: reason ? reason.slice(0, 64) : null,
      confirmation: null,
    })
    .where(and(
      eq(orgJobRequests.id, requestId),
      eq(orgJobRequests.claimedByJob, jobId),
      isNull(orgJobRequests.closedAt),
    )), 'orgJobRequests.close');
}

/**
 * Clear the typed confirmation from requests that can never run: never
 * claimed and past their expiry, or claimed and past the claim window without
 * closing (the worker that held them died and nothing re-ran them). A closed
 * request already has it cleared. The offboarding sweep calls this every
 * pass. Returns the number of rows cleared.
 */
export async function clearLapsedOrgJobRequestConfirmations(): Promise<number> {
  const rows = await inOwnSystemTransaction(() => db
    .update(orgJobRequests)
    .set({ confirmation: null })
    .where(and(
      isNull(orgJobRequests.closedAt),
      sql`${orgJobRequests.confirmation} IS NOT NULL`,
      sql`(
        (${orgJobRequests.claimedAt} IS NULL AND ${orgJobRequests.expiresAt} <= now())
        OR ${orgJobRequests.claimedAt} <= now() - make_interval(secs => ${ORG_JOB_REQUEST_CLAIM_WINDOW_SECONDS})
      )`,
    ))
    .returning({ id: orgJobRequests.id }), 'orgJobRequests.clearLapsedConfirmations');
  return rows.length;
}

/** The requester's current e-mail, for audit attribution. Null when the user row is gone. */
export async function requesterEmail(userId: string): Promise<string | null> {
  const [row] = await inOwnSystemTransaction(() => db
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1), 'orgJobRequests.requesterEmail');
  return row?.email ?? null;
}
