import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { devices, maintenanceWindows, organizations } from '../db/schema';
import { asc, eq, sql } from 'drizzle-orm';
import {
  resolveMaintenanceConfigForDevice,
  isInMaintenanceWindow,
} from './featureConfigResolver';
import { auditRefusedExecutionGroups, type ExecutionTargetScan } from './executionTargetGating';
import { executionGroupsForDevice } from './executionGroupMembers';
import type { MaintenanceWindowTarget } from './maintenanceSiteScope';

// ============================================
// Types
// ============================================

/** What an open standalone window does for a device it covers. It never suppresses work (#15483). */
export type StandaloneWindowUse =
  /** A software deployment can have the window as its schedule. */
  | 'software_deployment_schedule'
  /** An AI agent that respects maintenance windows starts no run on a covered device. */
  | 'ai_agent_run_hold';

/** A standalone window that is open now and covers the device. */
export interface ActiveStandaloneWindow {
  id: string;
  name: string;
  /** Owner organization (null for a partner-wide window) and targets: for access checks, not for a response. */
  target: MaintenanceWindowTarget;
  /** Set for a partner-wide window. */
  partnerId: string | null;
  startTime: Date;
  endTime: Date;
  usedFor: StandaloneWindowUse[];
}

export interface DeviceMaintenanceStatus {
  /** A window covers the device now. Read the suppress flags for its effect. */
  active: boolean;
  source: 'config_policy' | 'standalone' | 'none';
  suppressAlerts: boolean;
  suppressPatching: boolean;
  suppressAutomations: boolean;
  suppressScripts: boolean;
  /** Only with source `standalone`; not looked up while a policy window is active. */
  standaloneWindows?: ActiveStandaloneWindow[];
}

/**
 * The warning for a standalone window that is saved with a suppress option on:
 * no alert, patch, automation or script gate reads these columns (#15483).
 * Empty when every option is off.
 */
export function standaloneSuppressionWarnings(
  window: Pick<
    typeof maintenanceWindows.$inferSelect,
    'suppressAlerts' | 'suppressPatching' | 'suppressAutomations' | 'suppressScripts'
  >,
): string[] {
  const on = (['suppressAlerts', 'suppressPatching', 'suppressAutomations', 'suppressScripts'] as const)
    .filter((option) => window[option]);
  if (on.length === 0) return [];
  return [
    `${on.join(', ')} ${on.length === 1 ? 'has' : 'have'} no effect on a standalone maintenance window. `
    + 'To suppress alerts, patching, automations or scripts, use the maintenance window of a configuration policy.',
  ];
}

// ============================================
// Unified Maintenance Check
// ============================================

/**
 * Determines whether a device is currently in a maintenance window.
 *
 * Resolution order:
 *   1. Configuration Policy maintenance settings (hierarchy-resolved)
 *   2. Standalone maintenance windows (legacy `maintenance_windows` table)
 *
 * The first source that yields an active window wins. Only a policy window
 * suppresses anything: the alert, patch, automation and script gates read no
 * standalone window, so one is reported with every suppress flag off,
 * whatever its stored options say (#15483).
 *
 * Runs its reads in a SHORT system-context block: callers include org-scoped
 * request paths (GET /maintenance/device/:deviceId/status), whose RLS context
 * cannot see partner-wide windows/config policies (org_id NULL, #2131) — the
 * answer would silently be wrong for them. The lookup is anchored to a
 * deviceId the ROUTE has already authorized, so there is no tenant pivot;
 * same pattern as the agent heartbeat probe config and commands.ts.
 *
 * A caller that checks many devices in one request passes one `scan` for all
 * of them (`ExecutionTargetScan`: one per request, never shared), so a group
 * read whole for the device-group gate is read once, not once per device.
 */
export async function isDeviceInMaintenance(
  deviceId: string,
  options: { scan?: ExecutionTargetScan } = {},
): Promise<DeviceMaintenanceStatus> {
  const inactive: DeviceMaintenanceStatus = {
    active: false,
    source: 'none',
    suppressAlerts: false,
    suppressPatching: false,
    suppressAutomations: false,
    suppressScripts: false,
  };

  return runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      // ---- 1. Try config policy path ----
      const cpSettings = await resolveMaintenanceConfigForDevice(deviceId);
      if (cpSettings) {
        const status = isInMaintenanceWindow(cpSettings);
        if (status.active) {
          return {
            active: true,
            source: 'config_policy' as const,
            suppressAlerts: status.suppressAlerts,
            suppressPatching: status.suppressPatching,
            suppressAutomations: status.suppressAutomations,
            suppressScripts: status.suppressScripts,
          };
        }
        // Config policy exists but window is not currently active — still fall
        // through, to report a standalone window that covers the device.
      }

      // ---- 2. Fall back to standalone maintenance windows ----
      const standaloneWindows = await activeStandaloneWindows(deviceId, options.scan);
      if (standaloneWindows.length > 0) {
        return { ...inactive, active: true, source: 'standalone' as const, standaloneWindows };
      }

      return inactive;
    })
  );
}

// ============================================
// Standalone Maintenance Window Check
// ============================================

/**
 * What uses this window for this device. Both readers take only a `scheduled` window:
 * - `jobs/softwareDeploymentScheduler.ts`: one of the deployment's own
 *   organization, never a partner-wide one;
 * - `deploymentEngine.isDeviceInMaintenanceWindow` (AI agent admission): one
 *   that names the device, its site or one of its STORED groups, whatever the
 *   target type, so not one that is only for all devices.
 */
function standaloneWindowUses(
  window: Pick<typeof maintenanceWindows.$inferSelect, 'orgId' | 'status' | 'deviceIds' | 'siteIds' | 'groupIds'>,
  device: { id: string; siteId: string; storedGroupIds: readonly string[] },
): StandaloneWindowUse[] {
  if (window.status !== 'scheduled') return [];
  const uses: StandaloneWindowUse[] = [];
  if (window.orgId !== null) uses.push('software_deployment_schedule');
  if (
    window.deviceIds?.includes(device.id)
    || window.siteIds?.includes(device.siteId)
    || window.groupIds?.some((id) => device.storedGroupIds.includes(id))
  ) {
    uses.push('ai_agent_run_hold');
  }
  return uses;
}

/**
 * The windows of the legacy `maintenance_windows` table that are open now and
 * cover the device, the one that started first first.
 */
async function activeStandaloneWindows(
  deviceId: string,
  scan?: ExecutionTargetScan,
): Promise<ActiveStandaloneWindow[]> {
  // Bound as an ISO string: raw sql`` params skip Drizzle's column-type
  // mapping, and postgres.js cannot serialize a bare Date instance there.
  const now = new Date().toISOString();

  // Load device org/site
  const [device] = await db
    .select({
      orgId: devices.orgId,
      siteId: devices.siteId,
    })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);

  if (!device) {
    return [];
  }

  // Field-provenance tiering — a window must not be reachable by a device that
  // self-selected into a group via an agent-reported filter field. So a window
  // matches by the device's execution groups from the shared member reader (contract C5,
  // `executionGroupMembers.ts`), same as the other execution paths.
  const { executionGroupIds: groupIds, storedGroupIds, refusedGroups } = await executionGroupsForDevice(deviceId, { scope: 'device', ...(scan ? { scan } : {}) });
  if (refusedGroups.length > 0) {
    auditRefusedExecutionGroups(device.orgId, 'maintenance_window.execution_target_refused_agent_reported_fields', refusedGroups);
  }

  // Ownership is dual-axis (#2131): the device's own org's windows OR
  // partner-wide windows (org_id NULL) owned by the device org's partner.
  // The partner id is resolved in a separate query and bound as a plain
  // value — a parameterized scalar subquery trips the postgres.js
  // ParameterDescription bug (same class as the nested-EXISTS RLS issue).
  const [orgRow] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, device.orgId))
    .limit(1);
  const ownershipPredicate = orgRow?.partnerId
    ? sql`(${maintenanceWindows.orgId} = ${device.orgId} OR (${maintenanceWindows.orgId} IS NULL AND ${maintenanceWindows.partnerId} = ${orgRow.partnerId}))`
    : sql`${maintenanceWindows.orgId} = ${device.orgId}`;

  // Query for active standalone windows matching this device
  const activeWindows = await db
    .select({
      id: maintenanceWindows.id,
      name: maintenanceWindows.name,
      orgId: maintenanceWindows.orgId,
      partnerId: maintenanceWindows.partnerId,
      status: maintenanceWindows.status,
      startTime: maintenanceWindows.startTime,
      endTime: maintenanceWindows.endTime,
      targetType: maintenanceWindows.targetType,
      siteIds: maintenanceWindows.siteIds,
      groupIds: maintenanceWindows.groupIds,
      deviceIds: maintenanceWindows.deviceIds,
    })
    .from(maintenanceWindows)
    .where(
      sql`${ownershipPredicate}
        AND ${maintenanceWindows.status} IN ('scheduled', 'active')
        AND ${maintenanceWindows.startTime} <= ${now}
        AND ${maintenanceWindows.endTime} >= ${now}
        AND (
          ${maintenanceWindows.targetType} = 'all'
          OR ${maintenanceWindows.deviceIds} && ARRAY[${deviceId}]::uuid[]
          OR ${maintenanceWindows.siteIds} && ARRAY[${device.siteId}]::uuid[]
          OR ${maintenanceWindows.groupIds} && ${
        groupIds.length > 0
          ? sql`ARRAY[${sql.join(
              groupIds.map((id) => sql`${id}`),
              sql`, `
            )}]::uuid[]`
          : sql`'{}'::uuid[]`
      }
        )`
    )
    .orderBy(asc(maintenanceWindows.startTime), asc(maintenanceWindows.id));

  return activeWindows.map((window) => ({
    id: window.id,
    name: window.name,
    target: {
      orgId: window.orgId,
      targetType: window.targetType,
      siteIds: window.siteIds,
      groupIds: window.groupIds,
      deviceIds: window.deviceIds,
    },
    partnerId: window.partnerId,
    startTime: window.startTime,
    endTime: window.endTime,
    usedFor: standaloneWindowUses(window, { id: deviceId, siteId: device.siteId, storedGroupIds }),
  }));
}
