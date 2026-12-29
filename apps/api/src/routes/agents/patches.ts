import { Hono } from 'hono';
import type { z } from 'zod';
import { OEM_LANES, type OemLane } from '@breeze/shared';
import { zValidator } from '../../lib/validation';
import { and, eq, notInArray, sql } from 'drizzle-orm';
import { db, withDbAccessContext, type Database } from '../../db';
import { devices, patches, devicePatches, patchSeverityEnum } from '../../db/schema';
import { writeAuditEvent } from '../../services/auditEvents';
import { envInt } from '../../utils/envInt';
import { enrichFromCatalog } from '../../services/thirdPartyEnrichment';
import { submitInstalledPatchesSchema, submitPatchesSchema, submitPendingPatchesSchema } from './schemas';
import { inferPatchOsType, parseDate, sanitizeDate } from './helpers';
import { admitPatchBatch, mergeRejectionReasons, type AdmittedPatch, type PatchAdmission } from './patchIngestIdentity';
import { catalogRowKey, loadExistingCatalogRows, sortByCatalogKey, writeCatalogRow, type CatalogKey, type CatalogRowRef } from './patchCatalogWrites';
import { NewCatalogRowAllowance } from './patchCatalogAllowance';
import { requireAgentRole } from '../../middleware/requireAgentRole';
import { agentOrgDbContext } from '../../middleware/agentOrgDbContext';
import type { AgentAuthContext } from '../../middleware/agentAuth';
import { updateOwnDeviceRow } from '../../services/agentOwnDeviceRow';
import { compareBuilds } from '../../services/versionCompare';
import { isThirdPartyPatchSource } from '../../services/patchApprovalEvaluator';
import { OS_PATCH_SOURCE_BY_OS_TYPE, type ScannedPatchGroups } from '../../services/patchCompliance/scannedGroups';
import { recordPatchReport } from '../../services/patchCompliance/store';

type PendingPatchData = z.infer<typeof submitPendingPatchesSchema>['patches'][number];
type InstalledPatchData = z.infer<typeof submitInstalledPatchesSchema>['installed'][number];
type PatchIngestDevice = { id: string; orgId: string; osType: string | null };
type PatchIngestExecutor = Pick<Database, 'insert' | 'update' | 'select'>;
type PatchSource = (typeof patches.$inferInsert)['source'];
/**
 * A refused row means the sweep can no longer be trusted for this submission:
 * a sweep (pending, or installed for a complete installed report, #14480)
 * tombstones every row of the covered sources that the report does not
 * restate, and a row we refused to ingest is not restated. Skipping the sweep leaves stale rows for one
 * cycle (self-healing on the next clean scan); sweeping anyway would tombstone
 * a patch that is genuinely still pending. Same conservatism as the
 * covered-zero-sources branch below (#2217).
 */
function sweepIsSafe(admission: PatchAdmission<unknown>): boolean {
  return admission.rejected === 0;
}

/**
 * Whether a stored pending report proves a patch scan of the device, for
 * `devices.last_patch_scan_at`: a full one that looked at the operating
 * system's own updates, all of whose rows were accepted and stored. An empty
 * list proves it too.
 *
 * A source that could not be looked at is only absent from `coveredSources`.
 * Third-party sources may be absent: they are often not there at all, and a
 * failed one is shown beside the scan. Without the system's own source the
 * report says nothing about the updates that matter most, so a device whose
 * Windows Update scan fails while its package manager is clean is not scanned.
 *
 * `storedRows` is smaller than the list when the new catalog row allowance
 * deferred an update, or a row could not be written: that update was found and
 * is not stored. With the time set, a device with only such updates would read
 * as scanned with nothing outstanding.
 *
 * Not a proof: a report limited to one source, and a full one without coverage
 * (agents before #2217), which looks the same when a provider failed. The
 * combined `PUT /:id/patches` of the oldest agents is never one, for the same
 * reason: its body has neither `full` nor coverage, so an empty list there can
 * be a failed scan.
 */
function provesFullScan(
  data: { source?: string; full: boolean; coveredSources?: PatchSource[] },
  admission: PatchAdmission<unknown>,
  osType: string | null,
  storedRows: number,
): boolean {
  const osSource = OS_PATCH_SOURCE_BY_OS_TYPE[osType ?? ''];
  return data.full && data.source === undefined
    && osSource !== undefined && (data.coveredSources ?? []).includes(osSource)
    && sweepIsSafe(admission) && storedRows === admission.admitted.length;
}

/**
 * Which groups of updates a stored pending report proves a scan of, for the scan dates
 * of patch compliance (#15191). The system's own group follows `provesFullScan`. The
 * third-party one needs its source among the covered ones: a report whose winget did
 * not run says nothing about apps.
 *
 * An agent that sends no coverage (before #2217) sweeps every source with a full
 * report, so its report counts for both groups; for the system's own alone on Linux,
 * where no agent looks for third-party apps. One with no update in it counts for
 * neither: it looks the same when the scan failed.
 */
function scannedGroups(
  data: { source?: string; full: boolean; coveredSources?: PatchSource[] },
  admission: PatchAdmission<unknown>,
  osType: string | null,
  storedRows: number,
): ScannedPatchGroups {
  const complete = data.full && data.source === undefined
    && sweepIsSafe(admission) && storedRows === admission.admitted.length;
  if (complete && data.coveredSources === undefined) {
    const found = storedRows > 0;
    return { os: found, thirdParty: found && osType !== 'linux' };
  }
  return {
    os: provesFullScan(data, admission, osType, storedRows),
    thirdParty: complete && (data.coveredSources ?? []).some(isThirdPartyPatchSource),
  };
}

/**
 * Set the device's last patch scan time, once the report is stored and
 * committed, in a context of its own. Setting it with the rows would lock the
 * device row for as long as the report is written, one statement after another
 * for each patch, and every heartbeat of the device waits for that lock. Alone
 * it also cannot invert the lock order (agentOwnDeviceRow.ts, "LOCK ORDER").
 *
 * In between, the device only reads as not scanned yet. An error is not caught:
 * the agent then sends the report again. A new install that took the row over
 * meanwhile has another agent id, so its row is left alone.
 */
async function stampLastPatchScan(agent: AgentAuthContext, identity: { deviceId: string; agentId: string }): Promise<void> {
  const stamped = await withDbAccessContext(agentOrgDbContext(agent), () =>
    updateOwnDeviceRow(db, identity, { lastPatchScanAt: new Date() }));
  if (stamped.length === 0) {
    console.warn(`[PATCHES] Agent ${identity.agentId}: last patch scan time not set, the device row is no longer this agent's`);
  }
}

function logDeferred(agentId: string, deferred: number): void {
  if (deferred === 0) return;
  console.warn(
    `[PATCHES] Agent ${agentId}: ${deferred} new catalog entr${deferred === 1 ? 'y' : 'ies'} ` +
    'over the device allowance; deferred to the next scan',
  );
}

function logRejections(agentId: string, kind: string, admission: PatchAdmission<unknown>): void {
  if (admission.rejected === 0) return;
  console.warn(
    `[PATCHES] Agent ${agentId} ${kind}: refused ${admission.rejected} malformed row(s) ` +
    `${JSON.stringify(admission.reasons)}`,
  );
}

/**
 * `patches` rows are GLOBAL: the table is deduped on `(source, external_id)`
 * with no tenant column, so every device that reports a colliding key writes the
 * same row, and every tenant's UI, `patch_approvals` and patch jobs read it.
 * The two upserts below therefore classify each column:
 *
 * - **Per device** (`description`, `requires_reboot`): what the update says
 *   about itself and whether it needs a restart are this device's report, and
 *   devices in different tenants disagree. They are stored on the device's own
 *   `device_patches` row (`reported_description`, `reported_requires_reboot`)
 *   and never written to the shared row, which no curated source supplies for
 *   these columns. See services/patchReportedAttributes.ts.
 * - **Volatile / operational** (`os_types`): refreshes between scans, only
 *   ever gaining the device's OS.
 * - **Identity-bearing** (`title`, `vendor`, `package_id`, `version`): these say
 *   *what the row is*. `package_id` is forwarded for package managers whose
 *   external identity is already provider-qualified. For KB-bearing Microsoft
 *   rows it is display/catalog metadata only: manual dispatch deliberately
 *   drops this global first-writer value and WUA resolves the endpoint-observed
 *   KB instead. Raw agent strings may only **fill** these columns, never rewrite them;
 *   overwriting is reserved for server-side catalog enrichment.
 * - **Trusted-source-only** (`severity`, `category`): no agent report — first,
 *   curated or otherwise — may ORIGINATE a classification on this column, only
 *   fill an already-trusted one. A curated third-party catalog HIT (the
 *   catalog's own `defaultSeverity`/`category`, not the agent's strings) is
 *   the one agent-path trust anchor; an uncurated report contributes neither
 *   column at all, on insert or on conflict. See `fillUnsetSeverity`.
 *
 * Two columns are load-bearing for cross-tenant integrity, because a compromised
 * agent in ONE tenant writes a row every OTHER tenant's approval engine reads:
 *
 * - `severity` gates auto-approval rules (`patchApprovalEvaluator`'s severity
 *   filters). Earlier revisions let an agent-reported value fill this column
 *   on first classification (first-scanner-wins), which meant a device racing
 *   to report a brand-new patch could permanently suppress or inflate its
 *   severity for every other tenant with no correction path. Now only a
 *   curated catalog match (or a future trusted writer) may set it at all; an
 *   uncurated row starts and stays `'unknown'` until one does. Changing an
 *   already-classified value is reserved for server-authoritative writers —
 *   today that is `jobs/cveEnrichmentWorker.ts`, which writes `patches`
 *   directly, not through this route (and only ever raises third-party rows
 *   with an OSV mapping — there is no equivalent trusted classifier yet for
 *   `microsoft`/`winget` rows without a catalog hit; those stay `'unknown'`
 *   until one exists).
 * - `category` gates category-based auto-approval/exclude rules the same way
 *   (`patchApprovalEvaluator`'s category rules are terminal), so it gets the
 *   same trusted-source-only treatment.
 * - Per-device/per-org visibility into what an individual agent actually
 *   reported is deliberately NOT added here: no such column exists on
 *   `device_patches` today, and adding one is a larger, deferred schema
 *   change (tracked alongside the interim scope of this fix).
 * - `version` drives the version pin / block rules in `patchApprovalEvaluator`.
 *   Agent scan data may only **fill** it on both paths, never rewrite it. The
 *   per-device *observed available* version — which legitimately advances
 *   between scans — now lives on the tenant-scoped `device_patches.available_version`
 *   instead, so one tenant's agent cannot move another tenant's pin target.
 */

/**
 * `download_size_mb` is a Postgres `integer` and the request schema puts no
 * upper bound on `size`, so an absurd byte count overflows the column and aborts
 * the whole scan transaction. Clamp instead of failing the batch.
 */
function toDownloadSizeMb(size: number | undefined): number | null {
  if (!size || !Number.isFinite(size) || size <= 0) return null;
  return Math.min(Math.ceil(size / (1024 * 1024)), 2147483647);
}

/** Keep the stored value; only write when the column is currently NULL. */
function fillIfNull(column: unknown, value: string | null) {
  return value === null ? sql`${column}` : sql`COALESCE(${column}, ${value})`;
}

/** Refresh when this scan reported a value; keep the stored one when it didn't. */
function updateIfReported<T>(column: unknown, value: T | null | undefined) {
  return value === null || value === undefined ? sql`${column}` : value;
}

/**
 * Agent-reported severity may only FILL an unset shared row once; it can
 * never raise OR lower an already-classified value. `patches` is global and
 * un-tenanted, so letting any agent move this column after the first
 * classification would let one tenant's device re-grade a patch for every
 * other tenant's auto-approval rules. Changing an already-classified value is
 * reserved for server-authoritative writers (the CVE enrichment worker, which
 * writes `patches` directly and does not go through this route).
 */
export function fillUnsetSeverity(column: unknown, value: string | null | undefined) {
  if (!value || value === 'unknown') {
    return sql`COALESCE(${column}, 'unknown'::patch_severity)`;
  }
  return sql`CASE
    WHEN ${column} IS NULL OR ${column} = 'unknown'::patch_severity THEN ${value}::patch_severity
    ELSE ${column}
  END`;
}

/**
 * Narrow an agent-reported severity string to a valid enum value or null.
 * Used ONLY for the per-device `device_patches.reported_severity` overlay —
 * this is the device's own report, scoped to its own device_id/org_id row, so
 * unlike `fillUnsetSeverity` (the shared, un-tenanted row) it may be
 * refreshed by this device's own scans without any trust gating.
 */
function narrowReportedSeverity(
  value: string | null | undefined
): (typeof patchSeverityEnum.enumValues)[number] | null {
  if (!value) return null;
  return (patchSeverityEnum.enumValues as readonly string[]).includes(value)
    ? (value as (typeof patchSeverityEnum.enumValues)[number])
    : null;
}

/** Values of `device_patches.reported_severity_source` (#9387; DB CHECK device_patches_reported_severity_source_chk). */
const REPORTED_SEVERITY_SOURCES = ['vendor', 'derived'] as const;
type ReportedSeveritySource = (typeof REPORTED_SEVERITY_SOURCES)[number];

/**
 * Narrow the agent-reported provenance of `reportedSeverity` (#9387) to a
 * known value or null. Only a real rating carries a provenance: an absent or
 * 'unknown' severity never gets one, so a "derived unknown" cannot be stored.
 */
function narrowReportedSeveritySource(
  reportedSeverity: string | null,
  value: string | null | undefined
): ReportedSeveritySource | null {
  if (!reportedSeverity || reportedSeverity === 'unknown' || !value) return null;
  return (REPORTED_SEVERITY_SOURCES as readonly string[]).includes(value)
    ? (value as ReportedSeveritySource)
    : null;
}

/** Values of `device_patches.reported_update_type` (#11073; DB CHECK device_patches_reported_update_type_chk). */
const REPORTED_UPDATE_TYPES = ['driver', 'firmware', 'quality', 'feature', 'definition', 'other'] as const;
type ReportedUpdateType = (typeof REPORTED_UPDATE_TYPES)[number];

/**
 * Narrow the agent's report to a known value or null. A value this API has never
 * heard of is refused here, before it can trip the CHECK and abort the scan. Null
 * is the safe reading: a NULL row is never left to a vendor lane.
 */
function narrowReportedUpdateType(value: string | null | undefined): ReportedUpdateType | null {
  if (!value) return null;
  return (REPORTED_UPDATE_TYPES as readonly string[]).includes(value) ? (value as ReportedUpdateType) : null;
}

/** Values of `device_patches.reported_update_owner` (#11073; DB CHECK device_patches_reported_update_owner_chk). */
function narrowReportedUpdateOwner(value: string | null | undefined): OemLane | null {
  if (!value) return null;
  return (OEM_LANES as readonly string[]).includes(value) ? (value as OemLane) : null;
}

// Derive vendor from package id; ignore agent-supplied vendor for winget-style ids.
function deriveVendor(packageId: string | null | undefined, fallback: string | null | undefined): string | null {
  if (packageId && /^[^.]+\.[^.]+/.test(packageId)) {
    return packageId.split('.')[0] ?? fallback ?? null;
  }
  return fallback ?? null;
}

async function getDeviceForPatchIngest(agentId: string): Promise<PatchIngestDevice | null> {
  const [device] = await db
    .select()
    .from(devices)
    .where(eq(devices.agentId, agentId))
    .limit(1);

  if (!device) {
    return null;
  }

  return {
    id: device.id,
    orgId: device.orgId,
    osType: device.osType ?? null,
  };
}

function uniqueSourcesFromPendingPatches(patchList: PendingPatchData[]): string[] {
  return [...new Set(patchList.map((patch) => patch.source))];
}

/**
 * Rows discovered only inside a logged-in user's session (#2727) must not be
 * tombstoned by a scan that could not look at user scope — a machine with
 * nobody logged in reports machine scope only, and sweeping its (necessarily
 * absent) per-user results would wipe rows the scan never inspected. Same
 * failure mode as #2217, one axis down.
 *
 * NULL scope is deliberately sweepable: it means "no scope concept" (Windows
 * Update, apt, homebrew) or a row written before this column existed, and both
 * are machine-wide.
 */
const notUserScoped = sql`${devicePatches.scope} IS DISTINCT FROM 'user'`;

async function markAllDevicePatchesMissing(executor: PatchIngestExecutor, deviceId: string): Promise<void> {
  // No userScopeScanned signal exists on this legacy combined-submit route, so
  // it can never prove the user pass ran — user-scope rows are always spared.
  await executor
    .update(devicePatches)
    .set({ status: 'missing', lastCheckedAt: new Date() })
    .where(and(eq(devicePatches.deviceId, deviceId), notUserScoped));
}

async function markPendingDevicePatchesMissing(
  executor: PatchIngestExecutor,
  deviceId: string,
  sources: string[],
  sweepUserScope = false,
): Promise<void> {
  const conditions = [
    eq(devicePatches.deviceId, deviceId),
    eq(devicePatches.status, 'pending'),
  ];

  if (!sweepUserScope) {
    conditions.push(notUserScoped);
  }

  if (sources.length > 0) {
    conditions.push(sql`${devicePatches.patchId} IN (
      SELECT ${patches.id}
      FROM ${patches}
      WHERE ${patches.source} IN (${sql.join(sources.map((source) => sql`${source}`), sql`, `)})
    )`);
  }

  await executor
    .update(devicePatches)
    .set({ status: 'missing', lastCheckedAt: new Date() })
    .where(and(...conditions));
}

/**
 * Installed reports never restate linux rows (`installedRecords` drops them:
 * software_inventory owns that inventory), so no installed report can be
 * complete for that source. An installed linux row comes from another path,
 * such as a patch job result, and a report that cannot list it must not sweep it.
 */
const INSTALLED_SWEEP_EXCLUDED_SOURCES: ReadonlySet<string> = new Set(['linux']);

/**
 * The sources a complete installed report (#14480) may sweep, or null when the
 * report is not complete. Only an explicit `full: true` with `coveredSources`
 * counts: an agent that sends neither (every agent before #14480) or whose
 * installed scan failed, timed out or was partial gets the old upsert-only
 * behaviour. There is deliberately no legacy sweep-all as on the pending route.
 */
function installedSweepSources(data: { full?: boolean; coveredSources?: string[] }): string[] | null {
  if (data.full !== true || data.coveredSources === undefined) return null;
  return [...new Set(data.coveredSources)].filter((source) => !INSTALLED_SWEEP_EXCLUDED_SOURCES.has(source));
}

/**
 * Mark this device's 'installed' rows from `sources` that the complete report
 * did not list as 'missing' (#14480), so they leave the installed list. This
 * route does not prune: the next pending or combined scan deletes missing rows
 * whose last real sighting (`updatedAt`, which this leaves alone) is older than
 * the prune window. Runs AFTER the report is upserted and skips every row the
 * report wrote, so a still-installed row is never flipped and back.
 *
 * Only 'installed' rows: pending, failed and other states belong to the
 * pending scan and patch jobs. User-scope rows are spared because the installed
 * inventory is a machine-scope listing (`winget list` runs as SYSTEM) and has
 * no signal that per-user installs were looked at (#2727).
 */
async function markUnreportedInstalledPatchesMissing(
  executor: PatchIngestExecutor,
  deviceId: string,
  sources: string[],
  reportedPatchIds: readonly string[],
): Promise<number> {
  if (sources.length === 0) return 0;
  const conditions = [
    eq(devicePatches.deviceId, deviceId),
    eq(devicePatches.status, 'installed'),
    notUserScoped,
    sql`${devicePatches.patchId} IN (
      SELECT ${patches.id}
      FROM ${patches}
      WHERE ${patches.source} IN (${sql.join(sources.map((source) => sql`${source}`), sql`, `)})
    )`,
  ];
  if (reportedPatchIds.length > 0) {
    conditions.push(notInArray(devicePatches.patchId, [...reportedPatchIds]));
  }
  const swept = await executor
    .update(devicePatches)
    .set({ status: 'missing', lastCheckedAt: new Date() })
    .where(and(...conditions))
    .returning({ patchId: devicePatches.patchId });
  return swept.length;
}

/** An admitted entry's catalog key. */
function catalogKeyOf({ data, identity }: { data: { source: PatchSource }; identity: { externalId: string } }): CatalogKey {
  return { source: data.source, externalId: identity.externalId };
}

/**
 * What a report may write to the shared catalog: the rows that exist, and the
 * new keys the device's allowance granted (patchCatalogAllowance.ts). Every
 * write adds its row to `existing`.
 */
interface CatalogPlan {
  existing: Map<string, CatalogRowRef>;
  granted: ReadonlySet<string>;
}

interface UpsertCounts {
  processed: number;
  /** New keys over the device's allowance: not stored, sent again on the next scan. */
  deferred: number;
}

interface InstalledUpsertCounts extends UpsertCounts {
  /** Catalog row ids this report wrote a device row for. */
  reportedPatchIds: string[];
  /** Admitted, non-deferred entries whose catalog row could not be read back, so no device row was written. */
  unwritten: number;
}

/** What the installed sweep (#14480) did with one report, for the audit trail. */
type InstalledSweepOutcome =
  | 'not_requested'
  | 'skipped_refused_rows'
  | 'skipped_unwritten_rows'
  | 'no_sweepable_source'
  | 'ran';

function deferredKeys(ordered: ReadonlyArray<Parameters<typeof catalogKeyOf>[0]>, { existing, granted }: CatalogPlan): Set<string> {
  return new Set(
    ordered.map((entry) => catalogRowKey(catalogKeyOf(entry))).filter((key) => !existing.has(key) && !granted.has(key)),
  );
}

/**
 * Store one patch report (#13958). These routes are self-managed: the whole
 * report is written in one short org-scoped context, and the Redis grant for
 * new catalog rows is taken while no context is open.
 *
 * Almost every report names only updates the catalog already has. It needs no
 * grant, so the context that read the catalog goes on to store the report.
 * When a key is new, that context closes with nothing written, the grant is
 * taken, and a second context stores the report.
 *
 * `keys` are in catalog key order per list, so a retry is granted the same
 * prefix and a long list makes progress every scan.
 *
 * `store` gets the plan through `loadPlan`, to call AFTER its tombstone sweep.
 * In the second context that reads the catalog again: a key the grant refused
 * may have been stored meanwhile, by another request of this same device too,
 * and the sweep may just have marked that device row missing. Reading after
 * the sweep makes such a key writable again instead of deferring it. In the
 * first context nothing is deferred, so the earlier read serves.
 *
 * Returns null when the device is not visible.
 */
async function storePatchReport<T>(
  agent: AgentAuthContext,
  agentId: string,
  keys: readonly CatalogKey[],
  store: (device: PatchIngestDevice, loadPlan: (executor: PatchIngestExecutor) => Promise<CatalogPlan>) => Promise<T>,
): Promise<T | null> {
  const attempt = (granted: ReadonlySet<string> | null) =>
    withDbAccessContext(agentOrgDbContext(agent), async () => {
      const device = await getDeviceForPatchIngest(agentId);
      if (!device) return { step: 'device_missing' as const };

      if (granted) {
        const result = await store(device, async (executor) => ({
          existing: await loadExistingCatalogRows(executor, keys),
          granted,
        }));
        return { step: 'stored' as const, result };
      }

      const existing = await loadExistingCatalogRows(db, keys);
      const newKeys = keys.map(catalogRowKey).filter((key) => !existing.has(key));
      if (newKeys.length > 0) return { step: 'needs_grant' as const, deviceId: device.id, newKeys };
      const result = await store(device, async () => ({ existing, granted: new Set<string>() }));
      return { step: 'stored' as const, result };
    });

  let outcome = await attempt(null);
  if (outcome.step === 'needs_grant') {
    outcome = await attempt(await new NewCatalogRowAllowance(outcome.deviceId).admit(outcome.newKeys));
  }
  return outcome.step === 'stored' ? outcome.result : null;
}

async function upsertPendingPatches(
  executor: PatchIngestExecutor,
  device: PatchIngestDevice,
  // Sorted by catalog key: every report takes catalog row locks in one order
  // (see patchCatalogWrites.ts).
  ordered: readonly AdmittedPatch<PendingPatchData>[],
  plan: CatalogPlan,
): Promise<UpsertCounts> {
  let processed = 0;
  const existingCatalogRows = plan.existing;
  const deferred = deferredKeys(ordered, plan);
  for (const { data: patchData, identity } of ordered) {
    const catalogKey = catalogRowKey(catalogKeyOf({ data: patchData, identity }));
    // Over the device's new-row allowance: sent again on the next scan.
    if (deferred.has(catalogKey)) continue;
    const { externalId, packageId, title, version, vendor, category, description } = identity;
    const inferredOsType = inferPatchOsType(patchData.source, device.osType);
    const derivedVendor = deriveVendor(packageId, vendor);
    const enriched = await enrichFromCatalog({
      source: patchData.source,
      // The curated entry is looked up by the row's key, never by the
      // device's package id: the key is the same for every tenant that
      // reports this row, while a package id is one device's claim and must
      // not choose the catalog entry (title, vendor, severity, category) the
      // shared row carries. An honest agent's package id equals the key.
      packageId: externalId,
      title: title,
      vendor: derivedVendor,
      severity: patchData.severity ?? null,
      category: category,
    });
    // `matchedCatalogId` is non-null exactly when title/vendor/category came
    // from the server-side catalog rather than the agent's own strings — the
    // only case in which an identity-bearing column may be rewritten.
    const curated = enriched.matchedCatalogId !== null;
    // `severity`/`category` are classification columns on a GLOBAL,
    // un-tenanted row: no agent report — curated or not — may originate a
    // classification, only a trusted server-side source may. A catalog HIT is
    // that trusted source (the catalog itself, not the agent, supplies the
    // value); an uncurated report supplies neither column at all, so it can
    // never set, raise or lower them, not even on the first insert that
    // creates the row. That keeps first-scanner-wins from applying to
    // classification: an uncurated row starts and stays 'unknown'/NULL until
    // a trusted writer (the catalog match above, or `jobs/cveEnrichmentWorker.ts`)
    // classifies it.
    const trustedSeverity = curated ? enriched.severity : null;
    const trustedCategory = curated ? enriched.category : null;
    // This device's own report, unconditionally — never gated by `curated`.
    // Written to device_patches (per-device, per-org), never to the shared
    // `patches` row above, so it can never originate or move classification
    // for any other tenant. See services/patchSeverityOverlay.ts for how this
    // is read back as an effective severity/category fallback.
    const reportedSeverity = narrowReportedSeverity(patchData.severity ?? null);
    // Whether that severity is the vendor's rating or one the agent derived
    // from the update's classification (#9387). Travels with the severity:
    // see the conflict-update below.
    const reportedSeveritySource = narrowReportedSeveritySource(reportedSeverity, patchData.severitySource);
    const reportedCategory = category ?? null;
    const reportedUpdateType = narrowReportedUpdateType(patchData.reportedUpdateType);
    const reportedUpdateOwner = reportedUpdateType ? narrowReportedUpdateOwner(patchData.reportedUpdateOwner) : null;
    // This device's own report; NULL when this scan did not carry it.
    const reportedRequiresReboot = patchData.requiresRestart ?? null;
    const reportedDescription = description ?? null;
    const reportedReleaseDate = sanitizeDate(patchData.releaseDate);

    const patch = await writeCatalogRow(
      executor,
      existingCatalogRows.get(catalogKey),
      {
        source: patchData.source,
        externalId: externalId,
        // NOT NULL, so a new row needs a label: the curated name, else this
        // first report's title. Readers prefer each device's own title on a
        // row the catalog does not describe (patchReportedAttributes.ts).
        title: enriched.title,
        // `description`, `requires_reboot`, `release_date`, `package_id` and
        // `version` stay unset on the shared row: they are per device, below.
        // `vendor` comes only from the curated catalog.
        severity: trustedSeverity ?? 'unknown',
        category: trustedCategory,
        downloadSizeMb: toDownloadSizeMb(patchData.size),
        vendor: curated ? enriched.vendor : null,
        curatedCatalogId: enriched.matchedCatalogId,
        ...(inferredOsType ? { osTypes: [inferredOsType] } : {})
      },
      {
        // Identity: curated catalog values may rewrite, raw agent strings may not.
        title: curated ? enriched.title : sql`${patches.title}`,
        vendor: curated ? (enriched.vendor ?? sql`${patches.vendor}`) : sql`${patches.vendor}`,
        curatedCatalogId: curated ? enriched.matchedCatalogId : sql`${patches.curatedCatalogId}`,
        // Classification: only a curated catalog match may touch these at
        // all, and even then only fill an unset value — never raise, lower
        // or originate one from an uncurated (agent-only) report.
        severity: curated ? fillUnsetSeverity(patches.severity, trustedSeverity) : sql`${patches.severity}`,
        category: curated ? fillIfNull(patches.category, trustedCategory) : sql`${patches.category}`,
        ...(inferredOsType
          ? {
              osTypes: sql`CASE
                WHEN ${inferredOsType} = ANY(COALESCE(${patches.osTypes}, ARRAY[]::text[]))
                THEN COALESCE(${patches.osTypes}, ARRAY[]::text[])
                ELSE COALESCE(${patches.osTypes}, ARRAY[]::text[]) || ARRAY[${inferredOsType}]::text[]
              END`
            }
          : {}),
        updatedAt: new Date()
      },
    );

    if (!patch) {
      console.warn(`[PATCHES] Device ${device.id}: catalog row ${patchData.source}:${externalId} not found after write; pending row skipped`);
      continue;
    }
    // A repeat of this key later in the batch updates the known row (no
    // upsert lock) and reads this write's version.
    existingCatalogRows.set(catalogKey, patch);

    await executor
      .insert(devicePatches)
      .values({
        deviceId: device.id,
        orgId: device.orgId,
        patchId: patch.id,
        status: 'pending',
        scope: patchData.scope ?? null,
        availableVersion: version,
        reportedSeverity: reportedSeverity,
        reportedSeveritySource: reportedSeveritySource,
        reportedCategory: reportedCategory,
        reportedUpdateType: reportedUpdateType,
        reportedUpdateOwner: reportedUpdateOwner,
        reportedRequiresReboot: reportedRequiresReboot,
        reportedDescription: reportedDescription,
        reportedTitle: title,
        reportedVendor: derivedVendor,
        reportedPackageId: packageId,
        reportedReleaseDate: reportedReleaseDate,
        // The database's clock, as `created_at`: the two are equal on a new row.
        pendingSince: sql`now()`,
        lastCheckedAt: new Date()
      })
      .onConflictDoUpdate({
        target: [devicePatches.deviceId, devicePatches.patchId],
        set: {
          status: 'pending',
          availableVersion: updateIfReported(devicePatches.availableVersion, version),
          // A scope-less report must not erase a scope an earlier scan
          // established: the same device keeps reporting machine-scope rows
          // from providers with no scope concept, and blanking the column
          // would re-expose user-scope rows to the sweep.
          scope: patchData.scope ?? sql`${devicePatches.scope}`,
          // Refresh on every scan that reports a value; keep the stored one
          // when this scan didn't carry it. Unlike the shared `patches` row,
          // this is per-device/per-org so it can be freely refreshed, raised
          // or lowered by this device's own later scans.
          reportedSeverity: updateIfReported(devicePatches.reportedSeverity, reportedSeverity),
          // The provenance moves with the severity as a pair: when this scan
          // reported a severity, its provenance (possibly NULL, from an agent
          // that sends none) replaces the stored one, so a real rating never
          // sits beside a stale 'derived' flag; when it reported none, both
          // keep their stored values.
          reportedSeveritySource: reportedSeverity === null
            ? sql`${devicePatches.reportedSeveritySource}`
            : reportedSeveritySource,
          reportedCategory: updateIfReported(devicePatches.reportedCategory, reportedCategory),
          // A pair from one report. A scan that says nothing keeps them. One that
          // says something replaces them both, so a value this API does not know
          // clears a stale `driver` rather than leaving the patch with a lane.
          reportedUpdateType: patchData.reportedUpdateType === undefined
            ? sql`${devicePatches.reportedUpdateType}`
            : reportedUpdateType,
          reportedUpdateOwner: patchData.reportedUpdateType === undefined
            ? sql`${devicePatches.reportedUpdateOwner}`
            : reportedUpdateOwner,
          // Refresh when this scan carried a value; keep the stored one when
          // it did not.
          reportedRequiresReboot: updateIfReported(devicePatches.reportedRequiresReboot, reportedRequiresReboot),
          reportedDescription: updateIfReported(devicePatches.reportedDescription, reportedDescription),
          reportedTitle: title,
          reportedVendor: updateIfReported(devicePatches.reportedVendor, derivedVendor),
          reportedPackageId: updateIfReported(devicePatches.reportedPackageId, packageId),
          reportedReleaseDate: updateIfReported(devicePatches.reportedReleaseDate, reportedReleaseDate),
          // Only an install clears it, so the sweep that marks this row
          // 'missing' before each scan does not restart the clock (#15191).
          pendingSince: sql`COALESCE(${devicePatches.pendingSince}, now())`,
          lastCheckedAt: new Date(),
          updatedAt: new Date()
        }
      });
    processed++;
  }
  return { processed, deferred: deferred.size };
}

/**
 * The installed entries to store, in catalog key order. Linux package-manager
 * inventories are owned by software_inventory. They are not installed
 * patch/update records and must not be allowed to flip actionable Linux update
 * rows from pending to installed.
 */
function installedRecords(admitted: readonly AdmittedPatch<InstalledPatchData>[]): AdmittedPatch<InstalledPatchData>[] {
  return sortByCatalogKey(admitted.filter(({ data }) => data.source !== 'linux'));
}

async function upsertInstalledPatches(
  executor: PatchIngestExecutor,
  device: PatchIngestDevice,
  // From `installedRecords`: sorted by catalog key, as in upsertPendingPatches.
  ordered: readonly AdmittedPatch<InstalledPatchData>[],
  plan: CatalogPlan,
): Promise<InstalledUpsertCounts> {
  let processed = 0;
  // Every catalog row this report wrote a device row for: the completeness
  // sweep (#14480) leaves exactly these alone.
  const reportedPatchIds = new Set<string>();
  let unwritten = 0;
  const existingCatalogRows = plan.existing;
  const deferred = deferredKeys(ordered, plan);
  for (const { data: patchData, identity } of ordered) {
    const catalogKey = catalogRowKey(catalogKeyOf({ data: patchData, identity }));
    // Over the device's new-row allowance: sent again on the next scan.
    if (deferred.has(catalogKey)) continue;
    const { externalId, packageId, title, version, vendor, category } = identity;
    const inferredOsType = inferPatchOsType(patchData.source, device.osType);
    const derivedVendor = deriveVendor(packageId, vendor);
    // `category` is a classification column on the shared, un-tenanted row
    // (see the doc block above `upsertPendingPatches`): the agent-reported
    // `category` here may only be used when a curated catalog match confirms
    // it, exactly like the pending-scan path. Installed inventory never
    // carries a `severity`, so that column stays 'unknown'/untouched as before.
    const enriched = await enrichFromCatalog({
      source: patchData.source,
      // By the row's key, as in upsertPendingPatches.
      packageId: externalId,
      title: title,
      vendor: derivedVendor,
      severity: null,
      category: category,
    });
    const curated = enriched.matchedCatalogId !== null;
    const trustedCategory = curated ? enriched.category : null;
    // This device's own report, unconditionally (see the parallel comment in
    // upsertPendingPatches). Installed inventory never carries a severity
    // signal, so reportedSeverity is left untouched by this path.
    const reportedCategory = category ?? null;

    const patch = await writeCatalogRow(
      executor,
      existingCatalogRows.get(catalogKey),
      {
        source: patchData.source,
        externalId: externalId,
        title: curated ? enriched.title : title,
        severity: 'unknown',
        category: trustedCategory,
        vendor: curated ? enriched.vendor : null,
        curatedCatalogId: enriched.matchedCatalogId,
        ...(inferredOsType ? { osTypes: [inferredOsType] } : {})
      },
      {
        // Installed inventory is the lowest-authority writer on this shared
        // row: it carries no catalog enrichment beyond the classification
        // check above, and its `version` is the *installed* version rather
        // than the available one. It may only fill columns that are still
        // unset — never rewrite them — except the identity a curated match
        // supplies: readers trust the shared title and vendor of a curated
        // row, so a row this report marks curated takes the curated title
        // and vendor, as on the pending path. `category` may only fill from
        // a curated catalog match, never from the raw agent-reported value.
        category: curated ? fillIfNull(patches.category, trustedCategory) : sql`${patches.category}`,
        // Title, vendor, package id and version as this device reported them
        // are per device (device_patches); only a curated match rewrites the
        // shared title and vendor and marks the row.
        title: curated ? enriched.title : sql`${patches.title}`,
        vendor: curated ? (enriched.vendor ?? sql`${patches.vendor}`) : sql`${patches.vendor}`,
        curatedCatalogId: curated ? enriched.matchedCatalogId : sql`${patches.curatedCatalogId}`,
        ...(inferredOsType
          ? {
              osTypes: sql`CASE
                WHEN ${inferredOsType} = ANY(COALESCE(${patches.osTypes}, ARRAY[]::text[]))
                THEN COALESCE(${patches.osTypes}, ARRAY[]::text[])
                ELSE COALESCE(${patches.osTypes}, ARRAY[]::text[]) || ARRAY[${inferredOsType}]::text[]
              END`
            }
          : {}),
        updatedAt: new Date()
      },
    );

    if (!patch) {
      console.warn(`[PATCHES] Device ${device.id}: catalog row ${patchData.source}:${externalId} not found after write; installed row skipped`);
      unwritten++;
      continue;
    }
    existingCatalogRows.set(catalogKey, patch);

    const installedAt = parseDate(patchData.installedAt);
    // A Date bound inside a raw sql`` fragment bypasses drizzle's column
    // mapper and postgres.js cannot serialize it (TypeError at query time) —
    // bind the ISO string with an explicit cast instead.
    //
    // A report that omits installedAt keeps the date already stored (#9723):
    // providers send it only when the OS has one, and a provider can miss it
    // on one scan (a failed history or registry read), so writing NULL would
    // wipe a known date. The date is kept only while the installed version is
    // unchanged: a stored date belongs to the version installed then, so a
    // new version without a date reads unknown rather than wrong. Outside a
    // preserved pending row (below), a reported date replaces the stored one,
    // so a reinstall moves it. (SET expressions read the row's pre-update
    // values, so installed_version here is the stored one.)
    const keepStoredInstalledAt = sql`CASE WHEN ${devicePatches.installedVersion} IS NOT DISTINCT FROM ${version}::varchar THEN ${devicePatches.installedAt} ELSE NULL::timestamp END`;
    const installedAtParam = installedAt
      ? sql`${installedAt.toISOString()}::timestamp`
      : keepStoredInstalledAt;
    // Installed inventory must not downgrade an actionable 'pending' row on the
    // normal paired-submit flow. Package managers report a pending upgrade and
    // the installed package under the SAME (source, externalId) — `winget list`
    // covers every package the paired `winget upgrade` scan reports — so an
    // unconditional flip would clobber every pending third-party row in the
    // same scan cycle. installedVersion still updates: it's the
    // currently-installed version either way. A row whose upgrade completed
    // self-heals within one scan cycle: the pending sweep flips it to
    // 'missing', then the paired installed submit lands in the ELSE branch
    // below as 'installed'.
    //
    // That sweep, though, only runs for sources whose pending Scan() actually
    // ran this cycle (#2217) — a source whose pending scan chronically errors
    // (e.g. winget upgrade flaking) never gets swept, so a row can stay
    // 'pending' forever even after the upgrade genuinely lands, with the
    // installed inventory (winget list) succeeding the whole time (#2736).
    // Bound that: if the reported installed version already meets or exceeds
    // the patch's known target version, flip out of 'pending' regardless of
    // sweep coverage — the installed inventory itself proves the upgrade
    // completed, so there is nothing left to preserve.
    //
    // The target must be THIS device's own observed available version
    // (`device_patches.available_version`), not the global `patches.version` —
    // `patches` is deduped on (source, externalId) with no tenant column, so
    // an unrelated device (any org) that reported this same package first
    // freezes `patches.version` via fillIfNull, and it can be arbitrarily
    // stale relative to what THIS device is actually waiting on. Comparing
    // against it directly would let a stale low `patches.version` prematurely
    // flip a genuinely-still-pending row (reintroducing the #2725 downgrade
    // bug), or a stale high one strand the row forever (failing to fix
    // #2736). `patches.version` is only the fallback for a device_patches row
    // that doesn't exist yet — same COALESCE precedence patchApprovalEvaluator
    // already uses for pin targets.
    const [existingDevicePatch] = await executor
      .select({ availableVersion: devicePatches.availableVersion, installedVersion: devicePatches.installedVersion })
      .from(devicePatches)
      .where(and(eq(devicePatches.deviceId, device.id), eq(devicePatches.patchId, patch.id)))
      .limit(1);
    const targetVersion = existingDevicePatch?.availableVersion ?? patch.version ?? null;
    const installedMeetsTarget =
      version !== null && targetVersion !== null && compareBuilds(version, targetVersion) >= 0;
    // An app keeps one row across versions. When it was updated and a newer
    // version is already out, the row never leaves 'pending', but what is
    // outstanding now is another update: its clock starts again (#15191).
    const storedVersion = existingDevicePatch?.installedVersion ?? null;
    const wasUpdated = version !== null && storedVersion !== null && compareBuilds(version, storedVersion) > 0;

    await executor
      .insert(devicePatches)
      .values({
        deviceId: device.id,
        orgId: device.orgId,
        patchId: patch.id,
        status: 'installed',
        installedAt: installedAt,
        installedVersion: version,
        reportedCategory: reportedCategory,
        reportedTitle: title,
        reportedVendor: derivedVendor,
        reportedPackageId: packageId,
        lastCheckedAt: new Date()
      })
      .onConflictDoUpdate({
        target: [devicePatches.deviceId, devicePatches.patchId],
        set: {
          status: installedMeetsTarget
            ? 'installed'
            : sql`CASE WHEN ${devicePatches.status} = 'pending' THEN ${devicePatches.status} ELSE 'installed' END`,
          installedAt: installedMeetsTarget
            ? installedAtParam
            : sql`CASE WHEN ${devicePatches.status} = 'pending' THEN ${keepStoredInstalledAt} ELSE ${installedAtParam} END`,
          installedVersion: version,
          pendingSince: installedMeetsTarget
            ? null
            : sql`CASE WHEN ${devicePatches.status} = 'pending' THEN ${wasUpdated ? sql`now()` : devicePatches.pendingSince} ELSE NULL::timestamp END`,
          reportedCategory: updateIfReported(devicePatches.reportedCategory, reportedCategory),
          // A pending row keeps the identity its pending scan reported; an
          // installed one takes this report's.
          reportedTitle: sql`CASE WHEN ${devicePatches.status} = 'pending' THEN ${devicePatches.reportedTitle} ELSE ${title}::varchar END`,
          reportedVendor: updateIfReported(devicePatches.reportedVendor, derivedVendor),
          reportedPackageId: updateIfReported(devicePatches.reportedPackageId, packageId),
          lastCheckedAt: new Date(),
          updatedAt: new Date()
        }
      });
    reportedPatchIds.add(patch.id);
    processed++;
  }
  return { processed, deferred: deferred.size, reportedPatchIds: [...reportedPatchIds], unwritten };
}

/**
 * Bound tombstone growth (#1004): delete device_patches rows that have stayed
 * 'missing' (absent from every scan) longer than the grace window.
 *
 * `updatedAt` is bumped only when a scan actually reports the patch — the bulk
 * mark-missing in the scan ingest sets `status='missing'` + `lastCheckedAt` but
 * leaves `updatedAt` untouched — so `updatedAt` dates the patch's last real
 * sighting. A transient partial-provider failure (e.g. winget fails while
 * chocolatey succeeds under the shared 'third_party' source bucket) self-heals:
 * the row is re-upserted on the next clean scan inside the window, so only
 * genuinely-removed packages age out. The window is generous (default 7 days,
 * `PATCH_TOMBSTONE_PRUNE_AFTER_HOURS`) so a missed scan never prunes prematurely.
 * Scoped to a single device + org (cross-tenant safe).
 */
export async function pruneStaleTombstones(
  executor: Database,
  deviceId: string,
  orgId: string,
  // `|| 168` is deliberate and preserves the pre-#2823 semantics: a 0-hour
  // window would prune every `missing` tombstone on the very next scan, so 0
  // is treated as "unset" rather than honoured.
  pruneAfterHours = envInt('PATCH_TOMBSTONE_PRUNE_AFTER_HOURS', 168) || 168,
): Promise<void> {
  await executor
    .delete(devicePatches)
    .where(
      and(
        eq(devicePatches.deviceId, deviceId),
        eq(devicePatches.orgId, orgId),
        eq(devicePatches.status, 'missing'),
        sql`${devicePatches.updatedAt} < now() - make_interval(hours => ${pruneAfterHours})`,
      ),
    );
}

export const patchesRoutes = new Hono();
// Patch/compliance scan ingest is the main agent's job; reject watchdog-role
// tokens so a weaker credential can't falsify operator-facing patch posture (F3).
patchesRoutes.use('*', requireAgentRole);

patchesRoutes.put('/:id/patches/pending', zValidator('json', submitPendingPatchesSchema), async (c) => {
  const agentId = c.req.param('id');
  const data = c.req.valid('json');
  const agent = c.get('agent');
  console.log(`[PATCHES] Agent ${agentId} submitting ${data.patches.length} pending`);

  const sources = data.source ? [data.source] : uniqueSourcesFromPendingPatches(data.patches);
  // Admit BEFORE the sweep — see sweepIsSafe.
  const pending = admitPatchBatch(data.patches);
  logRejections(agentId, 'pending scan', pending);
  // Only an explicit true unlocks sweeping user-scope rows. Absent (legacy
  // agent, non-Windows, no winget provider) means the user pass demonstrably
  // did not run, so those rows are left alone (#2727).
  const sweepUserScope = data.userScopeScanned === true;
  if (!sweepUserScope && data.full) {
    console.log(`[PATCHES] Agent ${agentId} full scan did not cover per-user installs; user-scope pending rows preserved`);
  }

  // Sorted before any context opens: see patchCatalogWrites.ts.
  const ordered = sortByCatalogKey(pending.admitted);
  const stored = await storePatchReport(agent, agentId, ordered.map(catalogKeyOf), async (device, loadPlan) => {
    const counts = await db.transaction(async (tx) => {
      if (!sweepIsSafe(pending)) {
        console.warn(`[PATCHES] Agent ${agentId} pending scan had refused rows — skipping tombstone sweep this cycle`);
      } else if (data.full) {
        if (data.coveredSources === undefined) {
          // Legacy agents send full scans without coverage info: sweep all sources.
          // Log the path so an operator can tell a legacy sweep-all from a
          // coverage-scoped sweep when diagnosing lingering-pending rows (#2217).
          console.log(`[PATCHES] Agent ${agentId} full scan (legacy, no coverage): sweeping ALL pending sources`);
          await markPendingDevicePatchesMissing(tx, device.id, [], sweepUserScope);
        } else if (data.coveredSources.length > 0) {
          // Coverage-aware full scan (#2217): only sweep sources whose providers
          // actually ran. Skipped providers (e.g. winget without a helper
          // session) keep their pending rows instead of being tombstoned.
          console.log(`[PATCHES] Agent ${agentId} full scan (coverage-scoped): sweeping only [${data.coveredSources.join(', ')}]${sweepUserScope ? ' (incl. user scope)' : ''}`);
          await markPendingDevicePatchesMissing(tx, device.id, data.coveredSources, sweepUserScope);
        } else {
          // full with coveredSources: [] means EVERY registered provider on the
          // device was skipped or failed — a genuinely degraded agent. We sweep
          // nothing (correct: don't tombstone rows nothing looked at), but warn so
          // "why are this device's pending patches never reconciled?" is greppable
          // instead of a silent no-op (#2217).
          console.warn(`[PATCHES] Agent ${agentId} full scan covered ZERO sources — every provider skipped/failed; no tombstoning performed`);
        }
      } else if (sources.length > 0) {
        await markPendingDevicePatchesMissing(tx, device.id, sources, sweepUserScope);
      }
      return upsertPendingPatches(tx, device, ordered, await loadPlan(tx));
    });
    await pruneStaleTombstones(db, device.id, device.orgId);
    await recordPatchReport(db, device.id, scannedGroups(data, pending, device.osType, counts.processed));
    return { deviceId: device.id, osType: device.osType, ...counts };
  });
  if (!stored) {
    return c.json({ error: 'Device not found' }, 404);
  }
  const { deviceId, osType, processed: pendingCount, deferred } = stored;
  if (provesFullScan(data, pending, osType, pendingCount)) await stampLastPatchScan(agent, { deviceId, agentId });
  logDeferred(agentId, deferred);

  writeAuditEvent(c, {
    orgId: agent.orgId,
    actorType: 'agent',
    actorId: agent.agentId,
    action: 'agent.patches.pending.submit',
    resourceType: 'device',
    resourceId: deviceId,
    details: {
      pendingCount,
      rejectedCount: pending.rejected,
      rejectedReasons: pending.reasons,
      deferredCount: deferred,
      source: data.source ?? null,
      full: data.full,
      coveredSources: data.coveredSources ?? null,
    },
  });

  return c.json({ success: true, pending: pendingCount, rejected: pending.rejected, deferred });
});

patchesRoutes.put('/:id/patches/installed', zValidator('json', submitInstalledPatchesSchema), async (c) => {
  const agentId = c.req.param('id');
  const data = c.req.valid('json');
  const agent = c.get('agent');
  console.log(`[PATCHES] Agent ${agentId} submitting ${data.installed.length} installed`);

  const installed = admitPatchBatch(data.installed);
  logRejections(agentId, 'installed inventory', installed);

  const sweepSources = installedSweepSources(data);

  const ordered = installedRecords(installed.admitted);
  const stored = await storePatchReport(agent, agentId, ordered.map(catalogKeyOf), async (device, loadPlan) => {
    const counts = await db.transaction(async (tx) => {
      const { reportedPatchIds, unwritten, ...upserted } = await upsertInstalledPatches(tx, device, ordered, await loadPlan(tx));
      // After the upsert, in the same transaction: see
      // markUnreportedInstalledPatchesMissing. A refused row may be one that
      // is still installed, so a report with any is not complete (see
      // sweepIsSafe); the same holds for a row this report could not write.
      let sweep: InstalledSweepOutcome;
      if (sweepSources === null) sweep = 'not_requested';
      else if (!sweepIsSafe(installed)) sweep = 'skipped_refused_rows';
      else if (unwritten > 0) sweep = 'skipped_unwritten_rows';
      else if (sweepSources.length === 0) sweep = 'no_sweepable_source';
      else sweep = 'ran';
      const swept = sweep === 'ran'
        ? await markUnreportedInstalledPatchesMissing(tx, device.id, sweepSources ?? [], reportedPatchIds)
        : 0;
      return { ...upserted, sweep, swept };
    });
    await recordPatchReport(db, device.id, { os: false, thirdParty: false });
    return { deviceId: device.id, ...counts };
  });
  if (!stored) {
    return c.json({ error: 'Device not found' }, 404);
  }
  const { deviceId, processed: installedCount, deferred, sweep, swept } = stored;
  logDeferred(agentId, deferred);
  if (sweep === 'ran') {
    console.log(`[PATCHES] Agent ${agentId} complete installed report for [${(sweepSources ?? []).join(', ')}]: ${swept} installed row(s) no longer listed marked missing`);
  } else if (sweep !== 'not_requested') {
    console.warn(`[PATCHES] Agent ${agentId} complete installed report: installed sweep not run (${sweep})`);
  }

  writeAuditEvent(c, {
    orgId: agent.orgId,
    actorType: 'agent',
    actorId: agent.agentId,
    action: 'agent.patches.installed.submit',
    resourceType: 'device',
    resourceId: deviceId,
    details: {
      installedCount,
      rejectedCount: installed.rejected,
      rejectedReasons: installed.reasons,
      deferredCount: deferred,
      ignoredLinuxPackageCount: installed.admitted.length - installedCount - deferred,
      full: data.full ?? false,
      coveredSources: data.coveredSources ?? null,
      installedSweep: sweep,
      sweptMissingCount: swept,
    },
  });

  return c.json({
    success: true,
    installed: installedCount,
    ignored: installed.admitted.length - installedCount - deferred,
    rejected: installed.rejected,
    deferred,
    missing: swept,
  });
});

patchesRoutes.put('/:id/patches', zValidator('json', submitPatchesSchema), async (c) => {
  const agentId = c.req.param('id');
  const data = c.req.valid('json');
  const agent = c.get('agent');
  const submittedInstalledCount = data.installed?.length || 0;
  console.log(`[PATCHES] Agent ${agentId} submitting ${data.patches.length} pending, ${submittedInstalledCount} installed`);

  const pending = admitPatchBatch(data.patches);
  const installed = admitPatchBatch(data.installed ?? []);
  logRejections(agentId, 'combined scan', pending);
  logRejections(agentId, 'combined scan (installed)', installed);
  const rejectedCount = pending.rejected + installed.rejected;
  const orderedPending = sortByCatalogKey(pending.admitted);
  const orderedInstalled = installedRecords(installed.admitted);
  // One allowance for both lists, the pending keys first.
  const keys = [...orderedPending, ...orderedInstalled].map(catalogKeyOf);
  const stored = await storePatchReport(agent, agentId, keys, async (device, loadPlan) => {
    const counts = await db.transaction(async (tx) => {
      // Gated on BOTH admissions, unlike the pending-only route: this sweep is
      // markAllDevicePatchesMissing, which flips *installed* rows to 'missing'
      // too, on the assumption that both lists below fully restate the device.
      // A refused installed row is never re-upserted, so sweeping on a partial
      // installed list would strand a genuinely-installed patch at 'missing'.
      if (sweepIsSafe(pending) && sweepIsSafe(installed)) {
        await markAllDevicePatchesMissing(tx, device.id);
      } else {
        console.warn(`[PATCHES] Agent ${agentId} combined scan had refused rows — skipping tombstone sweep this cycle`);
      }
      // Each batch writes catalog rows in key order, but the two batches run one
      // after the other, so the order is not global across this request. Current
      // agents send the two lists as separate requests (/pending, /installed).
      const plan = await loadPlan(tx);
      const pendingCounts = await upsertPendingPatches(tx, device, orderedPending, plan);
      const installedCounts = await upsertInstalledPatches(tx, device, orderedInstalled, plan);
      return { pending: pendingCounts, installed: installedCounts };
    });

    // Prune stale tombstones after the scan's savepoint, in the same context,
    // so it sees the rows the scan just wrote.
    await pruneStaleTombstones(db, device.id, device.orgId);
    // This report restates the whole device and has no coverage, like a full one of an old agent.
    await recordPatchReport(db, device.id, scannedGroups({ full: true }, pending, device.osType, counts.pending.processed));
    return { deviceId: device.id, ...counts };
  });
  if (!stored) {
    return c.json({ error: 'Device not found' }, 404);
  }
  const { deviceId, pending: { processed: pendingCount }, installed: { processed: installedCount, deferred: installedDeferred } } = stored;
  const deferred = stored.pending.deferred + installedDeferred;
  logDeferred(agentId, deferred);

  writeAuditEvent(c, {
    orgId: agent.orgId,
    actorType: 'agent',
    actorId: agent.agentId,
    action: 'agent.patches.submit',
    resourceType: 'device',
    resourceId: deviceId,
    details: {
      pendingCount,
      installedCount,
      rejectedCount,
      rejectedReasons: mergeRejectionReasons(pending.reasons, installed.reasons),
      deferredCount: deferred,
      ignoredLinuxPackageCount: installed.admitted.length - installedCount - installedDeferred,
    },
  });

  return c.json({
    success: true,
    pending: pendingCount,
    installed: installedCount,
    ignored: installed.admitted.length - installedCount - installedDeferred,
    rejected: rejectedCount,
    deferred,
  });
});
