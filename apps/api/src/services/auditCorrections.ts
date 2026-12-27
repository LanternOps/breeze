import { and, eq, inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { Counter } from 'prom-client';
import { db } from '../db';
import { auditLogs } from '../db/schema';
import { countRolledBackFrames, currentFrame, type Frame, type NotSaved, type TransactionScope } from '../db/transactionScope';
import { boundAuditLogFields } from './auditFieldBounds';
import type { CreateAuditLogParams } from './auditService';
import { metricsRegistry } from './metricsRegistry';

/**
 * An audit entry is written at once, on its own connection, so it stays when
 * the transaction of the request that wrote it rolls back (#14783). The open
 * transaction therefore remembers its `success` entries. A commit forgets them;
 * after a rollback one correcting entry is appended for each. Nothing is held
 * back, updated or deleted: the effect may stand on its own, so the texts speak
 * of the request's database changes and never say that nothing happened.
 */

export const AUDIT_CORRECTION_ACTION = 'audit.entry.corrected';

/**
 * Keys of `details` by which readers narrow or name a row. The correction copies
 * these and no others, so it is shown to whoever is shown the first entry. Not
 * `executionId` or `commandId`: aiOriginSummary.ts finds the newest entry by them.
 */
export const CORRECTION_SCOPE_KEYS = [
  'deviceId',
  'linkedDeviceId',
  'deviceIds',
  'rawActorId',
  'sessionId',
  'agentId',
  'partnerServicePrincipalId',
  'partnerServicePrincipalName',
] as const;

/** Per transaction. Above it entries are written as always, but only counted. */
export const MAX_REMEMBERED_ENTRIES = 2_000;
/** For the first attempts of all entries of one transaction together. */
const FIRST_ATTEMPT_WAIT_MS = 30_000;
const LOGGED_IDS = 20;

export type StoredAuditEntry = CreateAuditLogParams & { id: string };
export type FirstAttempt = 'stored' | 'queued' | 'dropped';
/** `half`: only while the retry queue is under half of its limits, so a correction never takes a first entry's place. */
export type StoreAuditEntry = (entry: StoredAuditEntry, queueShare?: 'full' | 'half') => Promise<FirstAttempt>;

export type CorrectionPart = 'request' | 'savepoint';
export interface AuditCorrection {
  id: string;
  outcome: NotSaved;
  part: CorrectionPart;
}

type CopiedFields = Pick<StoredAuditEntry,
  | 'id' | 'orgId' | 'partnerId' | 'actorType' | 'actorId' | 'actorEmail' | 'action' | 'resourceType' | 'resourceId'
  | 'resourceName' | 'ipAddress' | 'userAgent' | 'initiatedBy'>;

interface Remembered {
  entry: CopiedFields;
  recordedAt: Date;
  scopeKeys: Record<string, unknown>;
  frame: Frame;
  /** Frames above this entry that had already rolled back when it was written. */
  rolledBackBefore: number;
  first: Promise<FirstAttempt>;
  firstEntry: FirstAttempt | 'pending';
}

interface OverCap {
  tenant: string;
  frame: Frame;
  rolledBackBefore: number;
  count: number;
}

interface ScopeEntries {
  remembered: Remembered[];
  /** By frame, then by tenant and `rolledBackBefore`. */
  overCap: Map<Frame, Map<string, OverCap>>;
}

const entriesByScope = new WeakMap<TransactionScope, ScopeEntries>();
const running = new Set<Promise<void>>();

function counter<L extends string>(name: string, help: string, labelNames: readonly L[] = []): Counter<L> {
  return (metricsRegistry.getSingleMetric(name) as Counter<L> | undefined)
    ?? new Counter<L>({ name, help, labelNames, registers: [metricsRegistry] });
}
const correctedTotal = counter(
  'breeze_audit_entries_corrected_total',
  'Correcting audit entries written or queued because a transaction did not save its changes, by outcome',
  ['outcome'] as const,
);
const overCapTotal = counter(
  'breeze_audit_corrections_over_cap_total',
  'Audit entries left without a correcting entry because their transaction had written more than the cap',
);

const V4_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * The id of the one correction an entry can have: its own v4 id with the version
 * digit 8 (custom use), so either row finds the other by primary key. Null for
 * an id that is not v4.
 */
export function correctionIdFor(id: string): string | null {
  const lower = id.toLowerCase();
  return V4_ID.test(lower) ? `${lower.slice(0, 14)}8${lower.slice(15)}` : null;
}

/** `correctionIdFor` in SQL, for a uuid column or value. */
export function correctionIdSql(id: SQLWrapper): SQL<string | null> {
  return sql`CASE WHEN ${id}::text ~ '^.{14}4.{4}[89ab]' THEN overlay(${id}::text placing '8' from 15 for 1)::uuid END`;
}

/**
 * Puts a `success` entry on the list of the transaction it was written during.
 * Synchronous; a no-op for any other result and outside an open transaction.
 * `store` is passed in so that this file and the writer do not import each other.
 */
export function rememberForCorrection(
  entry: StoredAuditEntry,
  first: Promise<FirstAttempt>,
  store: StoreAuditEntry,
  recordedAt: Date = new Date(),
): void {
  if (entry.result !== 'success') return;
  const frame = currentFrame();
  if (!frame) return;
  const { scope } = frame;
  let entries = entriesByScope.get(scope);
  if (!entries) {
    entries = { remembered: [], overCap: new Map() };
    entriesByScope.set(scope, entries);
    const list = entries;
    scope.onEnd = (how) => {
      // Work that outlives the request can keep the scope alive; the list must not stay with it.
      entriesByScope.delete(scope);
      return endOfTransaction(list, how, store);
    };
  }
  const rolledBackBefore = countRolledBackFrames(frame);

  if (entries.remembered.length >= MAX_REMEMBERED_ENTRIES) {
    const tenant = entry.orgId ? `org:${entry.orgId}` : entry.partnerId ? `partner:${entry.partnerId}` : 'none';
    let ofFrame = entries.overCap.get(frame);
    if (!ofFrame) entries.overCap.set(frame, (ofFrame = new Map()));
    const key = `${rolledBackBefore}|${tenant}`;
    const known = ofFrame.get(key);
    if (known) known.count += 1;
    else ofFrame.set(key, { tenant, frame, rolledBackBefore, count: 1 });
    return;
  }

  const record: Remembered = {
    // Named one by one: `details` can be large and must not stay in memory.
    entry: {
      id: entry.id,
      orgId: entry.orgId,
      partnerId: entry.partnerId,
      actorType: entry.actorType,
      actorId: entry.actorId,
      actorEmail: entry.actorEmail,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId,
      resourceName: entry.resourceName,
      ipAddress: entry.ipAddress,
      userAgent: entry.userAgent,
      initiatedBy: entry.initiatedBy,
    },
    recordedAt,
    scopeKeys: pickScopeKeys(entry.details),
    frame,
    rolledBackBefore,
    first,
    firstEntry: 'pending',
  };
  void first.then((state) => { record.firstEntry = state; });
  entries.remembered.push(record);
  scope.remembered += 1;
}

function pickScopeKeys(details: Record<string, unknown> | undefined): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  if (!details) return picked;
  for (const key of CORRECTION_SCOPE_KEYS) if (details[key] !== undefined) picked[key] = details[key];
  return picked;
}

/**
 * What the end of the transaction means for an entry written in `frame`, or null
 * when its changes were saved. A savepoint that rolled back after the entry took
 * the changes with it. One that had rolled back before it did not: later
 * statements of that code belong to the outer transaction, so nobody can tell.
 */
function outcomeOf(
  at: Pick<Remembered, 'frame' | 'rolledBackBefore'>,
  how: 'committed' | NotSaved,
): { outcome: NotSaved; part: CorrectionPart } | null {
  if (how === 'not_saved') return { outcome: 'not_saved', part: 'request' };
  if (countRolledBackFrames(at.frame) > at.rolledBackBefore) return { outcome: 'not_saved', part: 'savepoint' };
  if (how === 'unknown') return { outcome: 'unknown', part: 'request' };
  return at.rolledBackBefore > 0 ? { outcome: 'unknown', part: 'savepoint' } : null;
}

type ToCorrect = Remembered & { end: { outcome: NotSaved; part: CorrectionPart } };

function endOfTransaction(
  entries: ScopeEntries,
  how: 'committed' | NotSaved,
  store: StoreAuditEntry,
): (() => Promise<void>) | undefined {
  const toCorrect: ToCorrect[] = [];
  for (const record of entries.remembered) {
    const end = outcomeOf(record, how);
    if (end) toCorrect.push(Object.assign(record, { end }));
  }
  // Also when nothing else needs a correction: these entries get none.
  reportOverCap(entries.overCap, how);
  if (toCorrect.length === 0) return undefined;

  // Before any write: if the process stops here, this line is what remains.
  // Ids only, never a name, a detail or an error text.
  const outcomes: Partial<Record<NotSaved, number>> = {};
  for (const { end } of toCorrect) outcomes[end.outcome] = (outcomes[end.outcome] ?? 0) + 1;
  console.warn('[audit] a transaction did not save its changes; correcting the entries written during it:', {
    outcomes,
    entries: toCorrect.length,
    ids: toCorrect.slice(0, LOGGED_IDS).map(({ entry }) => entry.id),
  });

  return () => {
    const task = writeCorrections(toCorrect, store).finally(() => running.delete(task));
    running.add(task);
    return task;
  };
}

function reportOverCap(overCap: ScopeEntries['overCap'], how: 'committed' | NotSaved): void {
  const byTenant: Record<string, number> = {};
  let notCorrected = 0;
  for (const ofFrame of overCap.values()) {
    for (const group of ofFrame.values()) {
      if (!outcomeOf(group, how)) continue;
      byTenant[group.tenant] = (byTenant[group.tenant] ?? 0) + group.count;
      notCorrected += group.count;
    }
  }
  if (notCorrected === 0) return;
  overCapTotal.inc(notCorrected);
  console.error(
    `[audit] more than ${MAX_REMEMBERED_ENTRIES} entries in one transaction; the rest get no correcting entry:`,
    { notCorrected, byTenant },
  );
}

/** One after the other, so a failed bulk transaction asks for one connection at a time. */
async function writeCorrections(toCorrect: ToCorrect[], store: StoreAuditEntry): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitOver = new Promise<void>((resolve) => { timer = setTimeout(resolve, FIRST_ATTEMPT_WAIT_MS); });
  try {
    for (const record of toCorrect) {
      if (record.firstEntry === 'pending') await Promise.race([record.first, waitOver]);
      const correction = buildCorrection(record);
      if (correction && await store(correction, 'half') !== 'dropped') correctedTotal.inc({ outcome: record.end.outcome });
    }
  } finally {
    clearTimeout(timer);
  }
}

function buildCorrection({ entry, recordedAt, scopeKeys, firstEntry, end }: ToCorrect): StoredAuditEntry | null {
  const id = correctionIdFor(entry.id);
  if (!id) return null;
  // The form that was stored, so the action named here is the one in the log.
  const { id: firstId, action, ...copied } = boundAuditLogFields(entry);
  return {
    ...copied,
    id,
    action: AUDIT_CORRECTION_ACTION,
    result: 'failure',
    errorMessage: correctionText(action, firstId, end),
    details: {
      ...scopeKeys,
      correctsEntryId: firstId,
      correctsAction: action,
      recordedAt: recordedAt.toISOString(),
      outcome: end.outcome,
      part: end.part,
      firstEntry,
    },
  };
}

function correctionText(action: string, id: string, { outcome, part }: ToCorrect['end']): string {
  const corrects = `Corrects ${action} (${id}): `;
  if (outcome === 'unknown') {
    return `${corrects}it is not known whether the request that recorded this saved its database changes.`;
  }
  return part === 'savepoint'
    ? `${corrects}the part of the request that recorded this did not save its database changes.`
    : `${corrects}the request that recorded this did not save its database changes.`;
}

/** Shutdown: resolves when no correction is being written any more, or after `limitMs`. */
export async function waitForRunningCorrections(limitMs: number): Promise<void> {
  if (running.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, limitMs); });
  await Promise.race([Promise.allSettled([...running]), limit]);
  clearTimeout(timer);
}

// --- Readers -------------------------------------------------------------

const LOOKUP_BATCH = 1_000;

function asCorrection(id: string, details: unknown): (AuditCorrection & { entryId: string; action: string }) | null {
  const d = details as Record<string, unknown> | null | undefined;
  if (typeof d?.correctsEntryId !== 'string' || typeof d.correctsAction !== 'string') return null;
  return {
    id,
    entryId: d.correctsEntryId,
    action: d.correctsAction,
    outcome: d.outcome === 'not_saved' ? 'not_saved' : 'unknown',
    part: d.part === 'savepoint' ? 'savepoint' : 'request',
  };
}

/**
 * The corrections of the entries just read, by the id of the first entry. A
 * primary-key read in the caller's own database context.
 */
export async function loadCorrections(ids: readonly string[]): Promise<Map<string, AuditCorrection>> {
  const found = new Map<string, AuditCorrection>();
  const wanted = ids.map(correctionIdFor).filter((id): id is string => id !== null);
  for (let from = 0; from < wanted.length; from += LOOKUP_BATCH) {
    const rows = await db
      .select({ id: auditLogs.id, details: auditLogs.details })
      .from(auditLogs)
      .where(and(inArray(auditLogs.id, wanted.slice(from, from + LOOKUP_BATCH)), eq(auditLogs.action, AUDIT_CORRECTION_ACTION)));
    for (const row of rows) {
      const correction = asCorrection(row.id, row.details);
      if (correction) found.set(correction.entryId, { id: correction.id, outcome: correction.outcome, part: correction.part });
    }
  }
  return found;
}

/** What a correcting entry corrects; null for every other entry. */
export function correctsOf(
  log: { id: string; action: string; details: unknown },
): { id: string; action: string; outcome: NotSaved } | null {
  if (log.action !== AUDIT_CORRECTION_ACTION) return null;
  const correction = asCorrection(log.id, log.details);
  return correction && { id: correction.entryId, action: correction.action, outcome: correction.outcome };
}
