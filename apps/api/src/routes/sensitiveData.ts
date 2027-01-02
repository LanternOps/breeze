import { createHash } from 'crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { utf8MaxBytes } from '@breeze/shared';
import { zValidator } from '../lib/validation';
import { and, desc, eq, gte, ilike, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import { db, runAfterDbContextCommit } from '../db';
import {
  devices,
  organizations,
  sensitiveDataFindings,
  sensitiveDataPolicies,
  sensitiveDataScans
} from '../db/schema';
import { authMiddleware, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
} from '../services/partnerWideAccess';
import { getPagination } from '../utils/pagination';
import { escapeLike } from '../utils/sql';
import { deviceSearchCondition } from './devices/searchFilter';
import { CommandTypes, queueCommand } from '../services/commandQueue';
import { enqueueSensitiveDataScan } from '../jobs/sensitiveDataJobs';
import { publishEvent } from '../services/eventBus';
import { resolveSensitiveDataKeySelection } from '../services/sensitiveDataKeys';
import { canAccessSite, hasPermission, PERMISSIONS, type UserPermissions } from '../services/permissions';
import {
  captureSensitiveDataAuthority,
  EMPTY_SENSITIVE_DATA_AUTHORITY,
  type SensitiveDataAuthorityValues,
  type SensitiveDataPolicyOwner,
} from '../services/sensitiveDataPolicyAuthority';
import { writeRouteAudit } from '../services/auditEvents';
import { refusesScheduleTimeZone, scheduleTimeZoneErrorBody, withTrimmedTimeZone } from '../services/scheduleTimeZone';
import { captureException } from '../services/sentry';
import {
  recordSensitiveDataRemediationDecision,
  recordSensitiveDataScanQueued
} from './metrics';

import { notHoldingOrgCondition } from '../services/unassignedPool/selectorPredicate';
export const sensitiveDataRoutes = new Hono();

/**
 * Adds the dispatch jobs for manual scans once the request transaction
 * commits (a worker that ran first would not see the rows). Only the jobs
 * actually added are counted as queued; a failure is logged and reported.
 */
function enqueueManualScansAfterCommit(scanIds: string[]): void {
  runAfterDbContextCommit(`sensitive data: enqueue ${scanIds.length} manual scan(s)`, async () => {
    const enqueueResults = await Promise.allSettled(scanIds.map((scanId) => enqueueSensitiveDataScan(scanId)));
    const rejected = enqueueResults.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    // A scan whose pending dispatch job was reused was already counted when
    // that job was added.
    const added = enqueueResults.filter((result) => result.status === 'fulfilled' && result.value.added).length;
    recordSensitiveDataScanQueued(added);
    if (rejected.length > 0) {
      console.error(`[sensitiveData] ${rejected.length}/${scanIds.length} manual scan job(s) could not be enqueued`);
      const reason = rejected[0]!.reason;
      captureException(reason instanceof Error ? reason : new Error(String(reason)));
    }
  });
}

/** The dispatch worker records `summary.throttle` when it reschedules a throttled scan. */
function scanWasThrottled(summary: unknown): boolean {
  return Boolean(summary) && typeof summary === 'object' && !Array.isArray(summary)
    && (summary as Record<string, unknown>).throttle !== undefined
    && (summary as Record<string, unknown>).throttle !== null;
}

const requireSensitiveDataRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireSensitiveDataWrite = requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action);
const requireSensitiveDataExecute = requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action);

sensitiveDataRoutes.use('*', authMiddleware);

const dataTypeValues = ['pii', 'pci', 'phi', 'credential', 'financial'] as const;
const riskValues = ['low', 'medium', 'high', 'critical'] as const;
const findingStatusValues = ['open', 'remediated', 'accepted', 'false_positive'] as const;
const remediationActionValues = [
  'encrypt',
  'quarantine',
  'secure_delete',
  'accept_risk',
  'false_positive',
  'mark_remediated'
] as const;

export const policyScopeSchema = z.object({
  includePaths: z.array(z.string().min(1).max(2048)).max(256).optional(),
  excludePaths: z.array(z.string().min(1).max(2048)).max(256).optional(),
  fileTypes: z.array(z.string().min(1).max(32)).max(128).optional(),
  maxFileSizeBytes: z.number().int().min(1024).max(1024 * 1024 * 1024).optional(),
  workers: z.number().int().min(1).max(32).optional(),
  timeoutSeconds: z.number().int().min(5).max(1800).optional(),
  suppressPaths: z.array(z.string().min(1).max(2048)).max(256).optional(),
  suppressPatternIds: z.array(z.string().min(1).max(80)).max(200).optional(),
  // The agent silently skips a pattern over 512 UTF-8 bytes (Go len(),
  // sensitive_data_scan.go maxSensitiveRegexPatternBytes); zod counts code
  // points, so the byte cap is pinned (#9976).
  suppressFilePathRegex: z.array(z.string().min(1).max(300).check(utf8MaxBytes(512, 'pattern exceeds 512 bytes'))).max(80).optional(),
  ruleToggles: z.record(z.string(), z.boolean()).optional(),
}).strict();

const policyScheduleSchema = z.object({
  enabled: z.boolean().optional().default(true),
  type: z.enum(['manual', 'interval', 'cron']).default('manual'),
  intervalMinutes: z.number().int().min(5).max(7 * 24 * 60).optional(),
  cron: z.string().max(120).optional(),
  // The scan ignores spaces around it.
  timezone: z.string().trim().max(64).optional(),
  deviceIds: z.array(z.string().guid()).max(1000).optional(),
}).strict();

const createPolicySchema = z.object({
  orgId: z.string().guid().optional(),
  // 'partner' creates a partner-wide ("all orgs") policy: orgId NULL,
  // partnerId = caller's partner (#2131). Create-only — updates never move a
  // policy between ownership axes.
  ownerScope: z.enum(['organization', 'partner']).optional(),
  name: z.string().min(1).max(200),
  scope: policyScopeSchema.default({}),
  detectionClasses: z.array(z.enum(dataTypeValues)).min(1).max(5),
  schedule: policyScheduleSchema.optional(),
  isActive: z.boolean().optional().default(true),
});

const updatePolicySchema = z.object({
  name: z.string().min(1).max(200).optional(),
  scope: policyScopeSchema.optional(),
  detectionClasses: z.array(z.enum(dataTypeValues)).min(1).max(5).optional(),
  schedule: policyScheduleSchema.optional(),
  isActive: z.boolean().optional(),
});

/** The fields of a policy schedule that decide when it runs. */
const SCHEDULE_KEYS = ['type', 'intervalMinutes', 'cron', 'timezone'] as const;

/**
 * The refusal for a cron schedule with an unknown time zone, read as the scan
 * reads it: trimmed, and an empty one or one that is no text means the default,
 * UTC. The other types do not run by the zone; it is checked when they become cron.
 * `turnsOn`: the save switches on a policy that runs by this schedule's zone.
 */
function scheduleTimeZoneRefusal(next: unknown, stored?: unknown, turnsOn = false) {
  const schedule = withTrimmedTimeZone(next);
  if (!isObject(schedule) || schedule.type !== 'cron' || typeof schedule.timezone !== 'string' || schedule.timezone === '') return null;
  if (!refusesScheduleTimeZone(SCHEDULE_KEYS, schedule, stored, turnsOn)) return null;
  return scheduleTimeZoneErrorBody('Invalid policy schedule', ['schedule', 'timezone']);
}

/** Whether the policy runs, at times its schedule's zone decides. */
function runsByTimeZone(schedule: unknown, isActive: boolean): boolean {
  return isActiveRecurringPolicy(schedule, isActive) && (schedule as { type?: unknown }).type === 'cron';
}

function isActiveRecurringPolicy(schedule: unknown, isActive: boolean): boolean {
  if (!isActive || !isObject(schedule)) return false;
  return schedule.enabled !== false && (schedule.type === 'interval' || schedule.type === 'cron');
}

function canExecuteSensitiveData(permissions: UserPermissions | undefined): boolean {
  return Boolean(permissions && hasPermission(
    permissions,
    PERMISSIONS.DEVICES_EXECUTE.resource,
    PERMISSIONS.DEVICES_EXECUTE.action,
  ));
}

async function scheduledTargetsFitAuthority(
  schedule: unknown,
  owner: SensitiveDataPolicyOwner,
  authority: SensitiveDataAuthorityValues,
): Promise<boolean> {
  if (!isObject(schedule) || !Array.isArray(schedule.deviceIds) || schedule.deviceIds.length === 0) {
    return true;
  }
  const ids = [...new Set(schedule.deviceIds.filter((id): id is string => typeof id === 'string'))];
  if (ids.length === 0) return false;
  const conditions: SQL[] = [inArray(devices.id, ids)];
  if (owner.orgId !== null) {
    conditions.push(eq(devices.orgId, owner.orgId));
  } else {
    conditions.push(eq(organizations.partnerId, owner.partnerId), ne(organizations.type, 'quick_support'), notHoldingOrgCondition());
  }
  if (authority.executionAuthoritySiteIds !== null) {
    conditions.push(inArray(devices.siteId, authority.executionAuthoritySiteIds));
  }
  const rows = await db
    .select({ id: devices.id })
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(and(...conditions));
  return rows.length === ids.length;
}

function publicPolicy<T extends typeof sensitiveDataPolicies.$inferSelect>(row: T) {
  const {
    executionAuthorityVersion: _version,
    executionAuthorityKind: _kind,
    executionAuthoritySiteIds: _siteIds,
    executionAuthorityUserId: _userId,
    executionAuthorityPrincipalKind: _principalKind,
    executionAuthorityFingerprint: _fingerprint,
    executionAuthorityCapturedAt: _capturedAt,
    executionAuthorityGeneration: _generation,
    ...visible
  } = row;
  return visible;
}

const createScanSchema = z.object({
  deviceIds: z.array(z.string().guid()).min(1).max(200),
  policyId: z.string().guid().optional(),
  scope: policyScopeSchema.optional(),
  detectionClasses: z.array(z.enum(dataTypeValues)).min(1).max(5).optional(),
  idempotencyKey: z.string().min(8).max(128).optional(),
});

const reportQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: z.enum(findingStatusValues).optional(),
  risk: z.enum(riskValues).optional(),
  dataType: z.enum(dataTypeValues).optional(),
  deviceId: z.string().guid().optional(),
  scanId: z.string().guid().optional(),
  orgId: z.string().guid().optional(),
  /** Part of the file's path, or of the device's display name or hostname. */
  search: z.string().trim().max(200)
    .refine((value) => !value.includes('\u0000'), 'Unsupported character')
    .optional(),
});

const policyListQuerySchema = z.object({
  orgId: z.string().guid().optional(),
});

const dashboardQuerySchema = z.object({
  orgId: z.string().guid().optional(),
});

const remediationsSchema = z.object({
  findingIds: z.array(z.string().guid()).min(1).max(250),
  action: z.enum(remediationActionValues),
  confirm: z.boolean().optional(),
  dryRun: z.boolean().optional().default(false),
  secondApprovalToken: z.string().max(256).optional(),
  encryptionKeyRef: z.string().max(255).optional(),
  encryptionKeyVersion: z.string().max(100).optional(),
  quarantineDir: z.string().max(2048).optional(),
});

const scanIdParamSchema = z.object({
  id: z.string().guid()
});

const policyIdParamSchema = z.object({
  id: z.string().guid()
});

function envFlag(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (!raw) return fallback;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

function readOrgIdFromAuth(auth: {
  orgId: string | null;
  accessibleOrgIds: string[] | null;
  canAccessOrg: (orgId: string) => boolean;
}, requestedOrgId?: string): string | null {
  if (requestedOrgId) {
    return auth.canAccessOrg(requestedOrgId) ? requestedOrgId : null;
  }
  if (auth.orgId) return auth.orgId;
  if (auth.accessibleOrgIds && auth.accessibleOrgIds.length === 1) {
    return auth.accessibleOrgIds[0] ?? null;
  }
  return null;
}

// The header org switcher's selection (?orgId=, injected by fetchWithAuth for
// partner/system callers) narrows a read to one org (#9681). It is applied on
// top of auth.orgCondition, so it can only narrow within the caller's
// accessible orgs; an org the caller cannot reach is denied outright.
const SELECTED_ORG_DENIED_MESSAGE = 'Access denied to this organization';

function selectedOrgCondition(
  auth: Pick<AuthContext, 'canAccessOrg'>,
  requestedOrgId: string | undefined,
  column: AnyPgColumn
): { denied: true } | { denied: false; condition?: SQL } {
  if (!requestedOrgId) return { denied: false };
  if (!auth.canAccessOrg(requestedOrgId)) return { denied: true };
  return { denied: false, condition: eq(column, requestedOrgId) };
}

// Dual-axis access condition (#2131): org-owned rows the caller can reach OR
// partner-wide rows (org_id NULL) owned by the caller's own partner. Gated on
// partner scope — org tokens carry a partnerId but never pass
// breeze_has_partner_access, so RLS is stricter than this app condition.
function sensitivePolicyAccessCondition(auth: AuthContext): SQL | undefined {
  const orgCond = auth.orgCondition(sensitiveDataPolicies.orgId);
  if (!orgCond) return undefined; // system scope
  if (auth.scope === 'partner' && auth.partnerId) {
    return sql`(${orgCond} OR (${sensitiveDataPolicies.orgId} IS NULL AND ${sensitiveDataPolicies.partnerId} = ${auth.partnerId}))`;
  }
  return orgCond;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

/**
 * A site-restricted caller may change or delete only a policy that reaches no
 * further than their own sites: a scheduled policy whose stored authority is
 * restricted to a subset of the caller's sites, or a policy with no stored
 * authority (no active schedule, so it reaches no device by itself) that the
 * caller created. Anything else may apply across the organization (or
 * partner) and stays with callers who have no site restriction. A create by
 * a site-restricted caller always stores one of the two shapes allowed here:
 * an active schedule records the caller's own site list as the policy's
 * authority (and its targets must fit it), and any other policy records no
 * authority and the caller as its creator.
 */
const SITE_RESTRICTED_POLICY_WRITE_MESSAGE = 'Site-restricted users can change or delete only sensitive data policies limited to their own sites';

function siteRestrictedCallerMayWritePolicy(
  policy: Pick<typeof sensitiveDataPolicies.$inferSelect, 'createdBy' | 'executionAuthorityKind' | 'executionAuthoritySiteIds'>,
  permissions: UserPermissions | undefined,
  callerId: string,
): boolean {
  const allowed = permissions?.allowedSiteIds;
  if (!allowed) return true;
  if (policy.executionAuthorityKind === null) return policy.createdBy === callerId;
  if (policy.executionAuthorityKind !== 'organization_restricted') return false;
  const sites = policy.executionAuthoritySiteIds ?? [];
  return sites.length > 0 && sites.every((siteId) => allowed.includes(siteId));
}

function canAccessDeviceSite(device: { siteId?: string | null }, permissions: UserPermissions | undefined): boolean {
  if (!permissions?.allowedSiteIds) return true;
  return typeof device.siteId === 'string' && canAccessSite(permissions, device.siteId);
}

function normalizeDetectionClasses(input: unknown): Array<typeof dataTypeValues[number]> {
  if (!Array.isArray(input)) return [];
  const seen = new Set<typeof dataTypeValues[number]>();
  for (const value of input) {
    if (typeof value !== 'string') continue;
    const normalized = value.trim().toLowerCase();
    if ((dataTypeValues as readonly string[]).includes(normalized)) {
      seen.add(normalized as typeof dataTypeValues[number]);
    }
  }
  return Array.from(seen);
}

function createRequestFingerprint(payload: {
  deviceIds: string[];
  policyId: string | null;
  scope: unknown;
  detectionClasses: unknown;
}): string {
  const normalized = {
    deviceIds: [...new Set(payload.deviceIds)].sort(),
    policyId: payload.policyId,
    scope: payload.scope ?? {},
    detectionClasses: normalizeDetectionClasses(payload.detectionClasses).sort()
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function parseSummaryCounters(summary: unknown): {
  total: number;
  byRisk: Record<string, number>;
  byStatus: Record<string, number>;
} | null {
  if (!isObject(summary)) return null;
  const findings = isObject(summary.findings) ? summary.findings : null;
  if (!findings) return null;
  const total = typeof findings.total === 'number' ? Math.max(0, Math.floor(findings.total)) : 0;
  const byRisk = isObject(findings.byRisk)
    ? Object.fromEntries(
      Object.entries(findings.byRisk)
        .filter(([, value]) => typeof value === 'number')
        .map(([key, value]) => [key, Math.max(0, Math.floor(value as number))])
    )
    : {};
  const byStatus = isObject(findings.byStatus)
    ? Object.fromEntries(
      Object.entries(findings.byStatus)
        .filter(([, value]) => typeof value === 'number')
        .map(([key, value]) => [key, Math.max(0, Math.floor(value as number))])
    )
    : {};
  return { total, byRisk, byStatus };
}

function shouldRequireSecondApproval(): boolean {
  return envFlag('SENSITIVE_DATA_REQUIRE_SECOND_APPROVAL', false);
}

function isSecondApprovalValid(token: string | undefined): boolean {
  const expected = process.env.SENSITIVE_DATA_SECOND_APPROVAL_TOKEN?.trim();
  if (!expected) return false;
  return token?.trim() === expected;
}

sensitiveDataRoutes.post(
  '/scan',
  requireScope('organization', 'partner', 'system'),
  requireSensitiveDataExecute,
  requireMfa(),
  zValidator('json', createScanSchema),
  async (c) => {
    const auth = c.get('auth');
    const payload = c.req.valid('json');
    const idempotencyHeader = c.req.header('Idempotency-Key');
    const idempotencyKey = payload.idempotencyKey ?? idempotencyHeader;

    let policyRow: typeof sensitiveDataPolicies.$inferSelect | undefined;
    if (payload.policyId) {
      const policyConditions: SQL[] = [eq(sensitiveDataPolicies.id, payload.policyId)];
      const accessCondition = sensitivePolicyAccessCondition(auth);
      if (accessCondition) policyConditions.push(accessCondition);

      [policyRow] = await db
        .select()
        .from(sensitiveDataPolicies)
        .where(and(...policyConditions))
        .limit(1);

      if (!policyRow) return c.json({ error: 'Policy not found' }, 404);
      if (!policyRow.isActive) return c.json({ error: 'Policy is inactive' }, 400);
    }

    const requestedScope = payload.scope ?? (isObject(policyRow?.scope) ? policyRow.scope : {});
    const requestedClasses = payload.detectionClasses
      ?? normalizeDetectionClasses(policyRow?.detectionClasses);
    const resolvedClasses = requestedClasses.length > 0 ? requestedClasses : ['credential'];
    const requestFingerprint = createRequestFingerprint({
      deviceIds: payload.deviceIds,
      policyId: policyRow?.id ?? null,
      scope: requestedScope,
      detectionClasses: resolvedClasses,
    });

    const deviceConditions: SQL[] = [inArray(devices.id, payload.deviceIds)];
    const orgCondition = auth.orgCondition(devices.orgId);
    if (orgCondition) deviceConditions.push(orgCondition);

    const availableDevices = await db
      .select({
        id: devices.id,
        orgId: devices.orgId,
        hostname: devices.hostname,
        status: devices.status,
        siteId: devices.siteId
      })
      .from(devices)
      .where(and(...deviceConditions));

    if (availableDevices.length === 0) {
      return c.json({ error: 'No accessible devices found for scan request' }, 404);
    }
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const siteDeniedDeviceIds = availableDevices
      .filter((device) => !canAccessDeviceSite(device, permissions))
      .map((device) => device.id);
    if (siteDeniedDeviceIds.length > 0) {
      return c.json({ error: 'Access to one or more device sites denied' }, 403);
    }

    // An idempotent replay answers only after the device-site check above, and
    // only with scans this same caller requested.
    if (idempotencyKey) {
      const dedupeConditions: SQL[] = [
        eq(sensitiveDataScans.idempotencyKey, idempotencyKey),
        eq(sensitiveDataScans.requestFingerprint, requestFingerprint),
        eq(sensitiveDataScans.requestedBy, auth.user.id),
        gte(sensitiveDataScans.createdAt, new Date(Date.now() - 24 * 60 * 60 * 1000)),
      ];
      const scanOrgCondition = auth.orgCondition(sensitiveDataScans.orgId);
      if (scanOrgCondition) dedupeConditions.push(scanOrgCondition);

      const existing = await db
        .select({
          id: sensitiveDataScans.id,
          orgId: sensitiveDataScans.orgId,
          deviceId: sensitiveDataScans.deviceId,
          status: sensitiveDataScans.status,
          createdAt: sensitiveDataScans.createdAt,
          summary: sensitiveDataScans.summary
        })
        .from(sensitiveDataScans)
        .where(and(...dedupeConditions))
        .orderBy(desc(sensitiveDataScans.createdAt));

      if (existing.length > 0) {
        // A retry of the same request is how a caller recovers a scan whose
        // job was not added after the original commit: scans still waiting are
        // enqueued again after this commit. The dispatch job id is stable per
        // scan, so a job that is still pending is reused, not duplicated.
        // A scan the worker throttled already has its own delayed retry job
        // (under a different id), so enqueueing it again would start a second
        // retry chain: those are left to that retry.
        const waitingScanIds = existing
          .filter((scan) => scan.status === 'queued' && !scanWasThrottled(scan.summary))
          .map((scan) => scan.id);
        if (waitingScanIds.length > 0) {
          enqueueManualScansAfterCommit(waitingScanIds);
        }
        return c.json({
          data: {
            scans: existing.map(({ summary: _summary, ...scan }) => scan),
            queued: existing.filter((scan) => scan.status === 'queued' || scan.status === 'running').length,
            enqueueFailures: 0,
            skippedDeviceIds: [],
            idempotentReuse: true
          }
        }, 200);
      }
    }

    const byId = new Map(availableDevices.map((device) => [device.id, device]));
    const skippedDeviceIds = payload.deviceIds.filter((id) => !byId.has(id));

    const scanRows = availableDevices
      .filter((device) => device.status !== 'decommissioned')
      .map((device) => ({
        orgId: device.orgId,
        deviceId: device.id,
        policyId: policyRow?.id ?? null,
        requestedBy: auth.user.id,
        status: 'queued',
        idempotencyKey: idempotencyKey ?? null,
        requestFingerprint,
        summary: {
          source: 'manual',
          request: {
            scope: requestedScope,
            detectionClasses: resolvedClasses
          }
        }
      }));

    if (scanRows.length === 0) {
      return c.json({ error: 'No eligible devices available for scan' }, 400);
    }

    const createdScans = await db
      .insert(sensitiveDataScans)
      .values(scanRows)
      .returning({
        id: sensitiveDataScans.id,
        deviceId: sensitiveDataScans.deviceId,
        orgId: sensitiveDataScans.orgId
      });

    // The dispatch jobs are added once the request transaction commits: a
    // worker that ran first would not see the rows and would skip them. A row
    // whose job could not be added is enqueued again by a retry with the same
    // Idempotency-Key, and otherwise failed at its queue expiry by the
    // scheduler tick.
    enqueueManualScansAfterCommit(createdScans.map((scan) => scan.id));

    return c.json({
      data: {
        scans: createdScans,
        // Scans created in the queued state. Their jobs are added after
        // commit, so an enqueue failure is not known when the response is
        // sent; enqueueFailures is kept at 0 for response compatibility.
        queued: createdScans.length,
        enqueueFailures: 0,
        skippedDeviceIds,
        idempotentReuse: false
      }
    }, 202);
  }
);

// List recent scans (newest first, default 50)
sensitiveDataRoutes.get(
  '/scans',
  requireScope('organization', 'partner', 'system'),
  requireSensitiveDataRead,
  zValidator(
    'query',
    z
      .object({
        limit: z.coerce.number().int().min(1).max(200).optional(),
        // The header org switcher's selection; narrows within orgCondition (#9681).
        orgId: z.string().guid().optional(),
      })
      .strict()
      .optional()
  ),
  async (c) => {
    const auth = c.get('auth');
    const limit = Number(c.req.query('limit') ?? 50);
    const selectedOrg = selectedOrgCondition(auth, c.req.valid('query')?.orgId, sensitiveDataScans.orgId);
    if (selectedOrg.denied) return c.json({ error: SELECTED_ORG_DENIED_MESSAGE }, 403);

    const conditions: SQL[] = [];
    const orgCondition = auth.orgCondition(sensitiveDataScans.orgId);
    if (orgCondition) conditions.push(orgCondition);
    if (selectedOrg.condition) conditions.push(selectedOrg.condition);
    const permissions = c.get('permissions') as UserPermissions | undefined;
    if (permissions?.allowedSiteIds) conditions.push(inArray(devices.siteId, permissions.allowedSiteIds));
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const rows = await db
      .select({
        id: sensitiveDataScans.id,
        orgId: sensitiveDataScans.orgId,
        deviceId: sensitiveDataScans.deviceId,
        policyId: sensitiveDataScans.policyId,
        status: sensitiveDataScans.status,
        startedAt: sensitiveDataScans.startedAt,
        completedAt: sensitiveDataScans.completedAt,
        summary: sensitiveDataScans.summary,
        createdAt: sensitiveDataScans.createdAt,
        deviceName: devices.hostname,
        deviceSiteId: devices.siteId,
      })
      .from(sensitiveDataScans)
      .innerJoin(devices, eq(devices.id, sensitiveDataScans.deviceId))
      .where(whereClause)
      .orderBy(desc(sensitiveDataScans.createdAt))
      .limit(limit);

    return c.json({
      data: rows.map((s) => ({
        id: s.id,
        orgId: s.orgId,
        deviceId: s.deviceId,
        deviceName: s.deviceName,
        policyId: s.policyId,
        status: s.status,
        startedAt: asIso(s.startedAt),
        completedAt: asIso(s.completedAt),
        createdAt: asIso(s.createdAt),
        summary: s.summary ?? {},
      })),
    });
  }
);

sensitiveDataRoutes.get(
  '/scans/:id',
  requireScope('organization', 'partner', 'system'),
  requireSensitiveDataRead,
  zValidator('param', scanIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const conditions: SQL[] = [eq(sensitiveDataScans.id, id)];
    const orgCondition = auth.orgCondition(sensitiveDataScans.orgId);
    if (orgCondition) conditions.push(orgCondition);

    const [scan] = await db
      .select({
        id: sensitiveDataScans.id,
        orgId: sensitiveDataScans.orgId,
        deviceId: sensitiveDataScans.deviceId,
        policyId: sensitiveDataScans.policyId,
        status: sensitiveDataScans.status,
        startedAt: sensitiveDataScans.startedAt,
        completedAt: sensitiveDataScans.completedAt,
        summary: sensitiveDataScans.summary,
        createdAt: sensitiveDataScans.createdAt,
        deviceName: devices.hostname,
        deviceSiteId: devices.siteId
      })
      .from(sensitiveDataScans)
      .innerJoin(devices, eq(devices.id, sensitiveDataScans.deviceId))
      .where(and(...conditions))
      .limit(1);

    if (!scan) return c.json({ error: 'Scan not found' }, 404);
    if (!canAccessDeviceSite({ siteId: scan.deviceSiteId }, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const summaryCounters = parseSummaryCounters(scan.summary);
    if (summaryCounters) {
      return c.json({
        data: {
          id: scan.id,
          orgId: scan.orgId,
          deviceId: scan.deviceId,
          deviceName: scan.deviceName,
          policyId: scan.policyId,
          status: scan.status,
          startedAt: asIso(scan.startedAt),
          completedAt: asIso(scan.completedAt),
          createdAt: asIso(scan.createdAt),
          summary: scan.summary ?? {},
          findings: summaryCounters
        }
      });
    }

    const findings = await db
      .select({
        id: sensitiveDataFindings.id,
        risk: sensitiveDataFindings.risk,
        status: sensitiveDataFindings.status
      })
      .from(sensitiveDataFindings)
      .where(eq(sensitiveDataFindings.scanId, scan.id));

    const riskCounts: Record<string, number> = {};
    const statusCounts: Record<string, number> = {};
    for (const finding of findings) {
      riskCounts[finding.risk] = (riskCounts[finding.risk] ?? 0) + 1;
      statusCounts[finding.status] = (statusCounts[finding.status] ?? 0) + 1;
    }

    return c.json({
      data: {
        id: scan.id,
        orgId: scan.orgId,
        deviceId: scan.deviceId,
        deviceName: scan.deviceName,
        policyId: scan.policyId,
        status: scan.status,
        startedAt: asIso(scan.startedAt),
        completedAt: asIso(scan.completedAt),
        createdAt: asIso(scan.createdAt),
        summary: scan.summary ?? {},
        findings: {
          total: findings.length,
          byRisk: riskCounts,
          byStatus: statusCounts
        }
      }
    });
  }
);

sensitiveDataRoutes.get(
  '/report',
  requireScope('organization', 'partner', 'system'),
  requireSensitiveDataRead,
  zValidator('query', reportQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const pagination = getPagination(query, 200);
    const selectedOrg = selectedOrgCondition(auth, query.orgId, sensitiveDataFindings.orgId);
    if (selectedOrg.denied) return c.json({ error: SELECTED_ORG_DENIED_MESSAGE }, 403);

    const conditions: SQL[] = [];
    const orgCondition = auth.orgCondition(sensitiveDataFindings.orgId);
    if (orgCondition) conditions.push(orgCondition);
    if (selectedOrg.condition) conditions.push(selectedOrg.condition);
    if (query.status) conditions.push(eq(sensitiveDataFindings.status, query.status));
    if (query.risk) conditions.push(eq(sensitiveDataFindings.risk, query.risk));
    if (query.dataType) conditions.push(eq(sensitiveDataFindings.dataType, query.dataType));
    if (query.deviceId) conditions.push(eq(sensitiveDataFindings.deviceId, query.deviceId));
    if (query.scanId) conditions.push(eq(sensitiveDataFindings.scanId, query.scanId));
    if (query.search) {
      conditions.push(or(
        ilike(sensitiveDataFindings.filePath, `%${escapeLike(query.search)}%`),
        deviceSearchCondition(query.search),
      )!);
    }
    const permissions = c.get('permissions') as UserPermissions | undefined;
    if (permissions?.allowedSiteIds) conditions.push(inArray(devices.siteId, permissions.allowedSiteIds));

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [row] = await db
      .select({ count: sql<number>`count(*)` })
      .from(sensitiveDataFindings)
      .innerJoin(devices, eq(devices.id, sensitiveDataFindings.deviceId))
      .where(whereClause);
    const count = row?.count ?? 0;

    const rows = await db
      .select({
        id: sensitiveDataFindings.id,
        orgId: sensitiveDataFindings.orgId,
        deviceId: sensitiveDataFindings.deviceId,
        deviceName: devices.hostname,
        scanId: sensitiveDataFindings.scanId,
        filePath: sensitiveDataFindings.filePath,
        dataType: sensitiveDataFindings.dataType,
        patternId: sensitiveDataFindings.patternId,
        matchCount: sensitiveDataFindings.matchCount,
        risk: sensitiveDataFindings.risk,
        confidence: sensitiveDataFindings.confidence,
        fileOwner: sensitiveDataFindings.fileOwner,
        fileModifiedAt: sensitiveDataFindings.fileModifiedAt,
        firstSeenAt: sensitiveDataFindings.firstSeenAt,
        lastSeenAt: sensitiveDataFindings.lastSeenAt,
        occurrenceCount: sensitiveDataFindings.occurrenceCount,
        status: sensitiveDataFindings.status,
        remediationAction: sensitiveDataFindings.remediationAction,
        remediationMetadata: sensitiveDataFindings.remediationMetadata,
        remediatedAt: sensitiveDataFindings.remediatedAt,
        createdAt: sensitiveDataFindings.createdAt
      })
      .from(sensitiveDataFindings)
      .innerJoin(devices, eq(devices.id, sensitiveDataFindings.deviceId))
      .where(whereClause)
      .orderBy(desc(sensitiveDataFindings.lastSeenAt), desc(sensitiveDataFindings.id))
      .limit(pagination.limit)
      .offset(pagination.offset);

    const total = Number(count ?? 0);
    const totalPages = total === 0 ? 1 : Math.ceil(total / pagination.limit);

    return c.json({
      data: rows.map((row) => ({
        ...row,
        fileModifiedAt: asIso(row.fileModifiedAt),
        firstSeenAt: asIso(row.firstSeenAt),
        lastSeenAt: asIso(row.lastSeenAt),
        remediatedAt: asIso(row.remediatedAt),
        createdAt: asIso(row.createdAt),
      })),
      pagination: {
        page: pagination.page,
        limit: pagination.limit,
        total,
        totalPages
      }
    });
  }
);

sensitiveDataRoutes.get(
  '/dashboard',
  requireScope('organization', 'partner', 'system'),
  requireSensitiveDataRead,
  zValidator('query', dashboardQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const selectedOrg = selectedOrgCondition(auth, c.req.valid('query').orgId, sensitiveDataFindings.orgId);
    if (selectedOrg.denied) return c.json({ error: SELECTED_ORG_DENIED_MESSAGE }, 403);

    const conditions: SQL[] = [];
    const orgCondition = auth.orgCondition(sensitiveDataFindings.orgId);
    if (orgCondition) conditions.push(orgCondition);
    if (selectedOrg.condition) conditions.push(selectedOrg.condition);
    // Site-axis enforcement: narrow the aggregate to devices in the caller's
    // allowed sites so site-restricted users don't see cross-site PII/PCI/PHI
    // totals (mirrors GET /report).
    const permissions = c.get('permissions') as UserPermissions | undefined;
    if (permissions?.allowedSiteIds) conditions.push(inArray(devices.siteId, permissions.allowedSiteIds));
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const baseQuery = db
      .select({
        dataType: sensitiveDataFindings.dataType,
        risk: sensitiveDataFindings.risk,
        status: sensitiveDataFindings.status,
        lastSeenAt: sensitiveDataFindings.lastSeenAt,
        remediatedAt: sensitiveDataFindings.remediatedAt,
      })
      .from(sensitiveDataFindings);

    const rows = permissions?.allowedSiteIds
      ? await baseQuery
        .innerJoin(devices, eq(devices.id, sensitiveDataFindings.deviceId))
        .where(whereClause)
      : await baseQuery.where(whereClause);

    const now = Date.now();
    let openTotal = 0;
    let criticalOpen = 0;
    let remediated24h = 0;
    let sumOpenAgeHours = 0;
    const byDataType: Record<string, number> = {};
    const byRisk: Record<string, number> = {};

    for (const row of rows) {
      byDataType[row.dataType] = (byDataType[row.dataType] ?? 0) + 1;
      byRisk[row.risk] = (byRisk[row.risk] ?? 0) + 1;

      if (row.status === 'open') {
        openTotal++;
        if (row.risk === 'critical') criticalOpen++;
        if (row.lastSeenAt) {
          sumOpenAgeHours += Math.max(0, (now - row.lastSeenAt.getTime()) / (1000 * 60 * 60));
        }
      }
      if (row.status === 'remediated' && row.remediatedAt && now - row.remediatedAt.getTime() <= 24 * 60 * 60 * 1000) {
        remediated24h++;
      }
    }

    return c.json({
      data: {
        totals: {
          findings: rows.length,
          open: openTotal,
          criticalOpen,
          remediated24h,
          averageOpenAgeHours: openTotal > 0 ? Number((sumOpenAgeHours / openTotal).toFixed(2)) : 0,
        },
        byDataType,
        byRisk,
      }
    });
  }
);

sensitiveDataRoutes.post(
  '/remediate',
  requireScope('organization', 'partner', 'system'),
  requireSensitiveDataExecute,
  requireMfa(),
  zValidator('json', remediationsSchema),
  async (c) => {
    const auth = c.get('auth');
    const payload = c.req.valid('json');

    const destructive = payload.action === 'encrypt'
      || payload.action === 'quarantine'
      || payload.action === 'secure_delete';

    if (destructive && payload.confirm !== true) {
      return c.json({ error: 'Destructive remediation actions require confirm=true' }, 400);
    }

    if (
      payload.action === 'secure_delete'
      && shouldRequireSecondApproval()
      && !isSecondApprovalValid(payload.secondApprovalToken)
    ) {
      return c.json({ error: 'secure_delete requires a valid secondApprovalToken' }, 400);
    }

    const conditions: SQL[] = [inArray(sensitiveDataFindings.id, payload.findingIds)];
    const orgCondition = auth.orgCondition(sensitiveDataFindings.orgId);
    if (orgCondition) conditions.push(orgCondition);

    const findings = await db
      .select({
        id: sensitiveDataFindings.id,
        orgId: sensitiveDataFindings.orgId,
        deviceId: sensitiveDataFindings.deviceId,
        filePath: sensitiveDataFindings.filePath,
        status: sensitiveDataFindings.status
      })
      .from(sensitiveDataFindings)
      .where(and(...conditions));

    if (findings.length === 0) {
      return c.json({ error: 'No findings found' }, 404);
    }

    // Site-axis enforcement (app-layer; RLS only covers the org axis). A
    // site-restricted user must not remediate findings on devices outside
    // their allowed sites. Load the distinct device sites and reject if any
    // matched finding is on an out-of-site device.
    const permissions = c.get('permissions') as UserPermissions | undefined;
    if (permissions?.allowedSiteIds) {
      const deviceIds = Array.from(new Set(findings.map((finding) => finding.deviceId)));
      const findingDevices = await db
        .select({ id: devices.id, siteId: devices.siteId })
        .from(devices)
        .where(inArray(devices.id, deviceIds));
      const siteDenied = findingDevices.some((device) => !canAccessDeviceSite(device, permissions));
      if (siteDenied || findingDevices.length !== deviceIds.length) {
        return c.json({ error: 'Access to one or more device sites denied' }, 403);
      }
    }

    if (payload.dryRun) {
      recordSensitiveDataRemediationDecision('dry_run', findings.length);
      return c.json({
        data: {
          dryRun: true,
          action: payload.action,
          eligible: findings.length,
          findings: findings.map((finding) => ({
            findingId: finding.id,
            deviceId: finding.deviceId,
            filePath: finding.filePath
          }))
        }
      });
    }

    const now = new Date();
    const queued: Array<{ findingId: string; commandId: string }> = [];
    const failed: Array<{ findingId: string; error: string }> = [];

    if (payload.action === 'accept_risk' || payload.action === 'false_positive' || payload.action === 'mark_remediated') {
      const nextStatus = payload.action === 'accept_risk'
        ? 'accepted'
        : payload.action === 'false_positive'
          ? 'false_positive'
          : 'remediated';

      await db
        .update(sensitiveDataFindings)
        .set({
          status: nextStatus,
          remediationAction: payload.action,
          remediationMetadata: {
            source: 'manual',
            updatedBy: auth.user.id,
          },
          remediatedAt: now
        })
        .where(inArray(sensitiveDataFindings.id, findings.map((finding) => finding.id)));

      if (nextStatus === 'remediated') {
        const orgIds = Array.from(new Set(findings.map((finding) => finding.orgId)));
        await Promise.allSettled(
          orgIds.map((orgId) => publishEvent(
            'compliance.sensitive_data_remediated',
            orgId,
            {
              findingIds: findings.map((finding) => finding.id),
              action: payload.action,
              remediatedAt: now.toISOString(),
            },
            'sensitive-data-routes'
          ))
        );
      }

      recordSensitiveDataRemediationDecision(payload.action, findings.length);

      const auditAction = payload.action === 'accept_risk'
        ? 'sensitive_data.finding.accept_risk'
        : payload.action === 'false_positive'
          ? 'sensitive_data.finding.false_positive'
          : 'sensitive_data.finding.mark_remediated';
      const flippedFindingIds = findings.map((finding) => finding.id);
      writeRouteAudit(c, {
        orgId: findings[0]?.orgId,
        action: auditAction,
        resourceType: 'sensitive_data_finding',
        details: {
          action: payload.action,
          findingIds: flippedFindingIds,
          count: flippedFindingIds.length,
        },
      });

      return c.json({
        data: {
          updated: findings.length,
          queued,
          failed
        }
      });
    }

    const commandType = payload.action === 'encrypt'
      ? CommandTypes.ENCRYPT_FILE
      : payload.action === 'quarantine'
        ? CommandTypes.QUARANTINE_FILE
        : CommandTypes.SECURE_DELETE_FILE;

    const keySelection = payload.action === 'encrypt'
      ? resolveSensitiveDataKeySelection({
        requestedKeyRef: payload.encryptionKeyRef,
        requestedKeyVersion: payload.encryptionKeyVersion
      })
      : null;

    for (const finding of findings) {
      try {
        const command = await queueCommand(
          finding.deviceId,
          commandType,
          {
            findingId: finding.id,
            path: finding.filePath,
            quarantineDir: payload.quarantineDir,
            encryptionKeyRef: keySelection?.keyRef,
            encryptionKeyVersion: keySelection?.keyVersion,
            encryptionProvider: keySelection?.provider,
          },
          auth.user.id
        );
        queued.push({ findingId: finding.id, commandId: command.id });
      } catch (error) {
        failed.push({
          findingId: finding.id,
          error: error instanceof Error ? error.message : 'Failed to queue remediation command'
        });
      }
    }

    await db
      .update(sensitiveDataFindings)
      .set({
        remediationAction: payload.action,
        remediationMetadata: {
          source: 'queued',
          updatedBy: auth.user.id,
          queuedAt: now.toISOString(),
          keyRef: keySelection?.keyRef ?? null,
          keyVersion: keySelection?.keyVersion ?? null,
          keyFingerprint: keySelection?.keyFingerprint ?? null,
        }
      })
      .where(inArray(sensitiveDataFindings.id, findings.map((finding) => finding.id)));

    if (queued.length > 0) {
      recordSensitiveDataRemediationDecision(payload.action, queued.length);
    }
    if (failed.length > 0) {
      recordSensitiveDataRemediationDecision('queue_failed', failed.length);
    }

    writeRouteAudit(c, {
      orgId: findings[0]?.orgId,
      action: 'sensitive_data.finding.remediate',
      resourceType: 'sensitive_data_finding',
      details: {
        action: payload.action,
        queued: queued.length,
        failed: failed.length,
      },
    });

    return c.json({
      data: {
        queued,
        failed,
        updated: findings.length
      }
    }, queued.length > 0 ? 202 : 200);
  }
);

sensitiveDataRoutes.get(
  '/policies',
  requireScope('organization', 'partner', 'system'),
  requireSensitiveDataRead,
  zValidator('query', policyListQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const conditions: SQL[] = [];
    const selectedOrgId = c.req.valid('query').orgId;
    if (selectedOrgId && !auth.canAccessOrg(selectedOrgId)) {
      return c.json({ error: SELECTED_ORG_DENIED_MESSAGE }, 403);
    }
    const accessCondition = sensitivePolicyAccessCondition(auth);
    if (accessCondition) conditions.push(accessCondition);
    if (selectedOrgId) {
      // Narrow org-owned rows to the header switcher's org (#9681); the
      // caller's own partner-wide policies (already bounded by the access
      // condition above) still apply to that org.
      conditions.push(
        auth.scope === 'partner' && auth.partnerId
          ? sql`(${sensitiveDataPolicies.orgId} = ${selectedOrgId} OR ${sensitiveDataPolicies.orgId} IS NULL)`
          : eq(sensitiveDataPolicies.orgId, selectedOrgId)
      );
    }

    const rows = await db
      .select()
      .from(sensitiveDataPolicies)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(sensitiveDataPolicies.createdAt));

    return c.json({
      data: rows.map((row) => ({
        ...publicPolicy(row),
        createdAt: asIso(row.createdAt),
        updatedAt: asIso(row.updatedAt),
      }))
    });
  }
);

sensitiveDataRoutes.post(
  '/policies',
  requireScope('organization', 'partner', 'system'),
  requireSensitiveDataWrite,
  requireMfa(),
  zValidator('json', createPolicySchema),
  async (c) => {
    const auth = c.get('auth');
    const payload = c.req.valid('json');

    // Resolve the ownership axis (#2131): partner-wide creation requires the
    // partner-wide capability; the default path stays org-owned.
    let owner: SensitiveDataPolicyOwner;
    if (payload.ownerScope === 'partner') {
      if (!canManagePartnerWidePolicies(auth) || !auth.partnerId) {
        return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
      }
      owner = { orgId: null, partnerId: auth.partnerId };
    } else {
      // The web client sends no body orgId; fetchWithAuth appends the header
      // switcher's ?orgId=. A body orgId wins; otherwise the query orgId must
      // be one the caller can reach.
      const queryOrgId = z.string().guid().safeParse(c.req.query('orgId'));
      if (!payload.orgId && queryOrgId.success && !auth.canAccessOrg(queryOrgId.data)) {
        return c.json({ error: SELECTED_ORG_DENIED_MESSAGE }, 403);
      }
      const orgId = readOrgIdFromAuth(auth, payload.orgId ?? (queryOrgId.success ? queryOrgId.data : undefined));
      if (!orgId) {
        return c.json({ error: 'Unable to resolve target organization for policy creation' }, 400);
      }
      owner = { orgId, partnerId: null };
    }

    const timeZoneRefusal = scheduleTimeZoneRefusal(payload.schedule);
    if (timeZoneRefusal) return c.json(timeZoneRefusal, 400);

    const recurring = isActiveRecurringPolicy(payload.schedule, payload.isActive ?? true);
    let authority: SensitiveDataAuthorityValues | typeof EMPTY_SENSITIVE_DATA_AUTHORITY = EMPTY_SENSITIVE_DATA_AUTHORITY;
    if (recurring) {
      const permissions = c.get('permissions') as UserPermissions | undefined;
      if (!canExecuteSensitiveData(permissions)) {
        return c.json({ error: 'Permission denied' }, 403);
      }
      const captured = captureSensitiveDataAuthority(auth, owner);
      if (!captured || !(await scheduledTargetsFitAuthority(payload.schedule, owner, captured))) {
        return c.json({ error: 'Scheduled scan target is outside authorized scope' }, 403);
      }
      authority = captured;
    }

    const [policy] = await db
      .insert(sensitiveDataPolicies)
      .values({
        orgId: owner.orgId,
        partnerId: owner.partnerId,
        name: payload.name,
        scope: payload.scope,
        detectionClasses: payload.detectionClasses,
        schedule: payload.schedule ?? null,
        isActive: payload.isActive ?? true,
        createdBy: auth.user.id,
        ...authority,
      })
      .returning();

    if (!policy) return c.json({ error: 'Failed to create policy' }, 500);

    writeRouteAudit(c, {
      orgId: policy.orgId,
      action: 'sensitive_data_policy.create',
      resourceType: 'sensitive_data_policy',
      resourceId: policy.id,
      resourceName: policy.name,
    });

    return c.json({
      data: {
        ...publicPolicy(policy),
        createdAt: asIso(policy.createdAt),
        updatedAt: asIso(policy.updatedAt),
      }
    }, 201);
  }
);

sensitiveDataRoutes.put(
  '/policies/:id',
  requireScope('organization', 'partner', 'system'),
  requireSensitiveDataWrite,
  requireMfa(),
  zValidator('param', policyIdParamSchema),
  zValidator('json', updatePolicySchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const payload = c.req.valid('json');

    const conditions: SQL[] = [eq(sensitiveDataPolicies.id, id)];
    const accessCondition = sensitivePolicyAccessCondition(auth);
    if (accessCondition) conditions.push(accessCondition);

    // Locked until the request transaction ends, so the checks below judge
    // the policy as it stands when the update lands.
    const [existing] = await db
      .select()
      .from(sensitiveDataPolicies)
      .where(and(...conditions))
      .limit(1)
      .for('update');

    if (!existing) return c.json({ error: 'Policy not found' }, 404);

    // Partner-wide templates are administrable only with the partner-wide
    // capability (#2131).
    if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }
    if (!siteRestrictedCallerMayWritePolicy(existing, c.get('permissions') as UserPermissions | undefined, auth.user.id)) {
      return c.json({ error: SITE_RESTRICTED_POLICY_WRITE_MESSAGE }, 403);
    }
    const turnsOn = runsByTimeZone(payload.schedule ?? existing.schedule, payload.isActive ?? existing.isActive)
      && !runsByTimeZone(existing.schedule, existing.isActive);
    const timeZoneRefusal = scheduleTimeZoneRefusal(payload.schedule ?? (turnsOn ? existing.schedule : undefined), existing.schedule, turnsOn);
    if (timeZoneRefusal) return c.json(timeZoneRefusal, 400);

    const owner: SensitiveDataPolicyOwner = existing.orgId
      ? { orgId: existing.orgId, partnerId: null }
      : { orgId: null, partnerId: existing.partnerId! };
    const nextSchedule = payload.schedule ?? existing.schedule;
    const nextIsActive = payload.isActive ?? existing.isActive;
    const recurring = isActiveRecurringPolicy(nextSchedule, nextIsActive);
    let authority: SensitiveDataAuthorityValues | typeof EMPTY_SENSITIVE_DATA_AUTHORITY = EMPTY_SENSITIVE_DATA_AUTHORITY;
    if (recurring) {
      const permissions = c.get('permissions') as UserPermissions | undefined;
      if (!canExecuteSensitiveData(permissions)) {
        return c.json({ error: 'Permission denied' }, 403);
      }
      const captured = captureSensitiveDataAuthority(auth, owner);
      if (!captured || !(await scheduledTargetsFitAuthority(nextSchedule, owner, captured))) {
        return c.json({ error: 'Scheduled scan target is outside authorized scope' }, 403);
      }
      authority = captured;
    }

    const [updated] = await db
      .update(sensitiveDataPolicies)
      .set({
        name: payload.name ?? existing.name,
        scope: payload.scope ?? existing.scope,
        detectionClasses: payload.detectionClasses ?? existing.detectionClasses,
        schedule: payload.schedule ?? existing.schedule,
        isActive: payload.isActive ?? existing.isActive,
        ...authority,
        updatedAt: new Date()
      })
      .where(eq(sensitiveDataPolicies.id, id))
      .returning();

    if (!updated) return c.json({ error: 'Failed to update policy' }, 500);

    writeRouteAudit(c, {
      orgId: updated.orgId,
      action: 'sensitive_data_policy.update',
      resourceType: 'sensitive_data_policy',
      resourceId: updated.id,
      resourceName: updated.name,
      details: { changedFields: Object.keys(payload) },
    });

    return c.json({
      data: {
        ...publicPolicy(updated),
        createdAt: asIso(updated.createdAt),
        updatedAt: asIso(updated.updatedAt),
      }
    });
  }
);

sensitiveDataRoutes.delete(
  '/policies/:id',
  requireScope('organization', 'partner', 'system'),
  requireSensitiveDataWrite,
  requireMfa(),
  zValidator('param', policyIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const conditions: SQL[] = [eq(sensitiveDataPolicies.id, id)];
    const accessCondition = sensitivePolicyAccessCondition(auth);
    if (accessCondition) conditions.push(accessCondition);

    const [existing] = await db
      .select({
        id: sensitiveDataPolicies.id,
        name: sensitiveDataPolicies.name,
        orgId: sensitiveDataPolicies.orgId,
        createdBy: sensitiveDataPolicies.createdBy,
        executionAuthorityKind: sensitiveDataPolicies.executionAuthorityKind,
        executionAuthoritySiteIds: sensitiveDataPolicies.executionAuthoritySiteIds,
      })
      .from(sensitiveDataPolicies)
      .where(and(...conditions))
      .limit(1)
      // Locked until the request transaction ends, so the checks below judge
      // the policy as it stands when the delete lands.
      .for('update');

    if (!existing) return c.json({ error: 'Policy not found' }, 404);

    // Partner-wide templates are administrable only with the partner-wide
    // capability (#2131).
    if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }
    if (!siteRestrictedCallerMayWritePolicy(existing, c.get('permissions') as UserPermissions | undefined, auth.user.id)) {
      return c.json({ error: SITE_RESTRICTED_POLICY_WRITE_MESSAGE }, 403);
    }

    await db.delete(sensitiveDataPolicies).where(eq(sensitiveDataPolicies.id, id));

    writeRouteAudit(c, {
      orgId: existing.orgId,
      action: 'sensitive_data_policy.delete',
      resourceType: 'sensitive_data_policy',
      resourceId: existing.id,
      resourceName: existing.name,
    });

    return c.json({ success: true });
  }
);
