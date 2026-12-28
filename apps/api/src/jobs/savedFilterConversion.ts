/**
 * Saved filter conversion (#13184 W2a, contract C7).
 *
 * Turns each `saved_filters` row into a dynamic org group with the same id,
 * through the save service's conversion entry (`createConvertedOrgDeviceGroup`),
 * so the rule checks, the stored field list, the reference and cycle handling
 * and the first evaluation are those of any group create. The group is
 * evaluated in the conversion transaction, so it is `current` on commit.
 *
 * `SAVED_FILTER_CONVERSION_MODE` (`off | report | enforce`, default `enforce`
 * since #13194 W6a; unset or blank means the default, and any other value warns
 * and runs `report`, never the default):
 * - `report` classifies every unconverted row with the checks that need no
 *   write, logs `saved_filter_conversion_report <json>` and writes nothing.
 *   Its counts say what `enforce` would attempt; `evaluation_failed` is
 *   always 0 in a report, because a report evaluates nothing.
 * - `enforce` converts. Each row is one system transaction:
 *   1. a per-org advisory lock (one conversion at a time per organization;
 *      a busy organization is retried next run);
 *   2. the organization's row FOR SHARE, refused unless it is eligible and not
 *      deleted, so a conversion never creates a group for an organization
 *      whose erasure or merge has started, and a merge fence (which updates
 *      that row) waits for a conversion already running;
 *   3. the save service's entry, which keeps the service's own lock order
 *      (group rows, then the export lock, then membership);
 *   4. a conditional mark `converted_at = now()` that matches only the row as
 *      it was read (same `updated_at`, not yet converted). No lock is held on
 *      the saved filter before this point; a row edited, deleted or converted
 *      meanwhile matches nothing and the whole attempt rolls back.
 *   Anything but a conversion rolls the transaction back: a refused or failed
 *   row writes nothing and is tried again on a later run.
 *
 * Bounded work: a run first reads per-organization counts, then reads each
 * organization's unconverted rows in id order, a page (`EXAMINE_PAGE_SIZE`,
 * 500) at a time (`savedFilterConversionScan.ts`), checking the page's ids in
 * one read and classifying each row (read-only, as `report` does), until it has
 * `perOrgLimit` (25) rows that pass or the rows run out; unread rows are then
 * `overLimit`. A refused row is counted under its reason every run and takes
 * no place, so refused rows with low ids cannot hold back valid rows after
 * them. At most `MAX_EXAMINED_PER_ORG` (5,000) rows of one organization are
 * read per run; the rest are not read and are `notExamined`, with one log line
 * naming the organization. In `enforce`, a run that stops at that bound keeps
 * the organization's resume position (the last row read, in the state store),
 * and the next run reads from just after it, wrapping round to the beginning,
 * so rows behind more than 5,000 refused rows are reached on a later run. With
 * no store every run starts at the beginning. `report` always starts at the
 * beginning and keeps no position. Due rows are taken one per organization in
 * turn, so one large organization cannot starve the rest.
 * A classification that fails for a transient reason (lock, timeout, lost
 * connection) is retried next run with no backoff and no audit. Each attempt has a deadline (statement and lock
 * timeouts, and a check before the mark). A row that fails evaluation, or
 * whose classification throws, is retried with backoff (about 1, 2, 4 hours,
 * capped at 24 hours, with jitter), kept in Redis keyed by the filter id and
 * its `updated_at`, so an edit resets it. Losing that state only means an
 * earlier retry. A lock conflict or a row changed meanwhile has no backoff.
 * Every row that is refused or fails in `enforce` logs one line with its id,
 * organization and reason (no name, no rule content).
 *
 * The job runs with no user and in system scope, where RLS narrows nothing:
 * every read is filtered by the row's organization (and partner) in the query.
 */
import { Queue, Worker } from 'bullmq';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';
import { db, hasDbAccessContext, runOutsideDbContext, withSystemDbAccessContext, withSystemDbAccessContextIsolated } from '../db';
import { auditLogs, deviceGroups, organizations, savedFilters } from '../db/schema';
import {
  checkConvertedOrgGroup,
  createConvertedOrgDeviceGroup,
  type ConvertedGroupRefusalReason,
  type ConvertedOrgGroupCheckReads,
} from '../services/deviceGroupSave';
import { MAX_STORED_RULE_DEPTH, parseGroupFilterShape, storedRuleTooDeep } from '../services/deviceGroupFilterShape';
import { deviceGroupIdsTakenByAnyOwner } from '../services/deviceGroupOwnership';
import { FilterQueryTimeoutError } from '../services/filterEngine';
import { orgRuleIndex, partnerGroupFilterRefusal, readOrgRuleGroups, type OrgRuleIndex } from '../services/groupFilterRefs';
import { AUTOMATION_ELIGIBLE_ORG_STATUSES } from '../services/tenantStatus';
import { buildAuditLogParams, requestLikeFromSnapshot, writeAuditEvent } from '../services/auditEvents';
import { markRequestAuditWritten } from '../services/auditRequestTracking';
import { getBullMQConnection, getRedis } from '../services/redis';
import { isPgUniqueViolation, pgErrorCode, pgErrorConstraint } from '../utils/pgErrors';
import { safeErrorMessage } from '../services/aiModels/safeDbError';
import { PG_UUID_REGEX } from '../utils/uuid';
import { isRetryableWhileDeferred } from '../db/deferUntilWritable';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';
import {
  readPartnerUserRulePage,
  readUnconvertedPage,
  readUnconvertedSummary,
  type UnconvertedOrgSummary,
  type UnconvertedPageBounds,
} from './savedFilterConversionScan';

export type SavedFilterConversionMode = 'off' | 'report' | 'enforce';

export type SavedFilterSkipReason =
  | 'invalid_json'
  | 'invalid_filter'
  | 'partner_group_reference'
  | 'cycle'
  | 'id_conflict'
  | 'evaluation_failed'
  /** The read-only classification itself threw; `details` holds the (scrubbed) error. */
  | 'classification_failed';

export const SAVED_FILTER_SKIP_REASONS: readonly SavedFilterSkipReason[] = [
  'invalid_json', 'invalid_filter', 'partner_group_reference', 'cycle', 'id_conflict', 'evaluation_failed', 'classification_failed',
];

/** The reasons a row is retried with backoff instead of on every run. */
export type BackoffReason = Extract<SavedFilterSkipReason, 'evaluation_failed' | 'classification_failed'>;

/**
 * The counts of one run. Every unconverted row found (`rows`) lands in exactly
 * one of: `converted`, `wouldConvert`, a `skipped` reason,
 * `rowsInUnavailableOrgs`, `inBackoff`, `overLimit`, `notExamined`,
 * `retryNextRun` or `changedDuringRun`.
 */
export interface SavedFilterConversionReport {
  mode: 'report' | 'enforce';
  /** Unconverted rows found. */
  rows: number;
  alreadyConverted: number;
  converted: number;
  /** Rows that pass every check that needs no write (report mode). */
  wouldConvert: number;
  skipped: Record<SavedFilterSkipReason, number>;
  /** Rows converted (enforce) or that would convert (report) under a suffixed name. */
  nameCollisions: number;
  createdBySiteRestrictedUsers: number; // ruling 10
  createdByPartnerUsers: number; // ruling 11
  /** Rows by partner users whose rule has no orgId or groupId condition. */
  partnerUserRowsQualifyingForPartnerWide: number;
  /** Organizations with unconverted rows. */
  orgs: number;
  /** Rows of organizations whose erasure or merge has started (or that are not eligible); left alone. */
  rowsInUnavailableOrgs: number;
  /** Rows not attempted this run because an earlier attempt failed and its backoff has not run out (enforce). */
  inBackoff: number;
  /** Rows not attempted because the organization's per-run limit was reached: rows that passed classification, and rows not read after it (enforce). */
  overLimit: number;
  /** Rows not read this run: past the per-organization bound (`MAX_EXAMINED_PER_ORG`). */
  notExamined: number;
  /**
   * Rows to retry next run with no backoff: the organization was busy (a lock,
   * or a unique violation other than the group id), or the row's
   * classification failed for a transient reason (lock, timeout, lost connection).
   */
  retryNextRun: number;
  /** Rows edited, deleted or converted elsewhere while this run converted them; retried next run with no backoff. */
  changedDuringRun: number;
}

/** The small key-value surface the job keeps its retry and audit state in. */
export interface ConversionStateStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
}

export interface SavedFilterConversionOptions {
  /** Only these organizations (tests, and the report script's scope). */
  orgIds?: string[];
  /** Retry and audit-dedupe state; defaults to Redis, `null` keeps none. */
  store?: ConversionStateStore | null;
  now?: () => number;
  perOrgLimit?: number;
  /** Rows of one organization classified per page (`EXAMINE_PAGE_SIZE`). */
  examinePageSize?: number;
  /** Rows of one organization read per run at most (`MAX_EXAMINED_PER_ORG`). */
  maxExaminedPerOrg?: number;
  rowDeadlineMs?: number;
  /** Test seam: runs inside the row transaction just before the conditional mark. */
  beforeMark?: (row: { id: string; orgId: string }) => Promise<void>;
}

const MODE_ENV = 'SAVED_FILTER_CONVERSION_MODE';
const DEFAULT_PER_ORG_LIMIT = 25;
/** An organization's unconverted rows are classified this many at a time, until its places are full. */
export const EXAMINE_PAGE_SIZE = 500;
/** At most this many unconverted rows of one organization are read (and so classified) per run. */
export const MAX_EXAMINED_PER_ORG = 5000;
const DEVICE_GROUPS_PKEY = 'device_groups_pkey';
const DEFAULT_ROW_DEADLINE_MS = 60_000;
const ROW_LOCK_TIMEOUT_MS = 10_000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_BACKOFF_MS = 24 * HOUR_MS;
const BACKOFF_STATE_TTL_SECONDS = 7 * 24 * 60 * 60;
const SKIP_AUDIT_TTL_SECONDS = 24 * 60 * 60;
const RESUME_STATE_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_GROUP_NAME = 255;
const BUSY_SQLSTATES: ReadonlySet<string> = new Set(['55P03', '40P01', '40001']);

/**
 * The configured mode. Unset or blank (the Compose files pass an unset value as
 * an empty string) is `enforce` (#13194 W6a). Anything but off/report/enforce
 * warns and runs `report`: a typo never converts.
 */
export function savedFilterConversionMode(env: Record<string, string | undefined> = process.env): SavedFilterConversionMode {
  const raw = (env[MODE_ENV] ?? '').trim().toLowerCase();
  if (raw === '') return 'enforce';
  if (raw === 'off' || raw === 'report' || raw === 'enforce') return raw;
  console.warn(`[SavedFilterConversion] ${MODE_ENV}=${JSON.stringify(env[MODE_ENV])} is not off, report or enforce; running report`);
  return 'report';
}

/** The group name for a converted row: its own, or with ` (2)`, ` (3)` … when the organization already has it. */
export function pickConvertedGroupName(base: string, taken: ReadonlySet<string>): { name: string; collided: boolean } {
  const fit = (suffix: string) => `${base.slice(0, MAX_GROUP_NAME - suffix.length)}${suffix}`;
  const plain = fit('');
  if (!taken.has(plain)) return { name: plain, collided: false };
  for (let n = 2; ; n++) {
    const candidate = fit(` (${n})`);
    if (!taken.has(candidate)) return { name: candidate, collided: true };
  }
}

/** Retry delay after the `attempt`-th failed evaluation: 1, 2, 4 … hours, ±20% jitter, at most 24 hours. */
export function conversionBackoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(HOUR_MS * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_MS);
  return Math.min(Math.round(base * (0.8 + 0.4 * random())), MAX_BACKOFF_MS);
}

/** A stored rule: jsonb normally holds the object; a string holds JSON text, which must parse. */
export function parseSavedFilterConditions(value: unknown): { ok: true; value: unknown } | { ok: false; details: string[] } {
  if (typeof value !== 'string') return { ok: true, value };
  try {
    return { ok: true, value: JSON.parse(value) };
  } catch (error) {
    return { ok: false, details: [`The stored rule is not valid JSON: ${error instanceof Error ? error.message : String(error)}`] };
  }
}

export interface SavedFilterRow {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  conditions: unknown;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** `updated_at` as Postgres prints it, at full precision: the conditional mark compares on it. */
  updatedAtRaw: string;
}

export type SavedFilterClassification =
  | { ok: true }
  | { ok: false; reason: SavedFilterSkipReason; details: string[] };

/**
 * The checks that need no write, in the order the conversion runs them: the
 * stored JSON, then the save service's checks for a dynamic org group with
 * this id (`checkConvertedOrgGroup`). `partnerId` is the organization's own
 * partner. A row past the referencing-group limit is one `enforce` would
 * attempt (the save refuses it, counted as `evaluation_failed`). `reads`:
 * what a batch caller already read (see `checkConvertedOrgGroup`).
 */
export async function classifySavedFilter(
  row: Pick<SavedFilterRow, 'id' | 'orgId' | 'conditions'>,
  partnerId: string | null,
  reads: ConvertedOrgGroupCheckReads = {},
): Promise<SavedFilterClassification> {
  const parsed = parseSavedFilterConditions(row.conditions);
  if (!parsed.ok) return { ok: false, reason: 'invalid_json', details: parsed.details };
  if (storedRuleTooDeep(parsed.value)) return { ok: false, reason: 'invalid_filter', details: [RULE_TOO_DEEP] };
  const checked = await checkConvertedOrgGroup({ id: row.id, orgId: row.orgId, partnerId, filterConditions: parsed.value }, reads);
  if (checked.ok || checked.reason === 'reference_limit') return { ok: true };
  return { ok: false, reason: checked.reason, details: checked.details };
}

/** The detail of a stored rule nested deeper than `MAX_STORED_RULE_DEPTH` (#13435). */
const RULE_TOO_DEEP = `The rule is nested more than ${MAX_STORED_RULE_DEPTH} levels deep`;

/**
 * A classification failure that says nothing about the row: a lock conflict,
 * a statement or lock timeout, or a lost or refused connection. Callers retry
 * (the job) or fail (a request) instead of recording `classification_failed`.
 */
export function isTransientClassificationError(error: unknown): boolean {
  const code = pgErrorCode(error);
  if (code && (BUSY_SQLSTATES.has(code) || code === '57014')) return true;
  return isRetryableWhileDeferred(error);
}

/**
 * A deterministic classification failure (a non-database error, or a data
 * error such as 22P02), as a row result: the error's message, scrubbed of
 * query values. Transient errors are not row results: see
 * `isTransientClassificationError`.
 */
export function classificationFailure(error: unknown): SavedFilterClassification {
  return { ok: false, reason: 'classification_failed', details: [safeErrorMessage(error)] };
}

// ---------------------------------------------------------------------------
// Retry state
// ---------------------------------------------------------------------------

const backoffKey = (id: string, updatedAtRaw: string) => `saved-filter-conversion:backoff:${id}:${updatedAtRaw}`;
const skipAuditKey = (id: string) => `saved-filter-conversion:skip-audit:${id}`;

export interface ConversionFailureState {
  attempts: number;
  retryAt: number;
  details: string[];
  /** Absent in state written before `classification_failed` existed: `evaluation_failed`. */
  reason?: BackoffReason;
}

export function redisConversionStateStore(): ConversionStateStore | null {
  const redis = getRedis();
  if (!redis) return null;
  return {
    get: (key) => redis.get(key),
    set: async (key, value, ttlSeconds) => { await redis.set(key, value, 'EX', ttlSeconds); },
    setIfAbsent: async (key, value, ttlSeconds) => (await redis.set(key, value, 'EX', ttlSeconds, 'NX')) === 'OK',
  };
}

/**
 * The recorded failure of a row as it stands (its current `updated_at`), and
 * whether the store could answer at all: `available` is false with no store or
 * when the read fails.
 */
export async function readConversionFailureState(
  store: ConversionStateStore | null,
  id: string,
  updatedAtRaw: string,
): Promise<{ failure: ConversionFailureState | null; available: boolean }> {
  if (!store) return { failure: null, available: false };
  let raw: string | null;
  try {
    raw = await store.get(backoffKey(id, updatedAtRaw));
  } catch (error) {
    console.warn(`[SavedFilterConversion] could not read the retry state of ${id}; retrying it now: ${safeErrorMessage(error)}`);
    return { failure: null, available: false };
  }
  if (!raw) return { failure: null, available: true };
  try {
    const parsed = JSON.parse(raw) as Partial<ConversionFailureState>;
    if (typeof parsed.attempts !== 'number' || typeof parsed.retryAt !== 'number') return { failure: null, available: true };
    return {
      failure: {
        attempts: parsed.attempts,
        retryAt: parsed.retryAt,
        details: Array.isArray(parsed.details) ? parsed.details.map(String) : [],
        ...(parsed.reason === 'classification_failed' || parsed.reason === 'evaluation_failed' ? { reason: parsed.reason } : {}),
      },
      available: true,
    };
  } catch {
    console.warn(`[SavedFilterConversion] the retry state of ${id} is unreadable; retrying it now`);
    return { failure: null, available: true };
  }
}

/** The recorded failure of a row as it stands (its current `updated_at`), if any. */
export async function readConversionFailure(store: ConversionStateStore | null, id: string, updatedAtRaw: string): Promise<ConversionFailureState | null> {
  return (await readConversionFailureState(store, id, updatedAtRaw)).failure;
}

async function recordConversionFailure(store: ConversionStateStore | null, row: SavedFilterRow, reason: BackoffReason, details: string[], now: number): Promise<void> {
  if (!store) return;
  const previous = await readConversionFailure(store, row.id, row.updatedAtRaw);
  const attempts = (previous?.attempts ?? 0) + 1;
  const state: ConversionFailureState = { attempts, retryAt: now + conversionBackoffMs(attempts), details, reason };
  try {
    await store.set(backoffKey(row.id, row.updatedAtRaw), JSON.stringify(state), BACKOFF_STATE_TTL_SECONDS);
  } catch (error) {
    console.warn(`[SavedFilterConversion] could not record the retry state of ${row.id}; it is retried next run: ${safeErrorMessage(error)}`);
  }
}

// ---------------------------------------------------------------------------
// One row
// ---------------------------------------------------------------------------

type RowOutcome =
  | { kind: 'converted'; collided: boolean }
  | { kind: 'skipped'; reason: SavedFilterSkipReason; details: string[]; cause: SkipCause }
  | { kind: 'busy' }
  | { kind: 'changed' }
  | { kind: 'org_unavailable' };

/** Where a skip came from, for the per-row log line (the reason alone does not tell a deadline from a refusal). */
type SkipCause = 'classification' | 'refused' | 'deadline' | 'statement_timeout' | 'unique_violation' | 'audit_write' | 'error';

/** Carries a non-conversion outcome out of the row transaction, rolling it back. */
class RowOutcomeSignal extends Error {
  constructor(readonly outcome: RowOutcome) {
    super(`saved filter conversion: ${outcome.kind}`);
  }
}

function skipReasonForRefusal(reason: ConvertedGroupRefusalReason): SavedFilterSkipReason {
  // More referencing groups than one save re-evaluates is a referencing-group
  // refusal of the save: counted with the evaluation failures and retried.
  return reason === 'reference_limit' ? 'evaluation_failed' : reason;
}

const conversionLockKey = (orgId: string) => `saved_filter_conversion:${orgId}`;

function isEligibleOrg(org: { status: string; deletedAt: Date | null } | undefined): boolean {
  return !!org && org.deletedAt === null && (AUTOMATION_ELIGIBLE_ORG_STATUSES as readonly string[]).includes(org.status);
}

async function takenGroupNames(orgId: string): Promise<Set<string>> {
  const rows = await db.select({ name: deviceGroups.name }).from(deviceGroups).where(eq(deviceGroups.orgId, orgId));
  return new Set(rows.map((row) => row.name));
}

const CONVERSION_AUDIT_FAILED = 'The conversion\'s audit row could not be written';

/**
 * The success audit row, inserted in the conversion's own transaction: the
 * group, the mark and this row commit together or not at all, so a process
 * that stops right after the commit still leaves the row. If the insert
 * fails, the conversion rolls back and the row is retried with backoff
 * (`evaluation_failed`, cause `audit_write`).
 */
async function insertConversionAudit(row: SavedFilterRow, name: string, deviceCount: number): Promise<void> {
  const { actorType = 'system', partnerId: _partnerId, trigger: _trigger, ...auditRow } = buildAuditLogParams(requestLikeFromSnapshot({}), {
    orgId: row.orgId, action: 'device_group.converted_from_saved_filter', resourceType: 'device_group',
    resourceId: row.id, resourceName: name, result: 'success', actorType: 'system', actorId: null,
    details: { savedFilterId: row.id, savedFilterName: row.name, deviceCount },
  });
  // An org row carries no partner id (audit_logs_partner_only_without_org_chk).
  await db.insert(auditLogs).values({ actorType, ...auditRow, orgId: row.orgId, partnerId: null });
  markRequestAuditWritten();
}

async function convertRow(row: SavedFilterRow, options: Required<Pick<SavedFilterConversionOptions, 'rowDeadlineMs'>> & Pick<SavedFilterConversionOptions, 'beforeMark'>): Promise<RowOutcome> {
  const started = Date.now();
  try {
    return await runOutsideDbContext(() => withSystemDbAccessContext(async (): Promise<RowOutcome> => {
      await db.execute(sql`SELECT set_config('lock_timeout', ${`${ROW_LOCK_TIMEOUT_MS}ms`}, true), set_config('statement_timeout', ${`${options.rowDeadlineMs}ms`}, true)`);
      const [lock] = await db.execute<{ locked: boolean }>(sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${conversionLockKey(row.orgId)}, 0)) AS locked`);
      if (!lock?.locked) throw new RowOutcomeSignal({ kind: 'busy' });

      const [org] = await db.select({ status: organizations.status, deletedAt: organizations.deletedAt, partnerId: organizations.partnerId })
        .from(organizations).where(eq(organizations.id, row.orgId)).limit(1).for('share');
      if (!isEligibleOrg(org)) throw new RowOutcomeSignal({ kind: 'org_unavailable' });

      const parsed = parseSavedFilterConditions(row.conditions);
      if (!parsed.ok) throw new RowOutcomeSignal({ kind: 'skipped', reason: 'invalid_json', details: parsed.details, cause: 'refused' });
      if (storedRuleTooDeep(parsed.value)) throw new RowOutcomeSignal({ kind: 'skipped', reason: 'invalid_filter', details: [RULE_TOO_DEEP], cause: 'refused' });

      const { name, collided } = pickConvertedGroupName(row.name, await takenGroupNames(row.orgId));
      const created = await createConvertedOrgDeviceGroup({
        id: row.id, orgId: row.orgId, partnerId: org!.partnerId, name, description: row.description,
        createdBy: row.createdBy, createdAt: row.createdAt, updatedAt: row.updatedAt, filterConditions: parsed.value,
      });
      if (!created.ok) {
        if ('reason' in created) {
          throw new RowOutcomeSignal({ kind: 'skipped', reason: skipReasonForRefusal(created.reason), details: created.details, cause: 'refused' });
        }
        if (created.refusal.body.code === ERROR_CODES.GROUP_SAVE_RETRY) throw new RowOutcomeSignal({ kind: 'busy' });
        throw new RowOutcomeSignal({
          kind: 'skipped', reason: 'evaluation_failed', cause: 'refused',
          details: [String(created.refusal.body.error ?? 'The group could not be saved')],
        });
      }

      if (Date.now() - started > options.rowDeadlineMs) {
        throw new RowOutcomeSignal({ kind: 'skipped', reason: 'evaluation_failed', details: ['The conversion ran past its deadline'], cause: 'deadline' });
      }
      await options.beforeMark?.({ id: row.id, orgId: row.orgId });
      try {
        await insertConversionAudit(row, name, created.deviceCount);
      } catch (error) {
        // A lock or serialization conflict is a busy organization, as anywhere in the row.
        const code = pgErrorCode(error);
        if (code && BUSY_SQLSTATES.has(code)) throw error;
        console.error(`[SavedFilterConversion] audit row of savedFilterId=${row.id} orgId=${row.orgId} could not be written; conversion rolled back: ${safeErrorMessage(error)}`);
        throw new RowOutcomeSignal({ kind: 'skipped', reason: 'evaluation_failed', details: [CONVERSION_AUDIT_FAILED], cause: 'audit_write' });
      }
      const marked = await db.update(savedFilters).set({ convertedAt: new Date() })
        .where(and(
          eq(savedFilters.id, row.id),
          eq(savedFilters.orgId, row.orgId),
          sql`${savedFilters.updatedAt} = ${row.updatedAtRaw}::timestamp`,
          isNull(savedFilters.convertedAt),
        ))
        .returning({ id: savedFilters.id });
      if (marked.length === 0) throw new RowOutcomeSignal({ kind: 'changed' });
      return { kind: 'converted', collided };
    }, 'savedFilterConversion.row'));
  } catch (error) {
    if (error instanceof RowOutcomeSignal) return error.outcome;
    const code = pgErrorCode(error);
    // Another owner took the id after the pre-check: the row can never convert as it is.
    if (isPgUniqueViolation(error, DEVICE_GROUPS_PKEY)) {
      return { kind: 'skipped', reason: 'id_conflict', details: ['A device group with this id already exists'], cause: 'unique_violation' };
    }
    if (code === '23505') {
      // Some other unique index (a membership or log row raced): nothing about
      // the row itself, so it is retried next run like a busy organization.
      console.warn(`[SavedFilterConversion] unique violation converting savedFilterId=${row.id} orgId=${row.orgId} constraint=${pgErrorConstraint(error) ?? 'unknown'}; retried next run`);
      return { kind: 'busy' };
    }
    if (code && BUSY_SQLSTATES.has(code)) return { kind: 'busy' };
    if (error instanceof FilterQueryTimeoutError || code === '57014') {
      return { kind: 'skipped', reason: 'evaluation_failed', details: ['The group\'s rule ran out of time'], cause: 'statement_timeout' };
    }
    console.error(`[SavedFilterConversion] conversion of savedFilterId=${row.id} orgId=${row.orgId} failed: ${safeErrorMessage(error)}`);
    return { kind: 'skipped', reason: 'evaluation_failed', details: ['The group could not be created or evaluated'], cause: 'error' };
  }
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

function emptyReport(mode: 'report' | 'enforce'): SavedFilterConversionReport {
  return {
    mode, rows: 0, alreadyConverted: 0, converted: 0, wouldConvert: 0,
    skipped: Object.fromEntries(SAVED_FILTER_SKIP_REASONS.map((reason) => [reason, 0])) as Record<SavedFilterSkipReason, number>,
    nameCollisions: 0, createdBySiteRestrictedUsers: 0, createdByPartnerUsers: 0, partnerUserRowsQualifyingForPartnerWide: 0,
    orgs: 0, rowsInUnavailableOrgs: 0, inBackoff: 0, overLimit: 0, notExamined: 0, retryNextRun: 0, changedDuringRun: 0,
  };
}

function qualifiesForPartnerWide(conditions: unknown): boolean {
  const parsed = parseSavedFilterConditions(conditions);
  if (!parsed.ok || storedRuleTooDeep(parsed.value)) return false;
  const shape = parseGroupFilterShape(parsed.value);
  return shape.ok && partnerGroupFilterRefusal(shape.filter) === null;
}

/** Rows by partner users whose rule could become partner-wide (ruling 11), over every unconverted row, a page at a time. */
async function countPartnerWideQualifying(orgIds: string[] | undefined, pageSize: number): Promise<number> {
  let count = 0;
  let after: string | null = null;
  for (;;) {
    const page = await readPartnerUserRulePage(orgIds, after, pageSize);
    for (const row of page) if (qualifiesForPartnerWide(row.conditions)) count += 1;
    if (page.length < pageSize) return count;
    after = page.at(-1)!.id;
  }
}

/**
 * The read-only classification of one row, in its own system transaction (a
 * savepoint if a context were held), with the catch outside it: a row whose
 * classification throws deterministically is `classification_failed`, one
 * that fails for a transient reason is `transient`, and the run goes on. The
 * organization's rule groups and their reference graph are read and built
 * once per organization (`orgIndex`); the ids of a page, once per page
 * (`takenIds`).
 */
async function classifyRow(
  row: SavedFilterRow,
  org: UnconvertedOrgSummary,
  orgIndex: { current?: OrgRuleIndex },
  takenIds: ReadonlySet<string> | null,
): Promise<SavedFilterClassification | 'transient'> {
  try {
    return await withSystemDbAccessContextIsolated(async () => {
      orgIndex.current ??= orgRuleIndex(await readOrgRuleGroups(row.orgId));
      return classifySavedFilter(row, org.partnerId, { orgIndex: orgIndex.current, idTaken: takenIds?.has(row.id) });
    });
  } catch (error) {
    if (isTransientClassificationError(error)) {
      console.warn(`[SavedFilterConversion] classification of savedFilterId=${row.id} orgId=${row.orgId} failed transiently; retried next run: ${safeErrorMessage(error)}`);
      return 'transient';
    }
    return classificationFailure(error);
  }
}

/**
 * The ids of a page that an existing device group already holds, in one read.
 * When the read fails, null: each row of the page checks its own id.
 */
async function takenIdsOfPage(rows: readonly SavedFilterRow[]): Promise<ReadonlySet<string> | null> {
  try {
    return await withSystemDbAccessContextIsolated(() => deviceGroupIdsTakenByAnyOwner(rows.map((row) => row.id)));
  } catch (error) {
    console.warn(`[SavedFilterConversion] page id check failed; each row checks its own: ${safeErrorMessage(error)}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Resume position (enforce)
// ---------------------------------------------------------------------------

const resumeKey = (orgId: string) => `saved-filter-conversion:resume:${orgId}`;

/** Where enforce starts reading an organization: after this row id, or at the beginning (null). */
async function readResumePosition(store: ConversionStateStore | null, orgId: string): Promise<string | null> {
  if (!store) return null;
  try {
    const value = await store.get(resumeKey(orgId));
    return value && PG_UUID_REGEX.test(value) ? value.toLowerCase() : null;
  } catch (error) {
    console.warn(`[SavedFilterConversion] could not read the resume position of orgId=${orgId}; reading from the beginning: ${safeErrorMessage(error)}`);
    return null;
  }
}

/** `position`: the row to read after next run, or null to start at the beginning. */
async function writeResumePosition(store: ConversionStateStore | null, orgId: string, position: string | null): Promise<void> {
  if (!store) return;
  try {
    await store.set(resumeKey(orgId), position ?? '', RESUME_STATE_TTL_SECONDS);
  } catch (error) {
    console.warn(`[SavedFilterConversion] could not record the resume position of orgId=${orgId}: ${safeErrorMessage(error)}`);
  }
}

// ---------------------------------------------------------------------------
// The walk of one organization
// ---------------------------------------------------------------------------

interface OrgWalk {
  /** Rows read. */
  read: number;
  /** A page read failed: the rows not read are retried next run. */
  failed: boolean;
  /** The last row read, or null when none was. */
  lastId: string | null;
  /** Every row was read: both laps ran out. */
  complete: boolean;
  /** `visit` asked to stop (the organization's places are full). */
  stopped: boolean;
}

/**
 * Reads one organization's unconverted rows a page at a time, in id order,
 * from just after `start` to the end, then (when `start` is set) from the
 * beginning up to `start`, until `visit` answers `stop` or `maxRows` rows are
 * read. A page is cut to what is left of `maxRows`, so no row past the bound
 * is read. `visit` gets each page with the id its read started after (null at
 * the beginning). A page read that fails ends the walk as `failed`, logged
 * with the organization: the run goes on with the next organization.
 */
async function walkOrganization(
  orgId: string,
  start: string | null,
  pageSize: number,
  maxRows: number,
  visit: (page: SavedFilterRow[], after: string | null) => Promise<'continue' | 'stop'>,
): Promise<OrgWalk> {
  const walk: OrgWalk = { read: 0, failed: false, lastId: null, complete: false, stopped: false };
  const laps: UnconvertedPageBounds[] = start ? [{ after: start, upTo: null }, { after: null, upTo: start }] : [{ after: null, upTo: null }];
  for (const lap of laps) {
    let after = lap.after;
    for (;;) {
      const limit = Math.min(pageSize, maxRows - walk.read);
      if (limit <= 0) return walk;
      let page: SavedFilterRow[];
      try {
        page = await readUnconvertedPage(orgId, { after, upTo: lap.upTo }, limit);
      } catch (error) {
        console.warn(`[SavedFilterConversion] could not read the unconverted rows of orgId=${orgId}; retried next run: ${safeErrorMessage(error)}`);
        walk.failed = true;
        return walk;
      }
      walk.read += page.length;
      if (page.length > 0) walk.lastId = page.at(-1)!.id;
      if (page.length > 0 && (await visit(page, after)) === 'stop') {
        walk.stopped = true;
        return walk;
      }
      if (page.length < limit) break;
      after = page.at(-1)!.id;
    }
  }
  walk.complete = true;
  return walk;
}

function logExaminationBound(orgId: string, notExamined: number, bound: number): void {
  console.warn(`[SavedFilterConversion] examination bound reached: orgId=${orgId} notExamined=${notExamined} bound=${bound}; examined next run`);
}

function logRowSkip(row: SavedFilterRow, reason: SavedFilterSkipReason, cause: SkipCause): void {
  console.warn(`[SavedFilterConversion] not converted: savedFilterId=${row.id} orgId=${row.orgId} reason=${reason} cause=${cause}`);
}

/**
 * Counts what one organization's walk did not read, and returns the rows the
 * organization counts in `report.rows`: what the summary found, or more when
 * rows were added while the run read them.
 */
function settleWalk(org: UnconvertedOrgSummary, walk: OrgWalk, report: SavedFilterConversionReport, maxExamined: number): number {
  const total = walk.complete ? walk.read : Math.max(org.rows, walk.read);
  const unread = total - walk.read;
  if (unread > 0) {
    if (walk.failed) report.retryNextRun += unread;
    else if (walk.stopped) report.overLimit += unread;
    else {
      report.notExamined += unread;
      logExaminationBound(org.orgId, unread, maxExamined);
    }
  }
  return total;
}

interface WalkOptions {
  pageSize: number;
  maxExamined: number;
}

/** Report mode: every read and classification, no write, no evaluation, no state. */
async function classifyOrganization(org: UnconvertedOrgSummary, report: SavedFilterConversionReport, walkOptions: WalkOptions): Promise<number> {
  const orgIndex: { current?: OrgRuleIndex } = {};
  let taken: Set<string> | null = null;
  const walk = await walkOrganization(org.orgId, null, walkOptions.pageSize, walkOptions.maxExamined, async (page) => {
    const takenIds = await takenIdsOfPage(page);
    for (const row of page) {
      const classification = await classifyRow(row, org, orgIndex, takenIds);
      if (classification === 'transient') {
        report.retryNextRun += 1;
        continue;
      }
      if (!classification.ok) {
        report.skipped[classification.reason] += 1;
        if (classification.reason === 'classification_failed') logRowSkip(row, classification.reason, 'classification');
        continue;
      }
      taken ??= await withSystemDbAccessContext(() => takenGroupNames(row.orgId), 'savedFilterConversion.names');
      const picked = pickConvertedGroupName(row.name, taken);
      taken.add(picked.name);
      if (picked.collided) report.nameCollisions += 1;
      report.wouldConvert += 1;
    }
    return 'continue';
  });
  return settleWalk(org, walk, report, walkOptions.maxExamined);
}

/**
 * Enforce mode, first half: the organization's due rows, up to its per-run
 * limit. Each row is classified (read-only) before it may take one of the
 * organization's places, so rows that can never convert as they stand do not
 * hold the places of valid rows with higher ids; they are counted under their
 * reason every run. The walk starts after the organization's resume position
 * and records a new one when it stops at the bound, so rows behind more
 * refused rows than the bound are read on a later run.
 */
async function dueRowsOfOrganization(
  org: UnconvertedOrgSummary,
  report: SavedFilterConversionReport,
  walkOptions: WalkOptions,
  perOrgLimit: number,
  store: ConversionStateStore | null,
  now: () => number,
): Promise<{ due: SavedFilterRow[]; total: number }> {
  const orgIndex: { current?: OrgRuleIndex } = {};
  const due: SavedFilterRow[] = [];
  /** The row read just before the first due row (null: the beginning), once one is due. */
  let beforeFirstDue: string | null | undefined;
  const start = await readResumePosition(store, org.orgId);
  const walk = await walkOrganization(org.orgId, start, walkOptions.pageSize, walkOptions.maxExamined, async (page, pageAfter) => {
    const takenIds = await takenIdsOfPage(page);
    for (const [index, row] of page.entries()) {
      const failure = await readConversionFailure(store, row.id, row.updatedAtRaw);
      if (failure && failure.retryAt > now()) {
        report.inBackoff += 1;
        continue;
      }
      const classification = await classifyRow(row, org, orgIndex, takenIds);
      if (classification === 'transient') {
        report.retryNextRun += 1;
        continue;
      }
      if (!classification.ok) {
        report.skipped[classification.reason] += 1;
        logRowSkip(row, classification.reason, 'classification');
        if (classification.reason === 'classification_failed') {
          await recordConversionFailure(store, row, 'classification_failed', classification.details, now());
        }
        await auditSkip(store, row, classification.reason, classification.details);
        continue;
      }
      if (due.length >= perOrgLimit) report.overLimit += 1;
      else {
        if (due.length === 0) beforeFirstDue = index === 0 ? pageAfter : page[index - 1]!.id;
        due.push(row);
      }
    }
    // Once the places are full, the rest of the organization waits for a later run.
    return due.length >= perOrgLimit ? 'stop' : 'continue';
  });
  // A walk that stopped on full places, or on a failed read, keeps its
  // position: the rows it converts leave the scan. One that read everything
  // starts over next run. One that stopped at the bound starts next run after
  // the last row it read, or just before its first due row if it found one,
  // so a due row that does not convert this run (a busy organization, a run
  // that ends early) is read again first.
  if (walk.complete) {
    if (start !== null) await writeResumePosition(store, org.orgId, null);
  } else if (!walk.stopped && !walk.failed && walk.lastId) {
    await writeResumePosition(store, org.orgId, beforeFirstDue !== undefined ? beforeFirstDue : walk.lastId);
  }
  return { due, total: settleWalk(org, walk, report, walkOptions.maxExamined) };
}

/** Interleaves each organization's due rows, one per organization in turn. */
function rotate<T>(byOrg: Map<string, T[]>): T[] {
  const lists = [...byOrg.values()];
  const out: T[] = [];
  for (let i = 0; lists.some((list) => i < list.length); i++) {
    for (const list of lists) if (i < list.length) out.push(list[i]!);
  }
  return out;
}

function audit(event: { orgId: string; action: string; resourceType: string; resourceId: string; resourceName: string; result: 'success' | 'failure'; details: Record<string, unknown> }): void {
  writeAuditEvent(requestLikeFromSnapshot({}), { ...event, actorType: 'system', actorId: null });
}

async function auditSkip(store: ConversionStateStore | null, row: SavedFilterRow, reason: SavedFilterSkipReason, details: string[]): Promise<void> {
  // At most one skip audit per row per day; with no store, none.
  if (!store) return;
  try {
    if (!(await store.setIfAbsent(skipAuditKey(row.id), reason, SKIP_AUDIT_TTL_SECONDS))) return;
  } catch (error) {
    console.warn(`[SavedFilterConversion] could not dedupe the skip audit of ${row.id}; not written: ${safeErrorMessage(error)}`);
    return;
  }
  audit({
    orgId: row.orgId, action: 'device_group.saved_filter_conversion_skipped', resourceType: 'saved_filter',
    resourceId: row.id, resourceName: row.name, result: 'failure', details: { reason, details },
  });
}

/** Enforce mode, second half: converts the due rows, one per organization in turn. */
async function convertDue(dueByOrg: Map<string, SavedFilterRow[]>, report: SavedFilterConversionReport, options: SavedFilterConversionOptions, store: ConversionStateStore | null): Promise<void> {
  const now = options.now ?? Date.now;
  const rowDeadlineMs = options.rowDeadlineMs ?? DEFAULT_ROW_DEADLINE_MS;
  // An organization that was busy, or found unavailable, is not tried again this run.
  const stoppedOrgs = new Map<string, 'busy' | 'unavailable'>();
  for (const row of rotate(dueByOrg)) {
    const stopped = stoppedOrgs.get(row.orgId);
    if (stopped === 'unavailable') report.rowsInUnavailableOrgs += 1;
    if (stopped === 'busy') report.retryNextRun += 1;
    if (stopped) continue;
    const outcome = await convertRow(row, { rowDeadlineMs, beforeMark: options.beforeMark });
    switch (outcome.kind) {
      case 'converted':
        report.converted += 1;
        // Its success audit row committed with the conversion (insertConversionAudit).
        if (outcome.collided) report.nameCollisions += 1;
        break;
      case 'skipped':
        report.skipped[outcome.reason] += 1;
        logRowSkip(row, outcome.reason, outcome.cause);
        if (outcome.reason === 'evaluation_failed' || outcome.reason === 'classification_failed') {
          await recordConversionFailure(store, row, outcome.reason, outcome.details, now());
        }
        await auditSkip(store, row, outcome.reason, outcome.details);
        break;
      case 'busy':
        report.retryNextRun += 1;
        stoppedOrgs.set(row.orgId, 'busy');
        break;
      case 'changed':
        report.changedDuringRun += 1;
        break;
      case 'org_unavailable':
        report.rowsInUnavailableOrgs += 1;
        stoppedOrgs.set(row.orgId, 'unavailable');
        break;
    }
  }
}

export async function runSavedFilterConversion(
  mode: 'report' | 'enforce',
  options: SavedFilterConversionOptions = {},
): Promise<SavedFilterConversionReport> {
  if (hasDbAccessContext()) throw new Error('saved filter conversion requires no ambient DB context');
  const store = options.store === undefined ? redisConversionStateStore() : options.store;
  const walkOptions: WalkOptions = {
    pageSize: Math.max(1, options.examinePageSize ?? EXAMINE_PAGE_SIZE),
    maxExamined: options.maxExaminedPerOrg ?? MAX_EXAMINED_PER_ORG,
  };
  const now = options.now ?? Date.now;
  const perOrgLimit = options.perOrgLimit ?? DEFAULT_PER_ORG_LIMIT;
  const { orgs, alreadyConverted } = await readUnconvertedSummary(options.orgIds);

  const report = emptyReport(mode);
  report.alreadyConverted = alreadyConverted;
  report.orgs = orgs.length;
  for (const org of orgs) {
    report.createdBySiteRestrictedUsers += org.siteRestrictedRows;
    report.createdByPartnerUsers += org.partnerUserRows;
  }
  if (report.createdByPartnerUsers > 0) {
    try {
      report.partnerUserRowsQualifyingForPartnerWide = await countPartnerWideQualifying(options.orgIds, walkOptions.pageSize);
    } catch (error) {
      // A report count only: the run goes on without it.
      console.warn(`[SavedFilterConversion] the partner-wide count could not be read; reported as 0: ${safeErrorMessage(error)}`);
    }
  }

  // An organization the summary saw as unavailable is left alone, unread. The
  // eligibility that counts for a conversion is read again in each row's
  // transaction, under its row lock (convertRow): an erasure or merge that
  // starts after the summary is seen there.
  const dueByOrg = new Map<string, SavedFilterRow[]>();
  for (const org of orgs) {
    if (!isEligibleOrg({ status: org.orgStatus, deletedAt: org.orgDeletedAt })) {
      report.rowsInUnavailableOrgs += org.rows;
      report.rows += org.rows;
      continue;
    }
    if (mode === 'report') {
      report.rows += await classifyOrganization(org, report, walkOptions);
      continue;
    }
    const { due, total } = await dueRowsOfOrganization(org, report, walkOptions, perOrgLimit, store, now);
    report.rows += total;
    if (due.length > 0) dueByOrg.set(org.orgId, due);
  }
  if (mode === 'enforce') await convertDue(dueByOrg, report, options, store);
  console.log(`saved_filter_conversion_report ${JSON.stringify(report)}`);
  return report;
}

// ---------------------------------------------------------------------------
// Queue and worker
// ---------------------------------------------------------------------------

export const SAVED_FILTER_CONVERSION_QUEUE = 'saved-filter-conversion';
const JOB_NAME = 'saved-filter-conversion';

let queue: Queue | null = null;
let worker: Worker | null = null;

function getQueue(): Queue {
  if (!queue) queue = new Queue(SAVED_FILTER_CONVERSION_QUEUE, { connection: getBullMQConnection() });
  return queue;
}

/** Runs the configured mode; `off` runs nothing. */
export async function processSavedFilterConversion(): Promise<SavedFilterConversionReport | null> {
  const mode = savedFilterConversionMode();
  if (mode === 'off') return null;
  return runSavedFilterConversion(mode);
}

/** At worker start and hourly; with the mode `off`, nothing is enqueued and any schedule is removed. */
export async function scheduleSavedFilterConversion(): Promise<void> {
  const target = getQueue();
  for (const job of await target.getRepeatableJobs()) {
    if (job.name === JOB_NAME) await target.removeRepeatableByKey(job.key);
  }
  if (savedFilterConversionMode() === 'off') return;
  const options = { attempts: 1, removeOnComplete: { count: 20 }, removeOnFail: { count: 50 } };
  await target.add(JOB_NAME, { queuedAt: new Date().toISOString() }, {
    ...options, jobId: JOB_NAME, repeat: { pattern: jobSchedule('saved-filter-conversion') },
  });
  // The startup run is removed when it ends, so the next start can add it again.
  await target.add(JOB_NAME, { queuedAt: new Date().toISOString(), startup: true }, { attempts: 1, jobId: `${JOB_NAME}-startup`, removeOnComplete: true, removeOnFail: true });
}

export async function initializeSavedFilterConversion(): Promise<void> {
  worker = new Worker(SAVED_FILTER_CONVERSION_QUEUE, () => processSavedFilterConversion(), { connection: getBullMQConnection(), concurrency: 1 });
  attachWorkerObservability(worker, 'savedFilterConversionWorker');
  worker.on('error', (error) => console.error('[SavedFilterConversion] worker error:', error));
  worker.on('failed', (job, error) => console.error(`[SavedFilterConversion] run ${job?.id} failed:`, error));
  await scheduleSavedFilterConversion();
}

export async function shutdownSavedFilterConversion(): Promise<void> {
  if (worker) { await worker.close(); worker = null; }
  if (queue) { await queue.close(); queue = null; }
}
