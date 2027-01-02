import { db, hasDbAccessContext, withSystemDbAccessContext } from '../db';
import { deviceWarranty, deviceHardware, devices, manualAssets } from '../db/schema';
import { eq, and, ilike, lt, lte, isNull, notIlike, or, sql, notInArray } from 'drizzle-orm';
import { getProviderForManufacturer, normalizeManufacturer } from './warrantyProviders';
import type { WarrantyEntitlement, WarrantyLookupResult } from './warrantyProviders';
import {
  AGENT_OWNED_WARRANTY_SOURCE_LIST,
  MAX_AGENT_WARRANTY_ENTITLEMENTS,
  PROVIDER_WARRANTY_SOURCE,
  isAgentOwnedWarrantySource,
  isNonVendorWarrantySource,
  vendorHitShortensCoverage,
  warrantyEntitlementProviderForSource,
} from './warrantyDataSources';
import { evaluateWarrantyAlerts } from './warrantyAlertEvaluator';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { captureException } from './sentry';
import { requestDeviceGroupReevaluationAfterCommit } from '../jobs/deviceGroupJobs';

export type WarrantyStatus = 'active' | 'expiring' | 'expired' | 'unknown' | 'subscription_active';

/**
 * EXPORTED for `services/customFields/import/warrantyTarget.ts` (#3257 W08),
 * which writes `device_warranty` from an imported CSV and must derive `status`
 * the same way every other writer does. `evaluateWarrantyAlerts` returns early
 * on `status === 'unknown'` and the column defaults to it, so a writer that
 * computed its own status — or skipped it — would ship warranty alerting inert
 * for every imported device. One function, one rule; do not copy it.
 */
export function computeWarrantyStatus(endDate: string | null, warnDays = 90): WarrantyStatus {
  if (!endDate) return 'unknown';
  const now = new Date();
  const end = new Date(endDate);
  if (isNaN(end.getTime())) return 'unknown';

  const diffMs = end.getTime() - now.getTime();
  const diffDays = diffMs / (1000 * 60 * 60 * 24);

  if (diffDays <= 0) return 'expired';
  if (diffDays <= warnDays) return 'expiring';
  return 'active';
}

/**
 * #10804 — dynamic groups filtering on `warranty.status` re-evaluate only on a
 * change event naming that field, and none fires for a `device_warranty` write.
 * Every device-subject writer calls this with the status it read before the
 * write and the one it wrote; an unchanged status enqueues nothing. A missing
 * row (`previous === null`) is 'unknown', exactly as the filter's COALESCE
 * reads it.
 *
 * After commit, not just delayed: the CSV importer writes up to 1000 devices
 * inside one request transaction, which can outlive the job's 5s delay (see
 * `requestDeviceGroupReevaluationAfterCommit`). Exported for that importer.
 */
export function requestWarrantyStatusReevaluation(
  deviceId: string,
  orgId: string,
  previous: string | null,
  next: string,
): void {
  if ((previous ?? 'unknown') === next) return;
  requestDeviceGroupReevaluationAfterCommit({
    deviceId,
    orgId,
    eventType: 'device.updated',
    changedFields: ['warranty.status'],
    reason: 'warranty_status_change',
  });
}

async function storedDeviceWarrantyStatus(deviceId: string): Promise<string | null> {
  const [row] = await db
    .select({ status: deviceWarranty.status })
    .from(deviceWarranty)
    .where(eq(deviceWarranty.deviceId, deviceId))
    .limit(1);
  return row?.status ?? null;
}

const SYNC_CADENCE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const FAILED_SYNC_RETRY_MS = 24 * 60 * 60 * 1000; // 1 day

function nextVendorSync(now: Date, error: string | null | undefined): Date {
  // An outage tells us nothing about coverage. Retry sooner than a vendor miss.
  return new Date(now.getTime() + (error == null ? SYNC_CADENCE_MS : FAILED_SYNC_RETRY_MS));
}

export interface SyncWarrantyOptions {
  /**
   * Explicit, user-requested refresh. Bypasses the virtual-machine skip only.
   *
   * The VM skip exists to stop the 7-day fleet sweep burning vendor quota on
   * synthetic serials, which is an efficiency rule — so a human asking for one
   * device is both negligible in cost and the escape hatch when virtualization
   * detection misfires. `ClassifyVirtualization` matches bare substrings, so a
   * physical machine with an unlucky SMBIOS string would otherwise lose its
   * warranty data permanently with no way to override.
   *
   * Deliberately does NOT bypass the ephemeral skip: that one is an ownership
   * rule (never ship a stranger's serial to a vendor), not an efficiency one.
   */
  force?: boolean;
}

export async function syncWarrantyForDevice(
  deviceId: string,
  options: SyncWarrantyOptions = {},
): Promise<void> {
  // Load hardware info for this device
  const [hw] = await db
    .select({
      serialNumber: deviceHardware.serialNumber,
      manufacturer: deviceHardware.manufacturer,
      model: deviceHardware.model,
    })
    .from(deviceHardware)
    .where(eq(deviceHardware.deviceId, deviceId))
    .limit(1);

  if (!hw?.serialNumber || !hw?.manufacturer) {
    console.log(`[WarrantySync] No serial/manufacturer for device ${deviceId}, skipping`);
    return;
  }

  // Get device org
  const [device] = await db
    .select({
      orgId: devices.orgId,
      isEphemeral: devices.isEphemeral,
      isVirtual: devices.isVirtual,
      parked: sql<boolean>`NOT (${notParkedDeviceCondition()})`,
    })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);

  if (!device) return;

  // Quick Support exclusion: ephemeral devices live in the hidden per-partner
  // 'quick_support' org and are a stranger's personal machine borrowed for one
  // ~20-minute session. That org stays inside technicians' accessibleOrgIds for
  // RLS reasons, so nothing upstream filters them. A warranty sync ships the
  // machine's serial number to a third-party vendor API (Dell/Lenovo/Apple) —
  // never do that for hardware the MSP does not own. The fleet sweep in
  // getDevicesNeedingWarrantySync excludes them too; this is the entry-point
  // guard for any other caller.
  if (device.isEphemeral) return;
  // Nor for a device parked in its partner's holding org (not managed yet).
  if (device.parked === true) return;

  // Virtual-machine exclusion: a VMware/Hyper-V guest reports a synthetic
  // serial and a vendor-ish manufacturer string, so it passes the serial +
  // manufacturer filters above and gets submitted to a vendor warranty API
  // that has never heard of it. There is no warranty to find — the result is
  // burnt vendor quota and a row parked permanently in 'unknown'.
  // cleanHardwareIdentityValue does not catch these the way it catches
  // whitebox OEM placeholders, because a guest's reported values look
  // plausible. Same entry-point-guard role as the isEphemeral check above.
  //
  // `force` (an explicit user-requested refresh) bypasses this one — see
  // SyncWarrantyOptions. Without that, a manual refresh on a device flagged
  // virtual would never advance lastSyncAt and the UI would poll a success
  // that never arrives.
  if (device.isVirtual && !options.force) return;

  await syncWarrantyForSubject({
    orgId: device.orgId,
    manufacturer: hw.manufacturer,
    serialNumber: hw.serialNumber,
    subject: { kind: 'device', deviceId },
  });
}

/**
 * #4622 — the subject a warranty row describes. `device_warranty` carries a
 * `device_id` XOR `manual_asset_id` binding (device_warranty_one_subject_chk);
 * everything downstream of provider resolution is identical for both.
 */
export type WarrantySubject =
  | { kind: 'device'; deviceId: string }
  | { kind: 'manualAsset'; manualAssetId: string };

/**
 * Subject-agnostic warranty sync: provider resolution, vendor lookup, status
 * computation and the upsert.
 *
 * The device-only rules — the hardware lookup and the ephemeral/virtual guards
 * — stay in `syncWarrantyForDevice` above and must NOT migrate down here: they
 * are ownership/efficiency rules about agent devices, not about warranty data.
 */
export async function syncWarrantyForSubject(input: {
  orgId: string;
  manufacturer: string;
  serialNumber: string;
  subject: WarrantySubject;
}): Promise<void> {
  const { orgId, manufacturer, serialNumber, subject } = input;
  const label = subject.kind === 'device'
    ? `device ${subject.deviceId}`
    : `manual asset ${subject.manualAssetId}`;

  const provider = getProviderForManufacturer(manufacturer);
  if (!provider) {
    // Nothing can be fetched. Agent-reported or imported data stays exactly as
    // it is (#5511 W01 for agent rows, #9862 for imported ones). `lastSyncAt`
    // is deliberately NOT stamped: nothing was fetched, and the device card
    // polls it to decide whether a manual refresh completed.
    if (await keepNonVendorRow(subject, { checked: false, error: null })) return;

    // No provider and no non-vendor data — upsert as unknown (not an error)
    await upsertWarranty(subject, orgId, manufacturer, serialNumber, {
      found: false,
      entitlements: [],
      warrantyStartDate: null,
      warrantyEndDate: null,
    });
    return;
  }

  try {
    const results = await provider.lookup([serialNumber]);
    const result = results.get(serialNumber) ?? {
      found: false,
      entitlements: [],
      warrantyStartDate: null,
      warrantyEndDate: null,
    };

    await recordLookupResult(subject, orgId, manufacturer, serialNumber, result);
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error(`[WarrantySync] Error syncing ${label}:`, errorMsg);
    await recordLookupResult(subject, orgId, manufacturer, serialNumber, {
      found: false,
      entitlements: [],
      warrantyStartDate: null,
      warrantyEndDate: null,
      error: errorMsg,
    });
  }

  // Evaluate warranty alerts after sync.
  //
  // DELIBERATELY device-only. Manual-asset warranty is *displayed*, never
  // alerted on, in v1 (#4622): the alert evaluator is device-shaped end to end
  // (device alerts, device dedupe keys, device notification routing), and a
  // hand-entered asset has no agent to remediate against. A stated decision,
  // not an oversight — do not "fix" it by widening the call.
  if (subject.kind === 'device') {
    try {
      await evaluateWarrantyAlerts(subject.deviceId);
    } catch (err) {
      console.error(`[WarrantySync] Alert evaluation error for device ${subject.deviceId}:`, err instanceof Error ? err.message : err);
    }
  }
}

/**
 * Sync a hand-entered asset (#4622). Eligible only when the technician supplied
 * BOTH a manufacturer and a serial — a vendor lookup missing either is a
 * guaranteed miss that burns vendor quota.
 */
export async function syncWarrantyForManualAsset(manualAssetId: string): Promise<void> {
  const [asset] = await db
    .select({
      orgId: manualAssets.orgId,
      manufacturer: manualAssets.manufacturer,
      serialNumber: manualAssets.serialNumber,
    })
    .from(manualAssets)
    .where(eq(manualAssets.id, manualAssetId))
    .limit(1);

  if (!asset?.manufacturer || !asset?.serialNumber) {
    console.log(`[WarrantySync] No serial/manufacturer for manual asset ${manualAssetId}, skipping`);
    return;
  }

  await syncWarrantyForSubject({
    orgId: asset.orgId,
    manufacturer: asset.manufacturer,
    serialNumber: asset.serialNumber,
    subject: { kind: 'manualAsset', manualAssetId },
  });
}

/**
 * Write a vendor lookup's outcome without losing coverage that came from
 * somewhere else (#9862):
 *  - A miss or a lookup error carries no coverage, so on a non-vendor row only
 *    the sync bookkeeping is updated.
 *  - A HIT replaces an imported row only when its end date is the same or
 *    later (`vendorHitShortensCoverage`). Otherwise the import is kept and the
 *    vendor's answer is recorded beside it — see `keepImportOverShorterHit`.
 *  - Everything else goes through `upsertWarranty`, which still refuses
 *    agent-owned rows.
 */
async function recordLookupResult(
  subject: WarrantySubject,
  orgId: string,
  manufacturer: string,
  serialNumber: string,
  result: WarrantyLookupResult,
): Promise<void> {
  if (!result.found) {
    if (await keepNonVendorRow(subject, { checked: true, error: result.error ?? null })) return;
  } else if (await keepImportOverShorterHit(subject, result)) {
    // The warranty answer lost to the import, but the ship date is a separate
    // fact (purchase-date proxy) and is still the vendor's to give.
    await recordVendorShipDate(subject, result.shipDate ?? null);
    return;
  }
  await upsertWarranty(subject, orgId, manufacturer, serialNumber, result);
}

/**
 * #9862 — a vendor HIT whose end date is earlier than (or missing against) an
 * imported row's must not shorten that coverage. OEM APIs routinely omit
 * extended or third-party coverage an MSP imports by hand.
 *
 * When that is the case, keep the imported dates, status and `data_source`, and
 * record the lookup as the sync outcome: `lastSyncAt` (it was a real check),
 * no error, and the vendor's own `entitlements`. The entitlements are what the
 * device card reads to label the row "Imported (vendor reports earlier end
 * date)", so an operator can see both answers. Imports never write
 * `entitlements`, so nothing imported is replaced.
 *
 * Warranty alerts read `warrantyEndDate` from the row, so they keep using the
 * imported (effective) end date with no change to the evaluator.
 *
 * Agent-owned rows are not handled here: `upsertWarranty`'s `setWhere` already
 * refuses a hit on them. Returns false (writing nothing) when the hit may
 * replace the row. Advisory like `keepNonVendorRow`; the authority is the
 * end-date arm of `upsertWarranty`'s `setWhere`.
 */
async function keepImportOverShorterHit(
  subject: WarrantySubject,
  result: WarrantyLookupResult,
): Promise<boolean> {
  if (subject.kind !== 'device') return false;

  const [existing] = await db
    .select({ dataSource: deviceWarranty.dataSource, warrantyEndDate: deviceWarranty.warrantyEndDate })
    .from(deviceWarranty)
    .where(eq(deviceWarranty.deviceId, subject.deviceId))
    .limit(1);
  if (!existing?.dataSource) return false;
  if (!isNonVendorWarrantySource(existing.dataSource) || isAgentOwnedWarrantySource(existing.dataSource)) {
    return false;
  }
  if (!vendorHitShortensCoverage({
    storedEndDate: existing.warrantyEndDate,
    vendorEndDate: result.warrantyEndDate,
  })) {
    return false;
  }

  const now = new Date();
  await db
    .update(deviceWarranty)
    .set({
      entitlements: result.entitlements,
      lastSyncAt: now,
      lastSyncError: null,
      nextSyncAt: new Date(now.getTime() + SYNC_CADENCE_MS),
      updatedAt: now,
    })
    // Only while the row is still the non-vendor row read above: an agent
    // report landing in between must not gain vendor entitlements.
    .where(and(
      eq(deviceWarranty.deviceId, subject.deviceId),
      eq(deviceWarranty.dataSource, existing.dataSource),
    ));
  return true;
}

/**
 * #9862 — if the subject's stored row holds non-vendor coverage (agent report
 * or CSV import, see `isNonVendorWarrantySource`), touch only its sync
 * bookkeeping and return true; otherwise return false and write nothing.
 *
 * `checked` says whether a vendor was actually asked: only then is `lastSyncAt`
 * stamped, because the device card polls it to detect a completed refresh.
 *
 * Device subjects only: nothing but `upsertWarranty` writes a manual-asset row,
 * so one can never carry a non-vendor source. This read is advisory; the
 * authority against a non-vendor row landing between it and the unknown-result
 * upsert is `upsertWarranty`'s `setWhere`.
 */
async function keepNonVendorRow(
  subject: WarrantySubject,
  opts: { checked: boolean; error: string | null },
): Promise<boolean> {
  if (subject.kind !== 'device') return false;

  const [existing] = await db
    .select({ dataSource: deviceWarranty.dataSource })
    .from(deviceWarranty)
    .where(eq(deviceWarranty.deviceId, subject.deviceId))
    .limit(1);
  if (!isNonVendorWarrantySource(existing?.dataSource)) return false;

  const now = new Date();
  await db
    .update(deviceWarranty)
    .set({
      ...(opts.checked ? { lastSyncAt: now } : {}),
      lastSyncError: opts.error,
      nextSyncAt: nextVendorSync(now, opts.error),
      updatedAt: now,
    })
    .where(eq(deviceWarranty.deviceId, subject.deviceId));
  return true;
}

async function upsertWarranty(
  subject: WarrantySubject,
  orgId: string,
  manufacturer: string,
  serialNumber: string,
  result: WarrantyLookupResult
): Promise<void> {
  const status = result.found
    ? computeWarrantyStatus(result.warrantyEndDate)
    : 'unknown';

  const now = new Date();
  // Even a thrown Error with an empty message is a failed lookup.
  const failed = result.error != null;
  const nextSyncAt = nextVendorSync(now, result.error);

  // Exactly one subject column is non-null — device_warranty_one_subject_chk
  // rejects any other combination with 23514, and the two partial unique
  // indexes give each kind its own conflict target.
  const deviceId = subject.kind === 'device' ? subject.deviceId : null;
  const manualAssetId = subject.kind === 'manualAsset' ? subject.manualAssetId : null;
  const conflictTarget = subject.kind === 'device'
    ? deviceWarranty.deviceId
    : deviceWarranty.manualAssetId;
  const previousStatus = deviceId && !failed ? await storedDeviceWarrantyStatus(deviceId) : null;
  // Both unique indexes are PARTIAL now. Postgres can only infer a partial
  // unique index as the ON CONFLICT arbiter when the statement repeats its
  // predicate verbatim — without `targetWhere` this raises 42P10 ("no unique
  // or exclusion constraint matching the ON CONFLICT specification") for
  // EVERY warranty upsert, device rows included.
  const conflictWhere = subject.kind === 'device'
    ? sql`${deviceWarranty.deviceId} IS NOT NULL`
    : sql`${deviceWarranty.manualAssetId} IS NOT NULL`;

  const coverage = {
    orgId,
    manufacturer: normalizeManufacturer(manufacturer),
    serialNumber,
    status,
    warrantyStartDate: result.warrantyStartDate,
    warrantyEndDate: result.warrantyEndDate,
    entitlements: result.entitlements,
    dataSource: 'provider',
  };
  const sync = { lastSyncAt: now, lastSyncError: result.error ?? null, nextSyncAt };
  await db
    .insert(deviceWarranty)
    .values({ deviceId, manualAssetId, ...coverage, ...sync })
    .onConflictDoUpdate({
      target: conflictTarget,
      targetWhere: conflictWhere,
      // A first failure inserts unknown. On a conflict, keep the stored
      // coverage and source until a vendor actually answers.
      set: { ...(failed ? {} : coverage), ...sync, updatedAt: now },
      // The reads in syncWarrantyForSubject are advisory; this is the
      // authority. NULL-safe on both arms: a row with no data_source stays
      // writable. Manual assets can never carry a non-vendor source (only this
      // function writes them), so only the device arm needs it.
      //  - A HIT must not overwrite an agent report that landed between the
      //    read and this write (#5511 W01). It may replace imported data only
      //    when that loses no coverage: the stored end date is NULL or not
      //    after the vendor's (#9862, `vendorHitShortensCoverage`).
      //  - A miss/error carries no coverage, so it may only land on a
      //    vendor-shaped row — never on agent or imported data (#9862).
      ...(subject.kind === 'device'
        ? {
            setWhere: result.found
              ? or(
                  isNull(deviceWarranty.dataSource),
                  eq(deviceWarranty.dataSource, PROVIDER_WARRANTY_SOURCE),
                  and(
                    notInArray(deviceWarranty.dataSource, [...AGENT_OWNED_WARRANTY_SOURCE_LIST]),
                    result.warrantyEndDate
                      ? or(
                          isNull(deviceWarranty.warrantyEndDate),
                          lte(deviceWarranty.warrantyEndDate, result.warrantyEndDate),
                        )
                      : isNull(deviceWarranty.warrantyEndDate),
                  ),
                )
              : or(
                  isNull(deviceWarranty.dataSource),
                  eq(deviceWarranty.dataSource, PROVIDER_WARRANTY_SOURCE),
                ),
          }
        : {}),
    });

  // No status change or purchase date to report on a failed lookup.
  if (failed) return;

  // A `setWhere` refusal (a race the advisory reads lost) also lands here and
  // enqueues a no-op re-evaluation: it reads current state, so that is harmless.
  if (deviceId) requestWarrantyStatusReevaluation(deviceId, orgId, previousStatus, status);

  await recordVendorShipDate(subject, result.shipDate ?? null);
}

/**
 * Hardware Lifecycle report: the vendor ship date is the best purchase-date
 * proxy a lookup can give us. Written as `purchase_date_source = 'vendor'`
 * and ONLY where the operator has not typed a date themselves — a 'manual'
 * value is never overwritten, and a vendor value is refreshed on every sync
 * so a corrected vendor record propagates.
 */
async function recordVendorShipDate(subject: WarrantySubject, shipDate: string | null): Promise<void> {
  if (!shipDate) return;
  const now = new Date();
  if (subject.kind === 'device') {
    // own-device-row-allowlisted: warranty-vendor-ship-date
    await db
      .update(devices)
      .set({ purchaseDate: shipDate, purchaseDateSource: 'vendor', updatedAt: now })
      .where(and(
        eq(devices.id, subject.deviceId),
        sql`${devices.purchaseDateSource} IS DISTINCT FROM 'manual'`,
      ));
  } else {
    await db
      .update(manualAssets)
      .set({ purchaseDate: shipDate, purchaseDateSource: 'vendor', updatedAt: now })
      .where(and(
        eq(manualAssets.id, subject.manualAssetId),
        sql`${manualAssets.purchaseDateSource} IS DISTINCT FROM 'manual'`,
      ));
  }
}

/**
 * One entitlement as an agent collector reports it (#5511 W01, D10). No
 * `provider` field: the server derives that from the reporting source, so an
 * agent cannot attribute HP coverage to Apple.
 */
export interface AgentWarrantyEntitlement {
  serviceLevelDescription?: string;
  entitlementType?: string;
  startDate?: string;
  endDate?: string;
}

/** Upsert warranty data reported directly by the agent (e.g. Apple plist). */
export interface AgentWarrantyData {
  source: string;
  manufacturer: string;
  serialNumber: string | null;
  coverageEndDate: string | null;
  coverageStartDate: string | null;
  coverageType: string | null;
  /**
   * Coverage kind from the macOS NDO label verb: 'subscription' ("Renews ...")
   * vs 'fixed' ("Expires ..."). For a subscription, coverageEndDate is the next
   * renewal date, not a true expiry — status is recorded as 'subscription_active'
   * and the expiry alert is suppressed downstream. An empty string ('') means
   * the verb couldn't be classified (timestamp-only/labelless/localized/plist
   * fallback, or an older agent); it's treated as 'fixed' for back-compat.
   */
  coverageKind?: 'subscription' | 'fixed' | '' | null;
  /**
   * Per-entitlement coverage rows when the collector produces them (HP CMSL's
   * `HP_Entitlements`). Bounded to MAX_AGENT_WARRANTY_ENTITLEMENTS by
   * `agentWarrantyInfoSchema`, and re-sliced below so a non-HTTP caller cannot
   * bypass that bound. Absent, null or empty keeps the legacy single-window
   * behaviour synthesised from `coverageType`.
   */
  entitlements?: AgentWarrantyEntitlement[] | null;
}

/** Return the date string if it parses to a valid Date, otherwise null. */
function sanitizeDateOrNull(val: string | null | undefined): string | null {
  if (!val) return null;
  const d = new Date(val);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

export async function upsertAgentWarranty(
  deviceId: string,
  orgId: string,
  data: AgentWarrantyData
): Promise<void> {
  // Sanitize dates before DB insert to prevent Postgres errors
  data = {
    ...data,
    coverageStartDate: sanitizeDateOrNull(data.coverageStartDate),
    coverageEndDate: sanitizeDateOrNull(data.coverageEndDate),
  };

  // An active AppleCare subscription reports its next renewal date as the
  // coverage end date, so it perpetually rolls forward. Record it as a distinct
  // status (so the UI / alert gate can treat it as "renewing, no fixed end")
  // rather than a near-term expiry.
  const isSubscription = data.coverageKind === 'subscription';
  const status: WarrantyStatus = isSubscription
    ? 'subscription_active'
    : computeWarrantyStatus(data.coverageEndDate);
  const now = new Date();
  const nextSyncAt = new Date(now.getTime() + SYNC_CADENCE_MS);

  // Build the entitlements array from agent data.
  //
  // The provider is DERIVED, never hardcoded (#5511 W01, defect 1). A null
  // return means the coverage cannot be attributed to a vendor at all, in which
  // case NO entitlement is synthesised: a mislabelled one is worse than none,
  // because everything downstream reads entitlements[].provider as ground truth.
  //
  // Reported rows win over the synthesised window: HP reports its real
  // per-entitlement dates, which the single coverageStart/End pair cannot
  // express. The .slice is a second bound behind the schema's .max — the schema
  // only guards the HTTP path, and this function is exported.
  const entitlementProvider = warrantyEntitlementProviderForSource(data.source, data.manufacturer);
  const reported = data.entitlements ?? [];
  const entitlements: WarrantyEntitlement[] = !entitlementProvider
    ? []
    : reported.length > 0
      ? reported.slice(0, MAX_AGENT_WARRANTY_ENTITLEMENTS).map((e) => ({
          provider: entitlementProvider,
          serviceLevelDescription: e.serviceLevelDescription ?? '',
          entitlementType: e.entitlementType ?? '',
          startDate: e.startDate ?? '',
          endDate: e.endDate ?? '',
        }))
      : data.coverageType
        ? [{
            provider: entitlementProvider,
            serviceLevelDescription: data.coverageType,
            entitlementType: data.coverageType,
            startDate: data.coverageStartDate ?? '',
            endDate: data.coverageEndDate ?? '',
          }]
        : [];

  const previousStatus = await storedDeviceWarrantyStatus(deviceId);
  await db
    .insert(deviceWarranty)
    .values({
      deviceId,
      // #4622 — explicit: the agent path only ever describes a device subject,
      // and device_warranty_one_subject_chk requires the other side to be NULL.
      manualAssetId: null,
      orgId,
      manufacturer: normalizeManufacturer(data.manufacturer),
      serialNumber: data.serialNumber,
      status,
      warrantyStartDate: data.coverageStartDate,
      warrantyEndDate: data.coverageEndDate,
      isSubscription,
      entitlements,
      dataSource: data.source,
      lastSyncAt: now,
      lastSyncError: null,
      nextSyncAt,
    })
    .onConflictDoUpdate({
      target: deviceWarranty.deviceId,
      // device_warranty_device_id_idx is partial since #4622 W03 — the
      // predicate must be repeated or Postgres cannot infer the arbiter (42P10).
      targetWhere: sql`${deviceWarranty.deviceId} IS NOT NULL`,
      set: {
        orgId,
        manufacturer: normalizeManufacturer(data.manufacturer),
        serialNumber: data.serialNumber,
        status,
        warrantyStartDate: data.coverageStartDate,
        warrantyEndDate: data.coverageEndDate,
        isSubscription,
        entitlements,
        dataSource: data.source,
        lastSyncAt: now,
        lastSyncError: null,
        nextSyncAt,
        updatedAt: now,
      },
    });
  requestWarrantyStatusReevaluation(deviceId, orgId, previousStatus, status);

  // Evaluate warranty alerts after upsert
  try {
    await evaluateWarrantyAlerts(deviceId);
  } catch (err) {
    console.error(`[WarrantySync] Alert evaluation error for device ${deviceId}:`, err instanceof Error ? err.message : err);
  }
}

/**
 * Sync a page of the fleet sweep, each subject in its OWN system-scope
 * transaction (#10403).
 *
 * Every `device_warranty` (and `devices.purchase_date`) write fires the
 * partner-export material triggers, which lock the row's org exclusively and
 * its partner shared. Within one transaction those locks must follow the
 * hierarchy — no new partner lock after any org lock, org locks in ascending
 * UUID order — and a sweep page spans arbitrary orgs and partners. Run as one
 * transaction, the first subject under a second partner (or a lower org UUID)
 * raised P0001, aborted the transaction, failed every later statement and
 * rolled back the whole page; on US prod the sweep wrote nothing. Do not
 * "fix" that by sorting subjects: the hierarchy forbids a second partner
 * outright, so only per-subject transactions satisfy it. Per-subject commits
 * also mean one subject's failure rolls back only its own writes, and no org
 * lock is held across another subject's vendor HTTP call.
 *
 * Must therefore be called OUTSIDE any DB context — inside one, the nested
 * `withSystemDbAccessContext` would join the caller's transaction and silently
 * restore the bug, so it throws instead.
 */
export async function syncWarrantyBatch(
  subjects: WarrantySubject[],
): Promise<{ synced: number; failed: number }> {
  if (hasDbAccessContext()) {
    throw new Error(
      'syncWarrantyBatch must run outside a DB context: each subject needs its own transaction (#10403)',
    );
  }

  let synced = 0;
  let failed = 0;
  for (const subject of subjects) {
    try {
      await withSystemDbAccessContext(async () => {
        if (subject.kind === 'device') {
          await syncWarrantyForDevice(subject.deviceId);
        } else {
          await syncWarrantyForManualAsset(subject.manualAssetId);
        }
      }, 'warrantySync.batchSubject');
      synced += 1;
    } catch (err) {
      failed += 1;
      const label = subject.kind === 'device'
        ? `device ${subject.deviceId}`
        : `manual asset ${subject.manualAssetId}`;
      console.error(`[WarrantySync] Batch sync error for ${label}:`, err instanceof Error ? err.message : err);
      // Vendor lookup errors never reach here (syncWarrantyForSubject records
      // them on the row), so this is a DB/systemic fault — report it.
      captureException(
        err instanceof Error ? err : new Error(String(err)),
        undefined,
        { service: 'warrantySync', operation: 'batchSubject', subject_kind: subject.kind },
        { fingerprint: ['warrantySync', 'batchSubject'] },
      );
    }
  }
  return { synced, failed };
}

/**
 * The 7-day fleet sweep, now over both subject kinds (#4622).
 *
 * Two queries rather than one `UNION ALL`: the arms join different tables and
 * project different key columns, and merging in TypeScript keeps the *global*
 * limit honest — each arm is fetched up to `limit`, the union is ordered by how
 * overdue each subject is, and the slice is taken across both. A per-arm limit
 * would let a large device fleet starve manual assets forever.
 *
 * A NULL `nextSyncAt` means "no warranty row yet", which is the most overdue
 * state there is, so it sorts first.
 */
export async function getDevicesNeedingWarrantySync(
  limit = 50,
  vendors: { only?: string; except?: readonly string[] } = {},
): Promise<WarrantySubject[]> {
  const now = new Date();
  // Vendors by provider name, matched as the providers' supports() does.
  const vendorCondition = (manufacturer: typeof deviceHardware.manufacturer | typeof manualAssets.manufacturer) => and(
    vendors.only ? ilike(manufacturer, `%${vendors.only}%`) : undefined,
    ...(vendors.except ?? []).map((vendor) => notIlike(manufacturer, `%${vendor}%`)),
  );

  const deviceRows = await db
    .select({ deviceId: devices.id, nextSyncAt: deviceWarranty.nextSyncAt })
    .from(devices)
    .leftJoin(deviceWarranty, eq(devices.id, deviceWarranty.deviceId))
    .leftJoin(deviceHardware, eq(devices.id, deviceHardware.deviceId))
    .where(
      and(
        // Quick Support exclusion — see syncWarrantyForDevice above.
        eq(devices.isEphemeral, false),
        notParkedDeviceCondition(),
        // Virtual-machine exclusion — see syncWarrantyForDevice above.
        eq(devices.isVirtual, false),
        // Has hardware with serial number
        sql`${deviceHardware.serialNumber} IS NOT NULL`,
        sql`${deviceHardware.manufacturer} IS NOT NULL`,
        vendorCondition(deviceHardware.manufacturer),
        // Either no warranty row at all, or one that is due AND not agent-owned.
        //
        // An agent-owned row must never be re-selected (#5511 W01, D9): no
        // registered provider answers for HP or Apple, so the sync can only
        // preserve it, and every selected-but-preserved row burns one of this
        // page's `limit` slots — a large HP fleet would starve the subjects a
        // vendor CAN answer for.
        //
        // The explicit isNull arm is load-bearing: `NULL NOT IN (...)` is NULL,
        // not TRUE, so a row with no data_source would otherwise be dropped from
        // the sweep forever.
        or(
          isNull(deviceWarranty.id),
          and(
            lt(deviceWarranty.nextSyncAt, now),
            or(
              isNull(deviceWarranty.dataSource),
              notInArray(deviceWarranty.dataSource, [...AGENT_OWNED_WARRANTY_SOURCE_LIST]),
            ),
          ),
        )
      )
    )
    // NULLS FIRST is explicit: Postgres defaults ASC to NULLS LAST, which would
    // push "never synced yet" — the most overdue state there is — to the END of
    // the fetched page, so a backlog of already-due rows would starve brand-new
    // subjects forever. The JS re-sort below cannot fix what the page never
    // returned.
    .orderBy(sql`${deviceWarranty.nextSyncAt} ASC NULLS FIRST`)
    .limit(limit);

  const manualRows = await db
    .select({ manualAssetId: manualAssets.id, nextSyncAt: deviceWarranty.nextSyncAt })
    .from(manualAssets)
    .leftJoin(deviceWarranty, eq(manualAssets.id, deviceWarranty.manualAssetId))
    .where(
      and(
        // A vendor lookup needs both, and a retired asset is not worth quota.
        sql`${manualAssets.manufacturer} IS NOT NULL`,
        vendorCondition(manualAssets.manufacturer),
        sql`${manualAssets.serialNumber} IS NOT NULL`,
        isNull(manualAssets.retiredAt),
        or(
          isNull(deviceWarranty.id),
          lt(deviceWarranty.nextSyncAt, now)
        )
      )
    )
    .orderBy(sql`${deviceWarranty.nextSyncAt} ASC NULLS FIRST`)
    .limit(limit);

  type Candidate = { subject: WarrantySubject; nextSyncAt: Date | null };
  const candidates: Candidate[] = [
    ...deviceRows.map((r) => ({
      subject: { kind: 'device', deviceId: r.deviceId } as WarrantySubject,
      nextSyncAt: r.nextSyncAt,
    })),
    ...manualRows.map((r) => ({
      subject: { kind: 'manualAsset', manualAssetId: r.manualAssetId } as WarrantySubject,
      nextSyncAt: r.nextSyncAt,
    })),
  ];

  candidates.sort((a, b) => {
    const at = a.nextSyncAt ? a.nextSyncAt.getTime() : Number.NEGATIVE_INFINITY;
    const bt = b.nextSyncAt ? b.nextSyncAt.getTime() : Number.NEGATIVE_INFINITY;
    return at - bt;
  });

  return candidates.slice(0, limit).map((c) => c.subject);
}
