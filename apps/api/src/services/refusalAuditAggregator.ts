/**
 * Aggregated audit records for refusals an anonymous caller can drive.
 *
 * Some unauthenticated routes refuse a request before any account or tenant is
 * known: an enrollment past its per-source limit or with an unknown key, a
 * recovery download with no, a malformed or an unknown token. Writing one
 * audit row per such refusal lets any caller turn a flood of refused requests
 * into a flood of database writes. Instead, the route records the refusal
 * here (in memory, no I/O) and one `denied` row per action, reason and source
 * is written each interval, carrying the count, the first and last time seen
 * and a bounded sample of the first request's fields.
 *
 * Per process: each API process flushes its own counts. Bounded: at most
 * REFUSAL_AUDIT_MAX_SOURCES distinct keys are held between flushes; refusals
 * past that are counted in one overflow row per action and reason with source
 * `other`, which names the first REFUSAL_AUDIT_OVERFLOW_SOURCE_SAMPLE distinct
 * sources it absorbed. Refusal counts still pending when the process stops are flushed by
 * the shutdown drain (index.ts); a crash loses at most one interval.
 *
 * The source is the rate-limiter identity (`rateLimitIpKey`): an IPv6 caller
 * is one source per /64. A refusal whose subject is already known (a device
 * past its renewal cooldown) is counted per subject instead, and its row names
 * that subject's tenant and device.
 *
 * A subject refusal can name the value it is about (a role report the server
 * withheld). Each distinct value gets its own row, also when two arrive in one
 * interval, and is not counted again on every request that repeats it: a
 * device that repeats the same report on every heartbeat leaves one row, not
 * one per interval. A value is remembered once it has its own row, per
 * subject and action, for REFUSAL_AUDIT_REPEAT_INTERVAL_MS, at most
 * REFUSAL_AUDIT_REMEMBERED_VALUES values per process (the oldest is forgotten
 * first); a forgotten or expired value is counted again when it next appears,
 * and so is any value after a restart. A value counted only in an overflow
 * row is not remembered, so it gets its own row in a later interval. Each API
 * process keeps its own memory.
 *
 * A flush writes its rows REFUSAL_AUDIT_FLUSH_CONCURRENCY at a time, in the
 * order the keys were first seen, so a full table never asks the request
 * pool for more than that many connections at once.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { buildAuditLogParams, requestLikeFromSnapshot, type RequestLike } from './auditEvents';
import { waitForRunningCorrections } from './auditCorrections';
import { createAuditLogAsync, drainAuditRetryQueue } from './auditService';
import { getTrustedClientIp, rateLimitIpKey } from './clientIp';

export const REFUSAL_AUDIT_FLUSH_INTERVAL_MS = 60_000;
export const REFUSAL_AUDIT_MAX_SOURCES = 1_000;
/** Rows a flush writes at once; each holds one pooled connection. */
export const REFUSAL_AUDIT_FLUSH_CONCURRENCY = 4;
/** Longest stored sample value; a caller-supplied field is cut to this. */
export const REFUSAL_AUDIT_SAMPLE_MAX_CHARS = 255;
const USER_AGENT_MAX_CHARS = 255;
/** Distinct sources an overflow row names, so attribution survives a full table. */
export const REFUSAL_AUDIT_OVERFLOW_SOURCE_SAMPLE = 50;
const OVERFLOW_SOURCE = 'other';
/**
 * Known subjects (devices) are held apart from anonymous sources, so a flood
 * of anonymous refusals cannot push a device's refusals into an overflow row.
 * Reaching this bound in one interval needs that many distinct device
 * credentials; past it, refusals are counted in one overflow row per action
 * and reason that names the first REFUSAL_AUDIT_OVERFLOW_SOURCE_SAMPLE
 * subjects it absorbed. It counts subjects per action and reason, not the
 * values they name (see REFUSAL_AUDIT_VALUES_PER_SUBJECT).
 */
export const REFUSAL_AUDIT_MAX_SUBJECTS = 10_000;
/** Distinct sources a subject's row names. */
export const REFUSAL_AUDIT_SUBJECT_SOURCE_SAMPLE = 50;
/** How long the last value counted for a subject and action is remembered. */
export const REFUSAL_AUDIT_REPEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Most (action, subject, value) triples remembered per process; past it the oldest is forgotten. */
export const REFUSAL_AUDIT_REMEMBERED_VALUES = REFUSAL_AUDIT_MAX_SUBJECTS;
/**
 * Distinct values one subject's refusals hold apart in one interval, per
 * action and reason. A value past it is counted in the overflow row (and
 * not remembered), so one subject cannot take more than this many entries,
 * and the subject cap still counts subjects.
 */
export const REFUSAL_AUDIT_VALUES_PER_SUBJECT = 4;

/**
 * The device or account a refusal is about, when the route already knows it
 * (a renewal refused by a per-device cooldown). Its refusals are counted in
 * one row per action, reason and subject, whatever source they came from, and
 * the row carries the subject's tenant, actor and resource.
 */
export interface AggregatedRefusalSubject {
  orgId: string;
  actorType: 'agent';
  /** The actor's id as writeAuditEvent takes it (a non-UUID goes to details.rawActorId). */
  actorId: string;
  /** UUID of the device the refusal is about. */
  resourceId: string;
}

export interface AggregatedRefusal {
  /** Audit action, e.g. `agent.enroll`. */
  action: string;
  /** Stable machine reason, e.g. `rate_limit`. One row per reason. */
  reason: string;
  resourceType: string;
  errorMessage?: string;
  /** Caller-supplied fields of the first refusal in the interval; each value is cut to the sample bound. */
  sample?: Record<string, string | null | undefined>;
  /** Known subject: one row per subject instead of one per source. */
  subject?: AggregatedRefusalSubject;
  /**
   * With a subject: the value the refusal is about. Counted when it first
   * appears for this subject and action, or changes; a repeat of the value
   * last counted is not counted again while it is remembered.
   */
  value?: string;
}

interface Entry {
  action: string;
  reason: string;
  resourceType: string;
  errorMessage?: string;
  source: string;
  ipAddress?: string;
  userAgent?: string;
  sample?: Record<string, string | null>;
  subject?: AggregatedRefusalSubject;
  /** Subject rows only: the first distinct sources its refusals came from. */
  subjectSources?: Set<string>;
  /** Subject overflow row only: the first subjects it absorbed. */
  overflowSubjects?: Map<string, { orgId: string; resourceId: string }>;
  /** Overflow rows only: the first distinct sources they absorbed. */
  overflowSources?: Set<string>;
  count: number;
  firstAt: number;
  lastAt: number;
}

let entries = new Map<string, Entry>();
let subjectEntries = new Map<string, Entry>();
/**
 * Per (action, reason, subject) in this interval: how many value entries it
 * holds. Its size is what REFUSAL_AUDIT_MAX_SUBJECTS bounds.
 */
let subjectValueCounts = new Map<string, number>();
/** When each (action, subject, value) got its own row, oldest first (see REFUSAL_AUDIT_REMEMBERED_VALUES). Kept across flushes. */
let rememberedValues = new Map<string, number>();
let flushTimer: ReturnType<typeof setInterval> | null = null;
/** The flush now writing, if any: one at a time, and the shutdown drain waits for it. */
let flushInFlight: Promise<void> | null = null;

/**
 * Runs a function in the async context this module was loaded in (startup,
 * outside any request). The flush timer is started from here: a timer keeps
 * the context it was created in for the life of the process, and it is
 * created lazily by the first refused request.
 */
const runInModuleContext = AsyncLocalStorage.snapshot();

/** Cut to `max` characters (code points), never splitting a surrogate pair. */
function cut(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (value.length <= max) return value;
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max).join('') : value;
}

function boundedSample(sample: AggregatedRefusal['sample']): Record<string, string | null> | undefined {
  if (!sample) return undefined;
  const out: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(sample)) out[key] = cut(value, REFUSAL_AUDIT_SAMPLE_MAX_CHARS);
  return out;
}

function ensureFlushTimer(): void {
  if (flushTimer) return;
  flushTimer = runInModuleContext(() =>
    setInterval(() => {
      // A flush still writing keeps the counts recorded since for the next interval.
      if (flushInFlight) return;
      void flushAggregatedRefusals().catch((err) => {
        console.error('[refusal-audit] flush failed:', err);
      });
    }, REFUSAL_AUDIT_FLUSH_INTERVAL_MS),
  );
  flushTimer.unref?.();
}

/**
 * Count one refused request. In memory only: never touches the database and
 * never throws into the request.
 */
export function recordAggregatedRefusal(c: RequestLike, refusal: AggregatedRefusal): void {
  try {
    const now = Date.now();
    const ip = getTrustedClientIp(c, 'unknown');
    const callerSource = ip === 'unknown' ? 'unresolved' : rateLimitIpKey(ip);
    if (refusal.subject) {
      const { subject, value } = refusal;
      if (value !== undefined && isRememberedValue(refusal, subject, value, now)) return;
      const ownEntry = recordSubjectRefusal(c, refusal, subject, ip, callerSource, now);
      if (value !== undefined && ownEntry) rememberValue(refusal, subject, value, now);
      ensureFlushTimer();
      return;
    }
    let source = callerSource;
    let key = `${refusal.action}\u0000${refusal.reason}\u0000${source}`;
    let entry = entries.get(key);
    if (!entry && entries.size >= REFUSAL_AUDIT_MAX_SOURCES) {
      source = OVERFLOW_SOURCE;
      key = `${refusal.action}\u0000${refusal.reason}\u0000${source}`;
      entry = entries.get(key);
    }
    if (entry) {
      entry.count += 1;
      entry.lastAt = now;
      if (entry.overflowSources && entry.overflowSources.size < REFUSAL_AUDIT_OVERFLOW_SOURCE_SAMPLE) {
        entry.overflowSources.add(callerSource);
      }
    } else {
      const overflow = source === OVERFLOW_SOURCE;
      entries.set(key, {
        action: refusal.action,
        reason: refusal.reason,
        resourceType: refusal.resourceType,
        errorMessage: refusal.errorMessage,
        source,
        ipAddress: overflow || ip === 'unknown' ? undefined : ip,
        userAgent: overflow ? undefined : cut(c.req.header('user-agent'), USER_AGENT_MAX_CHARS) ?? undefined,
        sample: overflow ? undefined : boundedSample(refusal.sample),
        ...(overflow ? { overflowSources: new Set([callerSource]) } : {}),
        count: 1,
        firstAt: now,
        lastAt: now,
      });
    }
    ensureFlushTimer();
  } catch (err) {
    console.error('[refusal-audit] could not record a refusal:', err);
  }
}

function rememberedValueKey(refusal: AggregatedRefusal, subject: AggregatedRefusalSubject, value: string): string {
  return `${refusal.action}\u0000subject:${subject.orgId}:${subject.resourceId}\u0000value:${value}`;
}

/** Whether this value already got its own row for this subject and action, and is still remembered. */
function isRememberedValue(
  refusal: AggregatedRefusal,
  subject: AggregatedRefusalSubject,
  value: string,
  now: number,
): boolean {
  const key = rememberedValueKey(refusal, subject, value);
  const at = rememberedValues.get(key);
  if (at === undefined) return false;
  if (now - at < REFUSAL_AUDIT_REPEAT_INTERVAL_MS) return true;
  rememberedValues.delete(key);
  return false;
}

/** Remember a value that got its own row (as the newest), forgetting the oldest when the memory is full. */
function rememberValue(refusal: AggregatedRefusal, subject: AggregatedRefusalSubject, value: string, now: number): void {
  const key = rememberedValueKey(refusal, subject, value);
  rememberedValues.delete(key);
  while (rememberedValues.size >= REFUSAL_AUDIT_REMEMBERED_VALUES) {
    const oldest = rememberedValues.keys().next().value;
    if (oldest === undefined) break;
    rememberedValues.delete(oldest);
  }
  rememberedValues.set(key, now);
}

/**
 * A known subject is counted in its own row whatever the source, one row per
 * value when the refusal names one. The row keeps the subject's tenant and
 * resource, the first refusal's address and sample, and the first distinct
 * sources its refusals came from. Returns whether the refusal was counted in
 * a row of its own (not in the overflow row).
 */
function recordSubjectRefusal(
  c: RequestLike,
  refusal: AggregatedRefusal,
  subject: AggregatedRefusalSubject,
  ip: string,
  callerSource: string,
  now: number,
): boolean {
  // The tenant is part of the key: a device moved to another organization is counted apart.
  const slotKey = `${refusal.action}\u0000${refusal.reason}\u0000subject:${subject.orgId}:${subject.resourceId}`;
  const subjectKey = refusal.value === undefined ? slotKey : `${slotKey}\u0000value:${refusal.value}`;
  let entry = subjectEntries.get(subjectKey);
  if (entry) {
    entry.count += 1;
    entry.lastAt = now;
    if (entry.subjectSources && entry.subjectSources.size < REFUSAL_AUDIT_SUBJECT_SOURCE_SAMPLE) {
      entry.subjectSources.add(callerSource);
    }
    return true;
  }
  const valuesHeld = subjectValueCounts.get(slotKey);
  const room = valuesHeld === undefined
    ? subjectValueCounts.size < REFUSAL_AUDIT_MAX_SUBJECTS
    : valuesHeld < REFUSAL_AUDIT_VALUES_PER_SUBJECT;
  if (room) {
    subjectValueCounts.set(slotKey, (valuesHeld ?? 0) + 1);
    subjectEntries.set(subjectKey, {
      action: refusal.action,
      reason: refusal.reason,
      resourceType: refusal.resourceType,
      errorMessage: refusal.errorMessage,
      source: callerSource,
      ipAddress: ip === 'unknown' ? undefined : ip,
      userAgent: cut(c.req.header('user-agent'), USER_AGENT_MAX_CHARS) ?? undefined,
      sample: boundedSample(refusal.sample),
      subject: { ...subject },
      subjectSources: new Set([callerSource]),
      count: 1,
      firstAt: now,
      lastAt: now,
    });
    return true;
  }
  const overflowKey = `${refusal.action}\u0000${refusal.reason}\u0000subject:${OVERFLOW_SOURCE}`;
  entry = subjectEntries.get(overflowKey);
  if (!entry) {
    entry = {
      action: refusal.action,
      reason: refusal.reason,
      resourceType: refusal.resourceType,
      errorMessage: refusal.errorMessage,
      source: OVERFLOW_SOURCE,
      overflowSources: new Set(),
      overflowSubjects: new Map(),
      count: 0,
      firstAt: now,
      lastAt: now,
    };
    subjectEntries.set(overflowKey, entry);
  }
  entry.count += 1;
  entry.lastAt = now;
  if (entry.overflowSources!.size < REFUSAL_AUDIT_OVERFLOW_SOURCE_SAMPLE) entry.overflowSources!.add(callerSource);
  const overflowSubjectKey = `${subject.orgId}:${subject.resourceId}`;
  if (entry.overflowSubjects!.size < REFUSAL_AUDIT_OVERFLOW_SOURCE_SAMPLE && !entry.overflowSubjects!.has(overflowSubjectKey)) {
    entry.overflowSubjects!.set(overflowSubjectKey, { orgId: subject.orgId, resourceId: subject.resourceId });
  }
  return false;
}

function writeRow(entry: Entry): Promise<void> {
  return createAuditLogAsync(
    buildAuditLogParams(requestLikeFromSnapshot({ userAgent: entry.userAgent }), {
      orgId: entry.subject?.orgId ?? null,
      partnerId: null,
      actorType: entry.subject?.actorType ?? 'system',
      actorId: entry.subject?.actorId,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.subject?.resourceId,
      details: {
        reason: entry.reason,
        aggregated: true,
        count: entry.count,
        firstAt: new Date(entry.firstAt).toISOString(),
        lastAt: new Date(entry.lastAt).toISOString(),
        source: entry.source,
        ...(entry.sample ? { sample: entry.sample } : {}),
        ...(entry.overflowSources ? { overflowSources: Array.from(entry.overflowSources) } : {}),
        ...(entry.subjectSources ? { sources: Array.from(entry.subjectSources) } : {}),
        ...(entry.overflowSubjects ? { overflowSubjects: Array.from(entry.overflowSubjects.values()) } : {}),
      },
      ipAddress: entry.ipAddress,
      userAgent: entry.userAgent,
      result: 'denied',
      errorMessage: entry.errorMessage,
    }),
      );
}

/**
 * Write one row per pending key and start a fresh interval. Rows go out
 * REFUSAL_AUDIT_FLUSH_CONCURRENCY at a time, started in the order their keys
 * were first seen; one failed row does not stop the others. One flush writes
 * at a time: a call made while another is writing waits for it first.
 */
export async function flushAggregatedRefusals(): Promise<void> {
  while (flushInFlight) await flushInFlight.catch(() => undefined);
  if (entries.size === 0 && subjectEntries.size === 0) return;
  const pending = [...entries.values(), ...subjectEntries.values()];
  entries = new Map();
  subjectEntries = new Map();
  subjectValueCounts = new Map();
  const run = writePending(pending);
  flushInFlight = run;
  try {
    await run;
  } finally {
    if (flushInFlight === run) flushInFlight = null;
  }
}

async function writePending(pending: Entry[]): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < pending.length) {
      const entry = pending[next++]!;
      try {
        await writeRow(entry);
      } catch (err) {
        console.error('[refusal-audit] could not write an aggregated refusal row:', err);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(REFUSAL_AUDIT_FLUSH_CONCURRENCY, pending.length) }, worker),
  );
}

/**
 * API shutdown: wait for a flush already writing (flushAggregatedRefusals
 * waits for it first), write the pending counts, let running corrections
 * finish, then retry every row in the
 * audit retry queue once whatever its backoff (the queue then also holds any
 * of those rows that failed), all within `timeoutMs` so an unreachable
 * database cannot stall shutdown.
 */
export async function drainAuditWritesForShutdown(timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    flushAggregatedRefusals()
      .catch((err) => console.error('[refusal-audit] final flush failed:', err))
      // Half of the time at most: one can wait for a first entry that hangs, and
      // the queue must still get its drain (#14783).
      .then(() => waitForRunningCorrections(timeoutMs / 2))
      .then(() => drainAuditRetryQueue({ nowMs: Number.MAX_SAFE_INTEGER }))
      .then(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/** Test-only: drop pending counts and stop the timer. */
export function __resetRefusalAuditAggregatorForTests(): void {
  entries = new Map();
  subjectEntries = new Map();
  subjectValueCounts = new Map();
  rememberedValues = new Map();
  flushInFlight = null;
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = null;
}
