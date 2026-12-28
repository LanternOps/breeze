/**
 * Printer supplies page reads (#13018 W02, spec §7):
 *
 *   GET /monitoring/printers?orgId=&siteId=               -> PrinterFleetResponse
 *   GET /monitoring/printers/usage?from=&to=&orgId=&siteId= -> PrinterUsageResponse
 *
 * Mounted as another sub-router at /monitoring in index.ts. Reads run in the
 * request's db access context; no system-context escalation.
 *
 * Scope: the org predicate comes from `resolveAnalyticsOrgScope`, which keeps a
 * partner's full reach when no org is selected (the page's default view) and
 * only ever narrows with `orgId`. System scope must name an org, or the scan
 * would cover every tenant. A site-restricted caller is ALWAYS narrowed to its
 * sites (canAccessSite for an explicit `siteId`, the allow-list otherwise), and
 * an empty allow-list answers an empty response, never everything.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { PrinterFleetResponse, PrinterUsageResponse } from '@breeze/shared';
import { zValidator } from '../lib/validation';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { PERMISSIONS, canAccessSite, type UserPermissions } from '../services/permissions';
import { resolveAnalyticsOrgScope } from './analyticsQueryScope';
import { normalizeSiteAllowlist } from '../services/siteAllowlist';
import {
  loadPrinterFleet,
  loadPrinterUsage,
  PrinterUsageRangeTooLargeError,
  type PrinterReadScope,
} from '../services/networkPrinterFleet';

export const monitoringPrintersRoutes = new Hono();
monitoringPrintersRoutes.use('*', authMiddleware);

const MAX_USAGE_RANGE_DAYS = 366;
const DAY_MS = 86_400_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const fleetQuerySchema = z.object({
  orgId: z.string().optional(),
  siteId: z.string().guid().optional(),
});

const usageQuerySchema = fleetQuerySchema.extend({
  from: z.string().optional(),
  to: z.string().optional(),
});

type ResolvedScope =
  | { ok: true; scope: PrinterReadScope; restrictedToNothing: boolean }
  | { ok: false; status: 400 | 403; error: string };

/** Handler steps 1-4, shared by both routes. */
function resolvePrinterScope(
  auth: AuthContext,
  permissions: UserPermissions | undefined,
  query: { orgId?: string; siteId?: string },
): ResolvedScope {
  const org = resolveAnalyticsOrgScope(auth, query.orgId);
  if (!org.ok) return { ok: false, status: org.status, error: org.error };
  if (auth.scope === 'system' && !org.orgId) {
    return { ok: false, status: 400, error: 'orgId is required for system scope' };
  }
  // Fail closed on a malformed allow-list (non-array counts as no sites), the repo rule in siteAllowlist.ts.
  const normalized = normalizeSiteAllowlist(permissions?.allowedSiteIds);
  const allowedSiteIds = normalized ? [...normalized] : undefined;
  if (query.siteId && allowedSiteIds && !canAccessSite(permissions!, query.siteId)) {
    return { ok: false, status: 403, error: 'Access to this site denied' };
  }
  return {
    ok: true,
    scope: { orgCondition: org.orgCondition, orgId: org.orgId, siteId: query.siteId ?? null, allowedSiteIds },
    restrictedToNothing: Array.isArray(allowedSiteIds) && allowedSiteIds.length === 0,
  };
}

function parseDay(value: string | undefined): number | null {
  if (!value || !DATE_ONLY.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  // Reject calendar overflow (2026-02-30 rolling into March).
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) return null;
  return ms;
}

type RangeResult = { ok: true; from: string; to: string; days: number } | { ok: false; error: string };

function parseUsageRange(from: string | undefined, to: string | undefined): RangeResult {
  const fromMs = parseDay(from);
  const toMs = parseDay(to);
  if (fromMs === null || toMs === null) return { ok: false, error: 'from and to must be valid dates (YYYY-MM-DD)' };
  if (fromMs > toMs) return { ok: false, error: 'from must be on or before to' };
  const days = Math.round((toMs - fromMs) / DAY_MS) + 1;
  if (days > MAX_USAGE_RANGE_DAYS) return { ok: false, error: `Range cannot exceed ${MAX_USAGE_RANGE_DAYS} days` };
  return { ok: true, from: from!, to: to!, days };
}

monitoringPrintersRoutes.get(
  '/printers',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', fleetQuerySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');

    const resolved = resolvePrinterScope(auth, permissions, query);
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
    if (resolved.restrictedToNothing) {
      const empty: PrinterFleetResponse = {
        generatedAt: new Date().toISOString(),
        truncated: false,
        supplyHistoryTruncated: false,
        summary: { monitored: 0, low: 0, critical: 0, runsOutSoon: 0, notReporting: 0, notMonitored: 0 },
        printers: [],
      };
      return c.json(empty);
    }

    return c.json(await loadPrinterFleet(resolved.scope));
  },
);

monitoringPrintersRoutes.get(
  '/printers/usage',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', usageQuerySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');

    const resolved = resolvePrinterScope(auth, permissions, query);
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
    // The range is validated before the empty answer below, so that answer can echo a real range.
    const range = parseUsageRange(query.from, query.to);
    if (!range.ok) return c.json({ error: range.error }, 400);
    if (resolved.restrictedToNothing) {
      const empty: PrinterUsageResponse = {
        range: { from: range.from, to: range.to, days: range.days },
        truncated: false,
        orgs: [],
      };
      return c.json(empty);
    }

    // The service throws after its read succeeded (a JS error, not a failed statement), so this catch leaves the
    // request's transaction intact. Page totals are never served partial.
    try {
      return c.json(await loadPrinterUsage(resolved.scope, { from: range.from, to: range.to }));
    } catch (err) {
      if (err instanceof PrinterUsageRangeTooLargeError) {
        return c.json({ error: 'Range too large for this scope. Narrow the organization, the site or the dates.' }, 400);
      }
      throw err;
    }
  },
);
