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
 * An erasure is claimed once and never taken up again: a run that ended without
 * a record cannot be told from one whose worker died, and the first may have
 * been refused. It is closed and shown once it is silent (`closeLapsedErasures`).
 * A person confirms again; the system writes a new request of its own.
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
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { organizations, orgMergeEvents } from '../db/schema/orgs';
import { users } from '../db/schema/users';
import { pgErrorCode } from '../utils/pgErrors';
import { ANONYMOUS_ACTOR_ID } from './auditEvents';
import { EVIDENCE_HOLD_SCOPED_ERASURE_KEY } from './orgEvidenceHold';
import { insertAuditLogInTransaction, type CreateAuditLogParams } from './auditService';
import {
  orgJobRequests,
  type OrgJobRequestBasis,
  type OrgJobRequestKind,
  type OrgJobRequestOutcome,
} from '../db/schema/orgJobRequests';

/** How long a request stays claimable. Covers a long queue behind one-at-a-time erasures. */
export const ORG_JOB_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long after its first claim a merge job may claim its row again. The only
 * legitimate re-run is BullMQ's stalled-job recovery (the queue runs
 * `attempts: 1`), which picks the job up again within minutes of the worker
 * that held it going away. A merge is one transaction, so a re-run starts from
 * an unmerged pair. After the window a row that was never closed is dead: the
 * same job id cannot revive it, and asking again needs a new row.
 *
 * Also how long an erasure that writes no sign of life at all, one that a
 * worker of an earlier version began, is taken to be running.
 */
export const ORG_JOB_REQUEST_CLAIM_WINDOW_SECONDS = 6 * 60 * 60;

/**
 * An erasure that gave no sign of life for this long is taken for dead. The
 * erasure writes one every minute and before each step (erasurePulse.ts).
 */
export const ERASURE_SILENCE_SECONDS = 30 * 60;

/** No sign of life of the erasure that holds the claim. */
const silent = () => sql`CASE WHEN ${orgJobRequests.aliveAt} IS NULL
  THEN ${orgJobRequests.claimedAt} <= now() - make_interval(secs => ${ORG_JOB_REQUEST_CLAIM_WINDOW_SECONDS})
  ELSE ${orgJobRequests.aliveAt} <= now() - make_interval(secs => ${ERASURE_SILENCE_SECONDS}) END`;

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

/** The organization is locked by another operation, such as a merge that is about to end. */
export class OrganizationBusyError extends Error {
  constructor(organizationId: string) {
    super(`Organization ${organizationId} is being changed by another operation`);
    this.name = 'OrganizationBusyError';
  }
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

/** Every merge into or out of the organization whose event is later than `since`. */
const mergedSince = (orgId: string, since: Date) => and(mergesOf(orgId), gt(orgMergeEvents.createdAt, since));
const mergesOf = (orgId: string) => or(eq(orgMergeEvents.survivorOrgId, orgId), eq(orgMergeEvents.loserOrgId, orgId));

/**
 * The merges into or out of the organization that have ended. Read it before
 * the organization itself, for `mergesSeen` of a confirmation. Reads in the
 * caller's system context.
 */
export const knownMergeIds = async (orgId: string): Promise<string[]> =>
  (await db.select({ id: orgMergeEvents.id }).from(orgMergeEvents).where(mergesOf(orgId))).map(({ id }) => id);

/** A short lock, such as that of an AI budget reservation, is over by then; a merge usually is not. */
const BUSY_RETRY_WAITS_MS = [100, 200, 400, 800];

interface ConfirmedErasureInput {
  subjectOrgId: string;
  subjectPartnerId: string;
  requestedBy: string;
  confirmation: string;
}

export interface ConfirmedErasure {
  request: OrgJobRequest;
  /** An open request that no job has begun was there already: it is that one, and no second one was written. */
  existing: boolean;
}

/**
 * The erasure of an organization that a person has just confirmed. Written
 * under the row lock that a merge takes, and stamped with the time of the
 * insert: every merge into or out of the organization then lies either wholly
 * before the confirmation or wholly after it, where `adminErasureRefusal` finds
 * it. `audit` is written in the same transaction, so that no erasure is accepted
 * without its record.
 *
 * Throws OrganizationBusyError when the row stays locked for about 1.5 seconds,
 * or when a merge ended that is not among `mergesSeen`, what `knownMergeIds`
 * said before the caller looked at the organization: the person confirmed what
 * was there before it. The time of the merge event does not tell, because it is
 * earlier than the merge's commit.
 */
export async function createConfirmedErasureRequest(
  { mergesSeen, ...input }: ConfirmedErasureInput & { mergesSeen: string[] },
  audit: (confirmed: ConfirmedErasure) => CreateAuditLogParams[],
): Promise<ConfirmedErasure> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await inOwnSystemTransaction(async () => {
        await db.select({ id: organizations.id }).from(organizations)
          .where(eq(organizations.id, input.subjectOrgId)).for('share', { noWait: true });
        const merged = (await knownMergeIds(input.subjectOrgId)).some((id) => !mergesSeen.includes(id));
        if (merged) throw new OrganizationBusyError(input.subjectOrgId);
        // Two confirmations at once: the second one finds the request of the first.
        await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`erasure-confirmed:${input.subjectOrgId}`}, 0))`);
        const open = await reusableConfirmedErasure(input);
        const confirmed = open ? { request: open, existing: true } : { request: await insertConfirmedErasure(input), existing: false };
        for (const row of audit(confirmed)) await insertAuditLogInTransaction(db, row);
        return confirmed;
      }, 'orgJobRequests.createConfirmedErasure');
    } catch (error) {
      if (pgErrorCode(error) !== '55P03') throw error;
      const wait = BUSY_RETRY_WAITS_MS[attempt];
      if (wait === undefined) throw new OrganizationBusyError(input.subjectOrgId);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

async function insertConfirmedErasure(input: ConfirmedErasureInput): Promise<OrgJobRequest> {
  const [row] = await db.insert(orgJobRequests).values({
    ...input,
    kind: 'tenant_erasure',
    basis: 'platform_admin',
    createdAt: sql`clock_timestamp()`,
    expiresAt: sql`clock_timestamp() + make_interval(secs => ${ORG_JOB_REQUEST_TTL_MS / 1000})`,
  }).returning();
  if (!row) throw new Error('org job request insert returned no row');
  return row;
}

/**
 * The open request of this organization that no job has begun, if it would still
 * be carried out. One that would be refused (the organization changed since, or
 * the person who confirmed it may no longer) is closed, so that the new
 * confirmation counts.
 */
async function reusableConfirmedErasure(input: ConfirmedErasureInput): Promise<OrgJobRequest | null> {
  const [open] = await db.select().from(orgJobRequests).where(and(
    eq(orgJobRequests.subjectOrgId, input.subjectOrgId),
    openAdminErasure(),
    isNull(orgJobRequests.claimedAt),
    gt(orgJobRequests.expiresAt, sql`now()`),
  )).orderBy(asc(orgJobRequests.createdAt)).limit(1).for('update');
  if (!open) return null;
  const [merged] = await db.select({ id: orgMergeEvents.id }).from(orgMergeEvents)
    .where(mergedSince(input.subjectOrgId, open.createdAt)).limit(1);
  const [requester] = await db.select({ isPlatformAdmin: users.isPlatformAdmin, status: users.status }).from(users)
    .where(eq(users.id, open.requestedBy!)).limit(1);
  if (!merged && open.subjectPartnerId === input.subjectPartnerId && requester?.isPlatformAdmin && requester.status === 'active') return open;
  await closeUnbegun(eq(orgJobRequests.id, open.id), 'superseded');
  return null;
}

/** Closes requests that no job has begun. A claim that is being made at this moment is waited for, and wins. */
async function closeUnbegun(which: SQL | undefined, reason: 'withdrawn' | 'superseded') {
  return db.update(orgJobRequests).set({
    closedAt: sql`now()`,
    outcome: 'refused',
    outcomeReason: reason,
    // A closed row names who closed it.
    claimedAt: sql`now()`,
    claimedByJob: reason,
    confirmation: null,
  }).where(and(which, isNull(orgJobRequests.closedAt), isNull(orgJobRequests.claimedAt)))
    .returning({ id: orgJobRequests.id, requestedBy: orgJobRequests.requestedBy, createdAt: orgJobRequests.createdAt });
}

export interface ErasureWithdrawal {
  withdrawn: Array<Pick<OrgJobRequest, 'id' | 'requestedBy' | 'createdAt'>>;
  /** An erasure of the organization has begun and has not ended. Nothing can call it back. */
  begun: boolean;
  /** An earlier erasure was interrupted: part of the organization may be gone, whatever these requests did. */
  partlyErased: boolean;
}

/** Ends of a failed erasure that are known to have deleted nothing. */
const FAILED_BEFORE_DELETE = ['erasure_error:before_delete', 'erasure_error:fix_memory_mark'];

/**
 * Whether an earlier erasure of this organization stopped where it may have
 * deleted a part of it. In doubt it did. Reads in the caller's system context.
 */
async function mayBePartlyErased(organizationId: string): Promise<boolean> {
  const rows = await db.select({ id: orgJobRequests.id }).from(orgJobRequests).where(and(
    eq(orgJobRequests.kind, 'tenant_erasure'),
    eq(orgJobRequests.subjectOrgId, organizationId),
    eq(orgJobRequests.outcome, 'failed'),
    or(isNull(orgJobRequests.outcomeReason), notInArray(orgJobRequests.outcomeReason, FAILED_BEFORE_DELETE)),
  )).limit(1);
  return rows.length > 0;
}

/** What a request that deleted nothing itself may say about the organization. */
export async function nothingDeletedNote(organizationId: string): Promise<string> {
  const partly = await inOwnSystemTransaction(() => mayBePartlyErased(organizationId), 'orgJobRequests.nothingDeletedNote');
  return partly
    ? 'this request deleted nothing, but an earlier erasure was interrupted: the organization may be partly erased'
    : 'nothing was deleted';
}

/**
 * Withdraws the erasures of an organization that have not begun, with an audit
 * row each. Runs in the caller's system transaction: a restore that fails
 * withdraws nothing. A caller that also locks the organization does so first,
 * as `adminErasureRefusal` does.
 */
export async function withdrawErasures(
  organizationId: string,
  by: { actorId: string | null; actorEmail?: string; why: 'withdrawn_by_admin' | 'organization_restored'; ipAddress?: string; userAgent?: string },
): Promise<ErasureWithdrawal> {
  const withdrawn = await closeUnbegun(and(
    eq(orgJobRequests.kind, 'tenant_erasure'), eq(orgJobRequests.subjectOrgId, organizationId),
    // The system's own requests follow from the state of the organization and would be written again.
    // A restore changes that state.
    by.why === 'organization_restored' ? undefined : eq(orgJobRequests.basis, 'platform_admin'),
  ), 'withdrawn');
  for (const request of withdrawn) {
    await insertAuditLogInTransaction(db, {
      orgId: null,
      actorType: by.actorId ? 'user' : 'system',
      actorId: by.actorId ?? ANONYMOUS_ACTOR_ID,
      actorEmail: by.actorEmail,
      action: 'tenant.erasure.withdrawn',
      resourceType: 'organization',
      resourceId: organizationId,
      details: { requestId: request.id, requestedBy: request.requestedBy, requestedAt: request.createdAt.toISOString(), why: by.why },
      ipAddress: by.ipAddress,
      userAgent: by.userAgent,
      result: 'success',
    });
  }
  return { withdrawn, begun: await erasureHasBegun([organizationId]), partlyErased: await mayBePartlyErased(organizationId) };
}

/**
 * {@link withdrawErasures} in a transaction of its own, for the platform-admin
 * route. `bySystem`: the system itself is about to erase the organization (it is
 * being purged, or was merged away), which this does not stop. The state of the
 * organization says so first; the sweep writes the request after it. A merge that
 * has its event has ended, also when the shell is not marked as deleted yet. A
 * merged shell that is erased except for the evidence it holds waits for nothing
 * while that hold stands.
 */
export async function withdrawConfirmedErasure(
  ...args: Parameters<typeof withdrawErasures>
): Promise<ErasureWithdrawal & { bySystem: boolean }> {
  return inOwnSystemTransaction(async () => {
    const [organization] = await db.select({
      erasedBySystem: sql<boolean>`${organizations.status} = 'purging' OR (${organizations.status} = 'merging'
        AND (${organizations.deletedAt} IS NOT NULL OR EXISTS (SELECT 1 FROM org_merge_events e WHERE e.loser_org_id = ${args[0]}::uuid))
        AND NOT (COALESCE(${organizations.settings}, '{}'::jsonb) ? ${EVIDENCE_HOLD_SCOPED_ERASURE_KEY}::text
          AND EXISTS (SELECT 1 FROM org_evidence_holds h WHERE h.loser_org_id = ${args[0]}::uuid)))`,
    }).from(organizations).where(eq(organizations.id, args[0])).for('share');
    const outcome = await withdrawErasures(...args);
    const [system] = await db.select({ id: orgJobRequests.id }).from(orgJobRequests).where(and(
      eq(orgJobRequests.kind, 'tenant_erasure'), eq(orgJobRequests.subjectOrgId, args[0]),
      ne(orgJobRequests.basis, 'platform_admin'), isNull(orgJobRequests.closedAt),
    )).limit(1);
    return { ...outcome, bySystem: !!system || organization?.erasedBySystem === true };
  }, 'orgJobRequests.withdrawConfirmedErasure');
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
  /** The queue job id; a later run of the same merge job re-uses its own claim. */
  jobId: string;
}

export type ClaimOrgJobRequestResult =
  | { ok: true; request: OrgJobRequest }
  /** `already_begun`: an erasure of the organization has begun and is not closed, this one or another. */
  | { ok: false; reason: 'not_claimable' | 'already_begun' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Claim a request in one UPDATE. Succeeds only when the row exists, is of this
 * kind, names exactly this organization (and survivor and partner for a
 * merge), is not closed, and is unclaimed and unexpired. Two workers racing for
 * one row: the row lock makes the second UPDATE re-check after the first
 * commits, so exactly one wins. The reason is deliberately not broken down
 * further for the caller.
 *
 * A merge may also be claimed again by this same job within the claim window
 * (`ORG_JOB_REQUEST_CLAIM_WINDOW_SECONDS`).
 *
 * An erasure may not, and not while another erasure of the organization is
 * open: a queue that lost sight of a worker delivers the job again while that
 * worker still deletes. A person's request without the partner of the
 * organization is from a version that did not record whether the erasure was
 * accepted, and is not claimable either.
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
  ];
  if (input.kind === 'org_merge') {
    conditions.push(eq(orgJobRequests.survivorOrgId, input.survivorOrgId!));
    conditions.push(eq(orgJobRequests.subjectPartnerId, input.subjectPartnerId!));
    conditions.push(sql`(
      (${orgJobRequests.claimedAt} IS NULL AND ${orgJobRequests.expiresAt} > now())
      OR (${orgJobRequests.claimedByJob} = ${input.jobId}
          AND ${orgJobRequests.claimedAt} > now() - make_interval(secs => ${ORG_JOB_REQUEST_CLAIM_WINDOW_SECONDS}))
    )`);
  } else {
    conditions.push(isNull(orgJobRequests.survivorOrgId));
    conditions.push(isNull(orgJobRequests.claimedAt), gt(orgJobRequests.expiresAt, sql`now()`));
    conditions.push(or(ne(orgJobRequests.basis, 'platform_admin'), isNotNull(orgJobRequests.subjectPartnerId))!);
  }
  return inOwnSystemTransaction(async (): Promise<ClaimOrgJobRequestResult> => {
    if (input.kind === 'tenant_erasure') {
      // Two claims for one organization at once: the second one sees the first.
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`erasure-claim:${input.subjectOrgId.toLowerCase()}`}, 0))`);
      if (await erasureHasBegun([input.subjectOrgId])) return { ok: false, reason: 'already_begun' };
    }
    const [request] = await db
      .update(orgJobRequests)
      .set({
        claimedAt: sql`COALESCE(${orgJobRequests.claimedAt}, now())`,
        claimedByJob: input.jobId,
        aliveAt: sql`now()`,
      })
      .where(and(...conditions))
      .returning();
    return request ? { ok: true, request } : { ok: false, reason: 'not_claimable' };
  }, 'orgJobRequests.claim');
}

/**
 * Whether an erasure of one of these organizations has begun and is not closed:
 * it may be deleting right now, or have stopped half-way. No limit on its age.
 * What closes it is its worker, or `closeLapsedErasures` once it is silent.
 * Reads in the caller's system context.
 */
export async function erasureHasBegun(organizationIds: string[]): Promise<boolean> {
  const rows = await db.select({ id: orgJobRequests.id }).from(orgJobRequests).where(and(
    eq(orgJobRequests.kind, 'tenant_erasure'),
    inArray(orgJobRequests.subjectOrgId, organizationIds),
    isNull(orgJobRequests.closedAt),
    isNotNull(orgJobRequests.claimedAt),
  )).limit(1);
  return rows.length > 0;
}

/** The request of a running erasure was closed, or another job holds it: the run may delete nothing more. */
export class ErasureClaimLostError extends Error {
  constructor(requestId: string) {
    super(`Erasure request ${requestId} is no longer held by this run`);
    this.name = 'ErasureClaimLostError';
  }
}

/**
 * Throws ErasureClaimLostError when a running erasure no longer holds its
 * request. Also writes its sign of life, unless `readOnly`.
 */
export async function confirmErasureClaim(requestId: string, jobId: string, readOnly = false): Promise<void> {
  const mine = and(eq(orgJobRequests.id, requestId), eq(orgJobRequests.claimedByJob, jobId), isNull(orgJobRequests.closedAt));
  const rows = await inOwnSystemTransaction(async () => (readOnly
    ? db.select({ id: orgJobRequests.id }).from(orgJobRequests).where(mine)
    : db.update(orgJobRequests).set({ aliveAt: sql`now()` }).where(mine).returning({ id: orgJobRequests.id })
  ), 'orgJobRequests.confirmErasureClaim');
  if (rows.length === 0) throw new ErasureClaimLostError(requestId);
}

const erasureStepLock = (requestId: string) => sql`hashtextextended(${`erasure-step:${requestId.toLowerCase()}`}, 0)`;

/**
 * The same proof inside the transaction `tx` of a step that deletes, before it
 * deletes: until that transaction ends, `closeLapsedErasures` does not close the
 * request, so no merge or restore begins either. An advisory lock and not a row lock: the
 * signs of life go on meanwhile, and `tx` may belong to a login that cannot read
 * the requests. It is the first lock of its transaction, and the one who closes
 * never waits for it.
 */
export async function holdErasureClaim(requestId: string, jobId: string, tx: Pick<typeof db, 'execute'>): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${erasureStepLock(requestId)})`);
  // Joins the transaction of the caller, if that is a system context. Read after the lock: a close that held it is seen.
  const rows = await withSystemDbAccessContext(() => db.select({ id: orgJobRequests.id }).from(orgJobRequests)
    .where(and(eq(orgJobRequests.id, requestId), eq(orgJobRequests.claimedByJob, jobId), isNull(orgJobRequests.closedAt))), 'orgJobRequests.holdErasureClaim');
  if (rows.length === 0) throw new ErasureClaimLostError(requestId);
}

/** How a request was closed; null while it is open, or when there is none. */
export async function closedRequestReason(requestId: string): Promise<string | null> {
  if (!UUID_RE.test(requestId)) return null;
  const [row] = await inOwnSystemTransaction(() => db
    .select({ closedAt: orgJobRequests.closedAt, outcomeReason: orgJobRequests.outcomeReason })
    .from(orgJobRequests).where(eq(orgJobRequests.id, requestId)).limit(1), 'orgJobRequests.closedReason');
  return row?.closedAt ? row.outcomeReason : null;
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

/** A person confirmed this erasure and it has not ended. */
const openAdminErasure = () => and(
  eq(orgJobRequests.kind, 'tenant_erasure'),
  eq(orgJobRequests.basis, 'platform_admin'),
  isNull(orgJobRequests.closedAt),
);

/**
 * Erasures that a person confirmed, that no job has begun and whose job may be
 * gone: two minutes old, unexpired and claimable. Oldest first.
 */
export async function listAdminErasuresToOffer(): Promise<Array<{ id: string; subjectOrgId: string }>> {
  return inOwnSystemTransaction(() => db
    .select({ id: orgJobRequests.id, subjectOrgId: orgJobRequests.subjectOrgId })
    .from(orgJobRequests)
    .where(and(
      openAdminErasure(),
      isNull(orgJobRequests.claimedAt),
      isNotNull(orgJobRequests.subjectPartnerId),
      gt(orgJobRequests.expiresAt, sql`now()`),
      sql`${orgJobRequests.createdAt} < now() - interval '2 minutes'`,
    ))
    .orderBy(asc(orgJobRequests.createdAt))
    .limit(50), 'orgJobRequests.listAdminErasuresToOffer');
}

export type LapsedErasure = Pick<OrgJobRequest, 'id' | 'subjectOrgId' | 'requestedBy' | 'createdAt' | 'basis' | 'outcomeReason'> & {
  /** A job had begun it: the organization may be partly erased. */
  started: boolean;
  /** False: another request, or this one before its worker died, has erased the organization. */
  organizationExists: boolean;
};

/**
 * Closes the erasures that can no longer run, whoever asked for them: never
 * claimed before they expired, or begun and silent. An erasure that still gives
 * signs of life is never closed here, however long it takes, nor is one that has
 * a step under way (`holdErasureClaim`): the next pass sees it again. A person's request
 * that no job has begun and that does not say whether it was accepted (see
 * `claimOrgJobRequest`) is closed at once. This is what ends the hold that an
 * open erasure has on merges and on a restore, so it covers the system's own
 * requests too.
 *
 * A person's request gets its audit row in the same transaction, unless the
 * organization is gone: then the work was done elsewhere, and nobody has to act.
 */
export async function closeLapsedErasures(): Promise<LapsedErasure[]> {
  return inOwnSystemTransaction(async () => {
    const hasLapsed = and(eq(orgJobRequests.kind, 'tenant_erasure'), isNull(orgJobRequests.closedAt), or(
      and(isNull(orgJobRequests.claimedAt), sql`${orgJobRequests.expiresAt} <= now()`),
      and(isNull(orgJobRequests.claimedAt), eq(orgJobRequests.basis, 'platform_admin'), isNull(orgJobRequests.subjectPartnerId)),
      and(isNotNull(orgJobRequests.claimedAt), silent()),
    ));
    const closable: string[] = [];
    for (const { id } of await db.select({ id: orgJobRequests.id }).from(orgJobRequests).where(hasLapsed)) {
      const [lock] = await db.execute<{ free: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${erasureStepLock(id)}) AS free`);
      if (lock?.free) closable.push(id);
    }
    if (closable.length === 0) return [];
    const exists = sql<boolean>`EXISTS (SELECT 1 FROM ${organizations} WHERE ${eq(organizations.id, orgJobRequests.subjectOrgId)})`;
    const lapsed = await db.update(orgJobRequests).set({
      closedAt: sql`now()`,
      outcome: sql`CASE WHEN ${orgJobRequests.claimedAt} IS NULL THEN 'refused' WHEN ${exists} THEN 'failed' ELSE 'completed' END`,
      outcomeReason: sql`CASE WHEN NOT ${exists} THEN 'organization_gone' WHEN ${orgJobRequests.claimedAt} IS NOT NULL THEN 'lapsed_incomplete'
        WHEN ${orgJobRequests.expiresAt} <= now() THEN 'lapsed_not_started' ELSE 'confirm_again' END`,
      // A closed row names who closed it.
      claimedAt: sql`COALESCE(${orgJobRequests.claimedAt}, now())`,
      claimedByJob: sql`COALESCE(${orgJobRequests.claimedByJob}, 'sweep:lapsed')`,
      confirmation: null,
    })
    .where(and(inArray(orgJobRequests.id, closable), hasLapsed))
    .returning({
      id: orgJobRequests.id, subjectOrgId: orgJobRequests.subjectOrgId, requestedBy: orgJobRequests.requestedBy,
      createdAt: orgJobRequests.createdAt, basis: orgJobRequests.basis, outcomeReason: orgJobRequests.outcomeReason,
      started: sql<boolean>`${orgJobRequests.claimedByJob} <> 'sweep:lapsed'`,
      organizationExists: exists,
    });
    for (const request of lapsed) {
      if (request.basis !== 'platform_admin' || !request.organizationExists) continue;
      await insertAuditLogInTransaction(db, {
        orgId: null,
        actorType: 'system',
        actorId: ANONYMOUS_ACTOR_ID,
        action: 'tenant.erasure.lapsed',
        resourceType: 'organization',
        resourceId: request.subjectOrgId,
        result: 'failure',
        errorMessage: request.started
          ? 'The erasure started and did not end; the organization may be partly erased'
          : request.outcomeReason === 'confirm_again'
            ? 'The erasure was confirmed before an upgrade, and its request does not say whether it was accepted'
            : 'The erasure was not started within 24 hours',
        details: {
          requestId: request.id, requestedBy: request.requestedBy, requestedAt: request.createdAt.toISOString(),
          started: request.started, note: 'needs a new confirmation',
        },
      });
    }
    return lapsed;
  }, 'orgJobRequests.closeLapsedErasures');
}

/**
 * Why an erasure that a person confirmed may not run now, or null. Read under
 * the lock of the request, right before the first deletion: the job can run
 * hours after the confirmation.
 *
 * - `request_not_open`: closed meanwhile, held by another job, or without the
 *   confirmation the person typed or the partner of the organization.
 * - `organization_changed`: it belongs to another partner now, another
 *   organization was merged into it since, or it was merged into another. The
 *   person confirmed none of these.
 * - `organization_gone`: it was erased before this request did anything.
 */
export async function adminErasureRefusal(
  requestId: string,
  jobId: string,
): Promise<'request_not_open' | 'organization_changed' | 'organization_gone' | null> {
  return inOwnSystemTransaction(async () => {
    // The organization first, then the request: a restore locks them in that order too.
    const [organization] = await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(inArray(organizations.id, db.select({ id: orgJobRequests.subjectOrgId }).from(orgJobRequests).where(eq(orgJobRequests.id, requestId))))
      .limit(1)
      .for('share');
    const [request] = await db.select().from(orgJobRequests).where(eq(orgJobRequests.id, requestId)).limit(1).for('update');
    if (!request || request.closedAt || request.claimedByJob !== jobId || !request.confirmation || !request.subjectPartnerId) return 'request_not_open';
    if (organization && organization.partnerId !== request.subjectPartnerId) return 'organization_changed';
    const [merged] = await db
      .select({ id: orgMergeEvents.id })
      .from(orgMergeEvents)
      .where(mergedSince(request.subjectOrgId, request.createdAt))
      .limit(1);
    if (merged) return 'organization_changed';
    return organization ? null : 'organization_gone';
  }, 'orgJobRequests.adminErasureRefusal');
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
