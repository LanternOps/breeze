import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { edrDetections, edrEndpoints, edrTenants } from '../../db/schema';
import type { ProviderSyncTx } from '../backupProviders/persist';
import { checkTenantHost } from './guardedFetch';
import { getEdrProvider } from './registry';
import { pgErrorCode } from '../../utils/pgErrors';
import type { EdrSeverity, EdrTenantInactiveStatus } from '@breeze/shared';
import { isHeldAsUnknown } from './detectionHold';
import type {
  EdrDetailOwnedField,
  EdrDetectionClosedUpdate,
  EdrDetectionFullUpdate,
  EdrDetectionPage,
  EdrDetectionRef,
  EdrDetectionStatusUpdate,
  EdrErrorScope,
  VendorEdrEndpoint,
  VendorEdrDetection,
  VendorEdrEndpointDetail,
  VendorEdrTenant,
} from './types';

/*
 * EDR sync Phase 3 writers (everything that touches the database after the
 * vendor fetch). Mirrors backupProviders/persist.ts, with three differences
 * that matter:
 *
 *  - Persistence is PER TENANT. A tenant whose vendor fetch failed is passed in
 *    as `{ ok: false }` and gets a status/error write ONLY -- its endpoints are
 *    never deleted and its detection cursor never advances (Review Focus 1: a
 *    partial enumeration must never read as "gone").
 *  - Detections are never deleted, and the live-identity upsert names the
 *    partial index predicate (`WHERE detached_at IS NULL`) so a re-fetch after a
 *    remap creates a FRESH row in the new org instead of moving the D13
 *    tombstone across customers (plan index correction 1).
 *  - Unmapped tenants' endpoints are counted, never stored (D5).
 *
 * LOCK ORDER / 40P01 (W01a review). A device hard delete and a device org move
 * take the `devices` row FOR UPDATE first and THEN update `edr_endpoints` /
 * `edr_detections` (detach). Phase 3 goes the other way: it writes
 * edr_endpoints / edr_detections rows whose composite FK
 * `(breeze_device_id, org_id) -> devices(id, org_id)` takes a KEY SHARE lock on
 * the `devices` row, i.e. it holds an edr_* row lock and then wants the device.
 * Opposite orders over the same pair => Postgres can pick either side as a
 * deadlock victim (SQLSTATE 40P01). Neither order can be changed (the device
 * paths own the devices-first order for every other child table), so the sync
 * job must treat 40P01 as retryable: re-run Phase 3 in a fresh transaction when
 * `isDeadlockError(err)` is true. Phase 3 is idempotent, so a rerun is safe.
 */

/** The drizzle handle every EDR Phase-3 writer needs (same shape as backup's). */
export type EdrSyncTx = ProviderSyncTx;

export interface PersistConnection {
  id: string;
  partnerId: string;
  provider: string;
}

export type TenantFetch<T> =
  | { vendorTenantId: string; ok: true; value: T }
  | { vendorTenantId: string; ok: false; error: string; scope: EdrErrorScope };

export interface InventoryFetch {
  endpoints: VendorEdrEndpoint[];
  details: VendorEdrEndpointDetail[];
  /** `reread_open_on_inventory` adapters: the open detections asked about and the verdicts returned (applied by the job). */
  reread?: { refs: EdrDetectionRef[]; updates: EdrDetectionStatusUpdate[] };
  /** Vendor-reported total, used for UNMAPPED tenants (their endpoints are counted, never stored). */
  count?: number;
}

/** Endpoints of a tenant absent from the vendor's tenant list are pruned after this long (D13). */
export const MISSING_TENANT_ENDPOINT_RETENTION_DAYS = 7;

const UPSERT_CHUNK = 500;
const ERROR_MAX = 1000;
/** Detection times an adapter may leave undefined ("not read this run", #12821). */
const DETECTION_TIME_FIELDS = ['detectedAt', 'resolvedAt', 'lastVendorUpdateAt'] as const;
type DetectionTimeField = (typeof DETECTION_TIME_FIELDS)[number];

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function clip(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  return value.slice(0, max);
}

/**
 * True for a Postgres deadlock_detected (SQLSTATE 40P01), looking through
 * `err.cause` (drizzle wraps driver errors in DrizzleQueryError). See the
 * lock-order note above: the sync job retries Phase 3 on this.
 */
export function isDeadlockError(err: unknown): boolean {
  return pgErrorCode(err) === '40P01';
}

// ---------------------------------------------------------------------------
// Tenants
// ---------------------------------------------------------------------------

export async function upsertTenants(
  tx: EdrSyncTx,
  conn: PersistConnection,
  tenants: VendorEdrTenant[],
  now: Date,
  opts: { hostAllowlist?: readonly string[] } = {},
): Promise<{ total: number; unmapped: number; newlyMissing: number }> {
  const allowlist = opts.hostAllowlist ?? getEdrProvider(conn.provider).hostAllowlist;

  const existing = await tx
    .select({
      id: edrTenants.id,
      vendorTenantId: edrTenants.vendorTenantId,
      vendorMissingSince: edrTenants.vendorMissingSince,
    })
    .from(edrTenants)
    .where(eq(edrTenants.connectionId, conn.id));

  // Vendor-supplied hosts are validated before they are stored (never stored
  // unvalidated); the dial path validates again.
  const rejectedHosts = new Map<string, string>();
  const seen = new Map<string, VendorEdrTenant>();
  for (const tenant of tenants) seen.set(tenant.vendorTenantId, tenant);
  const values = [...seen.values()].map((tenant) => {
    const host = checkTenantHost(tenant.apiHost, allowlist);
    if (!host.ok) rejectedHosts.set(tenant.vendorTenantId, host.error);
    return {
      connectionId: conn.id,
      partnerId: conn.partnerId,
      vendorTenantId: tenant.vendorTenantId.slice(0, 128),
      vendorTenantName: tenant.name.slice(0, 255),
      vendorParentId: clip(tenant.parentId, 128),
      vendorTenantType: clip(tenant.tenantType, 40),
      vendorExternalCode: clip(tenant.externalCode, 255),
      apiHost: host.ok ? clip(host.apiHost, 300) : null,
      lastSeenAt: now,
      vendorMissingSince: null,
      vendorInactiveStatus: tenant.inactive ?? null,
      updatedAt: now,
    };
  });

  for (const batch of chunk(values, UPSERT_CHUNK)) {
    await tx
      .insert(edrTenants)
      .values(batch)
      .onConflictDoUpdate({
        target: [edrTenants.connectionId, edrTenants.vendorTenantId],
        set: {
          vendorTenantName: sql`excluded.vendor_tenant_name`,
          vendorParentId: sql`excluded.vendor_parent_id`,
          vendorTenantType: sql`excluded.vendor_tenant_type`,
          vendorExternalCode: sql`excluded.vendor_external_code`,
          apiHost: sql`excluded.api_host`,
          lastSeenAt: sql`excluded.last_seen_at`,
          vendorMissingSince: sql`NULL`,
          vendorInactiveStatus: sql`excluded.vendor_inactive_status`,
          updatedAt: sql`excluded.updated_at`,
          // org_id / mapping_source / cursors / sync state are DELIBERATELY absent:
          // the mapping is a human decision and sync state belongs to the streams.
        },
      });
  }

  for (const [vendorTenantId, message] of rejectedHosts) {
    await tx
      .update(edrTenants)
      .set({ lastInventorySyncStatus: 'error', lastInventorySyncError: message, updatedAt: now })
      .where(and(eq(edrTenants.connectionId, conn.id), eq(edrTenants.vendorTenantId, vendorTenantId)));
  }

  // D13: absent from the list => tombstone, never delete.
  const absent = existing.filter((row) => !seen.has(row.vendorTenantId));
  const newlyMissing = absent.filter((row) => row.vendorMissingSince === null).length;
  for (const batch of chunk(absent.map((row) => row.id), UPSERT_CHUNK)) {
    await tx
      .update(edrTenants)
      .set({
        vendorMissingSince: sql`coalesce(${edrTenants.vendorMissingSince}, ${now.toISOString()}::timestamptz)`,
        updatedAt: now,
      })
      .where(inArray(edrTenants.id, batch));
  }

  const [unmappedRow] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(edrTenants)
    .where(and(
      eq(edrTenants.connectionId, conn.id),
      isNull(edrTenants.orgId),
      isNull(edrTenants.vendorMissingSince),
      isNull(edrTenants.vendorInactiveStatus),
    ));

  return { total: seen.size, unmapped: unmappedRow?.n ?? 0, newlyMissing };
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

async function loadTenantsByVendorId(tx: EdrSyncTx, connectionId: string) {
  const rows = await tx
    .select({
      id: edrTenants.id,
      vendorTenantId: edrTenants.vendorTenantId,
      orgId: edrTenants.orgId,
      // NULL until the tenant's first successful detection sync (#8166 first-sync stamp).
      lastDetectionSyncAt: edrTenants.lastDetectionSyncAt,
    })
    .from(edrTenants)
    .where(eq(edrTenants.connectionId, connectionId));
  return new Map(rows.map((row) => [row.vendorTenantId, row]));
}

export async function persistInventory(
  tx: EdrSyncTx,
  conn: PersistConnection,
  results: TenantFetch<InventoryFetch>[],
  now: Date,
): Promise<{ endpoints: number; failedTenants: number }> {
  const tenantByVendorId = await loadTenantsByVendorId(tx, conn.id);
  let endpointTotal = 0;
  let failedTenants = 0;

  for (const result of results) {
    const tenant = tenantByVendorId.get(result.vendorTenantId);
    if (!tenant) continue;

    if (!result.ok) {
      // Status/error ONLY: the endpoints that were on unfetched pages must stay.
      failedTenants += 1;
      await tx
        .update(edrTenants)
        .set({
          lastInventorySyncStatus: 'error',
          lastInventorySyncError: result.error.slice(0, ERROR_MAX),
          updatedAt: now,
        })
        .where(eq(edrTenants.id, tenant.id));
      continue;
    }

    const { endpoints, details, count } = result.value;

    if (!tenant.orgId) {
      // Unmapped: counted, never stored (D5).
      await tx
        .update(edrTenants)
        .set({
          endpointCount: count ?? endpoints.length,
          lastInventorySyncAt: now,
          lastInventorySyncStatus: 'success',
          lastInventorySyncError: null,
          updatedAt: now,
        })
        .where(eq(edrTenants.id, tenant.id));
      continue;
    }

    const orgId = tenant.orgId;
    const byVendorId = new Map<string, VendorEdrEndpoint>();
    for (const endpoint of endpoints) byVendorId.set(endpoint.vendorEndpointId, endpoint);
    const vendorIds = [...byVendorId.keys()];

    // An endpoint row held by a different org/tenant (company moved, or the
    // tenant was remapped) is deleted and re-inserted below, never updated
    // across orgs.
    for (const batch of chunk(vendorIds, UPSERT_CHUNK)) {
      await tx
        .delete(edrEndpoints)
        .where(and(
          eq(edrEndpoints.connectionId, conn.id),
          inArray(edrEndpoints.vendorEndpointId, batch),
          sql`(${edrEndpoints.orgId} <> ${orgId}::uuid OR ${edrEndpoints.tenantId} <> ${tenant.id}::uuid)`,
        ));
    }

    const values = [...byVendorId.values()].map((endpoint) => ({
      connectionId: conn.id,
      partnerId: conn.partnerId,
      orgId,
      tenantId: tenant.id,
      provider: conn.provider,
      vendorEndpointId: endpoint.vendorEndpointId.slice(0, 128),
      hostname: clip(endpoint.hostname, 255),
      fqdn: clip(endpoint.fqdn, 255),
      serialNumber: clip(endpoint.serialNumber, 128),
      macAddresses: endpoint.macAddresses,
      ipAddresses: endpoint.ipAddresses,
      osPlatform: endpoint.osPlatform,
      osName: clip(endpoint.osName, 255),
      endpointType: endpoint.endpointType,
      agentVersion: clip(endpoint.agentVersion, 64),
      health: endpoint.health,
      online: endpoint.online,
      isolationState: endpoint.isolationState,
      tamperProtection: endpoint.tamperProtection,
      policyName: clip(endpoint.policyName, 255),
      lastSeenAt: endpoint.lastSeenAt,
      vendorRaw: endpoint.raw,
      updatedAt: now,
    }));

    // Opt-in (capabilities.detailOwnedFields): columns the list call cannot fill
    // keep their stored value on conflict. A first insert still takes the list value.
    const detailOwned = new Set<string>(getEdrProvider(conn.provider).capabilities?.detailOwnedFields ?? []);
    const listSet: Record<EdrDetailOwnedField | string, ReturnType<typeof sql>> = {
      hostname: sql`excluded.hostname`,
      fqdn: sql`excluded.fqdn`,
      serialNumber: sql`excluded.serial_number`,
      macAddresses: sql`excluded.mac_addresses`,
      ipAddresses: sql`excluded.ip_addresses`,
      osPlatform: sql`excluded.os_platform`,
      osName: sql`excluded.os_name`,
      endpointType: sql`excluded.endpoint_type`,
      agentVersion: sql`excluded.agent_version`,
      health: sql`excluded.health`,
      online: sql`excluded.online`,
      isolationState: sql`excluded.isolation_state`,
      tamperProtection: sql`excluded.tamper_protection`,
      policyName: sql`excluded.policy_name`,
      lastSeenAt: sql`excluded.last_seen_at`,
      vendorRaw: sql`excluded.vendor_raw`,
      updatedAt: sql`excluded.updated_at`,
    };
    for (const field of detailOwned) delete listSet[field];

    for (const batch of chunk(values, UPSERT_CHUNK)) {
      await tx
        .insert(edrEndpoints)
        .values(batch)
        .onConflictDoUpdate({
          target: [edrEndpoints.connectionId, edrEndpoints.vendorEndpointId],
          // org_id / tenant_id are DELIBERATELY absent (a row never moves across
          // orgs); breeze_device_id / device_match_source belong to Breeze matching.
          set: listSet,
          setWhere: sql`${edrEndpoints.orgId} = excluded.org_id AND ${edrEndpoints.tenantId} = excluded.tenant_id`,
        });
    }

    for (const detail of details) {
      if (!byVendorId.has(detail.vendorEndpointId)) continue;
      const set: Record<string, unknown> = { vendorDetailSyncedAt: now, updatedAt: now };
      if (detail.health !== undefined) set.health = detail.health;
      if (detail.online !== undefined) set.online = detail.online;
      if (detail.lastSeenAt !== undefined) set.lastSeenAt = detail.lastSeenAt;
      if (detail.agentVersion !== undefined) set.agentVersion = clip(detail.agentVersion, 64);
      if (detail.osName !== undefined) set.osName = clip(detail.osName, 255);
      if (detail.serialNumber !== undefined) set.serialNumber = clip(detail.serialNumber, 128);
      if (detail.fqdn !== undefined) set.fqdn = clip(detail.fqdn, 255);
      if (detail.ipAddresses !== undefined) set.ipAddresses = detail.ipAddresses;
      if (detail.osPlatform !== undefined) set.osPlatform = detail.osPlatform;
      if (detail.endpointType !== undefined) set.endpointType = detail.endpointType;
      await tx
        .update(edrEndpoints)
        .set(set as never)
        .where(and(
          eq(edrEndpoints.connectionId, conn.id),
          eq(edrEndpoints.tenantId, tenant.id),
          eq(edrEndpoints.vendorEndpointId, detail.vendorEndpointId),
        ));
    }

    // This tenant's endpoints that were NOT in the (complete) fetched set are gone.
    const held = await tx
      .select({ id: edrEndpoints.id, vendorEndpointId: edrEndpoints.vendorEndpointId })
      .from(edrEndpoints)
      .where(and(eq(edrEndpoints.connectionId, conn.id), eq(edrEndpoints.tenantId, tenant.id)));
    const staleIds = held.filter((row) => !byVendorId.has(row.vendorEndpointId)).map((row) => row.id);
    for (const batch of chunk(staleIds, UPSERT_CHUNK)) {
      await tx.delete(edrEndpoints).where(inArray(edrEndpoints.id, batch));
    }

    await tx
      .update(edrTenants)
      .set({
        endpointCount: byVendorId.size,
        lastInventorySyncAt: now,
        lastInventorySyncStatus: 'success',
        lastInventorySyncError: null,
        updatedAt: now,
      })
      .where(eq(edrTenants.id, tenant.id));
    endpointTotal += byVendorId.size;
  }

  // Detections that arrived before their endpoint existed: resolve the link now.
  await tx.execute(sql`
    UPDATE edr_detections AS d
    SET endpoint_id = e.id,
        breeze_device_id = COALESCE(d.breeze_device_id, e.breeze_device_id),
        updated_at = now()
    FROM edr_endpoints AS e
    WHERE d.connection_id = ${conn.id}::uuid
      AND d.endpoint_id IS NULL
      AND d.detached_at IS NULL
      AND d.vendor_endpoint_id IS NOT NULL
      AND e.connection_id = d.connection_id
      AND e.vendor_endpoint_id = d.vendor_endpoint_id
      AND e.org_id = d.org_id
  `);

  return { endpoints: endpointTotal, failedTenants };
}

// ---------------------------------------------------------------------------
// Detections
// ---------------------------------------------------------------------------

/**
 * `details._breeze` is framework-reserved: the vendor locator + group key sync
 * wrote from vendor data. An adapter-supplied `_breeze` is always discarded, so
 * nothing a vendor's free-form `details` carries can forge a locator.
 */
function withBreezeLocator(d: VendorEdrDetection): Record<string, unknown> {
  const { _breeze: _discarded, ...rest } = d.details;
  const vendorRef = clip(d.vendorRef, 255);
  const groupKey = clip(d.groupKey, 128);
  if (vendorRef === null && groupKey === null) return rest;
  return { ...rest, _breeze: { vendorRef, groupKey } };
}

export async function persistDetections(
  tx: EdrSyncTx,
  conn: PersistConnection,
  results: TenantFetch<EdrDetectionPage>[],
  now: Date,
): Promise<{ upserted: number; failedTenants: number; skipped: number }> {
  const tenantByVendorId = await loadTenantsByVendorId(tx, conn.id);
  let upserted = 0;
  let skipped = 0;
  let failedTenants = 0;

  for (const result of results) {
    const tenant = tenantByVendorId.get(result.vendorTenantId);
    if (!tenant) continue;

    if (!result.ok) {
      // Status/error only; the cursor stays where it was so the window is re-read.
      failedTenants += 1;
      await tx
        .update(edrTenants)
        .set({
          lastDetectionSyncStatus: 'error',
          lastDetectionSyncError: result.error.slice(0, ERROR_MAX),
          updatedAt: now,
        })
        .where(eq(edrTenants.id, tenant.id));
      continue;
    }

    // Detections of unmapped tenants are not fetched; if a page arrives anyway
    // (remap raced the fetch) it is dropped, not stored under no org.
    if (!tenant.orgId) continue;
    const orgId = tenant.orgId;
    const page = result.value;

    const vendorEndpointIds = [...new Set(
      page.detections.map((d) => d.vendorEndpointId).filter((id): id is string => !!id),
    )];
    const endpointByVendorId = new Map<string, { id: string; breezeDeviceId: string | null }>();
    for (const batch of chunk(vendorEndpointIds, UPSERT_CHUNK)) {
      const rows = await tx
        .select({
          id: edrEndpoints.id,
          vendorEndpointId: edrEndpoints.vendorEndpointId,
          breezeDeviceId: edrEndpoints.breezeDeviceId,
        })
        .from(edrEndpoints)
        .where(and(
          eq(edrEndpoints.connectionId, conn.id),
          eq(edrEndpoints.orgId, orgId),
          inArray(edrEndpoints.vendorEndpointId, batch),
        ));
      for (const row of rows) {
        endpointByVendorId.set(row.vendorEndpointId, { id: row.id, breezeDeviceId: row.breezeDeviceId });
      }
    }

    // ON CONFLICT DO UPDATE cannot touch one row twice in a statement.
    const byKey = new Map<string, (typeof page.detections)[number]>();
    for (const detection of page.detections) {
      byKey.set(`${detection.vendorKind}\u0000${detection.vendorDetectionId}`, detection);
    }

    // First successful detection sync of this tenant (#8166, owner decision):
    // the adapter back-fills its lookback window (GravityZone: 30 days), so
    // every row INSERTED now is stamped notified at its own severity and the
    // Phase 4 notifier never pages on history. Keyed on the tenant's
    // last_detection_sync_at, not the cursor (an adapter may never return one).
    // The ON CONFLICT set list omits notified_severity, so an existing row's
    // notification state is never touched by a re-sync.
    // #12825: except a row it can neither date nor call active (isHeldAsUnknown): that one is held
    // at 'unknown' so the history it belongs to raises nothing, yet it still alerts once the vendor
    // calls it open. Every other row is stamped at its own severity, as before.
    const firstSync = tenant.lastDetectionSyncAt === null;
    const firstSyncStamp = (d: VendorEdrDetection): EdrSeverity =>
      isHeldAsUnknown({ ...d, notifiedSeverity: null }) ? 'unknown' : d.severity;
    const toRow = (d: VendorEdrDetection) => {
      const endpoint = d.vendorEndpointId ? endpointByVendorId.get(d.vendorEndpointId) : undefined;
      return {
        ...(firstSync ? { notifiedSeverity: firstSyncStamp(d) } : {}),
        connectionId: conn.id,
        partnerId: conn.partnerId,
        orgId,
        tenantId: tenant.id,
        endpointId: endpoint?.id ?? null,
        vendorEndpointId: clip(d.vendorEndpointId, 128),
        breezeDeviceId: endpoint?.breezeDeviceId ?? null,
        provider: conn.provider,
        vendorDetectionId: d.vendorDetectionId.slice(0, 255),
        vendorKind: d.vendorKind,
        severity: d.severity,
        vendorSeverity: clip(d.vendorSeverity, 64),
        status: d.status,
        vendorStatus: clip(d.vendorStatus, 64),
        title: clip(d.title, 500),
        category: clip(d.category, 128),
        threatName: clip(d.threatName, 500),
        filePath: d.filePath,
        processName: clip(d.processName, 500),
        mitreTechniques: d.mitreTechniques,
        detectedAt: d.detectedAt ?? null,
        resolvedAt: d.resolvedAt ?? null,
        lastVendorUpdateAt: d.lastVendorUpdateAt ?? null,
        details: withBreezeLocator(d),
        updatedAt: now,
      };
    };

    // #12821: a time the adapter could not read this run is undefined. It inserts as null and is
    // left out of ON CONFLICT, so a stored value stays. A SET list is per statement, so rows are
    // grouped by which times are unread; an adapter that reads every time yields one group.
    const groups = new Map<string, { unread: readonly DetectionTimeField[]; rows: Array<ReturnType<typeof toRow>> }>();
    for (const d of byKey.values()) {
      const unread = DETECTION_TIME_FIELDS.filter((f) => d[f] === undefined);
      const key = unread.join(',');
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { unread, rows: [] }));
      group.rows.push(toRow(d));
    }

    for (const { unread, rows } of groups.values()) for (const batch of chunk(rows, UPSERT_CHUNK)) {
      const set: Record<string, SQL> = {
        severity: sql`excluded.severity`,
        vendorSeverity: sql`excluded.vendor_severity`,
        status: sql`excluded.status`,
        vendorStatus: sql`excluded.vendor_status`,
        title: sql`excluded.title`,
        category: sql`excluded.category`,
        threatName: sql`excluded.threat_name`,
        filePath: sql`excluded.file_path`,
        processName: sql`excluded.process_name`,
        mitreTechniques: sql`excluded.mitre_techniques`,
        detectedAt: sql`excluded.detected_at`,
        resolvedAt: sql`excluded.resolved_at`,
        lastVendorUpdateAt: sql`excluded.last_vendor_update_at`,
        details: sql`excluded.details`,
        // STICKY attribution: a detection's vendor endpoint is fixed at its first non-null
        // attribution. A later rename / name reuse can never re-bind it to another machine;
        // a later value only fills a null. (No-op for GravityZone: its endpoint id never changes.)
        vendorEndpointId: sql`COALESCE(${edrDetections.vendorEndpointId}, excluded.vendor_endpoint_id)`,
        // endpoint_id / breeze_device_id may only be FILLED while they describe the SAME vendor endpoint the
        // row keeps. If the stored vendor id differs from the incoming one (name reuse after a re-enrol), a
        // NULLed link (endpoint row pruned -> FK SET NULL) must not be filled from the other machine.
        endpointId: sql`CASE WHEN ${edrDetections.vendorEndpointId} IS NULL OR ${edrDetections.vendorEndpointId} = excluded.vendor_endpoint_id THEN COALESCE(${edrDetections.endpointId}, excluded.endpoint_id) ELSE ${edrDetections.endpointId} END`,
        // A closed detection keeps its historical device; refreshDetectionDeviceLinks
        // re-points open ones. Only fill a missing link here (same-endpoint rule as above).
        breezeDeviceId: sql`CASE WHEN ${edrDetections.vendorEndpointId} IS NULL OR ${edrDetections.vendorEndpointId} = excluded.vendor_endpoint_id THEN COALESCE(${edrDetections.breezeDeviceId}, excluded.breeze_device_id) ELSE ${edrDetections.breezeDeviceId} END`,
        updatedAt: sql`excluded.updated_at`,
        // org_id / tenant_id / notified_severity / detached_at / last_site_id are
        // DELIBERATELY absent: a live row never moves across orgs.
      };
      for (const field of unread) delete set[field];
      const written = await tx
        .insert(edrDetections)
        .values(batch)
        .onConflictDoUpdate({
          target: [edrDetections.connectionId, edrDetections.vendorKind, edrDetections.vendorDetectionId],
          // The unique index is PARTIAL (live rows only). A tombstone
          // (detached_at set) is invisible to this conflict target, so a
          // re-fetched detection after a remap inserts a fresh row.
          targetWhere: sql`${edrDetections.detachedAt} IS NULL`,
          set,
          // Defence in depth: a conflict row owned by another tenant/org is skipped
          // (and counted below) rather than overwritten.
          setWhere: sql`${edrDetections.tenantId} = excluded.tenant_id AND ${edrDetections.orgId} = excluded.org_id`,
        })
        .returning({ id: edrDetections.id });
      const wrote = (written as unknown[]).length;
      upserted += wrote;
      skipped += batch.length - wrote;
    }

    await tx
      .update(edrTenants)
      .set({
        // Only this tenant's cursor moves, and only to a real value.
        detectionCursor: page.cursor ?? sql`${edrTenants.detectionCursor}`,
        lastDetectionSyncAt: now,
        lastDetectionSyncStatus: page.warnings.length > 0 ? 'partial' : 'success',
        lastDetectionSyncError: page.warnings.length > 0 ? page.warnings.join('; ').slice(0, ERROR_MAX) : null,
        openDetectionCount: sql`(
          SELECT count(*)::int FROM edr_detections x
          WHERE x.tenant_id = ${tenant.id}::uuid
            AND x.detached_at IS NULL
            AND x.status IN ('open', 'in_progress', 'unknown')
        )`,
        updatedAt: now,
      })
      .where(eq(edrTenants.id, tenant.id));
  }

  return { upserted, failedTenants, skipped };
}

/**
 * Store the host the vendor lists now (`null` = rejected, or none) for tenants
 * whose stored host differs. For the inventory run in which every tenant fetch
 * failed: Phase 3 and its `upsertTenants` do not run then, but the detection
 * stream and response actions call the STORED host and must not stay on an old one.
 * `vendorInactiveStatus`, when given, is stored for the same reason: that stream skips by it.
 */
export async function persistTenantHosts(
  tx: EdrSyncTx,
  moved: ReadonlyArray<{ tenantId: string; apiHost: string | null; vendorInactiveStatus?: EdrTenantInactiveStatus | null }>,
  now: Date,
): Promise<void> {
  for (const { tenantId, apiHost, vendorInactiveStatus } of moved) {
    await tx
      .update(edrTenants)
      .set({ apiHost: clip(apiHost, 300), updatedAt: now })
      .where(eq(edrTenants.id, tenantId));
    if (vendorInactiveStatus === undefined) continue;
    await tx
      .update(edrTenants)
      .set({ vendorInactiveStatus, updatedAt: now })
      .where(eq(edrTenants.id, tenantId));
  }
}

// ---------------------------------------------------------------------------
// reread_open_on_inventory (A5)
// ---------------------------------------------------------------------------

/**
 * Phase 1 loader: per tenant, at most `perTenant` LIVE open detections, stalest
 * first. The rotation key is `updated_at` (every applied update and every
 * omitted-ref bump moves it), so each open row reaches the front of the queue in
 * turn. The locator comes from `details._breeze`, which sync itself wrote from
 * vendor data. Takes any drizzle handle with `execute`.
 */
export async function loadOpenDetectionRefs(
  tx: Pick<EdrSyncTx, 'execute'>,
  connectionId: string,
  tenantIds: string[],
  perTenant: number,
): Promise<Map<string, EdrDetectionRef[]>> {
  const out = new Map<string, EdrDetectionRef[]>();
  if (tenantIds.length === 0 || perTenant <= 0) return out;
  const rows = (await tx.execute(sql`
    SELECT tenant_id, vendor_detection_id, vendor_kind, vendor_ref, group_key FROM (
      SELECT tenant_id, vendor_detection_id, vendor_kind,
             details->'_breeze'->>'vendorRef' AS vendor_ref,
             details->'_breeze'->>'groupKey' AS group_key,
             row_number() OVER (PARTITION BY tenant_id ORDER BY updated_at ASC, id ASC) AS rn
      FROM edr_detections
      WHERE connection_id = ${connectionId}::uuid
        AND tenant_id IN (${sql.join(tenantIds.map((id) => sql`${id}::uuid`), sql`, `)})
        AND detached_at IS NULL
        AND status IN ('open', 'in_progress', 'unknown')
    ) ranked
    WHERE rn <= ${perTenant}
    ORDER BY tenant_id, rn
  `)) as unknown as Array<{
    tenant_id: string; vendor_detection_id: string; vendor_kind: EdrDetectionRef['vendorKind'];
    vendor_ref: string | null; group_key: string | null;
  }>;
  for (const r of rows) {
    const list = out.get(r.tenant_id) ?? [];
    list.push({
      vendorDetectionId: r.vendor_detection_id,
      vendorKind: r.vendor_kind,
      vendorRef: r.vendor_ref ?? null,
      groupKey: r.group_key ?? null,
    });
    out.set(r.tenant_id, list);
  }
  return out;
}

/**
 * Phase 3 writer for the re-read. Narrow UPDATEs: status/severity/resolution
 * fields only, and for a `closed` update status and resolution alone (the vendor
 * gave no severity to write). It never moves org_id / tenant_id and never touches
 * `notified_severity`, so Phase 4 still sees an escalation. Rows the adapter was
 * asked about but omitted (their state could not be established) are NOT closed:
 * they only get `updated_at` bumped so they rotate to the back of the queue.
 */
export async function applyDetectionStatusUpdates(
  tx: EdrSyncTx,
  o: {
    connectionId: string;
    tenantId: string;
    orgId: string;
    updates: EdrDetectionStatusUpdate[];
    /** Every ref the adapter was asked about (for rotation of the omitted ones). */
    attempted: Array<{ vendorDetectionId: string; vendorKind: string }>;
  },
): Promise<number> {
  let changed = 0;
  const updatedKeys = new Set(o.updates.map((u) => `${u.vendorKind}\u0000${u.vendorDetectionId}`));
  const closed = o.updates.filter((u): u is EdrDetectionClosedUpdate => u.kind === 'closed');
  const full = o.updates.filter((u): u is EdrDetectionFullUpdate => u.kind !== 'closed');
  // Both statements write exactly the same rows: this tenant's live, still-open ones.
  const liveOpenRow = sql`d.connection_id = ${o.connectionId}::uuid
        AND d.tenant_id = ${o.tenantId}::uuid
        AND d.org_id = ${o.orgId}::uuid
        AND d.vendor_kind = v.vendor_kind
        AND d.vendor_detection_id = v.vendor_detection_id
        AND d.detached_at IS NULL
        AND d.status IN ('open', 'in_progress', 'unknown')`;

  for (const batch of chunk(full, 200)) {
    const values = sql.join(
      batch.map((u) => sql`(
        ${u.vendorDetectionId.slice(0, 255)}::text, ${u.vendorKind}::text, ${u.status}::text, ${clip(u.vendorStatus, 64)}::text,
        ${u.severity}::text, ${clip(u.vendorSeverity, 64)}::text,
        ${u.resolvedAt ? u.resolvedAt.toISOString() : null}::timestamptz,
        ${u.lastVendorUpdateAt ? u.lastVendorUpdateAt.toISOString() : null}::timestamptz
      )`),
      sql`, `,
    );
    const written = await tx.execute(sql`
      UPDATE edr_detections AS d
      SET status = v.status,
          vendor_status = v.vendor_status,
          severity = v.severity,
          vendor_severity = v.vendor_severity,
          resolved_at = v.resolved_at,
          last_vendor_update_at = v.last_vendor_update_at,
          updated_at = now()
      FROM (VALUES ${values}) AS v(vendor_detection_id, vendor_kind, status, vendor_status, severity, vendor_severity, resolved_at, last_vendor_update_at)
      WHERE ${liveOpenRow}
      RETURNING d.id
    `);
    changed += (written as unknown as unknown[]).length;
  }

  for (const batch of chunk(closed, 200)) {
    const values = sql.join(
      batch.map((u) => sql`(
        ${u.vendorDetectionId.slice(0, 255)}::text, ${u.vendorKind}::text, ${u.status}::text,
        ${clip(u.vendorStatus, 64)}::text, ${u.resolvedAt.toISOString()}::timestamptz
      )`),
      sql`, `,
    );
    const written = await tx.execute(sql`
      UPDATE edr_detections AS d
      SET status = v.status,
          vendor_status = v.vendor_status,
          resolved_at = v.resolved_at,
          updated_at = now()
      FROM (VALUES ${values}) AS v(vendor_detection_id, vendor_kind, status, vendor_status, resolved_at)
      WHERE ${liveOpenRow}
      RETURNING d.id
    `);
    changed += (written as unknown as unknown[]).length;
  }

  const omitted = o.attempted.filter((a) => !updatedKeys.has(`${a.vendorKind}\u0000${a.vendorDetectionId}`));
  for (const batch of chunk(omitted, 200)) {
    await tx.execute(sql`
      UPDATE edr_detections SET updated_at = now()
      WHERE connection_id = ${o.connectionId}::uuid
        AND tenant_id = ${o.tenantId}::uuid
        AND org_id = ${o.orgId}::uuid
        AND detached_at IS NULL
        AND (vendor_kind, vendor_detection_id) IN (${sql.join(
          batch.map((a) => sql`(${a.vendorKind}::text, ${a.vendorDetectionId.slice(0, 255)}::text)`),
          sql`, `,
        )})
    `);
  }

  if (changed > 0) {
    await tx.execute(sql`
      UPDATE edr_tenants SET open_detection_count = (
        SELECT count(*)::int FROM edr_detections x
        WHERE x.tenant_id = ${o.tenantId}::uuid
          AND x.detached_at IS NULL
          AND x.status IN ('open', 'in_progress', 'unknown')
      ), updated_at = now()
      WHERE id = ${o.tenantId}::uuid
    `);
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Maintenance
// ---------------------------------------------------------------------------

/** Delete the endpoints of tenants that have been absent from the vendor list for more than 7 days. */
export async function pruneMissingTenantEndpoints(
  tx: EdrSyncTx,
  connectionId: string,
  now: Date,
): Promise<number> {
  const cutoff = new Date(now.getTime() - MISSING_TENANT_ENDPOINT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const deleted = await tx.execute(sql`
    DELETE FROM edr_endpoints AS e
    USING edr_tenants AS t
    WHERE e.tenant_id = t.id
      AND e.connection_id = ${connectionId}::uuid
      AND t.connection_id = ${connectionId}::uuid
      AND t.vendor_missing_since IS NOT NULL
      AND t.vendor_missing_since < ${cutoff.toISOString()}::timestamptz
    RETURNING e.id
  `);
  const count = (deleted as unknown as unknown[]).length;
  if (count > 0) {
    await tx.execute(sql`
      UPDATE edr_tenants SET endpoint_count = 0, updated_at = now()
      WHERE connection_id = ${connectionId}::uuid
        AND vendor_missing_since IS NOT NULL
        AND vendor_missing_since < ${cutoff.toISOString()}::timestamptz
        AND endpoint_count <> 0
    `);
  }
  return count;
}

/** A recorded licence denial is honoured this long (W03; mirrors EDR_TENANT_DENIAL_TTL_MS in actions.ts). */
const TENANT_DENIAL_TTL_MS = 24 * 3600_000;

/**
 * W03 (#8167): an inventory run clears this connection's licence denials once
 * they are older than 24 h, so the vendor is asked again at most once a day.
 * Expiry is the ONLY clear: inventory says nothing about a licence re-grant.
 */
export async function clearExpiredTenantDenials(
  tx: EdrSyncTx,
  connectionId: string,
  now: Date,
): Promise<number> {
  const cutoff = new Date(now.getTime() - TENANT_DENIAL_TTL_MS);
  const cleared = await tx.execute(sql`
    UPDATE edr_tenants SET unsupported_actions = '{}', unsupported_actions_at = NULL, updated_at = now()
    WHERE connection_id = ${connectionId}::uuid
      AND unsupported_actions_at IS NOT NULL
      AND unsupported_actions_at < ${cutoff.toISOString()}::timestamptz
    RETURNING id
  `);
  return (cleared as unknown as unknown[]).length;
}

/**
 * After matching: OPEN detections follow their endpoint's device link. Closed
 * detections keep the historical device (spec 4.2).
 */
export async function refreshDetectionDeviceLinks(tx: EdrSyncTx, connectionId: string): Promise<void> {
  await tx.execute(sql`
    UPDATE edr_detections AS d
    SET breeze_device_id = e.breeze_device_id, updated_at = now()
    FROM edr_endpoints AS e
    WHERE d.endpoint_id = e.id
      AND d.connection_id = ${connectionId}::uuid
      AND d.detached_at IS NULL
      AND d.status IN ('open', 'in_progress', 'unknown')
      AND d.breeze_device_id IS DISTINCT FROM e.breeze_device_id
  `);
}
