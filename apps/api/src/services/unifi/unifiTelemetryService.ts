import { and, eq, sql } from 'drizzle-orm';
import { organizations, partners, unifiCollectors, unifiSiteMappings, unifiDeviceTelemetry, unifiClients, discoveredAssets } from '../../db/schema';
import type { DbExecutor } from './unifiConnectionService';
import { resolveTopologyFlags } from '../topology/flags';
import { topologyGloballyDisabled } from '../../config/env';
import { upsertControllerSites } from './unifiControllerSiteService';
import { normalizeMac, canonicalMac, canonicalAssetMac } from './unifiMac';

// Fields the wire schema marks optional are `T | null | undefined` here, matching
// what the zod validator infers (the agent omits zero-value fields via omitempty).
export interface TelemetryDeviceDto {
  unifiDeviceId: string; raw: unknown;
  unifiSiteId?: string | null; mac?: string | null; name?: string | null;
  uptimeSeconds?: number | null; cpuPct?: number | null; memPct?: number | null;
  txBytes?: number | null; rxBytes?: number | null; numClients?: number | null; poePorts?: unknown;
}
export interface TelemetryClientDto {
  mac: string; raw: unknown;
  unifiSiteId?: string | null; hostname?: string | null; ip?: string | null;
  connectedDeviceId?: string | null; uplinkPortIdx?: number | null; isWired?: boolean | null;
  ssid?: string | null; vlan?: number | null; signalDbm?: number | null;
  txBytes?: number | null; rxBytes?: number | null; uptimeSeconds?: number | null;
}
export interface TelemetryPayload {
  collectorId: string; polledAt: string; firmwareOk: boolean;
  devices: TelemetryDeviceDto[]; clients: TelemetryClientDto[]; error?: string;
  sites?: Array<{ id: string; name?: string | null }>;
  // Server-authoritative: the posting agent's token-resolved deviceId, stamped by
  // the ingest route. The worker rejects the payload unless it matches the
  // collector's collector_device_id, so an agent cannot write another org's
  // collector by guessing a collectorId (RLS is bypassed on the system path).
  deviceId?: string;
  // Server-stamped by the ingest route (#7271): true when the poll read device
  // details in the agent's rotating window, so a device sent without `poePorts`
  // was not read this poll (outside the window, or its detail failed) and its
  // stored PoE ports and poe_observed_at are kept. False/absent (older agent,
  // topology off): absent `poePorts` persists as NULL.
  poeDetailWindow?: boolean;
}
export interface ReconcileResult {
  devicesUpserted: number; devicesStaled: number; clientsUpserted: number; clientsStaled: number;
  // W04 (#11504): records a mapped-only (self-hosted) collector did not file,
  // by reason. "Unmapped": reported under a controller site with no mapping (map
  // it to fix). "NoSiteId": the agent sent no site id (an older agent; upgrade it).
  devicesSkippedUnmapped: number; clientsSkippedUnmapped: number;
  devicesSkippedNoSiteId: number; clientsSkippedNoSiteId: number;
  // Rows removed because the controller reported them under an unmapped site.
  devicesRemovedUnmapped: number; clientsRemovedUnmapped: number;
  // The controller site ids this poll reported records under with no mapping (sorted).
  unmappedSiteIds: string[];
  // discovered_assets rows the removed device telemetry rows linked to. Logged
  // for review, never deleted here: they may be approved, linked or manual.
  // (Client rows only enrich an existing asset, so their links are not collected.)
  removedDiscoveredAssetIds: string[];
}

export type TelemetrySiteResolution =
  | { kind: 'mapped' | 'fallback'; orgId: string; siteId: string }
  | { kind: 'skip'; reason: 'unmapped_site'; unifiSiteId: string }
  | { kind: 'skip'; reason: 'no_site_id'; unifiSiteId: null };

/**
 * W04 (#11504, refs #10358): one self-hosted controller (unifi_host_id NULL) can
 * serve several customers, so a site with no mapping must not fall back to the
 * collector agent's own org: that files customer B's inventory under customer A.
 * Its unmapped sites are discovery-only (listed in unifi_controller_sites for
 * mapping, but they file no telemetry). A cloud collector keeps the fallback
 * until its reported site ids are confirmed to match the Site Manager mapping
 * keys (#10358); making it mapped-only before then could empty its telemetry.
 */
export function requiresMappedSite(collector: { unifiHostId: string | null }): boolean {
  // `== null` on purpose, matching the hostKey `??` below: both treat a missing host id as self-hosted.
  return collector.unifiHostId == null;
}

export function resolveTelemetrySite(
  unifiSiteId: string | null | undefined,
  siteByUnifi: ReadonlyMap<string, { orgId: string; siteId: string }>,
  collector: { orgId: string; siteId: string },
  mappedOnly: boolean,
): TelemetrySiteResolution {
  const mapped = unifiSiteId ? siteByUnifi.get(unifiSiteId) : undefined;
  if (mapped) return { kind: 'mapped', orgId: mapped.orgId, siteId: mapped.siteId };
  if (!mappedOnly) return { kind: 'fallback', orgId: collector.orgId, siteId: collector.siteId };
  // An older agent that sends no site id is skipped but never triggers a removal:
  // a missing id proves nothing about where the record belongs.
  return unifiSiteId
    ? { kind: 'skip', reason: 'unmapped_site', unifiSiteId }
    : { kind: 'skip', reason: 'no_site_id', unifiSiteId: null };
}

// Bind a JS array as ONE text[] parameter (`= ANY($n::text[])`), not one parameter per element.
const textArray = (values: readonly string[]) => sql`${sql.param(values)}::text[]`;

// normalizeMac / canonicalMac / canonicalAssetMac now live in ./unifiMac —
// shared with unifiSyncService.ts (#5096, #5102) so every UniFi producer
// canonicalises discovered_assets.mac_address matches identically.

// Extract IP from a telemetry device's raw payload.
// UniFi device JSON uses `ipAddress`; guard against other field names too.
function deviceIp(raw: unknown): string | null {
  if (raw && typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    const ip = r.ipAddress ?? r.ip;
    if (typeof ip === 'string' && ip.length > 0) return ip;
  }
  return null;
}

// Find-or-create a discovered_assets row for a telemetry device; return its id.
// Mirrors reconcileDiscoveredAsset in unifiSyncService.ts but uses the telemetry
// device DTO which exposes IP only inside `raw`.
async function linkTelemetryDeviceToAsset(
  db: DbExecutor,
  orgId: string,
  siteId: string,
  device: TelemetryDeviceDto,
  mac: string | null,
): Promise<string | null> {
  const ip = deviceIp(device.raw);
  if (!ip) return null;

  const enrich = {
    // Store the canonical form: this row is the one every other producer matches
    // against, so writing the source's casing here would poison future lookups.
    macAddress: mac ?? undefined,
    hostname: device.name ?? undefined,
    manufacturer: 'Ubiquiti',
    isOnline: true,
    lastSeenAt: new Date(),
    // Spec §4.3 — same contract as unifiSyncService.ts.
    statusObservedAt: new Date(),
    statusSource: 'unifi' as const,
  };

  // 1. Match by (org_id, mac) first — the stable identifier. Normalize both
  //    sides, exactly as the client path below does. Before #5087 the agent
  //    decoded `mac` from a field the controller never sends, so this branch was
  //    dead in production and the missing normalization never showed up.
  let existing: { id: string } | null = null;
  if (mac) {
    const byMac = await db.select({ id: discoveredAssets.id }).from(discoveredAssets)
      .where(and(eq(discoveredAssets.orgId, orgId), eq(canonicalAssetMac, mac))).limit(1);
    existing = byMac[0] ?? null;
  }

  // 2. Fall back to the (org_id, ip_address) unique key.
  if (!existing) {
    const byIp = await db.select({ id: discoveredAssets.id }).from(discoveredAssets)
      .where(and(eq(discoveredAssets.orgId, orgId), eq(discoveredAssets.ipAddress, ip))).limit(1);
    existing = byIp[0] ?? null;
  }

  if (existing) {
    await db.update(discoveredAssets).set(enrich).where(eq(discoveredAssets.id, existing.id));
    return existing.id;
  }

  // Net-new: insert, absorbing a race with agent discovery via the (org,ip) unique key.
  const inserted = await db.insert(discoveredAssets)
    // #5213 — `source` is insert-side only: the conflict branch must never
    // relabel an existing (possibly manual) row.
    .values({ orgId, siteId, ipAddress: ip, source: 'unifi', ...enrich })
    .onConflictDoUpdate({
      target: [discoveredAssets.orgId, discoveredAssets.ipAddress],
      // The index is PARTIAL as of #5213; Postgres only infers a partial unique
      // index when the statement repeats its predicate (else 42P10 at runtime).
      targetWhere: sql`${discoveredAssets.ipAddress} is not null`,
      set: enrich,
    })
    .returning({ id: discoveredAssets.id });
  return inserted[0]?.id ?? null;
}

export async function reconcileTelemetry(
  db: DbExecutor,
  payload: TelemetryPayload,
  opts: { markStale?: boolean } = {},
): Promise<ReconcileResult> {
  // On a partial poll (some sites failed) the caller passes markStale=false so we
  // don't tombstone devices that merely belong to a momentarily-unreachable site.
  const markStale = opts.markStale ?? true;
  const result: ReconcileResult = {
    devicesUpserted: 0, devicesStaled: 0, clientsUpserted: 0, clientsStaled: 0,
    devicesSkippedUnmapped: 0, clientsSkippedUnmapped: 0, devicesSkippedNoSiteId: 0, clientsSkippedNoSiteId: 0,
    devicesRemovedUnmapped: 0, clientsRemovedUnmapped: 0, unmappedSiteIds: [], removedDiscoveredAssetIds: [],
  };
  // Every controller site id reported this poll that has no mapping (devices and clients).
  const unmappedSiteIds = new Set<string>();

  const [collector] = await db.select({
    id: unifiCollectors.id, orgId: unifiCollectors.orgId, siteId: unifiCollectors.siteId,
    integrationId: unifiCollectors.integrationId, unifiHostId: unifiCollectors.unifiHostId,
  }).from(unifiCollectors).where(eq(unifiCollectors.id, payload.collectorId)).limit(1);
  if (!collector) throw new Error(`reconcileTelemetry: unknown collector ${payload.collectorId}`);

  if (payload.sites && payload.sites.length > 0) {
    await upsertControllerSites(db, collector.id, collector.orgId, payload.sites);
  }

  // Build unifiSiteId -> {orgId, siteId} from the Phase 1 mappings for this integration,
  // scoped to this collector's host axis so that identical local site ids on different
  // self-hosted controllers (e.g. every controller has a "default" site) cannot collide.
  // Cloud collectors carry a real unifiHostId; self-hosted collectors have NULL and their
  // mapping rows use the sentinel unifi_host_id = collector.id.
  const hostKey = collector.unifiHostId ?? collector.id;
  const mappings = await db.select({
    unifiSiteId: unifiSiteMappings.unifiSiteId, siteId: unifiSiteMappings.siteId,
    orgId: unifiSiteMappings.orgId, unifiHostId: unifiSiteMappings.unifiHostId,
  }).from(unifiSiteMappings).where(eq(unifiSiteMappings.integrationId, collector.integrationId));
  const siteByUnifi = new Map<string, { orgId: string; siteId: string }>();
  for (const m of mappings) if (m.unifiSiteId && m.unifiHostId === hostKey) siteByUnifi.set(m.unifiSiteId, { orgId: m.orgId, siteId: m.siteId });
  // A cloud collector falls back to its own org/site for a no/unknown unifi site;
  // a self-hosted one files only mapped sites (W04).
  const mappedOnly = requiresMappedSite(collector);
  const resolveSite = (unifiSiteId: string | null | undefined) =>
    resolveTelemetrySite(unifiSiteId, siteByUnifi, collector, mappedOnly);

  const now = new Date();
  // polledAt is the controller measurement time (agent clock); use it for
  // last_seen_at when parseable so the field isn't collected-but-ignored, and
  // fall back to ingest time otherwise. updated_at stays ingest-time.
  const parsedPolledAt = Date.parse(payload.polledAt);
  const seenAt = Number.isNaN(parsedPolledAt) ? now : new Date(parsedPolledAt);
  // raw is jsonb NOT NULL; the agent may emit JSON null (rawOf overflow/decode
  // failure) which z.unknown() lets through. Coalesce so the insert never nulls it.
  const rawOrEmpty = (v: unknown) => (v == null ? {} : v);

  // --- Devices ---
  // Persisted v2 family ownership for this collector's rows (one query). Only the Wi-Fi materializer writes these
  // observed-at columns, so a non-null value proves a prior accepted, successfully upserted v2 family row.
  const ownership = new Map<string, { orgId: string; siteId: string; statistics: boolean; clients: boolean }>();
  for (const row of await db.select({
    unifiDeviceId: unifiDeviceTelemetry.unifiDeviceId, orgId: unifiDeviceTelemetry.orgId, siteId: unifiDeviceTelemetry.siteId,
    statsAt: unifiDeviceTelemetry.wifiStatisticsObservedAt, clientsAt: unifiDeviceTelemetry.wifiClientsObservedAt,
  }).from(unifiDeviceTelemetry).where(eq(unifiDeviceTelemetry.collectorId, collector.id))) {
    if (row.statsAt || row.clientsAt) ownership.set(row.unifiDeviceId, { orgId: row.orgId, siteId: row.siteId, statistics: !!row.statsAt, clients: !!row.clientsAt });
  }
  // Ownership only holds while the scope still runs v2 (interfaceHealth on); once it is turned off or the agent
  // falls back to v1, legacy semantics resume. Resolved lazily per org, and never when nothing is owned.
  const healthByOrg = new Map<string, boolean>();
  const interfaceHealthOn = async (orgId: string) => {
    if (!healthByOrg.has(orgId)) {
      // Read through the caller's executor (system scope, same transaction): `loadTopologyFlags` would escape to a
      // second pooled connection from inside the worker transaction.
      const [org] = await db.select({ partnerId: organizations.partnerId, settings: organizations.settings })
        .from(organizations).where(eq(organizations.id, orgId)).limit(1);
      const [partner] = org
        ? await db.select({ settings: partners.settings }).from(partners).where(eq(partners.id, org.partnerId)).limit(1)
        : [];
      healthByOrg.set(orgId, !!org && !!partner && resolveTopologyFlags({
        partnerSettings: partner.settings, orgSettings: org.settings, globallyDisabled: topologyGloballyDisabled(),
      }).interfaceHealth);
    }
    return healthByOrg.get(orgId)!;
  };
  const seenDeviceIds = new Set<string>();
  const unmappedDeviceIds = new Set<string>();
  for (const d of payload.devices) {
    const target = resolveSite(d.unifiSiteId);
    if (target.kind === 'skip') {
      // No telemetry row, no asset link, not "seen" (so a full poll stales an existing row).
      if (target.reason === 'unmapped_site') {
        result.devicesSkippedUnmapped++;
        unmappedDeviceIds.add(d.unifiDeviceId);
        unmappedSiteIds.add(target.unifiSiteId);
      } else {
        result.devicesSkippedNoSiteId++;
      }
      continue;
    }
    seenDeviceIds.add(d.unifiDeviceId);
    const { orgId, siteId } = target;
    const mac = canonicalMac(d.mac);
    const discoveredAssetId = await linkTelemetryDeviceToAsset(db, orgId, siteId, d, mac);
    // A metric the agent could not collect is omitted from the body, and must
    // persist as SQL NULL so the UI can render "—" instead of a fabricated 0.
    // Explicit `?? null` matters most on the UPDATE path: drizzle drops
    // `undefined` keys from SET, which would silently preserve a stale value
    // written by an older agent that still sent zeros.
    const metrics = {
      uptimeSeconds: d.uptimeSeconds ?? null, cpuPct: d.cpuPct ?? null, memPct: d.memPct ?? null,
      txBytes: d.txBytes ?? null, rxBytes: d.rxBytes ?? null, numClients: d.numClients ?? null,
    };
    // Writer fence (Wi-Fi spec 8.3): per device AND per metric family, derived from persisted server-side ownership
    // (the materializer's *_observed_at on a row of the same org/site, with interfaceHealth still on) - never from
    // the request. A protected family is left out of the UPDATE so the legacy `undefined -> NULL` cannot erase it.
    const owned = ownership.get(d.unifiDeviceId);
    const sameScope = !!owned && owned.orgId === orgId && owned.siteId === siteId && (await interfaceHealthOn(orgId));
    const statsOwned = sameScope && owned!.statistics;
    const clientsOwned = sameScope && owned!.clients;
    const { uptimeSeconds, cpuPct, memPct, numClients, ...byteMetrics } = metrics;
    const updateMetrics = {
      ...byteMetrics,
      ...(statsOwned ? {} : { uptimeSeconds, cpuPct, memPct }),
      ...(clientsOwned ? {} : { numClients }),
    };
    // poe_observed_at dates the ports, so a value kept between visits reads as "as of".
    const poe = { poePorts: d.poePorts ?? null, poeObservedAt: d.poePorts === undefined ? null : seenAt };
    const keepPoe = payload.poeDetailWindow === true && d.poePorts === undefined;
    await db.insert(unifiDeviceTelemetry).values({
      collectorId: collector.id, orgId, siteId, unifiDeviceId: d.unifiDeviceId, mac, name: d.name,
      ...metrics,
      discoveredAssetId, ...poe, raw: rawOrEmpty(d.raw), isStale: false, lastSeenAt: seenAt,
      lastSyncedAt: now, updatedAt: now,
    }).onConflictDoUpdate({
      target: [unifiDeviceTelemetry.collectorId, unifiDeviceTelemetry.unifiDeviceId],
      set: {
        orgId, siteId, mac, name: d.name, ...updateMetrics,
        discoveredAssetId, ...(keepPoe ? {} : poe), raw: rawOrEmpty(d.raw),
        isStale: false, lastSeenAt: seenAt, lastSyncedAt: now, updatedAt: now,
      },
    });
    result.devicesUpserted++;
  }
  // Removal runs on every poll, partial included: the controller reporting a
  // device under an unmapped site proves its row (written by the old collector
  // fallback, or before the site was unmapped) is wrongly attributed. One
  // set-based statement. A device id reported under a mapped site as well keeps its row.
  const removeDeviceIds = [...unmappedDeviceIds].filter((id) => !seenDeviceIds.has(id));
  if (removeDeviceIds.length > 0) {
    const removed: Array<{ discoveredAssetId: string | null }> = await db.delete(unifiDeviceTelemetry)
      .where(and(
        eq(unifiDeviceTelemetry.collectorId, collector.id),
        sql`${unifiDeviceTelemetry.unifiDeviceId} = ANY(${textArray(removeDeviceIds)})`,
      ))
      .returning({ discoveredAssetId: unifiDeviceTelemetry.discoveredAssetId });
    result.devicesRemovedUnmapped = removed.length;
    for (const row of removed) if (row.discoveredAssetId) result.removedDiscoveredAssetIds.push(row.discoveredAssetId);
  }
  if (markStale) {
    const existingDevices = await db.select({ id: unifiDeviceTelemetry.id, unifiDeviceId: unifiDeviceTelemetry.unifiDeviceId })
      .from(unifiDeviceTelemetry).where(eq(unifiDeviceTelemetry.collectorId, collector.id));
    for (const row of existingDevices) {
      if (!seenDeviceIds.has(row.unifiDeviceId)) {
        await db.update(unifiDeviceTelemetry).set({ isStale: true, updatedAt: now }).where(eq(unifiDeviceTelemetry.id, row.id));
        result.devicesStaled++;
      }
    }
  }

  // --- Clients ---
  // Identity is (collector, local site, mac): the same MAC at two sites of one
  // controller is two rows, each in its own site's org. '' = site not recorded.
  const clientKey = (localSiteId: string, mac: string) => `${localSiteId}\u0000${mac}`;
  const seenClientKeys = new Set<string>();
  const unmappedClientMacs = new Set<string>();
  const macsUpsertedWithSite = new Set<string>();
  const macsUpsertedWithoutSite = new Set<string>();
  // Enrich-only link to discovered_assets by (org_id, mac) — never create. One lookup per org, not per client:
  // a MAC with no asset scans the whole table. Runs after the device loop, which can create the matching asset.
  const assetKey = (orgId: string, mac: string) => `${orgId}\u0000${mac}`;
  const macsByOrg = new Map<string, Set<string>>();
  for (const cl of payload.clients) {
    const target = resolveSite(cl.unifiSiteId);
    if (target.kind === 'skip') continue;
    macsByOrg.set(target.orgId, (macsByOrg.get(target.orgId) ?? new Set<string>()).add(normalizeMac(cl.mac)));
  }
  const assetIds = new Map<string, string>();
  for (const [orgId, macs] of macsByOrg) {
    // Normalize both sides so casing/separator differences don't miss the link.
    const assets: Array<{ id: string; mac: string }> = await db.select({ id: discoveredAssets.id, mac: canonicalAssetMac }).from(discoveredAssets)
      .where(and(eq(discoveredAssets.orgId, orgId), sql`${canonicalAssetMac} = ANY(${textArray([...macs])})`));
    // Two assets with one MAC: the first row returned wins, as with LIMIT 1.
    for (const a of assets) if (!assetIds.has(assetKey(orgId, a.mac))) assetIds.set(assetKey(orgId, a.mac), a.id);
  }
  for (const cl of payload.clients) {
    const mac = normalizeMac(cl.mac);
    const target = resolveSite(cl.unifiSiteId);
    if (target.kind === 'skip') {
      if (target.reason === 'unmapped_site') {
        result.clientsSkippedUnmapped++;
        unmappedClientMacs.add(mac);
        unmappedSiteIds.add(target.unifiSiteId);
      } else {
        result.clientsSkippedNoSiteId++;
      }
      continue;
    }
    const { orgId, siteId } = target;
    const localSiteId = cl.unifiSiteId ?? '';
    seenClientKeys.add(clientKey(localSiteId, mac));
    (localSiteId ? macsUpsertedWithSite : macsUpsertedWithoutSite).add(mac);
    const discoveredAssetId = assetIds.get(assetKey(orgId, mac)) ?? null;

    await db.insert(unifiClients).values({
      collectorId: collector.id, orgId, siteId, localSiteId, mac, hostname: cl.hostname,
      ipAddress: cl.ip, connectedDeviceId: cl.connectedDeviceId, uplinkPortIdx: cl.uplinkPortIdx, isWired: cl.isWired,
      ssid: cl.ssid, vlan: cl.vlan, signalDbm: cl.signalDbm, txBytes: cl.txBytes, rxBytes: cl.rxBytes,
      uptimeSeconds: cl.uptimeSeconds, discoveredAssetId, raw: rawOrEmpty(cl.raw), isStale: false, lastSeenAt: seenAt, updatedAt: now,
    }).onConflictDoUpdate({
      target: [unifiClients.collectorId, unifiClients.localSiteId, unifiClients.mac],
      // org/site stay in the SET: a site re-mapped to another org moves its rows.
      set: {
        orgId, siteId, hostname: cl.hostname, ipAddress: cl.ip, connectedDeviceId: cl.connectedDeviceId,
        uplinkPortIdx: cl.uplinkPortIdx, isWired: cl.isWired, ssid: cl.ssid, vlan: cl.vlan, signalDbm: cl.signalDbm,
        txBytes: cl.txBytes, rxBytes: cl.rxBytes, uptimeSeconds: cl.uptimeSeconds, discoveredAssetId,
        raw: rawOrEmpty(cl.raw), isStale: false, lastSeenAt: seenAt, updatedAt: now,
      },
    });
    result.clientsUpserted++;
  }
  // Removal (every poll, partial included), as for devices. A legacy '' row for
  // a MAC now reported under an unmapped site is equally wrongly attributed.
  // Rows of mapped sites are never matched: their local_site_id is a mapped id.
  if (unmappedClientMacs.size > 0) {
    const removed: Array<{ id: string }> = await db.delete(unifiClients)
      .where(and(
        eq(unifiClients.collectorId, collector.id),
        sql`${unifiClients.mac} = ANY(${textArray([...unmappedClientMacs])})`,
        sql`${unifiClients.localSiteId} = ANY(${textArray([...unmappedSiteIds, ''])})`,
      ))
      .returning({ id: unifiClients.id });
    result.clientsRemovedUnmapped = removed.length;
  }
  // Legacy cleanup: a row from the old (collector_id, mac) key has
  // local_site_id = ''. Once the same MAC is upserted under a real site id, the
  // legacy row is a duplicate (often in the wrong org), so delete it rather than
  // let it go stale. A MAC also reported with no site id this poll keeps its '' row.
  const legacyMacs = [...macsUpsertedWithSite].filter((mac) => !macsUpsertedWithoutSite.has(mac));
  if (legacyMacs.length > 0) {
    await db.delete(unifiClients).where(and(
      eq(unifiClients.collectorId, collector.id),
      eq(unifiClients.localSiteId, ''),
      sql`${unifiClients.mac} = ANY(${textArray(legacyMacs)})`,
    ));
  }
  if (markStale) {
    const existingClients = await db.select({ id: unifiClients.id, mac: unifiClients.mac, localSiteId: unifiClients.localSiteId })
      .from(unifiClients).where(eq(unifiClients.collectorId, collector.id));
    for (const row of existingClients) {
      if (!seenClientKeys.has(clientKey(row.localSiteId, normalizeMac(row.mac)))) {
        await db.update(unifiClients).set({ isStale: true, updatedAt: now }).where(eq(unifiClients.id, row.id));
        result.clientsStaled++;
      }
    }
  }

  result.unmappedSiteIds = [...unmappedSiteIds].sort();
  return result;
}
