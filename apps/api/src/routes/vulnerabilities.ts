import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, desc, eq, gt, ilike, inArray, lte, sql, type SQL } from 'drizzle-orm';

import {
  VULN_STATUS_FILTERS,
  VULN_SEVERITIES,
  VULN_TICKET_PRIORITIES,
  VULN_SKIP_REASON_LABELS,
  type SkippedItem,
  type VulnSkipReason,
  type DeviceVulnFinding,
} from '@breeze/shared';

import { db, runOutsideDbContext, withSystemDbAccessContext, withDbTransaction } from '../db';
import { pgErrorCode } from '../utils/pgErrors';
import { deviceVulnerabilities, devices, vulnerabilities, vulnerabilitySources } from '../db/schema';
import { authMiddleware, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { remediateVulnerabilities } from '../services/vulnerabilityRemediation';
import {
  buildGroupKey,
  computeDeviceStats,
  groupFindings,
  toGroupFinding,
  type FleetFindingRow,
} from '../services/vulnerabilityFleetAggregation';
import { fetchCveCatalogRecord, fetchFleetFindingRows, resolveReadyFindingIds } from '../services/vulnerabilityFleetQueries';
import {
  aggregateFleetStats,
  getSoftwareGroupDetail,
  getSoftwareGroupDeviceFindings,
  listSoftwareGroups,
} from '../services/vulnerabilityFleetSql';
import { writeRouteAudit } from '../services/auditEvents';
import { createTicket, TicketServiceError } from '../services/ticketService';
import { platformAdminMiddleware } from '../middleware/platformAdmin';
import { userRateLimit } from '../middleware/userRateLimit';
import { enqueueVulnSourceSync, enqueueVulnCorrelation } from '../jobs/vulnerabilityJobs';

import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';
export const vulnerabilityRoutes = new Hono();

const requireVulnerabilityRead = requirePermission(
  PERMISSIONS.DEVICES_READ.resource,
  PERMISSIONS.DEVICES_READ.action,
);

const statusSchema = z
  .string()
  .trim()
  .transform((value) => value.toLowerCase())
  .pipe(z.enum(VULN_STATUS_FILTERS));

const severitySchema = z
  .string()
  .trim()
  .transform((value) => value.toLowerCase())
  .pipe(z.enum(VULN_SEVERITIES));

// Query-string boolean: accepts "true"/"false" (any case), rejects everything else.
const boolQuerySchema = z
  .string()
  .trim()
  .transform((value) => value.toLowerCase())
  .pipe(z.enum(['true', 'false']))
  .transform((value) => value === 'true');

// Query-string integer: accepted-risk expiry window in days (the stat card
// sends 14). Coerced from the raw string; bounded to keep the window sane.
const expiringWithinDaysSchema = z.coerce.number().int().min(1).max(365);

const listQuerySchema = z.object({
  status: statusSchema.default('open'),
  severity: severitySchema.optional(),
  cve: z.string().trim().min(1).max(32).optional(),
  kevOnly: boolQuerySchema.optional(),
  patchAvailable: boolQuerySchema.optional(),
  expiringWithinDays: expiringWithinDaysSchema.optional(),
});

// Fleet org narrowing: the web client auto-injects ?orgId= for the currently
// selected organization (fetchWithAuth; /vulnerabilities is org-or-all in
// routeScope.ts — reclassifying it silently stops the injection). Absent = all
// accessible orgs. Access is enforced per-request via auth.canAccessOrg (403);
// the eq() filter then narrows within the already-RLS-scoped set. Deliberately
// NOT on listQuerySchema itself: /devices/:deviceId spreads its validated
// query straight into listVulnerabilities ({...query}), so an orgId on the
// shared schema would let a stale org selector blank out a cross-org device's
// findings. The device routes scope via assertDeviceSiteAccess instead and
// rely on zod stripping the unknown key (pinned by tests).
const orgIdQuerySchema = z.string().uuid().optional();
const fleetListQuerySchema = listQuerySchema.extend({ orgId: orgIdQuerySchema });
const orgScopeQuerySchema = z.object({ orgId: orgIdQuerySchema });

const deviceParamSchema = z.object({
  deviceId: z.string().uuid(),
});

const remediateSchema = z.object({
  deviceVulnerabilityIds: z.array(z.string().uuid()).min(1).max(200),
});

const idParamSchema = z.object({
  id: z.string().uuid(),
});

const acceptRiskSchema = z.object({
  reason: z.string().trim().min(1).max(2000),
  acceptedUntil: z.string().datetime(),
});

const mitigateSchema = z.object({
  note: z.string().trim().min(1).max(2000),
});

const bulkAcceptRiskSchema = z.object({
  deviceVulnerabilityIds: z.array(z.string().uuid()).min(1).max(200),
  reason: z.string().trim().min(1).max(2000),
  acceptedUntil: z.string().datetime(),
});

const bulkMitigateSchema = z.object({
  deviceVulnerabilityIds: z.array(z.string().uuid()).min(1).max(200),
  note: z.string().trim().min(1).max(2000),
});

// The client sends ONLY the finding ids, a title, a priority, and an optional
// free-text note. It does NOT send a `description`: the old `description` field
// enumerated device names + CVE ids across ALL selected orgs and was passed
// verbatim into every per-org ticket, leaking one org's hostnames/CVEs into
// another org's (org-readable) ticket. The server now builds each ticket's
// description itself, per org, from that org's rows only (see the /tickets route).
const bulkTicketSchema = z.object({
  deviceVulnerabilityIds: z.array(z.string().uuid()).min(1).max(200),
  title: z.string().trim().min(1).max(255),
  note: z.string().trim().max(50_000).optional(),
  priority: z.enum(VULN_TICKET_PRIORITIES).default('normal'),
});

const softwareQuerySchema = z.object({
  status: statusSchema.default('open'),
  severity: severitySchema.optional(),
  search: z.string().trim().min(1).max(200).optional(),
  kevOnly: boolQuerySchema.optional(),
  patchAvailable: boolQuerySchema.optional(),
  expiringWithinDays: expiringWithinDaysSchema.optional(),
  orgId: orgIdQuerySchema,
});

const SOFTWARE_GROUP_CAP = 500;
// Same cap + hasMore contract for the by-CVE fleet view (one row per CVE, so
// cardinality is catalog-bounded; a cap with a truncation notice beats pagination).
const FLEET_CVE_CAP = 500;

const groupKeyParamSchema = z.object({
  // Opaque group key: sw:<name>|<vendor> or os:<platform>. Hono decodes the
  // URL-encoded segment before validation.
  groupKey: z.string().min(4).max(600).regex(/^(sw:|os:)/),
});

const cveIdParamSchema = z.object({
  // Real-world CVE ids are CVE-YYYY-NNNN+, but seeded/e2e ids use letters too.
  cveId: z.string().trim().regex(/^CVE-\d{4}-[A-Za-z0-9-]{1,32}$/i),
});

const requireVulnerabilityWrite = requirePermission(
  PERMISSIONS.DEVICES_WRITE.resource,
  PERMISSIONS.DEVICES_WRITE.action,
);

type FindingAccess =
  | { ok: true; row: { id: string; orgId: string; deviceId: string; status: string } }
  | { ok: false; status: 404 | 403; error: string };

/**
 * Enforce the intra-org SITE axis for a per-device route: RLS isolates orgs but
 * NOT sites, so a site-restricted caller must be checked here via
 * `auth.canAccessSite`. The device is loaded under the request context + org
 * condition (defense-in-depth) to read its siteId. 404 if invisible/unknown,
 * 403 if outside the caller's site allowlist.
 */
async function assertDeviceSiteAccess(
  deviceId: string,
  auth: AuthContext,
): Promise<{ ok: true } | { ok: false; status: 404 | 403; error: string }> {
  const orgCond = auth.orgCondition(devices.orgId);
  const [device] = await db
    .select({ siteId: devices.siteId })
    .from(devices)
    .where(orgCond ? and(eq(devices.id, deviceId), orgCond) : eq(devices.id, deviceId))
    .limit(1);
  if (!device) return { ok: false, status: 404, error: 'Device not found' };
  if (auth.canAccessSite && !auth.canAccessSite(device.siteId)) {
    return { ok: false, status: 403, error: 'Access to this site denied' };
  }
  return { ok: true };
}

/**
 * Load a device-vulnerability finding for a write (accept-risk / mitigate) and
 * enforce BOTH axes: org via the request RLS context, and the intra-org SITE
 * axis via {@link assertDeviceSiteAccess}. A cross-org id is invisible under RLS
 * (404); a finding on a device outside the caller's site allowlist is denied.
 */
async function loadFindingForWrite(id: string, auth: AuthContext): Promise<FindingAccess> {
  const [row] = await db
    .select({
      id: deviceVulnerabilities.id,
      orgId: deviceVulnerabilities.orgId,
      deviceId: deviceVulnerabilities.deviceId,
      status: deviceVulnerabilities.status,
    })
    .from(deviceVulnerabilities)
    .where(eq(deviceVulnerabilities.id, id))
    .limit(1);
  if (!row) return { ok: false, status: 404, error: 'Vulnerability finding not found' };

  const deviceAccess = await assertDeviceSiteAccess(row.deviceId, auth);
  if (!deviceAccess.ok) {
    // Hide cross-site existence as "not found" when keyed by a finding id.
    return {
      ok: false,
      status: deviceAccess.status,
      error: deviceAccess.status === 404 ? 'Vulnerability finding not found' : deviceAccess.error,
    };
  }
  return { ok: true, row };
}

type BulkFindingRow = { id: string; orgId: string; deviceId: string; vulnerabilityId: string; status: string };
type BulkAccess = { valid: BulkFindingRow[]; skipped: SkippedItem[] };

/** Summarize distinct skip CODES as human prose for an all-skipped outcome, e.g.
 *  "5 no available patch, 2 not an open vulnerability" (labels from the shared map). */
function describeSkips(skipped: SkippedItem[]): string {
  const counts = new Map<VulnSkipReason, number>();
  for (const s of skipped) counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1);
  return [...counts.entries()].map(([reason, n]) => `${n} ${VULN_SKIP_REASON_LABELS[reason]}`).join(', ');
}

/**
 * Build a ticket description for ONE org's findings, from server-resolved data
 * only. `rows` MUST all belong to the same org (the caller groups by org first),
 * so the deduped CVE ids and device names below reference nothing outside that
 * tenant. The optional user `note` is appended verbatim. Ids missing from the
 * lookup maps (device deleted / catalog purged mid-request) are dropped rather
 * than surfaced as blanks.
 */
function buildTicketDescription(
  rows: BulkFindingRow[],
  deviceNameById: Map<string, string>,
  cveByVulnId: Map<string, string>,
  note?: string,
): string {
  const cves = [...new Set(rows.map((r) => cveByVulnId.get(r.vulnerabilityId)).filter((v): v is string => !!v))].sort();
  const deviceNames = [
    ...new Set(rows.map((r) => deviceNameById.get(r.deviceId)).filter((v): v is string => !!v)),
  ].sort((a, b) => a.localeCompare(b));

  const lines = [`Vulnerability remediation request covering ${rows.length} finding(s).`, ''];
  lines.push(`CVEs (${cves.length}): ${cves.length > 0 ? cves.join(', ') : 'n/a'}`);
  lines.push(`Affected devices (${deviceNames.length}): ${deviceNames.length > 0 ? deviceNames.join(', ') : 'n/a'}`);
  if (note) {
    lines.push('', note);
  }
  return lines.join('\n');
}

/**
 * Batch analogue of loadFindingForWrite: resolves each id to a finding the
 * caller may write (org via RLS + orgCondition on the device row, site via
 * canAccessSite), collecting per-item skip reasons instead of failing the
 * batch. Duplicate ids are collapsed.
 */
async function loadFindingsForBulkWrite(ids: string[], auth: AuthContext): Promise<BulkAccess> {
  const unique = [...new Set(ids)];
  const rows = await db
    .select({
      id: deviceVulnerabilities.id,
      orgId: deviceVulnerabilities.orgId,
      deviceId: deviceVulnerabilities.deviceId,
      vulnerabilityId: deviceVulnerabilities.vulnerabilityId,
      status: deviceVulnerabilities.status,
    })
    .from(deviceVulnerabilities)
    .where(inArray(deviceVulnerabilities.id, unique));
  const byId = new Map(rows.map((r) => [r.id, r]));

  const deviceIds = [...new Set(rows.map((r) => r.deviceId))];
  const orgCond = auth.orgCondition(devices.orgId);
  const deviceRows =
    deviceIds.length > 0
      ? await db
          .select({ id: devices.id, siteId: devices.siteId })
          .from(devices)
          .where(orgCond ? and(inArray(devices.id, deviceIds), orgCond) : inArray(devices.id, deviceIds))
      : [];
  const deviceById = new Map(deviceRows.map((d) => [d.id, d]));

  const valid: BulkFindingRow[] = [];
  const skipped: SkippedItem[] = [];
  for (const id of unique) {
    const row = byId.get(id);
    if (!row) {
      skipped.push({ id, reason: 'not_found' });
      continue;
    }
    const device = deviceById.get(row.deviceId);
    if (!device) {
      // Device outside the caller's org scope reads as not-found (no existence leak).
      skipped.push({ id, reason: 'not_found' });
      continue;
    }
    if (auth.canAccessSite && !auth.canAccessSite(device.siteId)) {
      skipped.push({ id, reason: 'site_access_denied' });
      continue;
    }
    valid.push(row);
  }
  return { valid, skipped };
}

type DeviceVulnerabilityRow = {
  id: string;
  deviceId: string;
  vulnerabilityId: string;
  softwareInventoryId: string | null;
  status: string;
  riskScore: string | null;
  detectedAt: Date;
};

type CatalogRow = {
  id: string;
  cveId: string;
  cvssScore: string | null;
  cvssVector: string | null;
  severity: string | null;
  knownExploited: boolean | null;
  epssScore: string | null;
  patchAvailable: boolean | null;
};

function numericOrNull(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function compareScoresDescNullsLast(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function mergeRows(deviceRows: DeviceVulnerabilityRow[], catalogRows: CatalogRow[]) {
  const catalogById = new Map(catalogRows.map((row) => [row.id, row]));

  return deviceRows
    .map((row) => {
      const catalog = catalogById.get(row.vulnerabilityId);
      if (!catalog) return null;

      return {
        id: row.id,
        deviceId: row.deviceId,
        vulnerabilityId: row.vulnerabilityId,
        softwareInventoryId: row.softwareInventoryId,
        status: row.status,
        riskScore: numericOrNull(row.riskScore),
        detectedAt: row.detectedAt,
        cveId: catalog.cveId,
        cvssScore: numericOrNull(catalog.cvssScore),
        cvssVector: catalog.cvssVector,
        severity: catalog.severity,
        knownExploited: catalog.knownExploited ?? false,
        epssScore: numericOrNull(catalog.epssScore),
        patchAvailable: catalog.patchAvailable ?? false,
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null)
    .sort((a, b) => {
      // Per-device sort: riskScore DESC (nulls last), tie-break cveId ASC.
      const byRisk = compareScoresDescNullsLast(a.riskScore, b.riskScore);
      if (byRisk !== 0) return byRisk;
      return a.cveId < b.cveId ? -1 : a.cveId > b.cveId ? 1 : 0;
    });
}

async function readCatalogRows(
  vulnerabilityIds: string[],
  filters: { severity?: string; cve?: string; kevOnly?: boolean; patchAvailable?: boolean },
): Promise<CatalogRow[]> {
  if (vulnerabilityIds.length === 0) return [];

  const conditions: SQL[] = [inArray(vulnerabilities.id, vulnerabilityIds)];
  if (filters.severity) {
    // Feeds historically stored mixed case ('CRITICAL', 'Critical'); compare case-insensitively (#11902).
    conditions.push(sql`lower(${vulnerabilities.severity}) = ${filters.severity.toLowerCase()}`);
  }
  if (filters.cve) {
    conditions.push(ilike(vulnerabilities.cveId, `%${filters.cve}%`));
  }
  if (filters.kevOnly) {
    conditions.push(eq(vulnerabilities.knownExploited, true));
  }
  if (filters.patchAvailable) {
    conditions.push(eq(vulnerabilities.patchAvailable, true));
  }

  return runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({
          id: vulnerabilities.id,
          cveId: vulnerabilities.cveId,
          cvssScore: vulnerabilities.cvssScore,
          cvssVector: vulnerabilities.cvssVector,
          severity: vulnerabilities.severity,
          knownExploited: vulnerabilities.knownExploited,
          epssScore: vulnerabilities.epssScore,
          patchAvailable: vulnerabilities.patchAvailable,
        })
        .from(vulnerabilities)
        .where(and(...conditions))
        .orderBy(desc(vulnerabilities.cvssScore))
    )
  );
}

type FindingFilters = {
  status: string;
  deviceId?: string;
  severity?: string;
  cve?: string;
  kevOnly?: boolean;
  patchAvailable?: boolean;
  /** Only findings whose accepted-risk window expires within N days from now. */
  expiringWithinDays?: number;
  /** Site-axis narrowing: when set, only return findings for devices in these sites.
   *  Empty array = caller has no in-scope sites → return nothing (fail-closed). */
  allowedSiteIds?: string[];
  /** Org narrowing (web org selector); access pre-checked via auth.canAccessOrg. */
  orgId?: string;
};

/** WHERE clause over device_vulnerabilities; null = nothing is in the caller's scope. */
async function findingConditions(filters: FindingFilters): Promise<SQL[] | null> {
  const conditions: SQL[] = [];
  // 'all' means no status filter — return every status. Any other value is
  // treated as a specific status to match (open | patched | mitigated | accepted).
  if (filters.status !== 'all') {
    conditions.push(eq(deviceVulnerabilities.status, filters.status));
  }
  if (filters.orgId) {
    conditions.push(eq(deviceVulnerabilities.orgId, filters.orgId));
  }
  if (filters.deviceId) {
    conditions.push(eq(deviceVulnerabilities.deviceId, filters.deviceId));
  }
  // Accepted-risk expiry window (backs the "Accepted, expiring soon" stat card,
  // matching computeStats in vulnerabilityFleetAggregation.ts: acceptedUntil in
  // (now, now + N days]). Rows without acceptedUntil never match.
  if (filters.expiringWithinDays !== undefined) {
    const now = new Date();
    const soon = new Date(now.getTime() + filters.expiringWithinDays * 24 * 60 * 60 * 1000);
    conditions.push(gt(deviceVulnerabilities.acceptedUntil, now), lte(deviceVulnerabilities.acceptedUntil, soon));
  }
  // Site-axis (app-layer only; RLS does NOT enforce site isolation). Mirrors
  // assertDeviceSiteAccess used by per-device routes in this file and
  // the allowedSiteIds filter pattern in reports/data.ts.
  if (filters.allowedSiteIds !== undefined) {
    if (filters.allowedSiteIds.length === 0) {
      return null;
    }
    // Ephemeral Quick Support devices stay inside accessibleOrgIds for RLS, so
    // exclude them from this site-axis device enumeration explicitly.
    const allowedDeviceRows = await db
      .select({ id: devices.id })
      .from(devices)
      .where(and(inArray(devices.siteId, filters.allowedSiteIds), eq(devices.isEphemeral, false), notParkedDeviceCondition()));
    const allowedDeviceIds = allowedDeviceRows.map((r) => r.id);
    if (allowedDeviceIds.length === 0) {
      return null;
    }
    conditions.push(inArray(deviceVulnerabilities.deviceId, allowedDeviceIds));
  }
  return conditions;
}

async function listVulnerabilities(filters: FindingFilters) {
  const conditions = await findingConditions(filters);
  if (!conditions) return [];

  const deviceRows = await db
    .select({
      id: deviceVulnerabilities.id,
      deviceId: deviceVulnerabilities.deviceId,
      vulnerabilityId: deviceVulnerabilities.vulnerabilityId,
      softwareInventoryId: deviceVulnerabilities.softwareInventoryId,
      status: deviceVulnerabilities.status,
      riskScore: deviceVulnerabilities.riskScore,
      detectedAt: deviceVulnerabilities.detectedAt,
    })
    .from(deviceVulnerabilities)
    .where(and(...conditions));

  const vulnerabilityIds = [...new Set(deviceRows.map((row) => row.vulnerabilityId))];
  const catalogRows = await readCatalogRows(vulnerabilityIds, {
    severity: filters.severity,
    cve: filters.cve,
    kevOnly: filters.kevOnly,
    patchAvailable: filters.patchAvailable,
  });

  return mergeRows(deviceRows, catalogRows);
}

type FleetRow = {
  id: string;
  cveId: string;
  cvssScore: number | null;
  severity: string | null;
  knownExploited: boolean;
  epssScore: number | null;
  riskScore: number | null;
  deviceCount: number;
  /** Vendor fix published (global catalog flag) — NOT "Ready". */
  patchAvailable: boolean;
  /** Distinct devices whose open finding for this CVE is Ready (#9533). */
  patchReadyDeviceCount: number;
  statuses: string[];
};

/**
 * One row per CVE for the fleet view, aggregated in Postgres: a large partner
 * has hundreds of thousands of findings and a few thousand CVEs. Readiness is
 * resolved only for the CVEs the response can show, since rank ignores it.
 * `id` = vulnerabilityId (stable aggregate key). Risk fields are CVE-constant;
 * we take the max riskScore across devices to be safe. Sort: riskScore DESC,
 * knownExploited (true first), epssScore DESC, cvssScore DESC (all nulls last),
 * then cveId.
 */
async function listFleetRows(filters: FindingFilters): Promise<FleetRow[]> {
  const conditions = await findingConditions(filters);
  if (!conditions) return [];

  const groups = await db
    .select({
      vulnerabilityId: deviceVulnerabilities.vulnerabilityId,
      deviceCount: sql<number>`count(*)::int`,
      riskScore: sql<string | null>`max(${deviceVulnerabilities.riskScore})`,
      statuses: sql<string[]>`array_agg(DISTINCT ${deviceVulnerabilities.status}::text)`,
      // "device,software;…" per open finding: all Ready needs, so the findings are read once.
      open: sql<string | null>`string_agg(concat_ws(',', ${deviceVulnerabilities.deviceId}, ${deviceVulnerabilities.softwareInventoryId}), ';') FILTER (WHERE ${deviceVulnerabilities.status} = 'open')`,
    })
    .from(deviceVulnerabilities)
    .where(and(...conditions))
    .groupBy(deviceVulnerabilities.vulnerabilityId);

  const catalogRows = await readCatalogRows(groups.map((g) => g.vulnerabilityId), filters);
  const catalogById = new Map(catalogRows.map((row) => [row.id, row]));

  const ranked = groups
    .flatMap((group): FleetRow[] => {
      const catalog = catalogById.get(group.vulnerabilityId);
      if (!catalog) return [];
      return [{
        id: group.vulnerabilityId,
        cveId: catalog.cveId,
        cvssScore: numericOrNull(catalog.cvssScore),
        severity: catalog.severity,
        knownExploited: catalog.knownExploited ?? false,
        epssScore: numericOrNull(catalog.epssScore),
        riskScore: numericOrNull(group.riskScore),
        deviceCount: group.deviceCount,
        patchAvailable: catalog.patchAvailable ?? false,
        patchReadyDeviceCount: 0,
        statuses: [...group.statuses].sort(),
      }];
    })
    .sort((a, b) =>
      compareScoresDescNullsLast(a.riskScore, b.riskScore)
      || Number(b.knownExploited) - Number(a.knownExploited)
      || compareScoresDescNullsLast(a.epssScore, b.epssScore)
      || compareScoresDescNullsLast(a.cvssScore, b.cvssScore)
      || (a.cveId < b.cveId ? -1 : a.cveId > b.cveId ? 1 : 0));

  // "Ready" means what it means on the By-software column and the "Patch
  // ready" tile: Remediate's resolver finds a pending, partner-approved patch
  // (#7499). The catalog flag alone is vendor-level, and showing it as Ready
  // gave this lens a third answer to "is there a patch?" (#9533).
  // The patch-ready filter needs the answer for every CVE before it can cap.
  const shown = filters.patchAvailable ? ranked : ranked.slice(0, FLEET_CVE_CAP);
  const fixable = new Map(shown.filter((r) => r.patchAvailable && r.statuses.includes('open')).map((r) => [r.id, r]));
  const openById = new Map(groups.map((g) => [g.vulnerabilityId, g.open]));
  const open = [...fixable.values()].flatMap(({ id: vulnerabilityId, cveId }) =>
    openById.get(vulnerabilityId)!.split(';').map((pair, i) => {
      const [deviceId, softwareInventoryId = null] = pair.split(',') as [string, string?];
      // The resolver only uses `id` to say which findings are Ready.
      return { id: `${vulnerabilityId}:${i}`, deviceId, vulnerabilityId, softwareInventoryId, cveId, status: 'open', patchAvailable: true };
    }));
  const readyIds = await resolveReadyFindingIds(open);
  const readyDevices = new Map<string, Set<string>>();
  for (const f of open) {
    if (!readyIds.has(f.id)) continue;
    readyDevices.set(f.vulnerabilityId, (readyDevices.get(f.vulnerabilityId) ?? new Set()).add(f.deviceId));
  }
  for (const [id, deviceIds] of readyDevices) fixable.get(id)!.patchReadyDeviceCount = deviceIds.size;

  // The patch-ready filter (the tile's preset) narrows to CVEs with a Ready
  // finding; readCatalogRows' catalog-flag condition is only a pre-filter.
  return filters.patchAvailable ? ranked.filter((r) => r.patchReadyDeviceCount > 0) : ranked;
}

/** Map a fleet finding row to the per-device wire DTO, tagged with its
 *  software groupKey so the client can cross-link a finding to its group. */
function toDeviceFindingItem(r: FleetFindingRow): DeviceVulnFinding {
  return {
    id: r.deviceVulnerabilityId,
    deviceId: r.deviceId,
    vulnerabilityId: r.vulnerabilityId,
    cveId: r.cveId,
    cvssScore: r.cvssScore,
    cvssVector: null, // fleet query layer does not carry the vector
    severity: r.severity,
    knownExploited: r.knownExploited,
    epssScore: r.epssScore,
    riskScore: r.riskScore,
    status: r.status,
    detectedAt: r.detectedAt,
    patchAvailable: r.patchAvailable,
    groupKey: buildGroupKey(r),
  };
}

vulnerabilityRoutes.use('*', authMiddleware);
vulnerabilityRoutes.use('*', requireScope('organization', 'partner', 'system'));
vulnerabilityRoutes.use('*', requireVulnerabilityRead);

vulnerabilityRoutes.get('/', zValidator('query', fleetListQuerySchema), async (c) => {
  const auth = c.get('auth');
  const query = c.req.valid('query');
  if (query.orgId && !auth.canAccessOrg(query.orgId)) {
    return c.json({ error: 'Access to this organization denied' }, 403);
  }
  // Site-axis narrowing for the fleet view: per-device routes already gate via
  // assertDeviceSiteAccess; this fleet (all-devices) query must also restrict to
  // the caller's allowed sites. Mirrors the site-filter pattern in core.ts.
  const perms = c.get('permissions') as UserPermissions | undefined;
  const rows = await listFleetRows({ ...query, allowedSiteIds: perms?.allowedSiteIds });
  return c.json({
    items: rows.slice(0, FLEET_CVE_CAP),
    hasMore: rows.length > FLEET_CVE_CAP,
  });
});

// Fleet work queue: one row per remediation unit (software product or OS
// pseudo-group). Group cardinality is fleet-bounded; hard cap + hasMore
// instead of pagination.
vulnerabilityRoutes.get('/software', zValidator('query', softwareQuerySchema), async (c) => {
  const auth = c.get('auth');
  const query = c.req.valid('query');
  if (query.orgId && !auth.canAccessOrg(query.orgId)) {
    return c.json({ error: 'Access to this organization denied' }, 403);
  }
  const perms = c.get('permissions') as UserPermissions | undefined;
  // Aggregated in Postgres (#2262) — never loads the per-device-per-CVE rows.
  const groups = await listSoftwareGroups(
    { allowedSiteIds: perms?.allowedSiteIds, orgId: query.orgId },
    {
      status: query.status,
      severity: query.severity,
      kevOnly: query.kevOnly,
      patchAvailable: query.patchAvailable,
      expiringWithinDays: query.expiringWithinDays,
    },
    { search: query.search },
  );
  return c.json({
    items: groups.slice(0, SOFTWARE_GROUP_CAP),
    hasMore: groups.length > SOFTWARE_GROUP_CAP,
  });
});

// Software-group drawer payload: group summary + per-CVE rollup + installed
// versions + ONE ROW PER DEVICE (#2262). All statuses, so the drawer can show
// accepted/mitigated work alongside open (reopen lives in the drill-down).
vulnerabilityRoutes.get('/software/:groupKey', zValidator('param', groupKeyParamSchema), zValidator('query', orgScopeQuerySchema), async (c) => {
  const auth = c.get('auth');
  const { groupKey } = c.req.valid('param');
  const { orgId } = c.req.valid('query');
  if (orgId && !auth.canAccessOrg(orgId)) {
    return c.json({ error: 'Access to this organization denied' }, 403);
  }
  const perms = c.get('permissions') as UserPermissions | undefined;
  const detail = await getSoftwareGroupDetail(groupKey, { allowedSiteIds: perms?.allowedSiteIds, orgId });
  if (!detail) {
    return c.json({ error: 'Group not found' }, 404);
  }
  return c.json(detail);
});

// Drawer drill-down: one device's per-CVE findings within a group, fetched
// lazily when the operator expands that device. RLS + the site axis scope it;
// a device the caller cannot reach yields an empty list.
vulnerabilityRoutes.get(
  '/software/:groupKey/devices/:deviceId',
  zValidator('param', groupKeyParamSchema.merge(deviceParamSchema)),
  zValidator('query', orgScopeQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { groupKey, deviceId } = c.req.valid('param');
    const { orgId } = c.req.valid('query');
    if (orgId && !auth.canAccessOrg(orgId)) {
      return c.json({ error: 'Access to this organization denied' }, 403);
    }
    const perms = c.get('permissions') as UserPermissions | undefined;
    const findings = await getSoftwareGroupDeviceFindings(groupKey, deviceId, {
      allowedSiteIds: perms?.allowedSiteIds,
      orgId,
    });
    return c.json({ findings });
  },
);

// The four stat-card numbers in one call. Needs every status: open findings
// feed three cards, accepted findings feed the expiring-soon card. Also carries
// totalFindings/lastDetectedAt (same query) so the empty states can tell a
// clean fleet from one that never produced data.
vulnerabilityRoutes.get('/stats', zValidator('query', orgScopeQuerySchema), async (c) => {
  const auth = c.get('auth');
  const { orgId } = c.req.valid('query');
  if (orgId && !auth.canAccessOrg(orgId)) {
    return c.json({ error: 'Access to this organization denied' }, 403);
  }
  const perms = c.get('permissions') as UserPermissions | undefined;
  return c.json(await aggregateFleetStats({ allowedSiteIds: perms?.allowedSiteIds, orgId }, new Date()));
});

vulnerabilityRoutes.get(
  '/devices/:deviceId',
  zValidator('param', deviceParamSchema),
  zValidator('query', listQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { deviceId } = c.req.valid('param');
    const query = c.req.valid('query');
    // Intra-org site gate (RLS isolates orgs, not sites).
    const access = await assertDeviceSiteAccess(deviceId, auth);
    if (!access.ok) {
      return c.json({ error: access.error }, access.status);
    }
    const items = await listVulnerabilities({ ...query, deviceId });
    return c.json({ items });
  },
);

// Device Vulnerabilities tab payload: software-group rollup + tagged raw
// findings + header stats, all narrowed to one device. Registered directly
// after /devices/:deviceId (both static-first-segment) and BEFORE the
// /:cveId/devices catch-all below, whose leading param would otherwise
// shadow this path.
vulnerabilityRoutes.get(
  '/devices/:deviceId/software',
  zValidator('param', deviceParamSchema),
  zValidator('query', listQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { deviceId } = c.req.valid('param');
    const { status } = c.req.valid('query');
    // Intra-org site gate (RLS isolates orgs, not sites).
    const access = await assertDeviceSiteAccess(deviceId, auth);
    if (!access.ok) {
      return c.json({ error: access.error }, access.status);
    }
    const rows = await fetchFleetFindingRows({
      status,
      deviceId,
      allowedSiteIds: perms?.allowedSiteIds,
    });
    return c.json({
      groups: groupFindings(rows),
      findings: rows.map(toDeviceFindingItem),
      stats: computeDeviceStats(rows),
    });
  },
);

// CVE drawer payload: catalog record + fleet findings for that CVE. Registered
// LAST among the GET routes — a param in the first path segment would
// otherwise shadow every static-first-segment GET route above it
// (/software, /software/:groupKey, /stats, /devices/:deviceId,
// /devices/:deviceId/software).
vulnerabilityRoutes.get('/:cveId/devices', zValidator('param', cveIdParamSchema), zValidator('query', orgScopeQuerySchema), async (c) => {
  const auth = c.get('auth');
  const { cveId } = c.req.valid('param');
  const { orgId } = c.req.valid('query');
  if (orgId && !auth.canAccessOrg(orgId)) {
    return c.json({ error: 'Access to this organization denied' }, 403);
  }
  const cve = await fetchCveCatalogRecord(cveId);
  if (!cve) {
    return c.json({ error: 'CVE not found' }, 404);
  }
  const perms = c.get('permissions') as UserPermissions | undefined;
  // Narrowed to this CVE in SQL (#7071); the JS filter below stays as a
  // belt-and-braces check on the match.
  const rows = await fetchFleetFindingRows({
    status: 'all',
    allowedSiteIds: perms?.allowedSiteIds,
    orgId,
    cveId: cve.cveId,
  });
  const target = cveId.toLowerCase();
  const findings = rows
    .filter((r) => r.cveId.toLowerCase() === target)
    .map(toGroupFinding)
    .sort((a, b) => a.deviceName.localeCompare(b.deviceName));
  return c.json({ cve, findings });
});

// POST /remediate — schedule per-device install commands for a set of findings.
// The `*` middleware already enforces auth + scope + DEVICES_READ; this high-power
// write additionally requires DEVICES_EXECUTE + MFA (mirrors /devices/:id/patches/install).
vulnerabilityRoutes.post(
  '/remediate',
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', remediateSchema),
  async (c) => {
    const auth = c.get('auth');
    const { deviceVulnerabilityIds } = c.req.valid('json');
    // Org-scope callers pass their org; partner/system callers pass null so the
    // core derives the org per-device (auth.orgId is null off org scope).
    const result = await remediateVulnerabilities(
      auth.orgId,
      deviceVulnerabilityIds,
      auth.user.id,
      auth,
    );
    // runAction treats {success:false} as a failure; report success when at least
    // one finding was scheduled (or nothing was asked). When nothing was scheduled
    // but items were skipped, surface WHY (distinct skip reasons) so the client
    // shows the real cause instead of a generic "Failed to schedule remediation."
    const message =
      result.scheduled === 0 && result.skipped.length > 0
        ? `Nothing scheduled: ${describeSkips(result.skipped)}`
        : undefined;
    return c.json({
      success: result.scheduled > 0 || deviceVulnerabilityIds.length === 0,
      ...result,
      ...(message ? { message } : {}),
    });
  },
);

// POST /bulk/accept-risk — accept risk for many findings at once, fault-tolerant
// per item. MUST be registered before /:id/accept-risk below: Hono's router
// matches in registration order, so a param route registered first would
// otherwise shadow this static path (bound as id="bulk").
vulnerabilityRoutes.post(
  '/bulk/accept-risk',
  requirePermission(PERMISSIONS.VULN_RISK_ACCEPT.resource, PERMISSIONS.VULN_RISK_ACCEPT.action),
  zValidator('json', bulkAcceptRiskSchema),
  async (c) => {
    const auth = c.get('auth');
    const { deviceVulnerabilityIds, reason, acceptedUntil } = c.req.valid('json');

    if (new Date(acceptedUntil).getTime() <= Date.now()) {
      return c.json({ success: false, error: 'acceptedUntil must be in the future' }, 400);
    }

    const { valid, skipped } = await loadFindingsForBulkWrite(deviceVulnerabilityIds, auth);
    if (valid.length > 0) {
      await db
        .update(deviceVulnerabilities)
        .set({
          status: 'accepted',
          acceptedBy: auth.user.id,
          acceptedUntil: new Date(acceptedUntil),
          // Acceptance rationale reuses mitigation_note — same as the
          // per-finding accept-risk endpoint (no dedicated reason column).
          mitigationNote: reason,
          updatedAt: new Date(),
        })
        .where(inArray(deviceVulnerabilities.id, valid.map((v) => v.id)));
      for (const row of valid) {
        writeRouteAudit(c, {
          orgId: row.orgId,
          action: 'vulnerability.accept_risk',
          resourceType: 'device_vulnerability',
          resourceId: row.id,
          details: { acceptedUntil, reason, bulk: true },
        });
      }
    }
    return c.json({ success: valid.length > 0, succeeded: valid.length, skipped });
  },
);

// POST /bulk/mitigate — mitigate many findings at once, fault-tolerant per item.
// MUST be registered before /:id/mitigate below (same shadowing reason as above).
vulnerabilityRoutes.post(
  '/bulk/mitigate',
  requireVulnerabilityWrite,
  zValidator('json', bulkMitigateSchema),
  async (c) => {
    const auth = c.get('auth');
    const { deviceVulnerabilityIds, note } = c.req.valid('json');

    const { valid, skipped } = await loadFindingsForBulkWrite(deviceVulnerabilityIds, auth);
    if (valid.length > 0) {
      await db
        .update(deviceVulnerabilities)
        .set({ status: 'mitigated', mitigationNote: note, resolvedAt: new Date(), updatedAt: new Date() })
        .where(inArray(deviceVulnerabilities.id, valid.map((v) => v.id)));
      for (const row of valid) {
        writeRouteAudit(c, {
          orgId: row.orgId,
          action: 'vulnerability.mitigate',
          resourceType: 'device_vulnerability',
          resourceId: row.id,
          details: { note, bulk: true },
        });
      }
    }
    return c.json({ success: valid.length > 0, succeeded: valid.length, skipped });
  },
);

// POST /tickets — create native ticket(s) from vulnerability findings, splitting
// a cross-org selection into one ticket per org (a ticket is org-owned, so
// grouping by org avoids leaking device/finding data across tenants into a
// single ticket). BOTH the finding<->ticket linkage AND the ticket description
// CONTENT are org-scoped server-side: each ticket's description is built here
// from ONLY that org's findings (its own device names + CVE ids, resolved from
// server-side data, never from client input), so org A's hostnames/CVEs can
// never appear in org B's ticket. The client supplies only ids/title/priority
// and an optional free-text note. Static single-segment path — registered
// alongside the other bulk POST routes above, before the `/:id/*` POST routes.
vulnerabilityRoutes.post(
  '/tickets',
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('json', bulkTicketSchema),
  async (c) => {
    const auth = c.get('auth');
    const { deviceVulnerabilityIds, title, note, priority } = c.req.valid('json');

    const { valid, skipped } = await loadFindingsForBulkWrite(deviceVulnerabilityIds, auth);

    const byOrg = new Map<string, BulkFindingRow[]>();
    for (const row of valid) {
      const bucket = byOrg.get(row.orgId);
      if (bucket) bucket.push(row);
      else byOrg.set(row.orgId, [row]);
    }

    // Resolve display data (device names + CVE ids) for the accessible findings
    // ONCE, from server-side tables — NOT from client input. Device names come
    // from the request (RLS-scoped) context; the CVE catalog is global reference
    // data read under a system context (mirrors readCatalogRows). These maps are
    // consumed per-org below so each ticket's description contains only its own
    // org's data.
    const validDeviceIds = [...new Set(valid.map((r) => r.deviceId))];
    const deviceNameRows =
      validDeviceIds.length > 0
        ? await db
            .select({ id: devices.id, hostname: devices.hostname, displayName: devices.displayName })
            .from(devices)
            .where(inArray(devices.id, validDeviceIds))
        : [];
    const deviceNameById = new Map(deviceNameRows.map((d) => [d.id, d.displayName ?? d.hostname]));

    const validVulnIds = [...new Set(valid.map((r) => r.vulnerabilityId))];
    const cveRows =
      validVulnIds.length > 0
        ? await runOutsideDbContext(() =>
            withSystemDbAccessContext(() =>
              db
                .select({ id: vulnerabilities.id, cveId: vulnerabilities.cveId })
                .from(vulnerabilities)
                .where(inArray(vulnerabilities.id, validVulnIds)),
            ),
          )
        : [];
    const cveByVulnId = new Map(cveRows.map((v) => [v.id, v.cveId]));

    const tickets: Array<{ ticketId: string; orgId: string; findingCount: number }> = [];
    let serviceDeskOffMessage = '';
    let refusedByServiceDeskOff = 0;
    for (const [orgId, rows] of byOrg) {
      if (!auth.canAccessOrg(orgId)) {
        for (const r of rows) skipped.push({ id: r.id, reason: 'org_access_denied' });
        continue;
      }
      const description = buildTicketDescription(rows, deviceNameById, cveByVulnId, note);
      try {
        // Savepoint so a failed ticket create or link rolls back and the next
        // org's ticket still runs in a live transaction (#11203).
        const ticket = await withDbTransaction(async () => {
          const created = await createTicket(
            { orgId, subject: title, description, priority, source: 'manual' },
            { kind: 'user', userId: auth.user.id, name: auth.user.name, email: auth.user.email },
          );
          await db
            .update(deviceVulnerabilities)
            .set({ ticketId: created.id, updatedAt: new Date() })
            .where(inArray(deviceVulnerabilities.id, rows.map((r) => r.id)));
          return created;
        });
        writeRouteAudit(c, {
          orgId,
          action: 'vulnerability.ticket_create',
          resourceType: 'ticket',
          resourceId: ticket.id,
          details: { deviceVulnerabilityIds: rows.map((r) => r.id), title },
        });
        tickets.push({ ticketId: ticket.id, orgId, findingCount: rows.length });
      } catch (err) {
        // The code, not the message: a drizzle error's message carries the query params.
        console.error('[vulnerabilities] ticket creation failed', { orgId, findingCount: rows.length, code: pgErrorCode(err) ?? (err instanceof Error ? err.name : 'unknown') });
        // TicketServiceError message is dynamic prose; collapse to the closest code.
        if (err instanceof TicketServiceError && err.code === 'service_management_off') {
          serviceDeskOffMessage = err.message;
          refusedByServiceDeskOff += rows.length;
        }
        for (const r of rows) skipped.push({ id: r.id, reason: 'ticket_create_failed' });
      }
    }

    // All-skipped surfacing: when no ticket was created but items were skipped,
    // tell the client WHY (distinct skip reasons) instead of a generic failure.
    const message =
      tickets.length === 0 && skipped.length > 0
        ? `No tickets created: ${[
            serviceDeskOffMessage,
            refusedByServiceDeskOff === skipped.length ? '' : describeSkips(skipped),
          ].filter(Boolean).join('; ')}`
        : undefined;
    return c.json({ success: tickets.length > 0, tickets, skipped, ...(message ? { message } : {}) });
  },
);

// POST /:id/accept-risk — accept a finding's risk with a reason + expiry. Org-scoped
// state write gated on vulnerabilities:accept_risk (formal waiver; higher trust than
// a compensating-control mitigate write, which stays on devices:write).
vulnerabilityRoutes.post(
  '/:id/accept-risk',
  requirePermission(PERMISSIONS.VULN_RISK_ACCEPT.resource, PERMISSIONS.VULN_RISK_ACCEPT.action),
  zValidator('param', idParamSchema),
  zValidator('json', acceptRiskSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { reason, acceptedUntil } = c.req.valid('json');

    if (new Date(acceptedUntil).getTime() <= Date.now()) {
      return c.json({ success: false, error: 'acceptedUntil must be in the future' }, 400);
    }

    const access = await loadFindingForWrite(id, auth);
    if (!access.ok) {
      return c.json({ success: false, error: access.error }, access.status);
    }
    const { row } = access;

    await db
      .update(deviceVulnerabilities)
      .set({
        status: 'accepted',
        acceptedBy: auth.user.id,
        acceptedUntil: new Date(acceptedUntil),
        mitigationNote: reason,
      })
      .where(eq(deviceVulnerabilities.id, id));

    writeRouteAudit(c, {
      orgId: row.orgId,
      action: 'vulnerability.accept_risk',
      resourceType: 'device_vulnerability',
      resourceId: id,
      details: { acceptedUntil, reason },
    });

    return c.json({ success: true });
  },
);

// POST /:id/mitigate — mark a finding mitigated with a note. Org-scoped state
// write on devices:write (NOT the accept_risk gate): mitigate asserts a
// compensating control is in place (technician work) and is reversible via the
// now-governance-gated reopen. Accepting risk is the formal waiver.
vulnerabilityRoutes.post(
  '/:id/mitigate',
  requireVulnerabilityWrite,
  zValidator('param', idParamSchema),
  zValidator('json', mitigateSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { note } = c.req.valid('json');

    const access = await loadFindingForWrite(id, auth);
    if (!access.ok) {
      return c.json({ success: false, error: access.error }, access.status);
    }
    const { row } = access;

    await db
      .update(deviceVulnerabilities)
      .set({ status: 'mitigated', mitigationNote: note, resolvedAt: new Date() })
      .where(eq(deviceVulnerabilities.id, id));

    writeRouteAudit(c, {
      orgId: row.orgId,
      action: 'vulnerability.mitigate',
      resourceType: 'device_vulnerability',
      resourceId: id,
      details: { note },
    });

    return c.json({ success: true });
  },
);

// POST /:id/reopen — revert an accepted/mitigated finding back to open. Gated on
// vulnerabilities:accept_risk (symmetric with accept-risk: both are governance
// operations on the waiver lifecycle). Clears all resolution fields so the finding
// is treated as newly-open again.
vulnerabilityRoutes.post(
  '/:id/reopen',
  requirePermission(PERMISSIONS.VULN_RISK_ACCEPT.resource, PERMISSIONS.VULN_RISK_ACCEPT.action),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const access = await loadFindingForWrite(id, auth);
    if (!access.ok) {
      return c.json({ success: false, error: access.error }, access.status);
    }
    const { row } = access;

    await db
      .update(deviceVulnerabilities)
      .set({
        status: 'open',
        acceptedBy: null,
        acceptedUntil: null,
        mitigationNote: null,
        resolvedAt: null,
        resolvedObservationId: null,
      })
      .where(eq(deviceVulnerabilities.id, id));

    writeRouteAudit(c, {
      orgId: row.orgId,
      action: 'vulnerability.reopen',
      resourceType: 'device_vulnerability',
      resourceId: id,
      details: { previousStatus: row.status },
    });

    return c.json({ success: true });
  },
);

// Admin manual sync trigger. A SEPARATE router so the org-scoped `*` middleware
// above (auth + scope + DEVICES_READ) does NOT gate it — it is platform-admin
// only. Mounted at `/api/v1/vulnerabilities/sync` (deeper than the main router's
// `/vulnerabilities` mount, which isolates the two routers' `.use('*')` chains).
export const vulnerabilitySyncRoutes = new Hono();

const syncSchema = z.object({
  source: z.enum(['msrc', 'nvd', 'sofa', 'kev_epss']),
});

vulnerabilitySyncRoutes.use('*', platformAdminMiddleware);
vulnerabilitySyncRoutes.use('*', requireMfa());

// Per-source sync health, including the malformed-CVE skip count of the last
// successful run (#2427) — previously stdout-only. `vulnerability_sources` is
// a global (non-tenant) catalog table with forced RLS and no tenant policies,
// so the read must run under a system context, outside the request's ambient
// org/partner db context.
vulnerabilitySyncRoutes.get('/status', userRateLimit('vuln-sync-status', 120, 3600), async (c) => {
  const sources = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({
          source: vulnerabilitySources.source,
          lastSuccessfulSyncAt: vulnerabilitySources.lastSuccessfulSyncAt,
          lastSyncStatus: vulnerabilitySources.lastSyncStatus,
          lastSyncError: vulnerabilitySources.lastSyncError,
          lastSyncSkippedCount: vulnerabilitySources.lastSyncSkippedCount,
          cursor: vulnerabilitySources.cursor,
          updatedAt: vulnerabilitySources.updatedAt,
        })
        .from(vulnerabilitySources)
        .orderBy(vulnerabilitySources.source)
    )
  );
  return c.json({ sources });
});

vulnerabilitySyncRoutes.post(
  '/',
  userRateLimit('vuln-manual-sync', 10, 3600), // 10/hour/user
  zValidator('json', syncSchema),
  async (c) => {
    const { source } = c.req.valid('json');
    const jobId = await enqueueVulnSourceSync(source);
    // resourceId is a uuid column — the source string lives in details, not there.
    writeRouteAudit(c, {
      orgId: null,
      action: 'vulnerability.manual_sync',
      resourceType: 'vulnerability_source',
      details: { source, jobId },
    });
    return c.json({ enqueued: true, jobId });
  },
);

// Manually trigger a correlation pass (platform-admin + MFA via the `*` mw above).
// Useful to populate device_vulnerabilities immediately after enabling the
// `vulnerability` config-policy feature for an org, instead of waiting for the
// daily 13:00 UTC schedule.
vulnerabilitySyncRoutes.post(
  '/correlate',
  userRateLimit('vuln-manual-correlate', 10, 3600), // 10/hour/user
  async (c) => {
    const jobId = await enqueueVulnCorrelation();
    writeRouteAudit(c, {
      orgId: null,
      action: 'vulnerability.manual_correlate',
      resourceType: 'vulnerability_source',
      details: { jobId },
    });
    return c.json({ enqueued: true, jobId });
  },
);
