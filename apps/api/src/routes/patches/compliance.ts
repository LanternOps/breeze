import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { readFile } from 'node:fs/promises';
import { and, eq, sql, inArray } from 'drizzle-orm';
import { requirePermission, requireScope } from '../../middleware/auth';
import { db } from '../../db';
import { readOwnPartnerAxisRows } from '../../db/partnerAxisRead';
import { writeRouteAudit } from '../../services/auditEvents';
import { enqueuePatchComplianceReport } from '../../jobs/patchComplianceReportWorker';
import { approvalStandsSql } from '../../services/patchManualDecisions';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import {
  patches,
  devicePatches,
  patchApprovals,
  patchComplianceReports,
  devices,
  patchPolicies,
  OUTSTANDING_DEVICE_PATCH_STATUSES
} from '../../db/schema';
import { complianceSchema, complianceReportSchema } from './schemas';
import {
  buildComplianceDeviceRows,
  complianceDeviceListFields,
  newestScanTime,
  type ComplianceDeviceDetail,
  type NeedingDevice,
} from './complianceDevices';
import { EFFECTIVE_PATCH_SEVERITY_SQL } from '../../services/patchSeverityOverlay';
import { resolvePatchReportOrgId, resolvePartnerIdForOrg } from './helpers';
import {
  decodeSiteScope,
  isSiteScopeSubset,
  persistedSiteScopeValues,
  resolveRequestReportAuthority,
  type PersistedSiteScopeColumns,
} from '../../services/siteScope';
import { loadFailedInstallPairs } from '../../services/patchInstallFailures';
import { loadDeviceRingFacts } from '../../services/patchCompliance/standings';
import { loadPatchScannedDevices } from '../../services/patchScanEvidence';
import { isPatchReportPastRetention } from '../../services/patchReportFiles';

import { techFacingDeviceConditions } from '../../services/deviceStats';
import { compliancePercentWithImageTerm } from '@breeze/shared';
import {
  containerImageComplianceTerms,
  imageTermAppliesToView,
  sumContainerImageTerms,
} from '../../services/workloads/imageCompliance';
export const complianceRoutes = new Hono();

// A device_patches row that still needs installing. 'missing' is a stale
// tombstone, NOT an outstanding patch — see OUTSTANDING_DEVICE_PATCH_STATUSES.
const isOutstanding = inArray(devicePatches.status, [...OUTSTANDING_DEVICE_PATCH_STATUSES]);
const requireReportRead = requirePermission(PERMISSIONS.REPORTS_READ.resource, PERMISSIONS.REPORTS_READ.action);
const requireReportExport = requirePermission(PERMISSIONS.REPORTS_EXPORT.resource, PERMISSIONS.REPORTS_EXPORT.action);

/**
 * A report whose file the retention job removed, or a completed report already
 * past PATCH_REPORT_RETENTION_DAYS whose file the next daily run will remove.
 * Both read as expired so a download is never served past the window.
 */
function isReportExpired(report: {
  status: string;
  completedAt: Date | null;
  createdAt: Date | null;
}): boolean {
  return report.status === 'expired'
    || (report.status === 'completed' && isPatchReportPastRetention(report));
}

// GET /patches/compliance - Get compliance summary
complianceRoutes.get(
  '/compliance',
  requireScope('organization', 'partner', 'system'),
  // Populates `permissions` so the site narrowing below is live (only
  // requirePermission sets it). DEVICES_READ is granted to every device-viewing role.
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', complianceSchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    let effectiveOrgId = query.orgId ?? null;
    // effectivePartnerId drives approval lookups (patch_approvals is partner-scoped).
    // effectiveOrgId drives device/patch scoping (device_patches, devices remain org-scoped).
    let effectivePartnerId: string | null = null;
    if (query.ringId) {
      const [ring] = await db
        .select({ partnerId: patchPolicies.partnerId })
        .from(patchPolicies)
        .where(eq(patchPolicies.id, query.ringId))
        .limit(1);

      if (!ring) {
        return c.json({ error: 'Update ring not found' }, 404);
      }
      if (auth.scope !== 'system' && auth.partnerId !== ring.partnerId) {
        return c.json({ error: 'Access denied to this update ring' }, 403);
      }
      effectivePartnerId = ring.partnerId;
    } else if (effectiveOrgId && !auth.canAccessOrg(effectiveOrgId)) {
      return c.json({ error: 'Access denied to this organization' }, 403);
    }

    // For the non-ring path, resolve the partner from the org.
    if (effectivePartnerId === null && effectiveOrgId) {
      effectivePartnerId = await resolvePartnerIdForOrg(effectiveOrgId);
    }

    // Get devices scoped to org (or all accessible orgs for partner/system).
    // Same population as the device KPIs (#9611): decommissioned, ephemeral
    // Quick Support (inside accessibleOrgIds for RLS by design) and parked
    // devices are excluded, so the card's "N of M devices" matches Total Devices.
    const deviceConditions = techFacingDeviceConditions();
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (effectiveOrgId) {
      deviceConditions.push(eq(devices.orgId, effectiveOrgId));
    } else {
      const orgCond = auth.orgCondition(devices.orgId);
      if (orgCond) {
        deviceConditions.push(orgCond);
      } else if (auth.scope !== 'system') {
        return c.json({ error: 'Organization context required' }, 400);
      }
    }
    if (perms?.allowedSiteIds) {
      if (perms.allowedSiteIds.length === 0) {
        return c.json({
          data: {
            summary: { total: 0, pending: 0, installed: 0, failed: 0, missing: 0 },
            compliancePercent: null,
            totalDevices: 0,
            compliantDevices: 0,
            criticalSummary: { total: 0, patched: 0, pending: 0 },
            importantSummary: { total: 0, patched: 0, pending: 0 },
            unratedSummary: { total: 0, patched: 0, pending: 0 },
            devicesNeedingPatches: [],
            ...complianceDeviceListFields([], query, [])
          }
        });
      }
      deviceConditions.push(inArray(devices.siteId, perms.allowedSiteIds));
    }

    // The counted population doubles as the device list source (#9791 C), so
    // the row columns the Patches page renders are selected here. orgId is
    // load-bearing: the page derives bulk-action confirmation scope from it.
    const orgDevices: ComplianceDeviceDetail[] = await db
      .select({
        id: devices.id,
        hostname: devices.hostname,
        displayName: devices.displayName,
        osType: devices.osType,
        lastSeenAt: devices.lastSeenAt,
        status: devices.status,
        orgId: devices.orgId,
        pendingReboot: devices.pendingReboot,
        lastPatchScanAt: devices.lastPatchScanAt
      })
      .from(devices)
      .where(deviceConditions.length > 0 ? and(...deviceConditions) : undefined);

    const deviceIds = orgDevices.map(d => d.id);

    if (deviceIds.length === 0) {
      return c.json({
        data: {
          summary: { total: 0, pending: 0, installed: 0, failed: 0, missing: 0 },
          compliancePercent: null,
          totalDevices: 0,
          compliantDevices: 0,
          criticalSummary: { total: 0, patched: 0, pending: 0 },
          importantSummary: { total: 0, patched: 0, pending: 0 },
          unratedSummary: { total: 0, patched: 0, pending: 0 },
          devicesNeedingPatches: [],
          ...complianceDeviceListFields([], query, [])
        }
      });
    }

    // A device that never sent a patch scan was not measured: it is neither
    // compliant nor missing patches, whatever filter the request has.
    const scannedDevices = await loadPatchScannedDevices(deviceIds);
    // The stored evaluation of the same devices; with a ringId, of those judged against it.
    const ringFacts = await loadDeviceRingFacts(deviceConditions, query.ringId);

    // If ringId specified, scope to ring-approved patches only.
    // Approvals are partner-scoped; use effectivePartnerId resolved above.
    let ringPatchScope: string[] | null = null;
    // An approval counts until a newer decline, or while no newer deferral runs.
    const approvalStands = approvalStandsSql(
      { partnerId: sql`${patchApprovals.partnerId}`, patchId: sql`${patchApprovals.patchId}`, updatedAt: sql`${patchApprovals.updatedAt}` },
      query.ringId ? sql`${query.ringId}::uuid` : 'any',
    );
    if (query.ringId && effectivePartnerId) {
      // patch_approvals is partner-axis RLS with an own-partner SELECT branch
      // (#7647), read on the request's own connection when the ambient context
      // covers the partner (#7663). Partner is SERVER-DERIVED from the ring's
      // partnerId (already access-checked above).
      const ringPartnerId = effectivePartnerId;
      const ringApprovedPatches = await readOwnPartnerAxisRows(ringPartnerId, () =>
        db
          .select({ patchId: patchApprovals.patchId })
          .from(patchApprovals)
          .where(
            and(
              eq(patchApprovals.partnerId, ringPartnerId),
              eq(patchApprovals.ringId, query.ringId!),
              eq(patchApprovals.status, 'approved'),
              approvalStands
            )
          )
      );
      ringPatchScope = ringApprovedPatches.map(a => a.patchId);
    }

    // Pre-fetch approved patch IDs when we have a known partner. patch_approvals
    // is partner-axis RLS with an own-partner SELECT branch (#7647), so
    // readOwnPartnerAxisRows reads it on the request's own connection when the
    // ambient context covers the partner and only falls back to the system
    // escape otherwise (#7663). The partner is SERVER-DERIVED from the org/ring
    // (already access-checked) and the query stays pinned to it.
    // For the system-wide case (effectivePartnerId=null, no ringId, no orgId),
    // we fall back to the correlated SQL subquery which resolves per-device partner.
    let preApprovedPatchIds: Set<string> | null = null;
    if (effectivePartnerId !== null) {
      const candidatePatchRows = await db
        .select({ patchId: devicePatches.patchId })
        .from(devicePatches)
        .where(inArray(devicePatches.deviceId, deviceIds));
      const candidatePatchIds = [...new Set(candidatePatchRows.map(r => r.patchId))];

      if (candidatePatchIds.length > 0) {
        const approvalConditions: Parameters<typeof and>[0][] = [
          eq(patchApprovals.partnerId, effectivePartnerId),
          inArray(patchApprovals.patchId, candidatePatchIds),
          eq(patchApprovals.status, 'approved'),
          approvalStands
        ];
        if (query.ringId) {
          approvalConditions.push(eq(patchApprovals.ringId, query.ringId));
        }
        const approvedRows = await readOwnPartnerAxisRows(effectivePartnerId, () =>
          db
            .select({ patchId: patchApprovals.patchId })
            .from(patchApprovals)
            .where(and(...approvalConditions))
        );
        preApprovedPatchIds = new Set(approvedRows.map(r => r.patchId));
      } else {
        preApprovedPatchIds = new Set();
      }
    }

    // Get patch status counts
    const complianceConditions = [inArray(devicePatches.deviceId, deviceIds)];
    if (ringPatchScope !== null) {
      if (ringPatchScope.length === 0) {
        return c.json({
          data: {
            summary: { total: 0, pending: 0, installed: 0, failed: 0, missing: 0 },
            compliancePercent: scannedDevices.size > 0 ? 100 : null,
            totalDevices: deviceIds.length,
            compliantDevices: scannedDevices.size,
            criticalSummary: { total: 0, patched: 0, pending: 0 },
            importantSummary: { total: 0, patched: 0, pending: 0 },
            unratedSummary: { total: 0, patched: 0, pending: 0 },
            devicesNeedingPatches: [],
            ringId: query.ringId ?? null,
            ...complianceDeviceListFields(
              buildComplianceDeviceRows(orgDevices, new Map(), scannedDevices, ringFacts),
              query,
              ringFacts
            )
          }
        });
      }
      complianceConditions.push(inArray(devicePatches.patchId, ringPatchScope));
    }
    if (query.source) {
      complianceConditions.push(eq(patches.source, query.source));
    }
    if (query.severity) {
      // Effective severity: the shared, trusted classification when known,
      // else this device's own reported severity — see
      // services/patchSeverityOverlay.ts. Rows here are already scoped to
      // deviceIds (this request's org/partner), so this stays tenant-safe.
      complianceConditions.push(sql`${EFFECTIVE_PATCH_SEVERITY_SQL} = ${query.severity}`);
    }

    const approvalRingScope = query.ringId
      ? sql`and (pa.ring_id = ${query.ringId}::uuid or pa.ring_id is null)`
      : sql``;
    // patch_approvals has no org_id — correlate per-row through the device's org
    // to find the owning partner. This is correct for all scopes:
    //  - org scope: each device has the same org/partner, correlated correctly.
    //  - partner scope: devices span multiple orgs, all under the same partner.
    //  - ring scope: effectivePartnerId is set; ring scope is handled by approvalRingScope.
    //  - system scope (no orgId, no ringId): effectivePartnerId is null here, so
    //    a scalar bind of NULL::uuid would make every device-patch show as
    //    unapproved. The correlated subquery resolves each device's partner
    //    independently, so the system-wide aggregate view is correct.
    const isApprovedForInstall = sql`exists (
      select 1
      from patch_approvals pa
      where pa.partner_id = (select o.partner_id from organizations o where o.id = ${devicePatches.orgId})
        and pa.patch_id = ${devicePatches.patchId}
        and pa.status = 'approved'
        and ${approvalStandsSql({ partnerId: sql`pa.partner_id`, patchId: sql`pa.patch_id`, updatedAt: sql`pa.updated_at` }, query.ringId ? sql`${query.ringId}::uuid` : 'any')}
        ${approvalRingScope}
    )`;

    const statusCounts = await db
      .select({
        status: devicePatches.status,
        count: sql<number>`count(*)`
      })
      .from(devicePatches)
      .innerJoin(patches, eq(devicePatches.patchId, patches.id))
      .where(and(...complianceConditions))
      .groupBy(devicePatches.status);

    const summary = {
      total: 0,
      pending: 0,
      installed: 0,
      failed: 0,
      missing: 0,
      skipped: 0
    };

    for (const row of statusCounts) {
      const count = Number(row.count);
      summary.total += count;
      if (row.status in summary) {
        summary[row.status as keyof typeof summary] = count;
      }
    }

    // Compliance % is installed over the RELEVANT set (installed + outstanding),
    // not over summary.total — total includes stale 'missing' tombstones and
    // 'skipped' rows, which would otherwise deflate the percentage. This matches
    // the device-detail view (routes/devices/patches.ts: installed / (pending + installed)).
    //
    // W06 (#8195): container images fold in as items — a stale image is a
    // pending item, a current image an installed item, unknowns stay out.
    // Severity-, source- and ring-filtered views are about patches with those
    // properties, which an image does not have, so they exclude the term.
    const imageTermsByDevice = imageTermAppliesToView(query)
      ? await containerImageComplianceTerms({ deviceIds })
      : new Map<string, { stale: number; current: number; unknown: number }>();
    const imageTerms = sumContainerImageTerms(imageTermsByDevice.values());
    const relevantTotal = summary.installed + summary.pending;
    // Nothing scanned, neither patches nor images: no percentage.
    const measuredItems = scannedDevices.size + (imageTerms ? imageTerms.stale + imageTerms.current : 0);
    const compliancePercent = measuredItems > 0
      ? compliancePercentWithImageTerm(summary.installed, relevantTotal, imageTerms)
      : null;

    // #7214: an outstanding patch whose latest install attempt failed is a failed
    // install, not "pending approval". Split it out of the approval buckets so
    // approved + unapproved + failed partition missingCount.
    const failedPairs = await loadFailedInstallPairs(deviceIds);
    const isFailedInstall = failedPairs.length > 0
      // One jsonb bind parameter regardless of pair count (a tuple list costs
      // 2 binds per pair, which overflows Postgres' 65,535 limit on big fleets).
      ? sql`(${devicePatches.deviceId}, ${devicePatches.patchId}) in (
          select fp.d, fp.p
          from jsonb_to_recordset(${JSON.stringify(failedPairs.map(p => ({ d: p.deviceId, p: p.patchId })))}::jsonb)
            as fp(d uuid, p uuid)
        )`
      : sql`false`;

    // Per-device patch breakdown for "devices needing patches" table
    const deviceBreakdown = await db
      .select({
        deviceId: devicePatches.deviceId,
        hostname: devices.hostname,
        osType: devices.osType,
        lastSeenAt: devices.lastSeenAt,
        missingCount: sql<number>`count(*) filter (where ${isOutstanding})`,
        failedMissing: sql<number>`count(*) filter (where ${isOutstanding} and ${isFailedInstall})`,
        approvedMissing: preApprovedPatchIds !== null
          ? sql<number>`count(*) filter (where ${isOutstanding} and not ${isFailedInstall} and ${
              preApprovedPatchIds.size > 0
                ? inArray(devicePatches.patchId, [...preApprovedPatchIds])
                : sql`false`
            })`
          : sql<number>`count(*) filter (where ${isOutstanding} and not ${isFailedInstall} and ${isApprovedForInstall})`,
        unapprovedMissing: preApprovedPatchIds !== null
          ? sql<number>`count(*) filter (where ${isOutstanding} and not ${isFailedInstall} and ${
              preApprovedPatchIds.size > 0
                ? sql`not ${inArray(devicePatches.patchId, [...preApprovedPatchIds])}`
                : sql`true`
            })`
          : sql<number>`count(*) filter (where ${isOutstanding} and not ${isFailedInstall} and not ${isApprovedForInstall})`,
        criticalCount: sql<number>`count(*) filter (where ${isOutstanding} and ${EFFECTIVE_PATCH_SEVERITY_SQL} = 'critical')`,
        importantCount: sql<number>`count(*) filter (where ${isOutstanding} and ${EFFECTIVE_PATCH_SEVERITY_SQL} = 'important')`,
        osMissing: sql<number>`count(*) filter (where ${isOutstanding} and ${patches.source} in ('microsoft', 'apple', 'linux'))`,
        thirdPartyMissing: sql<number>`count(*) filter (where ${isOutstanding} and ${patches.source} in ('third_party', 'custom'))`,
        lastInstalledAt: sql<string | null>`max(case when ${devicePatches.status} = 'installed' and ${devicePatches.installedAt} is not null then ${devicePatches.installedAt}::timestamptz::text end)`,
        // Live OS reboot signal persisted from the agent heartbeat
        // (devices.pending_reboot), NOT a patch-history derivation. The old
        // bool_or(requiresReboot AND installed) stayed true for the life of the
        // installed device_patches row, so the flag never cleared after the
        // machine actually rebooted (#1472). The heartbeat writes this column
        // unconditionally (heartbeat.ts), so it clears on the first post-reboot
        // heartbeat that reports false, and it also covers non-patch reboot
        // sources (CBS, pending file renames). bool_or (not a bare column ref)
        // because the GROUP BY keys on devicePatches.deviceId, not the devices
        // PK, so Postgres requires the per-device value to be aggregated.
        pendingReboot: sql<boolean>`bool_or(${devices.pendingReboot})`,
        lastScannedAt: sql<string | null>`max(${devicePatches.lastCheckedAt})::timestamptz::text`
      })
      .from(devicePatches)
      .innerJoin(patches, eq(devicePatches.patchId, patches.id))
      .innerJoin(devices, eq(devicePatches.deviceId, devices.id))
      .where(and(...complianceConditions))
      .groupBy(devicePatches.deviceId, devices.hostname, devices.osType, devices.lastSeenAt)
      .having(sql`count(*) filter (where ${isOutstanding}) > 0`)
      .orderBy(sql`count(*) filter (where ${isOutstanding} and ${EFFECTIVE_PATCH_SEVERITY_SQL} = 'critical') desc`);

    const imageFields = (deviceId: string) => {
      const terms = imageTermsByDevice.get(deviceId);
      return terms ? { staleImages: terms.stale, unknownImages: terms.unknown } : {};
    };
    const lastFullScans = new Map(orgDevices.map(d => [d.id, d.lastPatchScanAt]));
    const devicesNeedingPatches: NeedingDevice[] = deviceBreakdown.map(row => ({
      id: row.deviceId,
      name: row.hostname,
      os: row.osType,
      missingCount: Number(row.missingCount),
      approvedMissing: Number(row.approvedMissing),
      unapprovedMissing: Number(row.unapprovedMissing),
      failedMissing: Number(row.failedMissing),
      criticalCount: Number(row.criticalCount),
      importantCount: Number(row.importantCount),
      osMissing: Number(row.osMissing),
      thirdPartyMissing: Number(row.thirdPartyMissing),
      lastInstalledAt: row.lastInstalledAt ?? undefined,
      pendingReboot: row.pendingReboot ?? false,
      lastScannedAt: newestScanTime(row.lastScannedAt, lastFullScans.get(row.deviceId)),
      lastSeen: row.lastSeenAt?.toISOString() ?? undefined,
      ...imageFields(row.deviceId)
    }));

    // W06: a device with no outstanding OS patch but a stale image still
    // needs an update, so it is listed (all patch counts zero) and is not
    // compliant: totalDevices - notScannedDevices - compliantDevices ===
    // devicesNeedingPatches.length.
    const listed = new Set(devicesNeedingPatches.map(d => d.id));
    const staleOnlyIds = [...imageTermsByDevice.entries()]
      .filter(([id, terms]) => terms.stale > 0 && !listed.has(id))
      .map(([id]) => id);
    if (staleOnlyIds.length > 0) {
      // Already loaded with the counted population above; no second query.
      const staleOnlySet = new Set(staleOnlyIds);
      const staleOnly = orgDevices.filter(d => staleOnlySet.has(d.id));
      for (const d of staleOnly.sort((a, b) => (a.hostname ?? '').localeCompare(b.hostname ?? ''))) {
        devicesNeedingPatches.push({
          id: d.id,
          name: d.hostname ?? '',
          os: d.osType ?? 'unknown',
          missingCount: 0,
          approvedMissing: 0,
          unapprovedMissing: 0,
          failedMissing: 0,
          criticalCount: 0,
          importantCount: 0,
          osMissing: 0,
          thirdPartyMissing: 0,
          lastInstalledAt: undefined,
          pendingReboot: false,
          lastScannedAt: newestScanTime(undefined, d.lastPatchScanAt),
          lastSeen: d.lastSeenAt?.toISOString() ?? undefined,
          ...imageFields(d.id)
        });
      }
    }

    // Severity-level summaries. "total" is the RELEVANT set (installed +
    // outstanding) for that severity, NOT count(*) over all statuses — stale
    // 'missing' tombstones must not be counted as pending here either.
    const severityCounts = await db
      .select({
        severity: EFFECTIVE_PATCH_SEVERITY_SQL,
        installed: sql<number>`count(*) filter (where ${devicePatches.status} = 'installed')`,
        outstanding: sql<number>`count(*) filter (where ${isOutstanding})`
      })
      .from(devicePatches)
      .innerJoin(patches, eq(devicePatches.patchId, patches.id))
      .where(and(...complianceConditions))
      .groupBy(EFFECTIVE_PATCH_SEVERITY_SQL);

    const severityMap: Record<string, { total: number; patched: number; pending: number }> = {};
    for (const row of severityCounts) {
      // NULL severity and the literal 'unknown' sentinel both coalesce to the
      // 'unknown' key here, but Postgres GROUP BY emits them as separate rows
      // (NULL != 'unknown'), so this must accumulate rather than overwrite or
      // whichever row is processed last silently wins and undercounts.
      const key = row.severity ?? 'unknown';
      const patched = Number(row.installed);
      const pending = Number(row.outstanding);
      const existing = severityMap[key];
      severityMap[key] = existing
        ? {
            total: existing.total + patched + pending,
            patched: existing.patched + patched,
            pending: existing.pending + pending
          }
        : { total: patched + pending, patched, pending };
    }

    // Device-level compliance: a measured device is compliant if it has zero
    // outstanding (pending) patches. devicesNeedingPatches already excludes
    // 'missing' tombstones.
    const deviceFields = complianceDeviceListFields(
      buildComplianceDeviceRows(orgDevices, new Map(devicesNeedingPatches.map(d => [d.id, d])), scannedDevices, ringFacts),
      query,
      ringFacts
    );

    return c.json({
      data: {
        summary,
        compliancePercent,
        totalDevices: deviceIds.length,
        compliantDevices: deviceFields.deviceCounts.compliant,
        criticalSummary: severityMap['critical'] ?? { total: 0, patched: 0, pending: 0 },
        importantSummary: severityMap['important'] ?? { total: 0, patched: 0, pending: 0 },
        unratedSummary: severityMap['unknown'] ?? { total: 0, patched: 0, pending: 0 },
        devicesNeedingPatches,
        filters: {
          source: query.source ?? null,
          severity: query.severity ?? null,
          ringId: query.ringId ?? null
        },
        ...(imageTerms ? { containerImages: imageTerms } : {}),
        // #9791 C: device %, per-status device counts and the paginated list.
        ...deviceFields
      }
    });
  }
);

// GET /patches/compliance/report - Generate compliance report
complianceRoutes.get(
  '/compliance/report',
  requireScope('organization', 'partner', 'system'),
  requireReportExport,
  zValidator('query', complianceReportSchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    const orgResolution = resolvePatchReportOrgId(auth, query.orgId);
    if ('error' in orgResolution) {
      return c.json({ error: orgResolution.error }, orgResolution.status);
    }
    const targetOrgId = orgResolution.orgId;

    const authorityResult = await resolveRequestReportAuthority(
      auth,
      targetOrgId,
      'export',
    );
    if (!authorityResult.ok) {
      return c.json({ error: 'Access to report scope denied' }, 403);
    }

    const [report] = await db
      .insert(patchComplianceReports)
      .values({
        orgId: targetOrgId,
        requestedBy: auth.user.id,
        source: query.source ?? null,
        severity: query.severity ?? null,
        format: query.format ?? 'csv',
        status: 'pending',
        ...persistedSiteScopeValues(authorityResult.authority),
      })
      .returning({
        id: patchComplianceReports.id,
        orgId: patchComplianceReports.orgId,
        status: patchComplianceReports.status,
        format: patchComplianceReports.format
      });

    if (!report) {
      return c.json({ error: 'Failed to create compliance report request' }, 500);
    }

    await enqueuePatchComplianceReport(report.id);

    writeRouteAudit(c, {
      orgId: targetOrgId,
      action: 'patch.compliance.report.queue',
      resourceType: 'patch_compliance_report',
      resourceId: report.id,
      details: {
        format: report.format,
        source: query.source ?? null,
        severity: query.severity ?? null
      }
    });

    return c.json({
      reportId: report.id,
      status: 'queued',
      format: report.format,
      source: query.source ?? null,
      severity: query.severity ?? null
    });
  }
);

// GET /patches/compliance/report/:id - Report status
complianceRoutes.get(
  '/compliance/report/:id',
  requireScope('organization', 'partner', 'system'),
  requireReportRead,
  async (c) => {
    const auth = c.get('auth');
    const reportId = c.req.param('id')!;

    const [report] = await db
      .select({
        id: patchComplianceReports.id,
        orgId: patchComplianceReports.orgId,
        status: patchComplianceReports.status,
        format: patchComplianceReports.format,
        source: patchComplianceReports.source,
        severity: patchComplianceReports.severity,
        summary: patchComplianceReports.summary,
        rowCount: patchComplianceReports.rowCount,
        errorMessage: patchComplianceReports.errorMessage,
        startedAt: patchComplianceReports.startedAt,
        completedAt: patchComplianceReports.completedAt,
        createdAt: patchComplianceReports.createdAt,
        outputPath: patchComplianceReports.outputPath,
        executionScopeVersion: patchComplianceReports.executionScopeVersion,
        executionScopeKind: patchComplianceReports.executionScopeKind,
        executionScopeSiteIds: patchComplianceReports.executionScopeSiteIds,
        executionScopeUserId: patchComplianceReports.executionScopeUserId,
        executionScopeFingerprint: patchComplianceReports.executionScopeFingerprint,
        executionScopeCapturedAt: patchComplianceReports.executionScopeCapturedAt,
        executionScopePrincipalKind: patchComplianceReports.executionScopePrincipalKind,
      })
      .from(patchComplianceReports)
      .where(eq(patchComplianceReports.id, reportId))
      .limit(1);

    if (!report) {
      return c.json({ error: 'Report not found' }, 404);
    }

    const authorityResult = await resolveRequestReportAuthority(
      auth,
      report.orgId,
      'read',
    );
    try {
      if (
        !authorityResult.ok
        || !isSiteScopeSubset(
          decodeSiteScope(
            report as unknown as PersistedSiteScopeColumns,
            report.orgId,
          ),
          authorityResult.authority.scope,
        )
      ) {
        return c.json({ error: 'Report not found' }, 404);
      }
    } catch {
      return c.json({ error: 'Report not found' }, 404);
    }

    const expired = isReportExpired(report);
    return c.json({
      data: {
        id: report.id,
        status: expired ? 'expired' : report.status,
        format: report.format,
        source: report.source,
        severity: report.severity,
        summary: report.summary,
        rowCount: report.rowCount,
        errorMessage: report.errorMessage,
        startedAt: report.startedAt,
        completedAt: report.completedAt,
        createdAt: report.createdAt,
        downloadUrl: report.outputPath && !expired
          ? `/api/v1/patches/compliance/report/${report.id}/download`
          : null
      }
    });
  }
);

// GET /patches/compliance/report/:id/download - Download completed report file
complianceRoutes.get(
  '/compliance/report/:id/download',
  requireScope('organization', 'partner', 'system'),
  requireReportExport,
  async (c) => {
    const auth = c.get('auth');
    const reportId = c.req.param('id')!;

    const [report] = await db
      .select({
        id: patchComplianceReports.id,
        orgId: patchComplianceReports.orgId,
        status: patchComplianceReports.status,
        format: patchComplianceReports.format,
        outputPath: patchComplianceReports.outputPath,
        completedAt: patchComplianceReports.completedAt,
        createdAt: patchComplianceReports.createdAt,
        executionScopeVersion: patchComplianceReports.executionScopeVersion,
        executionScopeKind: patchComplianceReports.executionScopeKind,
        executionScopeSiteIds: patchComplianceReports.executionScopeSiteIds,
        executionScopeUserId: patchComplianceReports.executionScopeUserId,
        executionScopeFingerprint: patchComplianceReports.executionScopeFingerprint,
        executionScopeCapturedAt: patchComplianceReports.executionScopeCapturedAt,
        executionScopePrincipalKind: patchComplianceReports.executionScopePrincipalKind,
      })
      .from(patchComplianceReports)
      .where(eq(patchComplianceReports.id, reportId))
      .limit(1);

    if (!report) {
      return c.json({ error: 'Report not found' }, 404);
    }

    const authorityResult = await resolveRequestReportAuthority(
      auth,
      report.orgId,
      'export',
    );
    try {
      if (
        !authorityResult.ok
        || !isSiteScopeSubset(
          decodeSiteScope(
            report as unknown as PersistedSiteScopeColumns,
            report.orgId,
          ),
          authorityResult.authority.scope,
        )
      ) {
        return c.json({ error: 'Report not found' }, 404);
      }
    } catch {
      return c.json({ error: 'Report not found' }, 404);
    }

    if (isReportExpired(report)) {
      return c.json({ error: 'This report has expired. Generate a new report to download it.' }, 410);
    }

    if (report.status !== 'completed') {
      return c.json({ error: 'Report is not ready for download' }, 409);
    }

    if (!report.outputPath) {
      return c.json({ error: 'Report output is unavailable' }, 404);
    }

    try {
      const file = await readFile(report.outputPath);
      const extension = report.format === 'pdf' ? 'pdf' : 'csv';
      const contentType = report.format === 'pdf' ? 'application/pdf' : 'text/csv; charset=utf-8';

      c.header('Content-Type', contentType);
      c.header('Content-Disposition', `attachment; filename=\"patch-compliance-${report.id}.${extension}\"`);
      c.header('Cache-Control', 'no-store');

      return c.body(file);
    } catch {
      return c.json({ error: 'Report file not found' }, 404);
    }
  }
);
