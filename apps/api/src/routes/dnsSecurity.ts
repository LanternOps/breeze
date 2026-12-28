import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, desc, eq, gte, ilike, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { escapeLike } from '../utils/sql';
import { db, runAfterDbContextCommit } from '../db';
import {
  devices,
  dnsActionEnum,
  dnsEventAggregations,
  dnsFilterIntegrations,
  dnsPolicies,
  dnsProviderEnum,
  dnsSecurityEvents,
  dnsThreatCategoryEnum,
  type DnsIntegrationConfig,
  type DnsPolicyDomain
} from '../db/schema';
import { authMiddleware, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { requireOrgWideIntegrationAccess } from '../middleware/integrationConnectionScope';
import { scheduleDnsEventSync, schedulePolicySync } from '../jobs/dnsSyncJob';
import { pendingRemovalsAfterEdit } from '../services/dnsPolicyPendingRemovals';
import { DNS_INTEGRATION_DELETING_STATUS, enqueueDnsIntegrationDelete } from '../jobs/dnsSecurityRetention';
import { writeRouteAudit } from '../services/auditEvents';
import {
  decodeDnsEventsCursor,
  dnsEventsActionCondition,
  listDnsSecurityEventsPage,
  resolveDnsEventsWindow,
  type DnsEventsCursor
} from '../services/dnsSecurityEventsPage';
import { captureException } from '../services/sentry';
import { encryptSecret } from '../services/secretCrypto';
import {
  allowedTrafficCoverage,
  applyAllowedTrafficCoverage,
  storesAllowedTraffic,
  type AllowedTrafficCoverage
} from '../services/dnsProviders/syncScope';
import { PERMISSIONS, canAccessSite, type UserPermissions } from '../services/permissions';
import { checkSsrfSafe, type SsrfMode } from '../services/ssrfGuard';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';

import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';
// Per-provider URL guard mode.
//
// - umbrella / cloudflare / dnsfilter accept apiEndpoint mostly as a no-op
//   (they default to a known vendor URL) but a malicious override should
//   still be vendor-shaped + HTTPS-only.
// - pihole / adguard_home are on-prem appliances and tenants legitimately
//   point them at RFC1918 addresses. We still block loopback/link-local/
//   metadata to prevent self-targeting the API container.
const SSRF_MODE_BY_PROVIDER: Record<string, { mode: SsrfMode; allowlist?: readonly string[] }> = {
  umbrella: { mode: 'strict-https', allowlist: ['.umbrella.com', '.opendns.com', '.cisco.com'] },
  cloudflare: { mode: 'strict-https', allowlist: ['.cloudflare.com'] },
  dnsfilter: { mode: 'strict-https', allowlist: ['.dnsfilter.com'] },
  pihole: { mode: 'on-prem-http' },
  adguard_home: { mode: 'on-prem-http' },
};

const dnsSecurityRoutes = new Hono();

dnsSecurityRoutes.use('*', authMiddleware);

const MAX_QUERY_WINDOW_DAYS = 90;
const AGGREGATION_MIN_DAYS = 7;

function normalizeDomain(domain: unknown): string | null {
  if (typeof domain !== 'string') return null;
  const normalized = domain.trim().toLowerCase().replace(/\.$/, '');
  if (!normalized || normalized.length > 500) return null;
  return normalized;
}

function parseDateOrNull(value: string | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function validateTimeWindow(start: Date | null, end: Date | null): string | null {
  if (!start || !end) return null;
  if (start.getTime() > end.getTime()) {
    return 'start must be before or equal to end';
  }
  const maxWindowMs = MAX_QUERY_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  if ((end.getTime() - start.getTime()) > maxWindowMs) {
    return `Time range cannot exceed ${MAX_QUERY_WINDOW_DAYS} days`;
  }
  return null;
}

function shouldUseAggregations(start: Date | null, end: Date | null): boolean {
  if (!start || !end) return false;
  const diffMs = end.getTime() - start.getTime();
  return diffMs > AGGREGATION_MIN_DAYS * 24 * 60 * 60 * 1000;
}

function withOrgCondition(conditions: SQL[], condition: SQL | undefined): SQL[] {
  if (condition) conditions.push(condition);
  return conditions;
}

function whereOrUndefined(conditions: SQL[]): SQL | undefined {
  return conditions.length > 0 ? and(...conditions) : undefined;
}

// Resolve the device IDs a site-restricted caller may read within their org,
// narrowed by `permissions.allowedSiteIds`. Returns null when the caller has no
// site restriction (no narrowing needed). Site is an app-layer concept only —
// Postgres RLS does NOT defend it — so a site-restricted user must not read DNS
// events (or device hostnames) for devices in other sites within the same org.
// Mirrors browserSecurity.ts `resolveSiteAllowedDeviceIds`.
async function resolveSiteAllowedDeviceIds(
  orgId: string,
  perms: UserPermissions | undefined
): Promise<string[] | null> {
  if (!perms?.allowedSiteIds) return null;
  const orgDevices = await db
    .select({ id: devices.id, siteId: devices.siteId })
    .from(devices)
    .where(eq(devices.orgId, orgId));
  return orgDevices
    .filter((d) => typeof d.siteId === 'string' && canAccessSite(perms, d.siteId))
    .map((d) => d.id);
}

// Build the site-scope narrowing condition for a NULLABLE deviceId column.
// Keeps provider-level (null-device) rows visible while excluding rows for
// devices in sites outside the caller's allowlist.
function siteNarrowCondition(
  column: PgColumn,
  allowedDeviceIds: string[]
): SQL {
  if (allowedDeviceIds.length === 0) {
    return isNull(column);
  }
  return or(isNull(column), inArray(column, allowedDeviceIds))!;
}

function resolveOrgId(
  auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>,
  requestedOrgId?: string
): { orgId: string } | { error: string; status: 400 | 403 } {
  if (auth.scope === 'organization') {
    if (!auth.orgId) {
      return { error: 'Organization context required', status: 403 };
    }
    if (requestedOrgId && requestedOrgId !== auth.orgId) {
      return { error: 'Access to this organization denied', status: 403 };
    }
    return { orgId: auth.orgId };
  }

  if (requestedOrgId) {
    if (!auth.canAccessOrg(requestedOrgId)) {
      return { error: 'Access to this organization denied', status: 403 };
    }
    return { orgId: requestedOrgId };
  }

  if (auth.orgId) {
    return { orgId: auth.orgId };
  }

  const orgIds = auth.accessibleOrgIds ?? [];
  if (orgIds.length === 1 && orgIds[0]) {
    return { orgId: orgIds[0] };
  }

  return { error: 'orgId is required for this scope', status: 400 };
}

type OrgConditionFor = (column: PgColumn) => SQL | undefined;

/**
 * #10931 — the org filter for a list or aggregate read. /dns-security is an
 * org-or-all page: fetchWithAuth adds the switcher's `?orgId=` to every call
 * when an org is selected, and nothing in the All-organizations view.
 *
 * - No `orgId`: every org the caller can reach, as before.
 * - An `orgId` the caller can reach: that org only. The caller's own reach is
 *   still ANDed in, so a selection can only narrow the read.
 * - Any other `orgId` (a foreign partner's org, or another org for an
 *   org-scope token): 403, before any query runs.
 *
 * Mutation routes address one row by id and check the row's own org, so they
 * do not take `?orgId=`.
 */
function resolveReadOrgScope(
  auth: Pick<AuthContext, 'orgCondition' | 'canAccessOrg'>,
  requestedOrgId: string | undefined
): { orgCondition: OrgConditionFor } | { error: string; status: 403 } {
  if (!requestedOrgId) {
    return { orgCondition: (column) => auth.orgCondition(column) };
  }
  if (!auth.canAccessOrg(requestedOrgId)) {
    return { error: 'Access to this organization denied', status: 403 };
  }
  return { orgCondition: (column) => and(eq(column, requestedOrgId), auth.orgCondition(column)) };
}

/**
 * #10054 — whether the active integrations behind a stats read store allowed
 * traffic, so the response can say "not stored" instead of reporting zero.
 * Integration config is org-wide (no site axis) and only this flag is derived
 * from it, so a site-restricted caller learns nothing site-specific.
 */
async function loadAllowedTrafficCoverage(
  orgCondition: OrgConditionFor,
  integrationId: string | undefined
): Promise<AllowedTrafficCoverage> {
  const conditions: SQL[] = [eq(dnsFilterIntegrations.isActive, true)];
  withOrgCondition(conditions, orgCondition(dnsFilterIntegrations.orgId));
  if (integrationId) conditions.push(eq(dnsFilterIntegrations.id, integrationId));
  const rows = await db
    .select({ config: dnsFilterIntegrations.config })
    .from(dnsFilterIntegrations)
    .where(and(...conditions));
  return allowedTrafficCoverage(rows.map((row) => row.config));
}

// #12699 — DNSFilter's organization and policy ids are integers in its API.
const DNSFILTER_ID_PATTERN = /^[1-9]\d{0,17}$/;
const dnsFilterIdSchema = (field: string) =>
  z.string().regex(DNSFILTER_ID_PATTERN, `${field} must be a whole number (the DNSFilter ID)`);

const integrationConfigSchema = z.object({
  organizationId: z.string().min(1).optional(),
  accountId: z.string().min(1).optional(),
  apiEndpoint: z.string().url().optional(),
  syncInterval: z.number().int().min(5).max(1440).optional(),
  retentionDays: z.number().int().min(1).max(365).optional(),
  categories: z.array(z.string().min(1).max(100)).max(100).optional(),
  blocklistId: z.string().min(1).optional(),
  allowlistId: z.string().min(1).optional(),
  // DNSFilter only (#12699): the policy whose block and allow lists Breeze edits.
  policyId: dnsFilterIdSchema('policyId').optional(),
  // Pi-hole admin API version (v6 uses the session-based REST API). Defaults to
  // v5 when unset. Ignored by non-Pi-hole providers.
  piholeVersion: z.enum(['v5', 'v6']).optional(),
  // Opt-in to reach a carrier-grade-NAT (100.64.0.0/10) appliance endpoint — the
  // range an overlay network such as Tailscale assigns. Only honoured for the
  // on-prem appliance providers (Pi-hole / AdGuard Home) on a self-hosted
  // deployment; inert on hosted. Default absent (blocked). Enabling it is
  // recorded by the create-integration audit event below.
  allowCarrierNatEgress: z.boolean().optional(),
  // #10054 — store allowed DNS queries too. Default absent = blocked and
  // redirected events only. Editable later through PATCH /integrations/:id.
  storeAllowedTraffic: z.boolean().optional()
});

const createIntegrationSchema = z.object({
  orgId: z.string().guid().optional(),
  provider: z.enum(dnsProviderEnum.enumValues),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  apiKey: z.string().min(1).max(5000),
  apiSecret: z.string().max(5000).optional(),
  config: integrationConfigSchema.optional(),
  isActive: z.boolean().optional()
}).superRefine((data, ctx) => {
  if (data.provider === 'umbrella') {
    if (!data.apiSecret) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['apiSecret'],
        message: 'apiSecret is required for Cisco Umbrella'
      });
    }
    // NOTE: no organizationId check. The next-gen Umbrella Reports API
    // (api.umbrella.com/reports/v2/activity) carries no org path segment — the
    // OAuth2 token's `sub` claim (`org/<orgId>/client/<apiKey>`) scopes every
    // call — so requiring one blocks a working credential (#4597). The field
    // is still accepted, and still stored, for pre-existing integrations.
  }

  if (data.provider === 'cloudflare' && !data.config?.accountId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['config', 'accountId'],
      message: 'accountId is required for Cloudflare Gateway'
    });
  }

  if (data.provider === 'dnsfilter') {
    // #12699 — DNSFilter's API takes an integer organization_id and keeps block
    // and allow domains on a policy. It has no account ids or list objects, so
    // those keys would be stored and never work.
    if (data.config?.organizationId !== undefined && !DNSFILTER_ID_PATTERN.test(data.config.organizationId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['config', 'organizationId'],
        message: 'organizationId must be a whole number (the DNSFilter organization ID)'
      });
    }
    if (data.config?.accountId !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['config', 'accountId'],
        message: 'DNSFilter takes organizationId (the numeric DNSFilter organization ID), not accountId'
      });
    }
    for (const key of ['blocklistId', 'allowlistId'] as const) {
      if (data.config?.[key] !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['config', key],
          message: `DNSFilter keeps blocked and allowed domains on a policy: set policyId, not ${key}`
        });
      }
    }
  } else if (data.config?.policyId !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['config', 'policyId'],
      message: 'policyId applies to DNSFilter integrations only'
    });
  }

  if (data.provider === 'pihole' && !data.config?.apiEndpoint) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['config', 'apiEndpoint'],
      message: 'apiEndpoint is required for Pi-hole'
    });
  }

  if (data.provider === 'adguard_home') {
    if (!data.config?.apiEndpoint) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['config', 'apiEndpoint'],
        message: 'apiEndpoint is required for AdGuard Home (e.g. https://adguard.client.local)'
      });
    }
    if (!data.apiSecret) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['apiSecret'],
        message: 'apiSecret (HTTP Basic auth password) is required for AdGuard Home'
      });
    }
  }

  // SSRF guard — block tenant-supplied URLs that point at loopback,
  // link-local (cloud metadata), or in strict-mode at private/RFC1918
  // ranges. Per-provider mode is configured in SSRF_MODE_BY_PROVIDER.
  if (data.config?.apiEndpoint) {
    const guard = SSRF_MODE_BY_PROVIDER[data.provider];
    if (guard) {
      const result = checkSsrfSafe(data.config.apiEndpoint, {
        mode: guard.mode,
        hostnameAllowlist: guard.allowlist,
        // Only the on-prem appliance providers run in a mode that honours this;
        // the connect-time factory additionally requires a self-host deployment.
        allowCarrierNat: data.config?.allowCarrierNatEgress === true,
      });
      if (!result.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['config', 'apiEndpoint'],
          message: `apiEndpoint rejected: ${result.reason}`,
        });
      }
    }
  }
});

// #10931 — the org selected in the switcher; see resolveReadOrgScope.
const readOrgIdSchema = z.string().guid().optional();

const orgOnlyQuerySchema = z.object({
  orgId: readOrgIdSchema
});

const listEventsQuerySchema = z.object({
  orgId: readOrgIdSchema,
  start: z.string().optional(),
  end: z.string().optional(),
  action: z.enum(dnsActionEnum.enumValues).optional(),
  category: z.enum(dnsThreatCategoryEnum.enumValues).optional(),
  domain: z.string().max(500).optional(),
  deviceId: z.string().guid().optional(),
  integrationId: z.string().guid().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  // Opaque keyset cursor from a previous page's `pagination.nextCursor` (#10054).
  cursor: z.string().min(1).max(512).optional()
});

const statsQuerySchema = z.object({
  orgId: readOrgIdSchema,
  start: z.string().optional(),
  end: z.string().optional(),
  integrationId: z.string().guid().optional(),
  deviceId: z.string().guid().optional(),
  action: z.enum(dnsActionEnum.enumValues).optional(),
  category: z.enum(dnsThreatCategoryEnum.enumValues).optional(),
  topN: z.coerce.number().int().min(1).max(100).optional()
});

const topBlockedQuerySchema = z.object({
  orgId: readOrgIdSchema,
  start: z.string().optional(),
  end: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional()
});

const createPolicySchema = z.object({
  orgId: z.string().guid().optional(),
  integrationId: z.string().guid(),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  type: z.enum(['blocklist', 'allowlist']),
  domains: z.array(z.object({
    domain: z.string().min(1).max(500),
    reason: z.string().max(2000).optional()
  })).max(500).optional(),
  categories: z.array(z.enum(dnsThreatCategoryEnum.enumValues)).max(50).optional(),
  isActive: z.boolean().optional()
});

const patchPolicyDomainsSchema = z.object({
  add: z.array(z.object({
    domain: z.string().min(1).max(500),
    reason: z.string().max(2000).optional()
  })).max(500).optional(),
  remove: z.array(z.string().min(1).max(500)).max(500).optional()
}).superRefine((data, ctx) => {
  const addCount = data.add?.length ?? 0;
  const removeCount = data.remove?.length ?? 0;
  if (addCount + removeCount === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'At least one domain must be provided in add or remove'
    });
  }
});

dnsSecurityRoutes.get(
  '/integrations',
  requireScope('organization', 'partner', 'system'),
  // DNS configuration is part of the device-security surface. Match the
  // event/stat routes and the web/AI entry points instead of allowing every
  // authenticated tenant member to enumerate provider and sync metadata.
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', orgOnlyQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const scope = resolveReadOrgScope(auth, c.req.valid('query').orgId);
    if ('error' in scope) {
      return c.json({ error: scope.error }, scope.status);
    }

    const conditions: SQL[] = [];
    withOrgCondition(conditions, scope.orgCondition(dnsFilterIntegrations.orgId));

    const integrations = await db
      .select({
        id: dnsFilterIntegrations.id,
        orgId: dnsFilterIntegrations.orgId,
        provider: dnsFilterIntegrations.provider,
        name: dnsFilterIntegrations.name,
        description: dnsFilterIntegrations.description,
        config: dnsFilterIntegrations.config,
        isActive: dnsFilterIntegrations.isActive,
        lastSync: dnsFilterIntegrations.lastSync,
        lastSyncStatus: dnsFilterIntegrations.lastSyncStatus,
        lastSyncError: dnsFilterIntegrations.lastSyncError,
        totalEventsProcessed: dnsFilterIntegrations.totalEventsProcessed,
        createdAt: dnsFilterIntegrations.createdAt,
        updatedAt: dnsFilterIntegrations.updatedAt
      })
      .from(dnsFilterIntegrations)
      .where(whereOrUndefined(conditions))
      .orderBy(desc(dnsFilterIntegrations.createdAt));

    return c.json({ data: integrations });
  }
);

dnsSecurityRoutes.post(
  '/integrations',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  requireOrgWideIntegrationAccess,
  zValidator('json', createIntegrationSchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');

    const orgResult = resolveOrgId(auth, body.orgId);
    if ('error' in orgResult) {
      return c.json({ error: orgResult.error }, orgResult.status);
    }
    // Neither Breeze-managed org is a target: canAccessOrg is true for the
    // holding org under system scope, and the Quick Support org is in every
    // partner member's accessible set.
    const managedOrg = await managedOrgRefusal(orgResult.orgId);
    if (managedOrg) return c.json(managedOrg, 409);
    const [integration] = await db
      .insert(dnsFilterIntegrations)
      .values({
        orgId: orgResult.orgId,
        provider: body.provider,
        name: body.name,
        description: body.description,
        apiKey: encryptSecret(body.apiKey),
        apiSecret: encryptSecret(body.apiSecret),
        config: (body.config ?? {}) as DnsIntegrationConfig,
        isActive: body.isActive ?? true,
        createdBy: auth.user.id
      })
      .returning({
        id: dnsFilterIntegrations.id,
        orgId: dnsFilterIntegrations.orgId,
        name: dnsFilterIntegrations.name,
        provider: dnsFilterIntegrations.provider
      });

    if (!integration) {
      return c.json({ error: 'Failed to create integration' }, 500);
    }

    let syncScheduled = false;
    let warning: string | undefined;

    try {
      await scheduleDnsEventSync(integration.id);
      syncScheduled = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warning = `Integration created but initial sync scheduling failed: ${message}`;
      console.error('[dns-security] Initial sync scheduling failed:', error);
    }

    writeRouteAudit(c, {
      orgId: integration.orgId,
      action: 'dns.integration.create',
      resourceType: 'dns_integration',
      resourceId: integration.id,
      resourceName: integration.name,
      details: {
        provider: integration.provider,
        syncScheduled,
        // Record the carrier-NAT egress opt-in explicitly so enabling it leaves
        // an audit trail, not just a config blob.
        allowCarrierNatEgress: body.config?.allowCarrierNatEgress === true,
        storeAllowedTraffic: storesAllowedTraffic(body.config)
      }
    });

    return c.json({
      id: integration.id,
      orgId: integration.orgId,
      provider: integration.provider,
      name: integration.name,
      syncScheduled,
      warning
    }, 201);
  }
);

dnsSecurityRoutes.delete(
  '/integrations/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  requireOrgWideIntegrationAccess,
  async (c) => {
    const auth = c.get('auth');
    const integrationId = c.req.param('id')!;

    const conditions: SQL[] = [eq(dnsFilterIntegrations.id, integrationId)];
    withOrgCondition(conditions, auth.orgCondition(dnsFilterIntegrations.orgId));

    const [integration] = await db
      .select({
        id: dnsFilterIntegrations.id,
        orgId: dnsFilterIntegrations.orgId,
        name: dnsFilterIntegrations.name,
        isActive: dnsFilterIntegrations.isActive,
        lastSyncStatus: dnsFilterIntegrations.lastSyncStatus
      })
      .from(dnsFilterIntegrations)
      .where(and(...conditions))
      .limit(1);

    if (!integration) {
      return c.json({ error: 'Integration not found' }, 404);
    }

    // #10019 — two-phase delete. An integration's history can be tens of
    // millions of event and aggregation rows; deleting them inside this request
    // ran for minutes and deadlocked with the sync worker still inserting for
    // the same integration. Here we only stop the integration (the sync job
    // skips inactive rows) and mark it; the rows go in batches in
    // jobs/dnsSecurityRetention.ts, which then removes the integration itself.
    // A repeat DELETE on a row already being deleted just re-queues the job
    // (which is idempotent). The UI disables the button on a deleting row, so
    // that is an API-only recovery; the nightly sweep re-queues it otherwise.
    const alreadyDeleting = !integration.isActive
      && integration.lastSyncStatus === DNS_INTEGRATION_DELETING_STATUS;
    if (!alreadyDeleting) {
      await db
        .update(dnsFilterIntegrations)
        .set({ isActive: false, lastSyncStatus: DNS_INTEGRATION_DELETING_STATUS, updatedAt: new Date() })
        .where(eq(dnsFilterIntegrations.id, integration.id));
    }

    // Enqueue only once the deactivation has COMMITTED, so the job never reads
    // the row as still active. Fire-and-forget: if Redis is unavailable the
    // failure goes to Sentry and the nightly retention sweep re-enqueues every
    // row still marked deleting.
    runAfterDbContextCommit('dnsSecurity.integrationDelete', () =>
      enqueueDnsIntegrationDelete(integration.id).catch((error) => {
        console.error(
          `[dns-security] Background delete of integration ${integration.id} was not queued; ` +
          'the nightly retention sweep will retry it:',
          error
        );
        captureException(error);
      })
    );

    if (!alreadyDeleting) {
      writeRouteAudit(c, {
        orgId: integration.orgId,
        action: 'dns.integration.delete',
        resourceType: 'dns_integration',
        resourceId: integration.id,
        resourceName: integration.name,
        details: { mode: 'background' }
      });
    }

    return c.json({ success: true, id: integration.id, status: DNS_INTEGRATION_DELETING_STATUS }, 202);
  }
);

const updateIntegrationSchema = z.object({
  // null clears the override, so the deployment default
  // (DNS_SECURITY_RETENTION_DAYS_DEFAULT, 90 days) applies.
  retentionDays: z.number().int().min(1).max(365).nullable().optional(),
  // #10054 — store allowed DNS queries too (default: blocked + redirected
  // only). false removes the key, so the default applies. Future syncs only:
  // turning it off does not delete allowed rows already stored.
  storeAllowedTraffic: z.boolean().optional(),
  // #12507 — Pi-hole API generation (v6 = session-based REST API). Pi-hole
  // integrations only; the handler refuses it for any other provider.
  piholeVersion: integrationConfigSchema.shape.piholeVersion,
  // #12699 — DNSFilter organization and policy ids (DNSFilter integrations
  // only). null clears. Editable so an integration saved by the first DNSFilter
  // provider (an "Account ID", list ids) can be repaired in place.
  organizationId: dnsFilterIdSchema('organizationId').nullable().optional(),
  policyId: dnsFilterIdSchema('policyId').nullable().optional()
}).strict().refine(
  (body) => body.retentionDays !== undefined
    || body.storeAllowedTraffic !== undefined
    || body.piholeVersion !== undefined
    || body.organizationId !== undefined
    || body.policyId !== undefined,
  { message: 'Provide retentionDays, storeAllowedTraffic, piholeVersion, organizationId or policyId' }
);

// #10020 / #10054 — the integration fields editable after create are what
// Breeze stores for it: the retention window and the allowed-traffic opt-in.
// Strict schema: credentials and other provider config are not editable here
// (re-create the integration to change them). The provider-config exceptions
// are piholeVersion (#12507, Pi-hole only) and the DNSFilter organization and
// policy ids (#12699, DNSFilter only).
dnsSecurityRoutes.patch(
  '/integrations/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  requireOrgWideIntegrationAccess,
  zValidator('json', updateIntegrationSchema),
  async (c) => {
    const auth = c.get('auth');
    const integrationId = c.req.param('id')!;
    const body = c.req.valid('json');

    const conditions: SQL[] = [eq(dnsFilterIntegrations.id, integrationId)];
    withOrgCondition(conditions, auth.orgCondition(dnsFilterIntegrations.orgId));

    const [integration] = await db
      .select({
        id: dnsFilterIntegrations.id,
        orgId: dnsFilterIntegrations.orgId,
        name: dnsFilterIntegrations.name,
        provider: dnsFilterIntegrations.provider,
        config: dnsFilterIntegrations.config,
        isActive: dnsFilterIntegrations.isActive,
        lastSyncStatus: dnsFilterIntegrations.lastSyncStatus
      })
      .from(dnsFilterIntegrations)
      .where(and(...conditions))
      .limit(1);

    if (!integration) {
      return c.json({ error: 'Integration not found' }, 404);
    }
    const managedOrg = await managedOrgRefusal(integration.orgId);
    if (managedOrg) return c.json(managedOrg, 409);
    if (!integration.isActive && integration.lastSyncStatus === DNS_INTEGRATION_DELETING_STATUS) {
      return c.json({ error: 'Integration is being deleted' }, 409);
    }
    if (body.piholeVersion !== undefined && integration.provider !== 'pihole') {
      return c.json({ error: 'piholeVersion can only be set on a Pi-hole integration' }, 400);
    }
    if ((body.organizationId !== undefined || body.policyId !== undefined) && integration.provider !== 'dnsfilter') {
      return c.json({ error: 'organizationId and policyId can only be set on a DNSFilter integration' }, 400);
    }

    const previous = (integration.config ?? {}) as DnsIntegrationConfig;
    const config: DnsIntegrationConfig = { ...previous };
    const details: Record<string, { from: unknown; to: unknown }> = {};

    if (body.retentionDays !== undefined) {
      if (body.retentionDays === null) delete config.retentionDays;
      else config.retentionDays = body.retentionDays;
      details.retentionDays = { from: previous.retentionDays ?? null, to: body.retentionDays };
    }
    if (body.storeAllowedTraffic !== undefined) {
      // Only an explicit true is stored; off removes the key (the default).
      if (body.storeAllowedTraffic) config.storeAllowedTraffic = true;
      else delete config.storeAllowedTraffic;
      details.storeAllowedTraffic = { from: storesAllowedTraffic(previous), to: body.storeAllowedTraffic };
    }

    if (body.piholeVersion !== undefined) {
      config.piholeVersion = body.piholeVersion;
      details.piholeVersion = { from: previous.piholeVersion ?? 'v5', to: body.piholeVersion };
    }

    if (body.organizationId !== undefined) {
      // The legacy DNSFilter "Account ID" was read as the organization id; the
      // new value replaces it, so it goes too (audited as the `from`).
      delete config.accountId;
      if (body.organizationId === null) delete config.organizationId;
      else config.organizationId = body.organizationId;
      details.organizationId = { from: previous.organizationId ?? previous.accountId ?? null, to: body.organizationId };
    }
    if (body.policyId !== undefined) {
      if (body.policyId === null) delete config.policyId;
      else config.policyId = body.policyId;
      details.policyId = { from: previous.policyId ?? null, to: body.policyId };
    }

    await db
      .update(dnsFilterIntegrations)
      .set({ config, updatedAt: new Date() })
      .where(eq(dnsFilterIntegrations.id, integration.id));

    writeRouteAudit(c, {
      orgId: integration.orgId,
      action: 'dns.integration.update',
      resourceType: 'dns_integration',
      resourceId: integration.id,
      resourceName: integration.name,
      details
    });

    return c.json({
      id: integration.id,
      retentionDays: config.retentionDays ?? null,
      storeAllowedTraffic: storesAllowedTraffic(config)
    });
  }
);

dnsSecurityRoutes.post(
  '/integrations/:id/sync',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const auth = c.get('auth');
    const integrationId = c.req.param('id')!;

    const conditions: SQL[] = [eq(dnsFilterIntegrations.id, integrationId)];
    withOrgCondition(conditions, auth.orgCondition(dnsFilterIntegrations.orgId));

    const [integration] = await db
      .select({
        id: dnsFilterIntegrations.id,
        orgId: dnsFilterIntegrations.orgId,
        isActive: dnsFilterIntegrations.isActive,
        lastSyncStatus: dnsFilterIntegrations.lastSyncStatus
      })
      .from(dnsFilterIntegrations)
      .where(and(...conditions))
      .limit(1);

    if (!integration) {
      return c.json({ error: 'Integration not found' }, 404);
    }
    if (!integration.isActive && integration.lastSyncStatus === DNS_INTEGRATION_DELETING_STATUS) {
      return c.json({ error: 'Integration is being deleted' }, 409);
    }

    const jobId = await scheduleDnsEventSync(integration.id);
    return c.json({ success: true, jobId });
  }
);

dnsSecurityRoutes.get(
  '/events',
  requireScope('organization', 'partner', 'system'),
  // Populates `permissions` in context (site-scope narrowing below depends on
  // it) and gates device-telemetry reads behind DEVICES_READ.
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', listEventsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const scope = resolveReadOrgScope(auth, query.orgId);
    if ('error' in scope) {
      return c.json({ error: scope.error }, scope.status);
    }

    const start = parseDateOrNull(query.start);
    if (query.start && !start) {
      return c.json({ error: 'Invalid start date' }, 400);
    }

    const end = parseDateOrNull(query.end);
    if (query.end && !end) {
      return c.json({ error: 'Invalid end date' }, 400);
    }

    // #10054: a request with no `start` reads the last 7 days, not the org's
    // whole history, and the 90-day ceiling covers an open-ended `start` too.
    const window = resolveDnsEventsWindow(start, end);
    if (!window.ok) {
      return c.json({ error: window.error }, 400);
    }

    let cursor: DnsEventsCursor | null = null;
    if (query.cursor !== undefined) {
      if (query.offset !== undefined) {
        return c.json({ error: 'cursor and offset cannot be combined' }, 400);
      }
      cursor = decodeDnsEventsCursor(query.cursor);
      if (!cursor) {
        return c.json({ error: 'Invalid cursor' }, 400);
      }
    }

    const conditions: SQL[] = [];
    withOrgCondition(conditions, scope.orgCondition(dnsSecurityEvents.orgId));
    conditions.push(gte(dnsSecurityEvents.timestamp, window.start));
    if (window.end) conditions.push(lte(dnsSecurityEvents.timestamp, window.end));
    // Literal, so the blocked-only list can use the partial index under a cached plan.
    if (query.action) conditions.push(dnsEventsActionCondition(query.action));
    if (query.category) conditions.push(eq(dnsSecurityEvents.category, query.category));
    if (query.deviceId) conditions.push(eq(dnsSecurityEvents.deviceId, query.deviceId));
    if (query.integrationId) conditions.push(eq(dnsSecurityEvents.integrationId, query.integrationId));
    if (query.domain) conditions.push(ilike(dnsSecurityEvents.domain, `%${escapeLike(query.domain)}%`));

    // Site-scope narrowing (app-layer authz axis — RLS does not defend it).
    // Only applies when the caller has `allowedSiteIds`. deviceId is NULLABLE,
    // so provider-level (null-device) rows stay visible.
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (perms?.allowedSiteIds && auth.orgId) {
      const allowedDeviceIds = await resolveSiteAllowedDeviceIds(auth.orgId, perms);
      if (query.deviceId && !allowedDeviceIds!.includes(query.deviceId)) {
        return c.json({ error: 'Device not found or access denied' }, 403);
      }
      conditions.push(siteNarrowCondition(dnsSecurityEvents.deviceId, allowedDeviceIds!));
    }

    const limit = query.limit ?? 100;
    const offset = query.offset ?? 0;

    const page = await listDnsSecurityEventsPage({
      where: whereOrUndefined(conditions),
      limit,
      cursor,
      offset,
    });

    return c.json({
      data: page.rows,
      pagination: {
        limit,
        offset,
        total: page.total,
        totalCapped: page.totalCapped,
        nextCursor: page.nextCursor,
      },
      window: {
        start: window.start.toISOString(),
        end: window.end ? window.end.toISOString() : null,
      },
    });
  }
);

dnsSecurityRoutes.get(
  '/stats',
  requireScope('organization', 'partner', 'system'),
  // Populates `permissions` in context (site-scope narrowing below depends on
  // it) and gates device-telemetry reads behind DEVICES_READ.
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', statsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const scope = resolveReadOrgScope(auth, query.orgId);
    if ('error' in scope) {
      return c.json({ error: scope.error }, scope.status);
    }

    const start = parseDateOrNull(query.start);
    if (query.start && !start) {
      return c.json({ error: 'Invalid start date' }, 400);
    }

    const end = parseDateOrNull(query.end);
    if (query.end && !end) {
      return c.json({ error: 'Invalid end date' }, 400);
    }

    const windowError = validateTimeWindow(start, end);
    if (windowError) {
      return c.json({ error: windowError }, 400);
    }

    const conditions: SQL[] = [];
    withOrgCondition(conditions, scope.orgCondition(dnsSecurityEvents.orgId));
    if (start) conditions.push(gte(dnsSecurityEvents.timestamp, start));
    if (end) conditions.push(lte(dnsSecurityEvents.timestamp, end));
    if (query.integrationId) conditions.push(eq(dnsSecurityEvents.integrationId, query.integrationId));
    if (query.deviceId) conditions.push(eq(dnsSecurityEvents.deviceId, query.deviceId));
    if (query.action) conditions.push(eq(dnsSecurityEvents.action, query.action));
    if (query.category) conditions.push(eq(dnsSecurityEvents.category, query.category));

    // Site-scope narrowing (app-layer authz axis — RLS does not defend it).
    // Resolved once and applied to both the raw and aggregation code paths.
    // deviceId is NULLABLE, so provider-level (null-device) rows stay visible.
    const perms = c.get('permissions') as UserPermissions | undefined;
    let allowedDeviceIds: string[] | null = null;
    if (perms?.allowedSiteIds && auth.orgId) {
      allowedDeviceIds = await resolveSiteAllowedDeviceIds(auth.orgId, perms);
      if (query.deviceId && !allowedDeviceIds!.includes(query.deviceId)) {
        return c.json({ error: 'Device not found or access denied' }, 403);
      }
      conditions.push(siteNarrowCondition(dnsSecurityEvents.deviceId, allowedDeviceIds!));
    }

    const topN = query.topN ?? 10;
    const where = whereOrUndefined(conditions);

    if (shouldUseAggregations(start, end)) {
      const aggConditions: SQL[] = [];
      withOrgCondition(aggConditions, scope.orgCondition(dnsEventAggregations.orgId));
      if (start) aggConditions.push(gte(dnsEventAggregations.date, toDateKey(start)));
      if (end) aggConditions.push(lte(dnsEventAggregations.date, toDateKey(end)));
      if (query.integrationId) aggConditions.push(eq(dnsEventAggregations.integrationId, query.integrationId));
      if (query.deviceId) aggConditions.push(eq(dnsEventAggregations.deviceId, query.deviceId));
      if (query.category) aggConditions.push(eq(dnsEventAggregations.category, query.category));
      if (allowedDeviceIds !== null) {
        aggConditions.push(siteNarrowCondition(dnsEventAggregations.deviceId, allowedDeviceIds));
      }

      const aggWhere = whereOrUndefined(aggConditions);
      const [aggCountRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(dnsEventAggregations)
        .where(aggWhere);

      if (Number(aggCountRow?.count ?? 0) > 0) {
        const aggTopBlockedConditions = [
          ...aggConditions,
          sql`${dnsEventAggregations.blockedQueries} > 0`,
          sql`${dnsEventAggregations.domain} is not null`
        ];
        const aggTopDevicesConditions = [
          ...aggConditions,
          sql`${dnsEventAggregations.blockedQueries} > 0`
        ];
        const topCategoryCountExpr: SQL<number> = query.action === 'blocked'
          ? sql<number>`coalesce(sum(${dnsEventAggregations.blockedQueries}), 0)::int`
          : query.action === 'allowed'
            ? sql<number>`coalesce(sum(${dnsEventAggregations.allowedQueries}), 0)::int`
            : query.action === 'redirected'
              ? sql<number>`coalesce(sum(${dnsEventAggregations.totalQueries} - ${dnsEventAggregations.blockedQueries} - ${dnsEventAggregations.allowedQueries}), 0)::int`
              : sql<number>`coalesce(sum(${dnsEventAggregations.totalQueries}), 0)::int`;

        const [rawSummary, topBlockedDomains, topCategories, topDevices] = await Promise.all([
          db
            .select({
              totalQueries: sql<number>`coalesce(sum(${dnsEventAggregations.totalQueries}), 0)::int`,
              blockedQueries: sql<number>`coalesce(sum(${dnsEventAggregations.blockedQueries}), 0)::int`,
              allowedQueries: sql<number>`coalesce(sum(${dnsEventAggregations.allowedQueries}), 0)::int`
            })
            .from(dnsEventAggregations)
            .where(aggWhere),
          query.action && query.action !== 'blocked'
            ? Promise.resolve([])
            : db
              .select({
                domain: dnsEventAggregations.domain,
                category: dnsEventAggregations.category,
                count: sql<number>`coalesce(sum(${dnsEventAggregations.blockedQueries}), 0)::int`
              })
              .from(dnsEventAggregations)
              .where(and(...aggTopBlockedConditions))
              .groupBy(dnsEventAggregations.domain, dnsEventAggregations.category)
              .orderBy(desc(sql`coalesce(sum(${dnsEventAggregations.blockedQueries}), 0)`))
              .limit(topN),
          db
            .select({
              category: dnsEventAggregations.category,
              count: topCategoryCountExpr
            })
            .from(dnsEventAggregations)
            .where(and(...aggConditions, sql`${dnsEventAggregations.category} is not null`))
            .groupBy(dnsEventAggregations.category)
            .orderBy(desc(topCategoryCountExpr))
            .limit(topN),
          query.action && query.action !== 'blocked'
            ? Promise.resolve([])
            : db
              .select({
                deviceId: dnsEventAggregations.deviceId,
                hostname: devices.hostname,
                blockedCount: sql<number>`coalesce(sum(${dnsEventAggregations.blockedQueries}), 0)::int`
              })
              .from(dnsEventAggregations)
              .leftJoin(devices, eq(dnsEventAggregations.deviceId, devices.id))
              .where(and(...aggTopDevicesConditions))
              .groupBy(dnsEventAggregations.deviceId, devices.hostname)
              .orderBy(desc(sql`coalesce(sum(${dnsEventAggregations.blockedQueries}), 0)`))
              .limit(topN)
        ]);

        const summaryBase = rawSummary[0] ?? {
          totalQueries: 0,
          blockedQueries: 0,
          allowedQueries: 0
        };
        const redirectedFromTotals = Math.max(
          0,
          summaryBase.totalQueries - summaryBase.blockedQueries - summaryBase.allowedQueries
        );

        const summaryRow = query.action === 'blocked'
          ? {
            totalQueries: summaryBase.blockedQueries,
            blockedQueries: summaryBase.blockedQueries,
            allowedQueries: 0,
            redirectedQueries: 0
          }
          : query.action === 'allowed'
            ? {
              totalQueries: summaryBase.allowedQueries,
              blockedQueries: 0,
              allowedQueries: summaryBase.allowedQueries,
              redirectedQueries: 0
            }
            : query.action === 'redirected'
              ? {
                totalQueries: redirectedFromTotals,
                blockedQueries: 0,
                allowedQueries: 0,
                redirectedQueries: redirectedFromTotals
              }
              : {
                totalQueries: summaryBase.totalQueries,
                blockedQueries: summaryBase.blockedQueries,
                allowedQueries: summaryBase.allowedQueries,
                redirectedQueries: redirectedFromTotals
              };

        const blockedRate = summaryRow.totalQueries > 0
          ? Number(((summaryRow.blockedQueries / summaryRow.totalQueries) * 100).toFixed(2))
          : 0;
        const allowedTraffic = await loadAllowedTrafficCoverage(scope.orgCondition, query.integrationId);

        return c.json({
          summary: applyAllowedTrafficCoverage({ ...summaryRow, blockedRate }, allowedTraffic, query.action),
          allowedTraffic,
          topBlockedDomains,
          topCategories,
          topDevices,
          source: 'aggregated'
        });
      }
    }

    const topBlockedConditions = [...conditions, eq(dnsSecurityEvents.action, 'blocked')];
    const topCategoryConditions = [...conditions, sql`${dnsSecurityEvents.category} is not null`];
    const topDeviceConditions = [...conditions, eq(dnsSecurityEvents.action, 'blocked')];

    const [summary, topBlockedDomains, topCategories, topDevices] = await Promise.all([
      db
        .select({
          totalQueries: sql<number>`count(*)::int`,
          blockedQueries: sql<number>`sum(case when ${dnsSecurityEvents.action} = 'blocked' then 1 else 0 end)::int`,
          allowedQueries: sql<number>`sum(case when ${dnsSecurityEvents.action} = 'allowed' then 1 else 0 end)::int`,
          redirectedQueries: sql<number>`sum(case when ${dnsSecurityEvents.action} = 'redirected' then 1 else 0 end)::int`,
        })
        .from(dnsSecurityEvents)
        .where(where),
      db
        .select({
          domain: dnsSecurityEvents.domain,
          category: dnsSecurityEvents.category,
          count: sql<number>`count(*)::int`
        })
        .from(dnsSecurityEvents)
        .where(and(...topBlockedConditions))
        .groupBy(dnsSecurityEvents.domain, dnsSecurityEvents.category)
        .orderBy(desc(sql`count(*)`))
        .limit(topN),
      db
        .select({
          category: dnsSecurityEvents.category,
          count: sql<number>`count(*)::int`
        })
        .from(dnsSecurityEvents)
        .where(and(...topCategoryConditions))
        .groupBy(dnsSecurityEvents.category)
        .orderBy(desc(sql`count(*)`))
        .limit(topN),
      db
        .select({
          deviceId: dnsSecurityEvents.deviceId,
          hostname: devices.hostname,
          blockedCount: sql<number>`count(*)::int`
        })
        .from(dnsSecurityEvents)
        .leftJoin(devices, eq(dnsSecurityEvents.deviceId, devices.id))
        .where(and(...topDeviceConditions))
        .groupBy(dnsSecurityEvents.deviceId, devices.hostname)
        .orderBy(desc(sql`count(*)`))
        .limit(topN)
    ]);

    const summaryRow = summary[0] ?? {
      totalQueries: 0,
      blockedQueries: 0,
      allowedQueries: 0,
      redirectedQueries: 0
    };
    const blockedRate = summaryRow.totalQueries > 0
      ? Number(((summaryRow.blockedQueries / summaryRow.totalQueries) * 100).toFixed(2))
      : 0;
    const allowedTraffic = await loadAllowedTrafficCoverage(scope.orgCondition, query.integrationId);

    return c.json({
      summary: applyAllowedTrafficCoverage({ ...summaryRow, blockedRate }, allowedTraffic, query.action),
      allowedTraffic,
      topBlockedDomains,
      topCategories,
      topDevices,
      source: 'raw'
    });
  }
);

dnsSecurityRoutes.get(
  '/top-blocked',
  requireScope('organization', 'partner', 'system'),
  // Populates `permissions` in context (site-scope narrowing below depends on
  // it) and gates device-telemetry reads behind DEVICES_READ. Mirrors /events
  // and /stats — without this the org-wide ranking + per-domain distinct-device
  // counts would leak across sites for a site-restricted caller.
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', topBlockedQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const scope = resolveReadOrgScope(auth, query.orgId);
    if ('error' in scope) {
      return c.json({ error: scope.error }, scope.status);
    }

    const start = parseDateOrNull(query.start);
    if (query.start && !start) {
      return c.json({ error: 'Invalid start date' }, 400);
    }

    const end = parseDateOrNull(query.end);
    if (query.end && !end) {
      return c.json({ error: 'Invalid end date' }, 400);
    }

    const windowError = validateTimeWindow(start, end);
    if (windowError) {
      return c.json({ error: windowError }, 400);
    }

    // Site-scope narrowing (app-layer authz axis — RLS does not defend it).
    // Resolved once and applied to both the raw and aggregation code paths.
    // deviceId is NULLABLE, so provider-level (null-device) rows stay visible.
    const perms = c.get('permissions') as UserPermissions | undefined;
    let allowedDeviceIds: string[] | null = null;
    if (perms?.allowedSiteIds && auth.orgId) {
      allowedDeviceIds = await resolveSiteAllowedDeviceIds(auth.orgId, perms);
    }

    const conditions: SQL[] = [eq(dnsSecurityEvents.action, 'blocked')];
    withOrgCondition(conditions, scope.orgCondition(dnsSecurityEvents.orgId));
    if (start) conditions.push(gte(dnsSecurityEvents.timestamp, start));
    if (end) conditions.push(lte(dnsSecurityEvents.timestamp, end));
    if (allowedDeviceIds !== null) {
      conditions.push(siteNarrowCondition(dnsSecurityEvents.deviceId, allowedDeviceIds));
    }

    if (shouldUseAggregations(start, end)) {
      const aggConditions: SQL[] = [];
      withOrgCondition(aggConditions, scope.orgCondition(dnsEventAggregations.orgId));
      if (start) aggConditions.push(gte(dnsEventAggregations.date, toDateKey(start)));
      if (end) aggConditions.push(lte(dnsEventAggregations.date, toDateKey(end)));
      if (allowedDeviceIds !== null) {
        aggConditions.push(siteNarrowCondition(dnsEventAggregations.deviceId, allowedDeviceIds));
      }

      const [aggCountRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(dnsEventAggregations)
        .where(whereOrUndefined(aggConditions));

      if (Number(aggCountRow?.count ?? 0) > 0) {
        const aggTopBlockedConditions = [
          ...aggConditions,
          sql`${dnsEventAggregations.blockedQueries} > 0`,
          sql`${dnsEventAggregations.domain} is not null`
        ];

        const topBlockedAgg = await db
          .select({
            domain: dnsEventAggregations.domain,
            category: dnsEventAggregations.category,
            count: sql<number>`coalesce(sum(${dnsEventAggregations.blockedQueries}), 0)::int`,
            devices: sql<number>`count(distinct ${dnsEventAggregations.deviceId})::int`
          })
          .from(dnsEventAggregations)
          .where(and(...aggTopBlockedConditions))
          .groupBy(dnsEventAggregations.domain, dnsEventAggregations.category)
          .orderBy(desc(sql`coalesce(sum(${dnsEventAggregations.blockedQueries}), 0)`))
          .limit(query.limit ?? 20);

        return c.json({ data: topBlockedAgg, source: 'aggregated' });
      }
    }

    const topBlocked = await db
      .select({
        domain: dnsSecurityEvents.domain,
        category: dnsSecurityEvents.category,
        count: sql<number>`count(*)::int`,
        devices: sql<number>`count(distinct ${dnsSecurityEvents.deviceId})::int`
      })
      .from(dnsSecurityEvents)
      .where(and(...conditions))
      .groupBy(dnsSecurityEvents.domain, dnsSecurityEvents.category)
      .orderBy(desc(sql`count(*)`))
      .limit(query.limit ?? 20);

    return c.json({ data: topBlocked, source: 'raw' });
  }
);

dnsSecurityRoutes.get(
  '/policies',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', orgOnlyQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const scope = resolveReadOrgScope(auth, c.req.valid('query').orgId);
    if ('error' in scope) {
      return c.json({ error: scope.error }, scope.status);
    }
    const conditions: SQL[] = [];
    withOrgCondition(conditions, scope.orgCondition(dnsPolicies.orgId));

    const policies = await db
      .select({
        id: dnsPolicies.id,
        orgId: dnsPolicies.orgId,
        integrationId: dnsPolicies.integrationId,
        integrationName: dnsFilterIntegrations.name,
        provider: dnsFilterIntegrations.provider,
        name: dnsPolicies.name,
        description: dnsPolicies.description,
        type: dnsPolicies.type,
        domains: dnsPolicies.domains,
        categories: dnsPolicies.categories,
        syncStatus: dnsPolicies.syncStatus,
        lastSynced: dnsPolicies.lastSynced,
        syncError: dnsPolicies.syncError,
        isActive: dnsPolicies.isActive,
        createdAt: dnsPolicies.createdAt,
        updatedAt: dnsPolicies.updatedAt
      })
      .from(dnsPolicies)
      .innerJoin(dnsFilterIntegrations, eq(dnsPolicies.integrationId, dnsFilterIntegrations.id))
      .where(whereOrUndefined(conditions))
      .orderBy(desc(dnsPolicies.createdAt));

    return c.json({ data: policies });
  }
);

dnsSecurityRoutes.post(
  '/policies',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  zValidator('json', createPolicySchema),
  async (c) => {
    const auth = c.get('auth');
    // A DNS policy applies to the whole organization; a site- or
    // device-restricted caller cannot create or edit it.
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const body = c.req.valid('json');

    // The owning org comes from the integration, not the request (#8329).
    // Integrations are org-owned and a policy always targets one, so a
    // partner user with several orgs needs no `orgId` in the body. An explicit
    // `orgId` is still access-checked first and must match the integration.
    if (body.orgId) {
      const orgResult = resolveOrgId(auth, body.orgId);
      if ('error' in orgResult) {
        return c.json({ error: orgResult.error }, orgResult.status);
      }
    }

    const integrationConditions: SQL[] = [eq(dnsFilterIntegrations.id, body.integrationId)];
    withOrgCondition(integrationConditions, auth.orgCondition(dnsFilterIntegrations.orgId));

    const [integration] = await db
      .select({
        id: dnsFilterIntegrations.id,
        orgId: dnsFilterIntegrations.orgId
      })
      .from(dnsFilterIntegrations)
      .where(and(...integrationConditions))
      .limit(1);

    // Same 404 for "does not exist" and "not yours", so integration IDs in
    // other tenants cannot be probed. canAccessOrg re-checks the row's org on
    // top of the scoped query.
    if (!integration || !auth.canAccessOrg(integration.orgId)) {
      return c.json({ error: 'Integration not found' }, 404);
    }
    const managedOrg = await managedOrgRefusal(integration.orgId);
    if (managedOrg) return c.json(managedOrg, 409);

    if (body.orgId && body.orgId !== integration.orgId) {
      return c.json({
        error: 'orgId does not match the organization that owns this integration; omit orgId to use the integration\'s organization'
      }, 400);
    }

    const nowIso = new Date().toISOString();
    const normalizedDomains: DnsPolicyDomain[] = (body.domains ?? [])
      .flatMap((entry): DnsPolicyDomain[] => {
        const domain = normalizeDomain(entry.domain);
        if (!domain) return [];
        return [{
          domain,
          reason: entry.reason,
          addedAt: nowIso,
          addedBy: auth.user.id
        }];
      });

    const [policy] = await db
      .insert(dnsPolicies)
      .values({
        orgId: integration.orgId,
        integrationId: integration.id,
        name: body.name,
        description: body.description,
        type: body.type,
        domains: normalizedDomains,
        categories: body.categories ?? [],
        syncStatus: 'pending',
        isActive: body.isActive ?? true,
        createdBy: auth.user.id
      })
      .returning();

    if (!policy) {
      return c.json({ error: 'Failed to create policy' }, 500);
    }

    let syncScheduled = false;
    let warning: string | undefined;

    try {
      await schedulePolicySync(policy.id, {
        add: normalizedDomains.map((entry) => entry.domain)
      });
      syncScheduled = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warning = `Policy created but sync scheduling failed: ${message}`;
      console.error('[dns-security] Policy sync scheduling failed:', error);
    }

    writeRouteAudit(c, {
      orgId: policy.orgId,
      action: 'dns.policy.create',
      resourceType: 'dns_policy',
      resourceId: policy.id,
      resourceName: policy.name,
      details: {
        type: policy.type,
        domainCount: normalizedDomains.length,
        syncScheduled
      }
    });

    return c.json({ ...policy, syncScheduled, warning }, 201);
  }
);

dnsSecurityRoutes.patch(
  '/policies/:id/domains',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  zValidator('json', patchPolicyDomainsSchema),
  async (c) => {
    const auth = c.get('auth');
    // A DNS policy applies to the whole organization; a site- or
    // device-restricted caller cannot create or edit it.
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const policyId = c.req.param('id')!;
    const body = c.req.valid('json');

    const conditions: SQL[] = [eq(dnsPolicies.id, policyId)];
    withOrgCondition(conditions, auth.orgCondition(dnsPolicies.orgId));

    const [policy] = await db
      .select()
      .from(dnsPolicies)
      .where(and(...conditions))
      .limit(1);

    if (!policy) {
      return c.json({ error: 'Policy not found' }, 404);
    }
    const managedOrg = await managedOrgRefusal(policy.orgId);
    if (managedOrg) return c.json(managedOrg, 409);

    const existingDomains = Array.isArray(policy.domains) ? policy.domains : [];
    const byDomain = new Map<string, DnsPolicyDomain>();
    for (const item of existingDomains) {
      const normalized = normalizeDomain(item.domain);
      if (!normalized) continue;
      byDomain.set(normalized, {
        domain: normalized,
        reason: item.reason,
        addedAt: item.addedAt,
        addedBy: item.addedBy
      });
    }

    const removedDomains: string[] = [];
    for (const domain of body.remove ?? []) {
      const normalized = normalizeDomain(domain);
      if (!normalized) continue;
      if (byDomain.delete(normalized)) {
        removedDomains.push(normalized);
      }
    }

    const addedDomains: string[] = [];
    for (const entry of body.add ?? []) {
      const normalized = normalizeDomain(entry.domain);
      if (!normalized) continue;
      if (byDomain.has(normalized)) continue;
      byDomain.set(normalized, {
        domain: normalized,
        reason: entry.reason,
        addedAt: new Date().toISOString(),
        addedBy: auth.user.id
      });
      addedDomains.push(normalized);
    }

    const updatedDomains = Array.from(byDomain.values());

    await db
      .update(dnsPolicies)
      .set({
        domains: updatedDomains,
        // The sync removes from the provider only what this record lists.
        pendingRemovals: pendingRemovalsAfterEdit({ removed: removedDomains, added: addedDomains }),
        syncStatus: 'pending',
        syncError: null,
        updatedAt: new Date()
      })
      .where(eq(dnsPolicies.id, policy.id));

    let syncScheduled = false;
    let warning: string | undefined;

    if (addedDomains.length > 0 || removedDomains.length > 0) {
      try {
        await schedulePolicySync(policy.id, { add: addedDomains });
        syncScheduled = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        warning = `Domains updated but sync scheduling failed: ${message}`;
        console.error('[dns-security] Policy domain sync scheduling failed:', error);
      }
    }

    writeRouteAudit(c, {
      orgId: policy.orgId,
      action: 'dns.policy.update_domains',
      resourceType: 'dns_policy',
      resourceId: policy.id,
      resourceName: policy.name,
      details: {
        added: addedDomains.length,
        removed: removedDomains.length,
        syncScheduled
      }
    });

    return c.json({
      success: true,
      policyId: policy.id,
      domainCount: updatedDomains.length,
      added: addedDomains,
      removed: removedDomains,
      syncScheduled,
      warning
    });
  }
);

export { dnsSecurityRoutes };
