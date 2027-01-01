import { createHash, randomUUID } from 'node:crypto';
import { isMachineWideScope, machineWideSoftware } from './softwareInventoryScope';
import type {
  LegacySoftwareInventoryReport,
  SoftwareInventoryItem,
  SoftwareInventoryObservationV2,
} from '@breeze/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { deviceVulnerabilities, softwareInventory } from '../db/schema';
import { tightenLockTimeout } from '../db/lockTimeout';
import { requestDeviceGroupReevaluationAfterCommit } from '../jobs/deviceGroupJobs';
import { resolveInventoryVersion } from '../routes/agents/agentSelfInventory';
import { sanitizeDate } from '../routes/agents/helpers';
import { pgErrorCode, retryOnTransientLockError } from '../utils/pgErrors';
import { chunkRows } from '../utils/chunkRows';
import { captureMessage } from './sentry';
import { throttledReporter } from './sentryThrottle';
import {
  softwareReportContentDigest,
  softwareReportIdentityDigest,
  softwareVisibleDigest,
  storedRowsFingerprint,
} from './softwareInventoryFreshness';
import { SOFTWARE_GROUP_FILTER_FIELDS, type SoftwareGroupFilterField } from './softwareGroupFilterFields';
import { settleRemovalTargetsAfterInventoryReport } from './softwareRemoval/outcomes';

export { SOFTWARE_GROUP_FILTER_FIELDS } from './softwareGroupFilterFields';

/**
 * Bound for `lock_timeout`, set at the top of the ingest transaction (#3925).
 *
 * `correlateOrg`'s per-org pass (vulnerabilityCorrelation.ts) can legitimately
 * hold `device_vulnerabilities` / `software_inventory` row locks for its whole
 * duration — see the lock-ordering comment there. Before this, an ingest that
 * overlapped a pass WAITED on those locks with nothing bounding the wait
 * (`idle_in_transaction_session_timeout` doesn't apply — a backend blocked on
 * a lock isn't idle). If the wait outlived the agent's 30s HTTP budget
 * (`sendInventoryData` in agent/internal/heartbeat/heartbeat.go), the report
 * was dropped SILENTLY: no SQLSTATE, so no Sentry event and no retry log.
 *
 * `lock_timeout` bounds each lock ACQUISITION separately, not the statement as
 * a whole (see the caveat and measured PG16 repro on `tightenLockTimeout` in
 * `../db/lockTimeout`) — `replaceSoftwareInventoryProjection`'s
 * `deviceVulnerabilities` `FOR UPDATE` locks every finding row linked to this
 * device in one statement, so a run of staggered blockers could in principle
 * stack past 5s. `retryOnTransientLockError`'s 3 attempts at 5s each is
 * therefore a floor on how quickly a persistently-contended report gives up
 * LOUDLY, not a hard ceiling on total wait time. What this bound does
 * guarantee unconditionally: no single lock acquisition can wait forever, so
 * the wait that used to be silently unbounded is now always eventually
 * bounded and, when exceeded, LOUD (retry log + Sentry via the caller's error
 * handler) instead of silent. Pairing this with `tightenStatementTimeout` to
 * cap the whole multi-row statement is a reasonable follow-up, deliberately
 * left out of #3925's scope (see the issue).
 *
 * Not restored on success: this transaction is the entire scope of one
 * ingest attempt. `runOutsideDbContext`/`withSystemDbAccessContext` open a
 * fresh system-scoped outer transaction for the WHOLE `retryOnTransientLockError`
 * call (spanning all retry attempts, each its own SAVEPOINT via this
 * `db.transaction`), and that outer transaction commits as soon as this
 * function returns — so there is no later statement in the same outer
 * transaction that the tighter bound could wrongly govern.
 */
export const INVENTORY_LOCK_TIMEOUT_MS = 5000;

export type SoftwareInventoryDecisionReason =
  | 'accepted_legacy'
  | 'retained_legacy_empty'
  | 'retained_legacy_after_v2'
  | 'accepted_complete'
  | 'rejected_partial'
  | 'rejected_failed'
  | 'rejected_truncated'
  | 'rejected_count_collapse'
  | 'rejected_out_of_order';

type Decision = {
  acceptedForInventory: boolean;
  absenceResolutionEligible: boolean;
  reasonCode: SoftwareInventoryDecisionReason;
};

type DecisionState = {
  latestReceivedAt: Date | null;
  latestObservationId: string | null;
  hasAcceptedV2: boolean;
  visibleItemCount: number;
  latestAcceptedExpectedSources: string[] | null;
};

export class SoftwareInventoryObservationConflictError extends Error {
  readonly code = 'software_inventory_observation_conflict';
  constructor() {
    super('Software inventory observation conflict');
  }
}

/**
 * Throttled because the condition is bursty by construction: contention on
 * `device_vulnerabilities` / `software_inventory` is fleet-wide, so a single
 * long-running `correlateOrg` pass can make every device reporting in that
 * window give up at once. The observed baseline is low (5 events in 2 days on
 * US, #5181), but the baseline is not the risk — the storm is.
 *
 * No signal is lost: `retryOnTransientLockError` still logs every individual
 * attempt, with the device id, on the unthrottled console path.
 */
const reportInventoryLockTimeoutExhausted = throttledReporter(60_000, (suppressed) => {
  captureMessage(
    'Software inventory ingest exhausted its lock_timeout retries',
    {
      eventCode: 'software_inventory_lock_timeout_exhausted',
      level: 'warning',
      // `pg_code` is the only tag: device/org ids are exactly the unbounded
      // cardinality the event-code registry exists to keep out, and the
      // per-attempt console.warn in `retryOnTransientLockError` already
      // carries the device id for anyone reading server logs.
      tags: { pg_code: '55P03' },
    },
  );
  if (suppressed > 0) {
    console.warn(`[softwareInventory] ${suppressed} further lock_timeout give-ups suppressed since the last Sentry report`);
  }
});

/**
 * The ingest gave up after every `retryOnTransientLockError` attempt hit 55P03
 * (#5181). Distinct from a fault: the projection was NOT written, nothing is
 * inconsistent, and the agent's next inventory push carries the same report.
 * The route turns this into a retryable 503 rather than a 500.
 *
 * Deliberately scoped to 55P03 only. 40P01/40001 exhaustion means three
 * consecutive deadlocks or serialization failures, which points at a
 * lock-ordering regression rather than plain contention — that keeps the loud
 * error-level 500 path it has today.
 */
export class SoftwareInventoryLockTimeoutError extends Error {
  /**
   * NOT named `code` — see the identical note on `FilterQueryTimeoutError`.
   * This class wraps the 55P03 `PostgresError` as its cause, and `pgErrorCode`
   * reads the outer `.code` first, so naming it `code` would mislabel the
   * `pg_code` Sentry tag with this literal instead of the real SQLSTATE.
   */
  readonly errorCode = 'software_inventory_lock_timeout';
  constructor(options?: { cause?: unknown }) {
    super('Software inventory ingest could not acquire its locks in time', options);
  }
}

function isV2(report: LegacySoftwareInventoryReport | SoftwareInventoryObservationV2): report is SoftwareInventoryObservationV2 {
  return 'schemaVersion' in report && report.schemaVersion === 2;
}

function normalizedSources(sources: readonly string[]): string[] {
  return [...sources].sort((a, b) => a.localeCompare(b));
}

function equalSources(left: readonly string[] | null, right: readonly string[]): boolean {
  if (!left) return false;
  const a = normalizedSources(left);
  const b = normalizedSources(right);
  return a.length === b.length && a.every((source, index) => source === b[index]);
}

export function decideSoftwareInventoryAcceptance(input: {
  report: LegacySoftwareInventoryReport | SoftwareInventoryObservationV2;
  state: DecisionState;
  receivedAt: Date;
  observationId?: string;
}): Decision {
  const { report, state, receivedAt } = input;
  const proposedObservationId = input.observationId ?? (isV2(report) ? report.observationId : '');
  if (state.latestReceivedAt && (
    receivedAt.getTime() < state.latestReceivedAt.getTime()
    || (
      receivedAt.getTime() === state.latestReceivedAt.getTime()
      && state.latestObservationId !== null
      && proposedObservationId <= state.latestObservationId
    )
  )) {
    return { acceptedForInventory: false, absenceResolutionEligible: false, reasonCode: 'rejected_out_of_order' };
  }

  if (!isV2(report)) {
    if (report.software.length === 0) {
      return { acceptedForInventory: false, absenceResolutionEligible: false, reasonCode: 'retained_legacy_empty' };
    }
    if (state.hasAcceptedV2) {
      return { acceptedForInventory: false, absenceResolutionEligible: false, reasonCode: 'retained_legacy_after_v2' };
    }
    return { acceptedForInventory: true, absenceResolutionEligible: false, reasonCode: 'accepted_legacy' };
  }

  if (report.truncated) {
    return { acceptedForInventory: false, absenceResolutionEligible: false, reasonCode: 'rejected_truncated' };
  }
  if (report.completeness === 'failed') {
    return { acceptedForInventory: false, absenceResolutionEligible: false, reasonCode: 'rejected_failed' };
  }
  if (report.completeness === 'partial') {
    return { acceptedForInventory: false, absenceResolutionEligible: false, reasonCode: 'rejected_partial' };
  }
  if (
    state.hasAcceptedV2
    && state.visibleItemCount >= 50
    && report.itemCount * 10 < state.visibleItemCount
    && equalSources(state.latestAcceptedExpectedSources, report.expectedSources)
  ) {
    return { acceptedForInventory: false, absenceResolutionEligible: false, reasonCode: 'rejected_count_collapse' };
  }
  return { acceptedForInventory: true, absenceResolutionEligible: true, reasonCode: 'accepted_complete' };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonicalize(item)]));
  }
  return value;
}

function canonicalReport(report: LegacySoftwareInventoryReport | SoftwareInventoryObservationV2): unknown {
  if (!isV2(report)) return canonicalize(report);
  return canonicalize({
    ...report,
    expectedSources: normalizedSources(report.expectedSources),
    succeededSources: normalizedSources(report.succeededSources),
    failedSources: [...report.failedSources].sort((a, b) => a.source.localeCompare(b.source)),
  });
}

function digestReport(report: LegacySoftwareInventoryReport | SoftwareInventoryObservationV2): string {
  return createHash('sha256').update(JSON.stringify(canonicalReport(report))).digest('hex');
}

/**
 * An unchanged report is still written in full this long after the last full
 * write. It bounds how old the stored rows, their `last_seen` and the linked
 * findings' `updated_at` can get for anything that reads them directly.
 */
export const SOFTWARE_INVENTORY_FULL_WRITE_INTERVAL_MS = 24 * 60 * 60 * 1000;

function rows<T>(result: unknown): T[] {
  return result as T[];
}

type SoftwareInventoryPredicateRow = { name: string; version: string | null; vendor: string | null };

/**
 * Name-set changes affect every software predicate. Otherwise compare the full
 * stored name/version/vendor multiset, ignoring row order but preserving counts,
 * so upgrades and publisher changes re-evaluate the detail predicates too.
 * Keep names exact because installed equals/in predicates are case-sensitive.
 */
function changedSoftwareFilterFields(
  previous: readonly SoftwareInventoryPredicateRow[],
  next: readonly SoftwareInventoryPredicateRow[],
): SoftwareGroupFilterField[] {
  const previousNames = new Set(previous.map((row) => row.name));
  const nextNames = new Set(next.map((row) => row.name));
  if (previousNames.size !== nextNames.size || [...previousNames].some((name) => !nextNames.has(name))) {
    return [...SOFTWARE_GROUP_FILTER_FIELDS];
  }

  const rowKey = (row: SoftwareInventoryPredicateRow) => JSON.stringify([row.name, row.version, row.vendor]);
  const counts = new Map<string, number>();
  for (const row of previous) {
    const key = rowKey(row);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const row of next) {
    const key = rowKey(row);
    const count = counts.get(key) ?? 0;
    if (count === 0) return ['software.version', 'software.vendor'];
    if (count === 1) counts.delete(key);
    else counts.set(key, count - 1);
  }
  return counts.size > 0 ? ['software.version', 'software.vendor'] : [];
}

export async function replaceSoftwareInventoryProjection(
  tx: Pick<typeof db, 'select' | 'delete' | 'insert' | 'update'>,
  input: {
    device: { id: string; orgId: string; agentVersion: string | null };
    items: SoftwareInventoryItem[];
    observationId: string;
    receivedAt: Date;
  },
): Promise<{ changedFields: SoftwareGroupFilterField[] }> {
  const { device, items, observationId, receivedAt } = input;
  const linkedFindings = await tx
    .select({ findingId: deviceVulnerabilities.id, name: softwareInventory.name, vendor: softwareInventory.vendor })
    .from(deviceVulnerabilities)
    .innerJoin(softwareInventory, eq(deviceVulnerabilities.softwareInventoryId, softwareInventory.id))
    .where(and(eq(deviceVulnerabilities.deviceId, device.id), eq(softwareInventory.deviceId, device.id)))
    .orderBy(deviceVulnerabilities.id)
    .for('update', { of: deviceVulnerabilities });

  const previous = await tx.delete(softwareInventory).where(eq(softwareInventory.deviceId, device.id))
    .returning({ name: softwareInventory.name, version: softwareInventory.version, vendor: softwareInventory.vendor, scope: softwareInventory.scope });
  // Compare the resolved values that will actually be stored (not stale MSI versions).
  const next = items.map((item) => ({
    deviceId: device.id,
    orgId: device.orgId,
    name: item.name,
    version: resolveInventoryVersion(item.name, item.version, device.agentVersion),
    vendor: item.vendor || null,
    installDate: sanitizeDate(item.installDate),
    installLocation: item.installLocation || null,
    uninstallString: item.uninstallString || null,
    fileHash: item.fileHash || null,
    hashAlgorithm: item.hashAlgorithm || null,
    lastSeen: receivedAt,
    observationId,
    scope: item.scope ?? null,
  }));
  // Group rules ignore what Breeze observes only, so these rows start no evaluation (#15396, #15369).
  const machineWide = <T extends { scope: string | null }>(items: T[]) => items.filter((item) => isMachineWideScope(item.scope));
  const changedFields = changedSoftwareFilterFields(machineWide(previous), machineWide(next));
  if (next.length === 0) return { changedFields };
  // #10859 — bounded statements (13 bound columns per row). One insert of a
  // ~2,500-item inventory was ~30k params and blocked the event loop while
  // drizzle built it. Every chunk runs on the caller's `tx`, so the
  // delete-and-replace stays atomic.
  for (const batch of chunkRows(next)) {
    await tx.insert(softwareInventory).values(batch);
  }

  if (linkedFindings.length === 0) return { changedFields };
  const findingNames = [...new Set(linkedFindings.map((finding) => finding.name.trim().toLowerCase()))];
  const replacements = await tx
    .select({ id: softwareInventory.id, name: softwareInventory.name, vendor: softwareInventory.vendor })
    .from(softwareInventory)
    .where(and(
      eq(softwareInventory.deviceId, device.id),
      inArray(sql`lower(trim(${softwareInventory.name}))`, findingNames),
    ))
    // The first one of a name is linked: the machine-wide one, which can be updated.
    .orderBy(sql`${machineWideSoftware()} DESC`);

  const key = (name: string, vendor: string | null) => JSON.stringify([
    name.trim().toLowerCase(),
    (vendor ?? '').trim().toLowerCase(),
  ]);
  const replacementByKey = new Map<string, string>();
  for (const replacement of replacements) {
    if (!replacementByKey.has(key(replacement.name, replacement.vendor))) {
      replacementByKey.set(key(replacement.name, replacement.vendor), replacement.id);
    }
  }
  const findingIdsByReplacement = new Map<string, string[]>();
  let severed = 0;
  for (const finding of linkedFindings) {
    const replacementId = replacementByKey.get(key(finding.name, finding.vendor));
    if (!replacementId) {
      severed += 1;
      continue;
    }
    const ids = findingIdsByReplacement.get(replacementId) ?? [];
    ids.push(finding.findingId);
    findingIdsByReplacement.set(replacementId, ids);
  }
  for (const [softwareInventoryId, findingIds] of findingIdsByReplacement) {
    await tx.update(deviceVulnerabilities)
      .set({ softwareInventoryId, updatedAt: receivedAt })
      .where(inArray(deviceVulnerabilities.id, findingIds));
  }
  if (severed > 0) {
    console.warn(`[Inventory] Software report for device ${device.id} severed ${severed} vuln finding link(s) with no replacement row (uninstalled or renamed software)`);
  }
  return { changedFields };
}

type PersistedObservation = {
  id: string;
  org_id: string;
  device_id: string;
  report_digest: string;
  accepted_for_inventory: boolean;
  absence_resolution_eligible: boolean;
  reason_code: SoftwareInventoryDecisionReason;
  visible_item_count: number;
};

export async function ingestSoftwareInventoryReport(input: {
  device: { id: string; orgId: string; agentVersion: string | null };
  report: LegacySoftwareInventoryReport | SoftwareInventoryObservationV2;
  receivedAt: Date;
}): Promise<{
  observationId: string;
  acceptedForInventory: boolean;
  absenceResolutionEligible: boolean;
  reasonCode: SoftwareInventoryDecisionReason;
  visibleItemCount: number;
}> {
  try {
    return await ingestSoftwareInventoryReportInner(input);
  } catch (error) {
    // Only 55P03 can escape `retryOnTransientLockError` here, and only after
    // every attempt lost the same race — so reaching this branch IS the
    // exhausted-give-up case. Report it as designed-in contention telemetry
    // instead of letting a bare `PostgresError` land in Sentry at error level,
    // indistinguishable from a real fault once the scrubber redacts the
    // message (#5181 / BREEZE-2F).
    if (pgErrorCode(error) !== '55P03') throw error;
    reportInventoryLockTimeoutExhausted();
    throw new SoftwareInventoryLockTimeoutError({ cause: error });
  }
}

async function ingestSoftwareInventoryReportInner(input: {
  device: { id: string; orgId: string; agentVersion: string | null };
  report: LegacySoftwareInventoryReport | SoftwareInventoryObservationV2;
  receivedAt: Date;
}): Promise<{
  observationId: string;
  acceptedForInventory: boolean;
  absenceResolutionEligible: boolean;
  reasonCode: SoftwareInventoryDecisionReason;
  visibleItemCount: number;
}> {
  return runOutsideDbContext(() => withSystemDbAccessContext(() =>
    retryOnTransientLockError(`Inventory software device=${input.device.id}`, () => db.transaction(async (tx) => {
      // Each retry attempt opens a NEW savepoint (this `db.transaction` call),
      // and ROLLBACK TO SAVEPOINT undoes a `SET LOCAL` issued after the
      // savepoint — so the bound must be re-applied at the top of every
      // attempt, not just the first.
      await tightenLockTimeout(tx, INVENTORY_LOCK_TIMEOUT_MS);
      const lockedDevice = rows<{ id: string; org_id: string }>(await tx.execute(sql`
        SELECT id, org_id FROM devices
        WHERE id = ${input.device.id}::uuid
        FOR KEY SHARE
      `))[0];
      if (!lockedDevice) throw new Error('Software inventory device not found');
      if (lockedDevice.org_id !== input.device.orgId) throw new Error('Software inventory device organization mismatch');

      const observationId = isV2(input.report) ? input.report.observationId : randomUUID();
      if (isV2(input.report)) {
        // Serialize globally on producer-supplied identity before touching the
        // per-device state row. Two devices can otherwise race the same UUID,
        // with the loser surfacing a raw unique violation after already
        // creating state. The advisory lock makes both exact retry and
        // cross-device collision decisions deterministic and side-effect free.
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock(hashtextextended(${observationId}, 0))
        `);
        const existing = rows<PersistedObservation>(await tx.execute(sql`
          SELECT id, org_id, device_id, report_digest, accepted_for_inventory,
                 absence_resolution_eligible, reason_code, visible_item_count
          FROM software_inventory_observations WHERE id = ${observationId}::uuid
        `))[0];
        if (existing) {
          if (
            existing.org_id !== input.device.orgId
            || existing.device_id !== input.device.id
            || existing.report_digest !== digestReport(input.report)
          ) throw new SoftwareInventoryObservationConflictError();
          return {
            observationId: existing.id,
            acceptedForInventory: existing.accepted_for_inventory,
            absenceResolutionEligible: existing.absence_resolution_eligible,
            reasonCode: existing.reason_code,
            visibleItemCount: existing.visible_item_count,
          };
        }
      }

      await tx.execute(sql`
        INSERT INTO device_software_inventory_state (device_id, org_id)
        VALUES (${input.device.id}::uuid, ${input.device.orgId}::uuid)
        ON CONFLICT (device_id) DO NOTHING
      `);
      // Lock first, then read. In one statement, a report that waited for this
      // lock would join the observations as they were before it waited, lose the
      // latest receipt time and let an older report replace a newer one.
      await tx.execute(sql`
        SELECT 1 FROM device_software_inventory_state WHERE device_id = ${input.device.id}::uuid FOR UPDATE
      `);
      const state = rows<{
        latest_observation_id: string | null;
        latest_received_at: Date | string | null;
        has_accepted_v2: boolean;
        visible_item_count: number;
        latest_accepted_expected_sources: string[] | null;
        visible_observation_id: string | null;
        visible_digest: string | null;
        confirmed_at: Date | string | null;
        confirmed_report_digest: string | null;
      }>(await tx.execute(sql`
        SELECT state.latest_observation_id, latest.received_at AS latest_received_at,
               state.has_accepted_v2, state.visible_item_count,
               accepted.expected_sources AS latest_accepted_expected_sources,
               state.visible_observation_id, state.visible_digest,
               state.confirmed_at, state.confirmed_report_digest
        FROM device_software_inventory_state state
        LEFT JOIN software_inventory_observations latest ON latest.id = state.latest_observation_id
        LEFT JOIN software_inventory_observations accepted ON accepted.id = state.latest_accepted_observation_id
        WHERE state.device_id = ${input.device.id}::uuid
      `))[0];
      if (!state) throw new Error('Software inventory state lock failed');

      const items = isV2(input.report) ? input.report.items : input.report.software;
      const observedAt = isV2(input.report) ? new Date(input.report.observedAt) : input.receivedAt;
      const contentDigest = softwareReportContentDigest(input.device, input.report);
      const identityDigest = softwareReportIdentityDigest(observationId, observedAt, contentDigest);
      const confirmed = {
        observationId,
        acceptedForInventory: true,
        absenceResolutionEligible: isV2(input.report),
        reasonCode: isV2(input.report) ? 'accepted_complete' as const : 'accepted_legacy' as const,
        visibleItemCount: items.length,
      };
      // A resend of a report that was confirmed below left no observation row to
      // find above. A newer report may have been stored since, so do not write it.
      if (state.confirmed_report_digest === identityDigest) return confirmed;

      const latestWriteAt = state.latest_received_at ? new Date(state.latest_received_at) : null;
      const confirmedAt = state.confirmed_at ? new Date(state.confirmed_at) : null;
      const confirmedIsLatest = confirmedAt !== null && (latestWriteAt === null || confirmedAt > latestWriteAt);
      const decision = decideSoftwareInventoryAcceptance({
        report: input.report,
        receivedAt: input.receivedAt,
        observationId,
        state: {
          latestReceivedAt: confirmedIsLatest ? confirmedAt : latestWriteAt,
          latestObservationId: confirmedIsLatest ? null : state.latest_observation_id,
          hasAcceptedV2: state.has_accepted_v2,
          visibleItemCount: state.visible_item_count,
          latestAcceptedExpectedSources: state.latest_accepted_expected_sources,
        },
      });

      // Same content as the visible report, and the stored rows are still exactly
      // what that report wrote: confirm it on the state row and write nothing else.
      // Anything unknown (a deleted observation, a rejected report in between, an
      // edited row, a removal still waiting for a report) takes the full write.
      if (
        decision.acceptedForInventory
        && state.visible_digest !== null
        && latestWriteAt !== null
        && state.latest_observation_id === state.visible_observation_id
        && input.receivedAt.getTime() - latestWriteAt.getTime() < SOFTWARE_INVENTORY_FULL_WRITE_INTERVAL_MS
      ) {
        const [stored] = rows<{ fingerprint: string; removal_waiting: boolean }>(await tx.execute(sql`
          SELECT ${storedRowsFingerprint(input.device.id)} AS fingerprint,
                 EXISTS (
                   SELECT 1 FROM software_removal_run_targets
                   WHERE target_device_uuid = ${input.device.id}::uuid
                     AND org_id = ${input.device.orgId}::uuid
                     AND status IN ('queued', 'running', 'uninstalled')
                 ) AS removal_waiting
        `));
        if (stored && !stored.removal_waiting && softwareVisibleDigest(contentDigest, stored.fingerprint) === state.visible_digest) {
          await tx.execute(sql`
            UPDATE device_software_inventory_state SET
              confirmed_at = ${input.receivedAt.toISOString()}::timestamptz,
              confirmed_report_digest = ${identityDigest}, updated_at = now()
            WHERE device_id = ${input.device.id}::uuid
          `);
          return confirmed;
        }
      }

      const visibleItemCount = decision.acceptedForInventory ? items.length : state.visible_item_count;
      const expectedSources = isV2(input.report) ? normalizedSources(input.report.expectedSources) : ['legacy'];
      const succeededSources = isV2(input.report) ? normalizedSources(input.report.succeededSources) : ['legacy'];
      const failedSources = isV2(input.report)
        ? [...input.report.failedSources].sort((a, b) => a.source.localeCompare(b.source))
        : [];

      await tx.execute(sql`
        INSERT INTO software_inventory_observations (
          id, org_id, device_id, schema_version, collector_version, agent_version,
          observed_at, received_at, completeness, truncated,
          claimed_item_count, actual_item_count, expected_sources, succeeded_sources,
          failed_sources, items, report_digest, accepted_for_inventory,
          absence_resolution_eligible, reason_code, visible_item_count
        ) VALUES (
          ${observationId}::uuid, ${input.device.orgId}::uuid, ${input.device.id}::uuid,
          ${isV2(input.report) ? 2 : 1}, ${isV2(input.report) ? input.report.collectorVersion : 'legacy'},
          ${input.device.agentVersion}, ${observedAt.toISOString()}::timestamptz,
          ${input.receivedAt.toISOString()}::timestamptz,
          ${isV2(input.report) ? input.report.completeness : 'complete'},
          ${isV2(input.report) ? input.report.truncated : false},
          ${isV2(input.report) ? input.report.itemCount : items.length}, ${items.length},
          ${JSON.stringify(expectedSources)}::jsonb, ${JSON.stringify(succeededSources)}::jsonb,
          ${JSON.stringify(failedSources)}::jsonb, ${JSON.stringify(items)}::jsonb,
          ${digestReport(input.report)}, ${decision.acceptedForInventory}, ${decision.absenceResolutionEligible},
          ${decision.reasonCode}, ${visibleItemCount}
        )
      `);

      let changedFields: SoftwareGroupFilterField[] = [];
      let visibleDigest: string | null = null;
      if (decision.acceptedForInventory) {
        const projection = await replaceSoftwareInventoryProjection(tx, {
          device: input.device,
          items,
          observationId,
          receivedAt: input.receivedAt,
        });
        changedFields = projection.changedFields;
        const [stored] = rows<{ fingerprint: string }>(await tx.execute(sql`
          SELECT ${storedRowsFingerprint(input.device.id)} AS fingerprint
        `));
        visibleDigest = stored ? softwareVisibleDigest(contentDigest, stored.fingerprint) : null;
      }

      if (decision.reasonCode !== 'rejected_out_of_order') {
        if (decision.reasonCode === 'accepted_complete') {
          await tx.execute(sql`
            UPDATE device_software_inventory_state SET
              latest_observation_id = ${observationId}::uuid,
              latest_accepted_observation_id = ${observationId}::uuid,
              visible_observation_id = ${observationId}::uuid,
              has_accepted_v2 = true,
              visible_item_count = ${visibleItemCount}, visible_digest = ${visibleDigest}, updated_at = now()
            WHERE device_id = ${input.device.id}::uuid
          `);
        } else if (decision.reasonCode === 'accepted_legacy') {
          await tx.execute(sql`
            UPDATE device_software_inventory_state SET
              latest_observation_id = ${observationId}::uuid,
              visible_observation_id = ${observationId}::uuid,
              visible_item_count = ${visibleItemCount}, visible_digest = ${visibleDigest}, updated_at = now()
            WHERE device_id = ${input.device.id}::uuid
          `);
        } else {
          await tx.execute(sql`
            UPDATE device_software_inventory_state SET
              latest_observation_id = ${observationId}::uuid, updated_at = now()
            WHERE device_id = ${input.device.id}::uuid
          `);
        }
      }

      // #8959 W3b: a complete report says whether each title a removal run
      // uninstalled from this device is gone (removed) or still listed
      // (still_present). After the projection replace above, in a savepoint
      // that cannot fail this report.
      if (decision.reasonCode === 'accepted_complete') {
        await settleRemovalTargetsAfterInventoryReport(tx, input.device.id, { observedAt, receivedAt: input.receivedAt });
      }

      // Software-keyed dynamic groups (#10497) depend on this request. The queue has no
      // software event type, so send device.updated with the software filter fields.
      if (decision.acceptedForInventory && changedFields.length > 0) {
        requestDeviceGroupReevaluationAfterCommit({
          deviceId: input.device.id,
          orgId: input.device.orgId,
          eventType: 'device.updated',
          changedFields,
          reason: 'software_inventory_change',
        });
      }

      return {
        observationId,
        acceptedForInventory: decision.acceptedForInventory,
        absenceResolutionEligible: decision.absenceResolutionEligible,
        reasonCode: decision.reasonCode,
        visibleItemCount,
      };
    })),
  ));
}
