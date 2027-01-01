import { Hono } from 'hono';
import { eq, desc, inArray, and, sql, gte } from 'drizzle-orm';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { db, withDbTransaction } from '../../db';
import { readOwnPartnerAxisRows } from '../../db/partnerAxisRead';
import { patches, devicePatches, deviceCommands, users } from '../../db/schema';
import { readManualInstallApprovedPatchIds } from '../../services/patchManualDecisions';
import { authMiddleware, requireMfa, requireScope, requirePermission } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { getDeviceWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from './helpers';
import { deviceCommandsInCurrentOrg } from './commandOrgScope';
import { queueCommandForExecution } from '../../services/commandQueue';
import { isTenantInactiveRefusal, tenantInactiveRefusalResponse } from '../../services/tenantWorkEligibility';
import { writeRouteAudit } from '../../services/auditEvents';
import { resolvePartnerIdForOrg } from '../patches/helpers';
import { loadDevicePatchInstallState, type PatchInstallAttempt } from '../../services/patchInstallFailures';
import { EFFECTIVE_PATCH_CATEGORY_SQL, EFFECTIVE_PATCH_SEVERITY_SQL } from '../../services/patchSeverityOverlay';
import {
  EFFECTIVE_PATCH_DESCRIPTION_SQL,
  EFFECTIVE_PATCH_PACKAGE_ID_SQL,
  EFFECTIVE_PATCH_RELEASE_DATE_SQL,
  EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL,
  EFFECTIVE_PATCH_TITLE_SQL,
} from '../../services/patchReportedAttributes';
import { buildInstallPatchesPayload } from '../../services/patchOutcomes/installPayload';
import { loadDevicePatchApprovalView, type DevicePatchApprovalView } from '../../services/devicePatchApprovalView';
import { captureException } from '../../services/sentry';
import {
  buildRestorePointRequest,
  discardRestorePointRequest,
  linkRestorePointCommand,
  restorePointPayloadField,
} from '../../services/restorePointRequest';
import { compliancePercentWithImageTerm, providerVersionSchema, type DevicePatchApprovalEvaluation } from '@breeze/shared';
import { patchProviderKey } from '../../services/patchOutcomes/providerKey';
import { containerImageComplianceTerms } from '../../services/workloads/imageCompliance';
import { loadPatchScannedDevices } from '../../services/patchScanEvidence';

export const patchesRoutes = new Hono();

patchesRoutes.use('*', authMiddleware);

const installPatchesSchema = z.object({
  patchIds: z.array(z.string().guid()).min(1),
  /**
   * #14133: held versions the tech confirms for this one install (spec §8.2,
   * "getting past a hold once"). Each names a patch in `patchIds` and the
   * version the hold is on. Audited as `device.patch.install.held_override`;
   * the hold itself is unchanged.
   */
  confirmHeld: z.array(z.object({
    patchId: z.string().guid(),
    version: providerVersionSchema,
  })).max(50).optional(),
}).refine(
  (body) => (body.confirmHeld ?? []).every((c) => body.patchIds.includes(c.patchId)),
  { message: 'confirmHeld names a patch that is not in patchIds', path: ['confirmHeld'] },
);

const rollbackPatchParamsSchema = z.object({
  id: z.string().guid(),
  patchId: z.string().guid()
});

const patchHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
  type: z.enum(['install', 'scan', 'rollback', 'all']).default('all'),
  status: z.enum(['completed', 'failed', 'pending', 'timeout', 'all']).default('all'),
  completedAfter: z.string().datetime({ offset: true }).optional()
});

// #7637: `approvalView=0` skips the ring-aware approval evaluation. The web
// Patches tab's install poller (every 5 s, up to 30 min) sets it, so the poll
// does not open a second pooled connection per tick; see the GET route.
const devicePatchStatusQuerySchema = z.object({
  approvalView: z.enum(['0', '1']).optional()
});

const PATCH_COMMAND_TYPES = ['install_patches', 'patch_scan', 'rollback_patches', 'download_patches'] as const;
const LINUX_SOFTWARE_UPDATE_COMMAND_TYPE = 'software_update';

const TYPE_FILTER_MAP: Record<string, string[]> = {
  install: ['install_patches'],
  scan: ['patch_scan'],
  rollback: ['rollback_patches'],
  all: [...PATCH_COMMAND_TYPES]
};

function commandTypesForPatchHistory(type: string, osType?: string | null): string[] {
  const commandTypes = [...(TYPE_FILTER_MAP[type] ?? PATCH_COMMAND_TYPES)];
  const normalizedOsType = (osType ?? '').toLowerCase();
  if ((type === 'install' || type === 'all') && normalizedOsType === 'linux') {
    commandTypes.push(LINUX_SOFTWARE_UPDATE_COMMAND_TYPE);
  }
  return commandTypes;
}

/**
 * #7680: a Windows update that installed but needs a restart to finish stays
 * `IsInstalled=0` to Windows Update until the device restarts, so every scan in
 * between re-reports it as pending. When the latest install attempt said
 * "installed, restart required" and the device has not restarted since, the
 * row is installed-pending-restart, not an untouched pending patch.
 *
 * "Not restarted since" = the OS still reports a pending reboot (which
 * self-clears on the first post-reboot heartbeat) AND the last known boot,
 * when the agent reported uptime, is not after the install. After a restart a
 * patch the scan still offers did not finish installing, and reads as plain
 * pending again.
 */
function awaitingRestart(
  attempt: PatchInstallAttempt | undefined,
  device: { pendingReboot: boolean; lastSeenAt: Date | null; uptimeSeconds: number | null }
): { installedAt: string } | null {
  if (!attempt || attempt.outcome !== 'installed' || !attempt.rebootRequired) return null;
  if (!device.pendingReboot) return null;
  if (device.lastSeenAt && typeof device.uptimeSeconds === 'number') {
    const bootedAt = device.lastSeenAt.getTime() - device.uptimeSeconds * 1000;
    if (bootedAt > attempt.at.getTime()) return null;
  }
  return { installedAt: attempt.at.toISOString() };
}

/** Backstop cap on the agent-reported third-party scan failure reason (#12835). */
const MAX_THIRD_PARTY_SCAN_FAILURE_LENGTH = 200;

function safeParsePatchResult(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  const raw = result as Record<string, unknown>;

  // The agent sends {status, exitCode, stdout, error, durationMs} where stdout
  // is a JSON string containing the actual patch results (installedCount,
  // failedCount, results[], rebootRequired, etc.).  The UI expects those fields
  // directly on the result object, so we parse stdout and merge its contents up.
  let parsed: Record<string, unknown> | null = null;
  if (typeof raw.stdout === 'string') {
    try {
      const obj = JSON.parse(raw.stdout);
      if (obj && typeof obj === 'object') {
        parsed = obj as Record<string, unknown>;
      }
    } catch (parseErr) {
      // Log a warning when stdout looks like JSON but fails to parse
      if (raw.stdout && (raw.stdout as string).trimStart().startsWith('{')) {
        console.warn('[patches] Failed to parse agent stdout as JSON:', parseErr instanceof Error ? parseErr.message : parseErr);
      }
    }
  } else if (raw.stdout && typeof raw.stdout === 'object') {
    parsed = raw.stdout as Record<string, unknown>;
  }

  if (parsed) {
    // Merge patch-specific fields up to the top level so the UI can find them
    const { results, installedCount, failedCount, rebootRequired, success,
            rolledBackCount, pendingCount, scannedCount, ...rest } = parsed;
    if (results !== undefined) raw.results = results;
    if (installedCount !== undefined) raw.installedCount = installedCount;
    if (failedCount !== undefined) raw.failedCount = failedCount;
    if (rebootRequired !== undefined) raw.rebootRequired = rebootRequired;
    if (success !== undefined) raw.success = success;
    if (rolledBackCount !== undefined) raw.rolledBackCount = rolledBackCount;
    if (pendingCount !== undefined) raw.pendingCount = pendingCount;
    if (scannedCount !== undefined) raw.scannedCount = scannedCount;
    // Keep parsed stdout for debugging but don't overwrite merged fields
    raw.stdout = parsed;
  }

  // Map agent's "error" field to "errorMessage" which the UI expects
  if (raw.error && !raw.errorMessage) {
    raw.errorMessage = raw.error;
  }

  // Also map per-patch "error" → "errorMessage" in the results array
  if (Array.isArray(raw.results)) {
    for (const item of raw.results) {
      if (item && typeof item === 'object') {
        const patch = item as Record<string, unknown>;
        if (patch.error && !patch.errorMessage) {
          patch.errorMessage = patch.error;
        }
      }
    }
  }

  return raw;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringField(record: Record<string, unknown> | null, key: string): string {
  const value = record?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

function normalizePatchHistoryResult(
  commandType: string,
  payload: unknown,
  result: unknown,
  osType?: string | null
): unknown {
  const parsed = safeParsePatchResult(result);
  if (commandType !== LINUX_SOFTWARE_UPDATE_COMMAND_TYPE || (osType ?? '').toLowerCase() !== 'linux') {
    return parsed;
  }

  const raw = asRecord(parsed);
  if (!raw) return parsed;

  const stdout = asRecord(raw.stdout);
  if (stdout?.success !== true) {
    return parsed;
  }

  const payloadRecord = asRecord(payload);
  const name = stringField(stdout, 'name') || stringField(payloadRecord, 'name');
  if (!name) {
    return parsed;
  }

  const packageId = stringField(stdout, 'packageId');
  const version = stringField(stdout, 'version');
  return {
    ...raw,
    installedCount: 1,
    failedCount: 0,
    success: true,
    results: [
      {
        id: packageId || name,
        installId: packageId || name,
        name,
        title: name,
        source: 'linux',
        externalId: packageId || name,
        packageId: packageId || undefined,
        version: version || undefined,
        status: 'installed',
      }
    ]
  };
}

/**
 * Resolve which of the given patch IDs are manually approved for the partner:
 * the latest `patch_approvals` decision (approved vs rejected) wins, and a
 * ring-level decline newer than a blanket approval denies (#9485) — the shared
 * resolution in `services/patchManualDecisions.ts`.
 *
 * This is intentionally only the manual-approval gate. It does NOT consider
 * the device's effective patch ring or category/auto-approve rules — for the full
 * ring + category-aware evaluation see `services/patchEligibility.ts` (the GET route
 * below reports that verdict as `effectiveApproval` via `loadDevicePatchApprovalView`).
 *
 * Known limitation: because this gate is ring-agnostic, a patch that is
 * approved for ring A passes this gate for a device in ring B. Wiring the install
 * endpoint through the full evaluator (`resolveApprovedPatchesForDevice`) is a tracked
 * follow-up.
 */
// GET /devices/:id/patches/history - Get patch operation history for a device
patchesRoutes.get(
  '/:id/patches/history',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', patchHistoryQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const { limit, offset, type, status, completedAfter } = c.req.valid('query');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    const commandTypes = commandTypesForPatchHistory(type, device.osType);

    const conditions = [
      eq(deviceCommands.deviceId, deviceId),
      await deviceCommandsInCurrentOrg(device),
      inArray(deviceCommands.type, commandTypes)
    ];
    if (status !== 'all') {
      conditions.push(eq(deviceCommands.status, status));
    }
    if (completedAfter) {
      conditions.push(gte(deviceCommands.completedAt, new Date(completedAfter)));
    }
    const whereClause = and(...conditions);

    // Get total count
    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(deviceCommands)
      .where(whereClause);
    const total = Number(countResult[0]?.count ?? 0);

    // Get paginated results with user join
    const rows = await db
      .select({
        id: deviceCommands.id,
        type: deviceCommands.type,
        payload: deviceCommands.payload,
        status: deviceCommands.status,
        createdAt: deviceCommands.createdAt,
        completedAt: deviceCommands.completedAt,
        result: deviceCommands.result,
        createdBy: deviceCommands.createdBy,
        createdByEmail: users.email
      })
      .from(deviceCommands)
      .leftJoin(users, eq(deviceCommands.createdBy, users.id))
      .where(whereClause)
      .orderBy(desc(deviceCommands.createdAt), desc(deviceCommands.id))
      .limit(limit)
      .offset(offset);

    const history = rows.map((row) => ({
      id: row.id,
      type: row.type,
      status: row.status,
      createdAt: row.createdAt,
      completedAt: row.completedAt,
      result: normalizePatchHistoryResult(row.type, row.payload, row.result, device.osType),
      createdBy: row.createdBy,
      createdByEmail: row.createdByEmail
    }));

    return c.json({ history, total });
  }
);

// GET /devices/:id/patches - Get patch status for a device
patchesRoutes.get(
  '/:id/patches',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', devicePatchStatusQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const { approvalView: approvalViewParam } = c.req.valid('query');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    // Get all patches associated with this device
    const devicePatchList = await db
      .select({
        id: devicePatches.id,
        patchId: devicePatches.patchId,
        status: devicePatches.status,
        scope: devicePatches.scope,
        installedAt: devicePatches.installedAt,
        lastCheckedAt: devicePatches.lastCheckedAt,
        failureCount: devicePatches.failureCount,
        lastError: devicePatches.lastError,
        // Join patch details. Identity is this device's own report unless the
        // curated catalog names the row (patchReportedAttributes.ts).
        title: EFFECTIVE_PATCH_TITLE_SQL,
        externalId: patches.externalId,
        // This device's own report (patchReportedAttributes.ts), never
        // another tenant's.
        description: EFFECTIVE_PATCH_DESCRIPTION_SQL,
        // Effective values: shared trusted classification when known, else
        // this device's own reported severity/category — see
        // services/patchSeverityOverlay.ts. Scoped by the deviceId WHERE
        // below, so this can never surface another tenant's report.
        severity: EFFECTIVE_PATCH_SEVERITY_SQL,
        category: EFFECTIVE_PATCH_CATEGORY_SQL,
        source: patches.source,
        packageId: EFFECTIVE_PATCH_PACKAGE_ID_SQL,
        releaseDate: EFFECTIVE_PATCH_RELEASE_DATE_SQL,
        requiresReboot: EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL
      })
      .from(devicePatches)
      .innerJoin(patches, eq(devicePatches.patchId, patches.id))
      .where(eq(devicePatches.deviceId, deviceId))
      .orderBy(desc(devicePatches.lastCheckedAt));

    const lastPatchScanRows = await db
      .select({
        status: deviceCommands.status,
        createdAt: deviceCommands.createdAt,
        completedAt: deviceCommands.completedAt,
        result: deviceCommands.result,
      })
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.deviceId, deviceId),
          await deviceCommandsInCurrentOrg(device),
          eq(deviceCommands.type, 'patch_scan'),
          inArray(deviceCommands.status, ['completed', 'failed', 'timeout'])
        )
      )
      .orderBy(desc(sql`coalesce(${deviceCommands.completedAt}, ${deviceCommands.createdAt})`))
      .limit(1);

    const lastPatchScan = lastPatchScanRows[0] ?? null;
    // The newest of the last requested scan and the last full report the agent
    // sent, on its schedule too. The status goes with the time: a stored report is
    // a completed scan. The per-user and third-party notes below stay those of the
    // last requested scan, because a report does not say why a source is missing.
    const lastRequestedScanAt = lastPatchScan?.completedAt ?? lastPatchScan?.createdAt ?? null;
    const reportedScanAt = device.lastPatchScanAt ?? null;
    const reportIsNewest = reportedScanAt !== null
      && (lastRequestedScanAt === null || reportedScanAt.getTime() > lastRequestedScanAt.getTime());

    // #2727 — did the last scan cover per-user installs?
    //
    // The stored command result is the agent's ENVELOPE
    // ({status, exitCode, stdout, ...}) with the handler's payload sitting in
    // `stdout` as a JSON *string* (tools.NewSuccessResult). Reading
    // `result.userScopeScanned` directly would therefore always be undefined —
    // go through safeParsePatchResult, the same unwrapping this file already
    // uses for pendingCount et al.
    //
    // null (not false) when the field is absent: an older agent, a non-Windows
    // device, or one with no winget provider has not told us it failed to scan
    // per-user apps — it has told us nothing. Only an explicit false means
    // "tried and could not", which is what the UI notes.
    let lastPatchScanUserScopeScanned: boolean | null = null;
    let lastPatchScanUserScopeSkipReason: string | null = null;
    let lastPatchScanThirdPartyFailure: string | null = null;
    const lastPatchScanResult = asRecord(safeParsePatchResult(lastPatchScan?.result));
    if (lastPatchScanResult) {
      const scanPayload = asRecord(lastPatchScanResult.stdout) ?? lastPatchScanResult;
      if (typeof scanPayload.userScopeScanned === 'boolean') {
        lastPatchScanUserScopeScanned = scanPayload.userScopeScanned;
      }
      if (typeof scanPayload.userScopeSkipReason === 'string') {
        lastPatchScanUserScopeSkipReason = scanPayload.userScopeSkipReason;
      }
      // #12835 — the SYSTEM machine-scope winget pass failed, so the third-party
      // list is "not looked at", not "clean". The agent sends a short sanitized
      // reason on completed and failed scans alike; capped here as a backstop.
      if (typeof scanPayload.thirdPartyScanFailure === 'string') {
        const reason = scanPayload.thirdPartyScanFailure.trim().slice(0, MAX_THIRD_PARTY_SCAN_FAILURE_LENGTH);
        if (reason) lastPatchScanThirdPartyFailure = reason;
      }
    }
    const patchIds = [...new Set(devicePatchList.map((patch) => patch.patchId))];
    // Derive the partner from the device's org. If the lookup returns null (no partner
    // found), treat the approved set as empty — all patches are unapproved (fail-safe).
    const partnerId = await resolvePartnerIdForOrg(device.orgId);
    const approvedPatchIds = partnerId
      ? await readManualInstallApprovedPatchIds(partnerId, patchIds)
      : new Set<string>();

    // #7625: the ring-aware verdict — what the scheduled job would decide for
    // each outstanding patch (manual / ring auto-approved / deferred until a
    // date / needs approval / excluded by policy). Additive: `approvalStatus`
    // keeps its manual-only meaning; the Install action below takes a patch
    // that either of the two approves. The evaluator reads partner-axis tables (patch_policies,
    // patch_approvals); #7647 gave both an own-partner SELECT branch, so it
    // runs in THIS request's connection — no second pooled connection, which
    // was the hold-and-wait shape behind the 09-22 pool deadlock.
    // readOwnPartnerAxisRows only escapes for a context that cannot see the
    // device-org's partner (none here unless the org is partner-less, which
    // the evaluator short-circuits anyway). deviceId/orgId are server-derived
    // from the access-checked device. A failure degrades to
    // `available: false` (the tab falls back to approvalStatus) rather than
    // failing the whole patch list. `approvalView=0` (install poller) still
    // skips the evaluation; skipped → both fields null and the web tab keeps
    // its last-known badges.
    let approvalView: DevicePatchApprovalView | null = null;
    let approvalEvaluation: DevicePatchApprovalEvaluation | null = null;
    if (approvalViewParam !== '0' && devicePatchList.some((p) => p.status === 'pending')) {
      try {
        const evaluate = () => loadDevicePatchApprovalView(deviceId, device.orgId);
        // Savepoint: the catch below survives a failed read, and the install
        // state read after it runs on this same transaction (#11225).
        approvalView = await withDbTransaction(() => (partnerId
          ? readOwnPartnerAxisRows(partnerId, evaluate)
          // Partner-less org: the evaluator reads no partner-axis rows (it
          // stops at the org's missing partner), so the request context suffices.
          : evaluate()));
        approvalEvaluation = approvalView.evaluation;
        // A pending row the evaluator did not classify (status changed between
        // the two reads, or an org with no partner) keeps the manual-only
        // badge. Say so in the log rather than leaving it unexplained.
        const unclassified = devicePatchList.filter(
          (p) => p.status === 'pending' && !approvalView!.byPatchId.has(p.patchId)
        ).length;
        if (unclassified > 0) {
          console.warn(
            `[devices/patches] device ${deviceId}: ${unclassified} pending patch(es) got no ring-aware approval state; showing manual approval status for them`
          );
        }
      } catch (err) {
        console.error(`[devices/patches] ring-aware approval evaluation failed for device ${deviceId}:`, err);
        captureException(err, c, { operation: 'devicePatchApprovalView', deviceId, orgId: device.orgId });
        approvalEvaluation = { available: false, ring: null };
      }
    }
    const effectiveApprovalFor = (patchId: string) => approvalView?.byPatchId.get(patchId) ?? null;

    // #4223: surface the latest failed install attempt (and its reason, e.g.
    // the agent's battery preflight) on each outstanding patch, so the tab no
    // longer reads "Pending approval" for a patch whose install actually failed.
    // #7680: per-device installs (this route's own Install button) count as
    // attempts too, and a patch whose latest install succeeded but needs a
    // restart reads as awaiting restart rather than plain pending.
    const { failures: installFailures, latestByPatch } = await loadDevicePatchInstallState(
      deviceId,
      devicePatchList.filter((p) => p.status === 'pending').map((p) => p.patchId)
    );
    const awaitingRestartFor = (patchId: string) =>
      awaitingRestart(latestByPatch.get(patchId), device);

    // Separate actionable pending updates from stale missing records.
    const pending = devicePatchList
      .filter(p => p.status === 'pending')
      .map(p => ({
        id: p.patchId,
        name: p.title,
        title: p.title,
        externalId: p.externalId,
        packageId: p.packageId,
        description: p.description,
        severity: p.severity,
        status: p.status,
        releaseDate: p.releaseDate,
        category: p.category,
        source: p.source,
        requiresReboot: p.requiresReboot,
        scope: p.scope,
        approvalStatus: approvedPatchIds.has(p.patchId) ? 'approved' : 'pending',
        effectiveApproval: effectiveApprovalFor(p.patchId),
        installFailure: installFailures.get(p.patchId) ?? null,
        awaitingRestart: awaitingRestartFor(p.patchId)
      }));

    const missing = devicePatchList
      .filter(p => p.status === 'missing')
      .map(p => ({
        id: p.patchId,
        name: p.title,
        title: p.title,
        externalId: p.externalId,
        packageId: p.packageId,
        description: p.description,
        severity: p.severity,
        status: p.status,
        releaseDate: p.releaseDate,
        category: p.category,
        source: p.source,
        requiresReboot: p.requiresReboot,
        scope: p.scope,
        approvalStatus: approvedPatchIds.has(p.patchId) ? 'approved' : 'pending'
      }));

    const installed = devicePatchList
      .filter(p => p.status === 'installed' && p.source !== 'linux')
      .map(p => ({
        id: p.patchId,
        name: p.title,
        title: p.title,
        externalId: p.externalId,
        packageId: p.packageId,
        description: p.description,
        severity: p.severity,
        status: p.status,
        installedAt: p.installedAt,
        category: p.category,
        source: p.source,
        scope: p.scope,
        approvalStatus: approvedPatchIds.has(p.patchId) ? 'approved' : 'pending'
      }));

    const failed = devicePatchList
      .filter(p => p.status === 'failed')
      .map(p => ({
        id: p.patchId,
        name: p.title,
        title: p.title,
        externalId: p.externalId,
        description: p.description,
        severity: p.severity,
        status: p.status,
        lastError: p.lastError,
        failureCount: p.failureCount
      }));

    // W06 (#8195): stale container images count as pending items, current
    // ones as installed items; unknowns stay out of the ratio and are only
    // reported. A device with no workload rows gets exactly the old number
    // and no `containerImages` key.
    const imageTerms = (await containerImageComplianceTerms({ deviceIds: [deviceId] })).get(deviceId) ?? null;
    const total = pending.length + installed.length;
    // Neither a patch row, a scan that proves something (the rule of the fleet
    // pages) nor an image that was compared: nothing was measured, so there is
    // no percentage.
    const measured = devicePatchList.length > 0
      || (imageTerms !== null && imageTerms.stale + imageTerms.current > 0)
      || (await loadPatchScannedDevices([deviceId])).has(deviceId);
    const compliancePercent = measured ? compliancePercentWithImageTerm(installed.length, total, imageTerms) : null;

    return c.json({
      data: {
        compliancePercent,
        lastPatchScanAt: reportIsNewest ? reportedScanAt : lastRequestedScanAt,
        lastPatchScanStatus: reportIsNewest ? 'completed' : lastPatchScan?.status ?? null,
        lastPatchScanUserScopeScanned,
        lastPatchScanUserScopeSkipReason,
        lastPatchScanThirdPartyFailure,
        approvalEvaluation,
        pending,
        missing,
        installed,
        failed,
        patches: devicePatchList.map(p => ({
          id: p.patchId,
          name: p.title,
          title: p.title,
          externalId: p.externalId,
          packageId: p.packageId,
          description: p.description,
          severity: p.severity,
          status: p.status,
          releaseDate: p.releaseDate,
          installedAt: p.installedAt,
          source: p.source,
          approvalStatus: approvedPatchIds.has(p.patchId) ? 'approved' : 'pending',
          effectiveApproval: p.status === 'pending' ? effectiveApprovalFor(p.patchId) : null
        })),
        ...(imageTerms ? { containerImages: imageTerms } : {})
      }
    });
  }
);

// POST /devices/:id/patches/install - Queue patch install command for a device
patchesRoutes.post(
  '/:id/patches/install',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', installPatchesSchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const data = c.req.valid('json');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    const observedPatchRefs = await db
      .select({
        id: patches.id,
        source: patches.source,
        externalId: patches.externalId,
        // Only the package id THIS device reported: the agent prefers it over
        // the external id when it resolves what to install.
        packageId: devicePatches.reportedPackageId,
        title: EFFECTIVE_PATCH_TITLE_SQL,
        // This device's own category (the agent skips a restore point when
        // every update is a definitions update), never another tenant's.
        category: EFFECTIVE_PATCH_CATEGORY_SQL,
        // THIS device's own reported version (#14129), sent as
        // `expectedVersion` on a winget ref for the record only. Never the
        // shared row's version: null when this device reported none.
        expectedVersion: devicePatches.availableVersion,
        scope: devicePatches.scope
      })
      .from(devicePatches)
      .innerJoin(patches, eq(devicePatches.patchId, patches.id))
      .where(and(
        eq(devicePatches.deviceId, deviceId),
        eq(devicePatches.status, 'pending'),
        inArray(patches.id, data.patchIds)
      ));

    // `patches.externalId` is the device-observed Windows Update identity: the
    // agent reports the KB article when Windows exposes one and the raw WUA
    // UpdateID otherwise (driver and feature updates carry no KBArticleIDs).
    // The package id sent is only the one THIS device reported for the row
    // (`device_patches.reported_package_id`), never the shared catalog's,
    // which another tenant's device may have set; no curated source supplies
    // one. A device that reported none is sent none, and the agent resolves
    // the row's external id instead: for package managers that is the
    // provider-qualified id itself ("winget:<id>", "homebrew:<name>", ...),
    // the same key every device reporting this row sent. Microsoft rows send
    // none at all: WUA resolves the observed externalId, which matches both a
    // KB article and an exact UpdateID.
    // `scope` gates the request below; it is not part of the command payload.
    const patchRefs = observedPatchRefs.map(({ scope: _scope, expectedVersion: _expectedVersion, ...patch }) =>
      patch.source === 'microsoft' ? { ...patch, packageId: null } : patch
    );
    const expectedVersionByPatchId = new Map(
      observedPatchRefs.map((patch) => [patch.id, patch.expectedVersion ?? null])
    );

    if (patchRefs.length === 0) {
      return c.json({ error: 'No matching patches found' }, 404);
    }
    const foundPatchIds = new Set(patchRefs.map((patch) => patch.id));
    const missingPatchIds = data.patchIds.filter((patchId) => !foundPatchIds.has(patchId));
    if (missingPatchIds.length > 0) {
      return c.json({
        error: 'Some patches were not found',
        missingPatchIds
      }, 404);
    }

    // #10249: a per-user WinGet install (#2727) cannot be applied by the
    // SYSTEM agent — it fails the command, or after an agent restart installs
    // a second, machine-wide copy. The web UI already disables Install for
    // these rows; refuse a direct request too, with the same 409 shape as an
    // unapproved id so the whole batch is rejected rather than half-queued.
    const userScopePatchIds = observedPatchRefs
      .filter((patch) => patch.scope === 'user')
      .map((patch) => patch.id);
    if (userScopePatchIds.length > 0) {
      return c.json({
        error: 'Per-user (user scope) patches cannot be installed by the agent',
        userScopePatchIds
      }, 409);
    }

    // Derive the partner from the device's org. If null (no partner found), approved
    // set is empty — all patches are treated as unapproved and installs are BLOCKED
    // (fail-safe: an orphaned org cannot install any patches).
    const partnerId = await resolvePartnerIdForOrg(device.orgId);
    const approvedPatchIds = partnerId
      ? await readManualInstallApprovedPatchIds(partnerId, data.patchIds)
      : new Set<string>();
    // What nobody approved by hand still installs when the device's own update
    // ring approves it now: the evaluation of the scheduled run, which keeps
    // deferred, declined, held and excluded patches out (#15180).
    let ringApprovedPatchIds: string[] = [];
    const undecidedPatchIds = data.patchIds.filter((patchId) => !approvedPatchIds.has(patchId));
    if (partnerId && undecidedPatchIds.length > 0) {
      try {
        const { byPatchId } = await withDbTransaction(() =>
          readOwnPartnerAxisRows(partnerId, () => loadDevicePatchApprovalView(deviceId, device.orgId)));
        ringApprovedPatchIds = undecidedPatchIds.filter((patchId) => byPatchId.get(patchId)?.state === 'auto_approved');
      } catch (err) {
        console.error(`[devices/patches] update ring evaluation failed for an install on device ${deviceId}:`, err);
        captureException(err, c, { operation: 'devicePatchInstallApproval', deviceId, orgId: device.orgId });
        return c.json({ error: 'Failed to evaluate the update ring of this device' }, 503);
      }
    }
    const ringApproved = new Set(ringApprovedPatchIds);
    const unapprovedPatchIds = undecidedPatchIds.filter((patchId) => !ringApproved.has(patchId));
    if (unapprovedPatchIds.length > 0) {
      return c.json({
        error: 'Only approved patches can be installed',
        unapprovedPatchIds
      }, 409);
    }

    // #4609 W05: the System Restore checkpoint decision for this install,
    // through the same chokepoint as scheduled patch jobs. Null (no policy,
    // non-Windows) leaves the payload exactly as before; `category` travels
    // only alongside a stamped block (the agent's definitions-only skip).
    let restorePoint;
    try {
      restorePoint = await buildRestorePointRequest({
        deviceId,
        orgId: device.orgId,
        osType: device.osType,
        trigger: 'patch',
        label: `install ${data.patchIds.length} update${data.patchIds.length === 1 ? '' : 's'}`,
      });
    } catch (err) {
      console.error('[devices/patches] System Restore checkpoint policy resolution failed', {
        deviceId,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err);
      return c.json({ error: 'Failed to resolve the System Restore checkpoint policy' }, 503);
    }

    // #14129: one payload builder for every install_patches creator. It adds
    // the winget package id, expected version and restore flag, and the
    // outcome verification flag only for an agent that can verify.
    const decision = await buildInstallPatchesPayload({
      orgId: device.orgId,
      agentVersion: device.agentVersion ?? null,
      refs: patchRefs.map(({ id, category, ...ref }) => ({
        ...ref,
        patchId: id,
        ...(restorePoint ? { category } : {}),
        expectedVersion: expectedVersionByPatchId.get(id) ?? null,
      })),
      base: {
        patchIds: data.patchIds,
        ...restorePointPayloadField(restorePoint)
      },
      // A tech's install sits outside any ring: both switches take their
      // defaults (spec §8.5), so automatic holds count and a removed app is restored.
      confirmedHeld: data.confirmHeld,
    });
    if (!decision.ok) {
      // #14133: a held version (or an agent too old to check holds for a
      // package that has them). The whole install is refused, like an
      // unapproved id; the tech can confirm a held version and resubmit.
      await discardRestorePointRequest(restorePoint);
      const code = decision.refused.some((r) => r.reason === 'held_version')
        ? 'held_version'
        : 'agent_too_old_for_held_package';
      return c.json({
        error: code === 'held_version'
          ? 'A version of a package in this install is held'
          : 'This device\'s agent is too old to check held versions for a package in this install',
        code,
        held: decision.refused.map((r) => ({
          patchId: r.patchId,
          // #14627: only a `held_version` item can be confirmed.
          reason: r.reason,
          packageId: r.packageId,
          version: r.version,
          reasonCode: r.reasonCode,
          origin: r.origin,
          expiresAt: r.expiresAt,
        })),
      }, 409);
    }

    const queued = await queueCommandForExecution(
      deviceId,
      'install_patches',
      decision.payload,
      {
        userId: auth.user.id,
        preferHeartbeat: false
      }
    );

    if (!queued.command) {
      await discardRestorePointRequest(restorePoint);
      if (isTenantInactiveRefusal(queued)) return tenantInactiveRefusalResponse(c);
      return c.json({ error: queued.error || 'Failed to queue install_patches command' }, 503);
    }

    const command = queued.command;
    await linkRestorePointCommand(restorePoint, command.id);

    const patchNames = patchRefs.map(p => p.title).filter(Boolean);

    // #14133: a held version let through on the tech's confirmation.
    const confirmedHeld = Array.isArray(decision.payload.confirmedHeld)
      ? (decision.payload.confirmedHeld as Array<{ patchId: string; version: string }>)
      : [];
    if (confirmedHeld.length > 0) {
      const refById = new Map(patchRefs.map((p) => [p.id, p]));
      writeRouteAudit(c, {
        orgId: device.orgId,
        action: 'device.patch.install.held_override',
        resourceType: 'device',
        resourceId: deviceId,
        resourceName: device.hostname,
        details: {
          commandId: command.id,
          overrides: confirmedHeld.map((o) => {
            const ref = refById.get(o.patchId);
            const key = ref ? patchProviderKey({ source: ref.source, externalId: ref.externalId }) : null;
            return { patchId: o.patchId, packageId: key?.packageId ?? null, version: o.version };
          }),
        },
      });
    }

    writeRouteAudit(c, {
      orgId: device.orgId,
      action: 'device.patch.install.queue',
      resourceType: 'device',
      resourceId: deviceId,
      resourceName: device.hostname,
      details: {
        commandId: command.id,
        commandStatus: command.status,
        patchCount: data.patchIds.length,
        patchNames,
        ...(ringApprovedPatchIds.length > 0 ? { ringApprovedPatchIds } : {})
      }
    });

    return c.json({
      success: true,
      commandId: command.id,
      commandStatus: command.status,
      patchCount: data.patchIds.length,
      patchNames
    });
  }
);

// POST /devices/:id/patches/:patchId/rollback - Queue patch rollback command for a device
patchesRoutes.post(
  '/:id/patches/:patchId/rollback',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('param', rollbackPatchParamsSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id: deviceId, patchId } = c.req.valid('param');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    // Bind the rollback target to THIS device's own `installed` observation,
    // mirroring how install binds to `pending` (#5561). `patches` is
    // a global catalog shared across tenants, so an id alone must never select
    // what gets removed from a device. `packageId` is deliberately not
    // forwarded: the agent resolves rollbacks against its own installed set.
    const [patch] = await db
      .select({
        id: patches.id,
        source: patches.source,
        externalId: patches.externalId,
        title: EFFECTIVE_PATCH_TITLE_SQL
      })
      .from(devicePatches)
      .innerJoin(patches, eq(devicePatches.patchId, patches.id))
      .where(and(
        eq(devicePatches.deviceId, deviceId),
        eq(devicePatches.status, 'installed'),
        eq(patches.id, patchId)
      ))
      .limit(1);

    if (!patch) {
      return c.json({ error: 'Patch is not installed on this device' }, 404);
    }

    const queued = await queueCommandForExecution(
      deviceId,
      'rollback_patches',
      {
        patchIds: [patchId],
        patches: [patch]
      },
      {
        userId: auth.user.id,
        preferHeartbeat: false
      }
    );

    if (!queued.command) {
      if (isTenantInactiveRefusal(queued)) return tenantInactiveRefusalResponse(c);
      return c.json({ error: queued.error || 'Failed to queue rollback_patches command' }, 503);
    }

    const command = queued.command;

    writeRouteAudit(c, {
      orgId: device.orgId,
      action: 'device.patch.rollback.queue',
      resourceType: 'device',
      resourceId: deviceId,
      resourceName: device.hostname,
      details: {
        commandId: command.id,
        commandStatus: command.status,
        patchId
      }
    });

    return c.json({
      success: true,
      commandId: command.id,
      commandStatus: command.status,
      patchId
    });
  }
);
