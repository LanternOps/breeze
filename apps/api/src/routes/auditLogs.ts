import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, desc, eq, gte, lte, ilike, inArray, ne, not, or, sql, SQL } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { lockTimeoutWasChanged, tightenStatementTimeout } from '../db/lockTimeout';
import { dateFromSqlValue } from '../services/portal/sqlTimestamp';
import { auditLogs as auditLogsTable, users, devices, organizations } from '../db/schema';
import { authMiddleware, requireMfa, requirePermission } from '../middleware/auth';
import { writeRouteAudit } from '../services/auditEvents';
import { AUDIT_CORRECTION_ACTION, correctsOf, loadCorrections, type AuditCorrection } from '../services/auditCorrections';
import { auditLogReadCondition, auditPartnerReadCondition, auditPartnerScopeId, type AuditReadAuth } from '../services/auditReadScope';
import { canAccessSite, PERMISSIONS, type UserPermissions } from '../services/permissions';
import { csvRow } from '../services/spreadsheetExport';
import { notHiddenOrgType } from '../services/unassignedPool/visibility';
import { redactPersistedToolInput } from '../services/aiToolOutput';
import { AUDIT_EXPORT_MAX_ROWS, AUDIT_RESULTS, type ActorType, type AuditResult } from '@breeze/shared';

export const auditLogRoutes = new Hono();
const requireAuditLogRead = requirePermission(
  PERMISSIONS.AUDIT_READ.resource,
  PERMISSIONS.AUDIT_READ.action,
);
const requireAuditLogExport = requirePermission(
  PERMISSIONS.AUDIT_EXPORT.resource,
  PERMISSIONS.AUDIT_EXPORT.action,
);

// Apply auth to all routes
auditLogRoutes.use('*', authMiddleware);

// ============================================
// Schemas
// ============================================

const listLogsSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  // The Audit Trail's user picker (#9671): match the actor by identity
  // (audit_logs.actor_id), which also covers rows written without an actor
  // email such as agent.command.*. ANDed with the org scope, so it only
  // narrows what the caller can already see.
  userId: z.string().guid().optional(),
  // Free-text user match (email / name); see buildFilterConditions.
  user: z.string().min(1).optional(),
  action: z.string().min(1).optional(),
  resource: z.string().min(1).optional(),
  // Comma list of results; a word that is no result is refused, not dropped.
  result: z
    .string()
    .transform((value) => parseCommaList(value))
    .pipe(z.array(z.enum(AUDIT_RESULTS)).min(1))
    .optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  // RecentActivity widget doesn't display "X of Y total"; the count(*) is a
  // 2-3s RLS-bound scan even with an index. Pass skipCount=true to skip it.
  skipCount: z.enum(['true', 'false']).optional(),
  // Explicit org filter from the org-selector dropdown. fetchWithAuth
  // auto-injects ?orgId=<current-org>; whitelist it here so zValidator keeps
  // it — otherwise it is stripped and every page spans the caller's full
  // accessible-org set, ignoring the dropdown selection.
  orgId: z.string().guid().optional(),
  // CSV of action codes to exclude (e.g. routine agent telemetry). Applied to
  // both the LATERAL fast-path (RecentActivity) and the standard query path.
  excludeActions: z.string().optional()
});

const searchSchema = listLogsSchema.extend({
  q: z.string().min(1)
});

const idParamSchema = z.object({
  id: z.string().min(1)
});

const auditExportColumns = [
  'id',
  'timestamp',
  'actorId',
  'actorName',
  'actorEmail',
  'action',
  'resourceType',
  'resourceId',
  'resourceName',
  'category',
  'result',
  'ipAddress',
  'userAgent',
  'details',
  // After the others on purpose, in this order; see normalizeExportColumns.
  'correction',
  'orgId',
  'orgName'
] as const;

type AuditExportColumn = typeof auditExportColumns[number];

const exportSchema = z.object({
  format: z.enum(['csv', 'json']).default('json'),
  filters: z.object({
    user: z.string().min(1).optional(),
    action: z.string().min(1).optional(),
    resource: z.string().min(1).optional()
  }).optional(),
  dateRange: z.object({
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional()
  }).optional(),
  columns: z.array(z.enum(auditExportColumns)).optional(),
  includeDetails: z.boolean().default(true)
});

const reportQuerySchema = z.object({
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional()
});

// ============================================
// Action classification sets (for reports)
// ============================================

const securityActions = new Set([
  'user.login',
  'user.login.failed',
  'user.permission.change',
  'policy.update',
  'policy.create',
  'policy.evaluate',
  'automation.policy.evaluate',
  // Written by agentAuth when an agent token is presented from a new source IP —
  // NAT/mobility churn, or a stolen token being replayed elsewhere.
  'agent.source.ip.changed',
  // Written once per window when a device reaches its daily ceiling of
  // source-address change rows; later changes in the window are only counted.
  'agent.source.ip.change_limit_reached'
]);

const complianceActions = new Set([
  'data.access',
  'data.export',
  'device.create',
  'device.delete',
  'policy.update',
  'policy.evaluate',
  'automation.policy.evaluate',
  'script.execute',
  'script.execute_group_target',
  'organization.update'
]);

const dataAccessActions = new Set(['data.access']);
const dataChangeActions = new Set([
  'device.create',
  'device.delete',
  'device.update',
  'device.site_move',
  'device.site_assignment_confirmed',
  'device.site_assignment_unconfirmed',
  'policy.update',
  'policy.evaluate',
  'automation.policy.evaluate',
  'policy.create',
  'script.execute',
  'script.execute_group_target',
  'organization.update'
]);
const exportActions = new Set(['data.export']);

// ============================================
// Helpers
// ============================================

function getPagination(query: { page?: string; limit?: string }) {
  const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit ?? '50', 10) || 50));
  return { page, limit, offset: (page - 1) * limit };
}

function escapeIlike(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

function deriveCategory(action: string): string {
  if (action.startsWith('user.login') || action.startsWith('user.logout') || action.startsWith('user.permission')) return 'authentication';
  if (action.startsWith('device.')) return 'device';
  if (action.startsWith('script.')) return 'automation';
  if (action.startsWith('automation.policy.')) return 'policy';
  if (action.startsWith('policy.')) return 'policy';
  if (action.startsWith('alert.')) return 'alert';
  if (action.startsWith('data.')) return 'compliance';
  if (action.startsWith('organization.')) return 'organization';
  return 'system';
}

export type DbRow = {
  log: typeof auditLogsTable.$inferSelect;
  userName: string | null;
  deviceHostname: string | null;
  deviceDisplayName: string | null;
  deviceSiteId?: string | null;
};

export function resolveActorName(row: DbRow, details?: Record<string, unknown> | null): string {
  if (row.userName) {
    return row.userName;
  }

  const rawActorId = typeof details?.rawActorId === 'string' ? details.rawActorId : null;

  if (row.log.actorType === 'agent') {
    // Agent actions: never display the bare device hostname in the user
    // column, because that makes the device look like it's masquerading
    // as a user. Prefer "Agent (<hostname>)" when we can resolve a device,
    // falling back to a short agent-id slug, then a generic "Agent".
    const deviceName = row.deviceDisplayName || row.deviceHostname;
    if (deviceName) return `Agent (${deviceName})`;
    return rawActorId ? `Agent ${rawActorId.slice(0, 8)}` : 'Agent';
  }

  if (row.log.actorType === 'ai_agent') {
    // AI-agent-originated actions (wave 3, #3824): a distinct principal from
    // actorType 'agent' (the Go device agent). Agent-event callers of
    // recordActionIntentEvent (services/actionIntents/metrics.ts) supply the
    // acting agent's id as details.agentId — wired in PR 3b; until then real
    // ai_agent rows render the generic label below.
    const agentId = typeof details?.agentId === 'string' ? details.agentId : null;
    return agentId ? `AI Agent ${agentId.slice(0, 8)}` : 'AI Agent';
  }

  if (row.log.actorEmail) {
    return row.log.actorEmail;
  }

  if (row.log.actorType === 'api_key') {
    // A partner service principal acts as ITSELF (Partner API): its domain
    // rows carry the PRINCIPAL id as actor_id, not a key id, and name the
    // principal in details. Render those by principal so they never read as
    // "API Key <slice of a principal id>" next to rows that are keyed by a
    // key id. The credential-level `partner_api.request` row IS keyed by the
    // key id (it is about the credential) and keeps the label below.
    const principalName = typeof details?.partnerServicePrincipalName === 'string'
      ? details.partnerServicePrincipalName.trim()
      : '';
    if (principalName) return `Service principal ${principalName}`;
    const principalId = typeof details?.partnerServicePrincipalId === 'string' ? details.partnerServicePrincipalId : null;
    if (principalId) return `Service principal ${principalId.slice(0, 8)}`;
    return rawActorId ? `API Key ${rawActorId.slice(0, 8)}` : 'API Key';
  }

  if (row.log.actorType === 'system') {
    return 'System';
  }

  return 'Unknown User';
}

/**
 * #6577: `details` as it may be serialised to a client. Rows written before the
 * write-side sanitiser (auditEvents.ts → sanitizeAuditPayload), and rows from
 * direct createAuditLog writers, can hold raw credentials; every read path below
 * redacts with the same helper the AI admin history reads use (#5570).
 * Idempotent for already-sanitised rows. Internal lookups (actor name, session
 * link) keep reading the raw value — they never echo a secret-named key.
 */
function redactedDetails(log: DbRow['log']): Record<string, unknown> | null {
  if (log.details === null || log.details === undefined) return null;
  return redactPersistedToolInput(log.details) as Record<string, unknown>;
}

function isUpdateAction(action: string): boolean {
  return action === 'update' || action.endsWith('.update');
}

/**
 * Whose an entry is. Without an organization it belongs to the whole partner, or
 * to the platform itself when it has no partner either; `scope` tells the two apart.
 * An entry of a partner from before entries recorded their partner has none either.
 */
function ownerOf({ orgId, partnerId }: DbRow['log']): { orgId: string } | { orgId: null; scope: 'partner' | 'platform' } {
  return orgId ? { orgId } : { orgId: null, scope: partnerId ? 'partner' : 'platform' };
}

/**
 * Who did it and to what, each with its id, so that a page can link both. The
 * list and the search take these two fields from here and cannot differ in them.
 */
function actorAndResource(row: DbRow) {
  const log = row.log;
  return {
    user: {
      id: log.actorId,
      name: resolveActorName(row, log.details as Record<string, unknown> | null),
      email: log.actorEmail ?? '',
      role: log.actorType
    },
    resource: {
      type: log.resourceType,
      id: log.resourceId ?? '',
      name: log.resourceName ?? ''
    }
  };
}

function flattenEntry(row: DbRow) {
  const log = row.log;
  const rawDetails = log.details as Record<string, unknown> | null;
  const details = redactedDetails(log);
  return {
    id: log.id,
    ...ownerOf(log),
    timestamp: log.timestamp.toISOString(),
    action: log.action,
    ...actorAndResource(row),
    resourceType: log.resourceType,
    details: details ? JSON.stringify(details) : '{}',
    ipAddress: log.ipAddress ?? '',
    userAgent: log.userAgent ?? '',
    sessionId: rawDetails?.sessionId ?? null,
    result: log.result,
    initiatedBy: log.initiatedBy ?? null,
    // #9672: only an update has a meaningful "after" snapshot; for every other
    // action echoing the whole details object made the UI report "N fields
    // updated" on a script run. No before-state is stored, so `before` is empty.
    changes: {
      before: {},
      after: isUpdateAction(log.action) ? (details ?? {}) : {}
    }
  };
}

function toFullEntry(row: DbRow, includeDetails = true) {
  const log = row.log;
  const { user, resource } = actorAndResource(row);
  const entry: Record<string, unknown> = {
    id: log.id,
    ...ownerOf(log),
    timestamp: log.timestamp.toISOString(),
    user,
    action: log.action,
    resource,
    category: deriveCategory(log.action),
    result: log.result,
    ipAddress: log.ipAddress ?? '',
    userAgent: log.userAgent ?? '',
    initiatedBy: log.initiatedBy ?? null,
  };
  if (includeDetails) {
    entry.details = redactedDetails(log) ?? {};
  }
  return entry;
}

type Corrections = Map<string, AuditCorrection>;

/** The corrections of the entries just read (#14783), in the caller's own database context. */
function correctionsFor(rows: DbRow[]): Promise<Corrections> {
  return loadCorrections(rows.map((row) => row.log.id));
}

/**
 * An entry with both directions: `correction` on one whose request did not save
 * its changes, `corrects` (and the full sentence) on the entry that says so.
 */
function withCorrection<T extends object>(entry: T, row: DbRow, corrections: Corrections) {
  const corrects = correctsOf(row.log);
  return {
    ...entry,
    correction: corrections.get(row.log.id) ?? null,
    corrects,
    ...(corrects ? { errorMessage: row.log.errorMessage ?? '' } : {}),
  };
}

function parseCommaList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function buildFilterConditions(
  orgCond: SQL | undefined,
  filters: {
    userId?: string;
    user?: string;
    action?: string;
    resource?: string;
    result?: AuditResult[];
    from?: string;
    to?: string;
    excludeActions?: string;
  }
): SQL | undefined {
  const conditions: SQL[] = [];

  if (orgCond) conditions.push(orgCond);

  if (filters.userId) {
    conditions.push(eq(auditLogsTable.actorId, filters.userId));
  }

  if (filters.user) {
    const term = `%${escapeIlike(filters.user)}%`;
    // users.email (via the actor join) as well as actor_email: rows such as
    // agent.command.* carry actor_id but no actor_email (#9671).
    conditions.push(
      or(
        ilike(auditLogsTable.actorEmail, term),
        ilike(users.email, term),
        ilike(users.name, term)
      )!
    );
  }

  // #8975: the UI sends multi-select filters as a comma list; match each term
  // on its own and OR them rather than as one literal "a,b" substring.
  // A non-empty filter that yields no terms (e.g. ",") fails closed to zero rows
  // rather than silently dropping the filter.
  const actionTerms = parseCommaList(filters.action);
  if (filters.action && actionTerms.length === 0) {
    conditions.push(sql`false`);
  } else if (actionTerms.length > 0) {
    conditions.push(
      // #9672: a dotted-code prefix (`script` matches `script.run`), not a
      // substring - `dataset` or `device` would otherwise match unrelated codes.
      or(
        ...actionTerms.flatMap((t) => [
          ilike(auditLogsTable.action, escapeIlike(t)),
          ilike(auditLogsTable.action, `${escapeIlike(t)}.%`)
        ])
      )!
    );
  }

  const resourceTerms = parseCommaList(filters.resource);
  if (filters.resource && resourceTerms.length === 0) {
    conditions.push(sql`false`);
  } else if (resourceTerms.length > 0) {
    conditions.push(
      or(
        ...resourceTerms.flatMap((t) => {
          return [
            // resource_type matches as a prefix (#9672); the free-text name stays a substring.
            ilike(auditLogsTable.resourceType, `${escapeIlike(t)}%`),
            ilike(auditLogsTable.resourceName, `%${escapeIlike(t)}%`)
          ];
        })
      )!
    );
  }

  if (filters.result) conditions.push(inArray(auditLogsTable.result, filters.result));

  if (filters.from) {
    conditions.push(gte(auditLogsTable.timestamp, new Date(filters.from)));
  }

  if (filters.to) {
    conditions.push(lte(auditLogsTable.timestamp, new Date(filters.to)));
  }

  const excludeList = parseCommaList(filters.excludeActions);
  if (excludeList.length > 0) {
    conditions.push(not(inArray(auditLogsTable.action, excludeList)), notCorrectionOf(excludeList));
  }

  return conditions.length > 0 ? and(...conditions) : undefined;
}

/** Hiding an action hides its corrections too, or those of routine agent traffic fill a short list (#14783). */
function notCorrectionOf(actions: string[]): SQL {
  const list = sql.join(actions.map((action) => sql`${action}`), sql`, `);
  return sql`NOT (${auditLogsTable.action} = ${AUDIT_CORRECTION_ACTION} AND coalesce(${auditLogsTable.details}->>'correctsAction', '') IN (${list}))`;
}

function buildSearchCondition(q: string): SQL {
  const term = `%${escapeIlike(q)}%`;
  return or(
    ilike(auditLogsTable.action, term),
    ilike(auditLogsTable.actorEmail, term),
    ilike(auditLogsTable.resourceType, term),
    ilike(auditLogsTable.resourceName, term),
    sql`${auditLogsTable.details}::text ILIKE ${term}`
  )!;
}

/**
 * Org scope shared by the list and the export: a pinned ?orgId= narrows to that
 * single org (caller must be able to access it), otherwise the standard
 * accessible-org condition. `denied` mirrors the list's 403.
 */
function resolveListOrgScope(
  auth: AuditReadAuth & { canAccessOrg: (orgId: string) => boolean },
  orgId: string | undefined
): { denied: true } | { denied: false; orgCond: SQL | undefined } {
  if (orgId && !auth.canAccessOrg(orgId)) return { denied: true };
  return { denied: false, orgCond: orgId ? eq(auditLogsTable.orgId, orgId) : auditLogReadCondition(auth) };
}

/** Filter conditions plus the optional free-text `q` (search endpoint / export). */
function buildListWhere(
  orgCond: SQL | undefined,
  query: Parameters<typeof buildFilterConditions>[1] & { q?: string }
): SQL | undefined {
  const filterWhere = buildFilterConditions(orgCond, query);
  if (!query.q) return filterWhere;
  const searchCond = buildSearchCondition(query.q);
  return filterWhere ? and(filterWhere, searchCond) : searchCond;
}

function agentIdOf(log: DbRow['log']): string | null {
  const rawActorId = log.actorType === 'agent' ? (log.details as Record<string, unknown> | null)?.rawActorId : null;
  return typeof rawActorId === 'string' ? rawActorId : null;
}

/**
 * Adds the device names of agent rows, in the caller's own database context.
 * Not a join: under row security `details->>'rawActorId'` (not leakproof) cannot
 * drive the agent_id index, so a join scans every device for each audit row.
 */
async function withDeviceNames(rows: Pick<DbRow, 'log' | 'userName'>[]): Promise<DbRow[]> {
  const agentIds = [...new Set(rows.map((row) => agentIdOf(row.log)).filter((id) => id !== null))];
  const found = agentIds.length === 0 ? [] : await db
    .select({ agentId: devices.agentId, hostname: devices.hostname, displayName: devices.displayName })
    .from(devices)
    .where(inArray(devices.agentId, agentIds));
  const byAgentId = new Map(found.map((device) => [device.agentId, device]));
  return rows.map((row) => {
    const agentId = agentIdOf(row.log);
    const device = agentId === null ? undefined : byAgentId.get(agentId);
    return { ...row, deviceHostname: device?.hostname ?? null, deviceDisplayName: device?.displayName ?? null };
  });
}

async function queryRowsUnnamed(where: SQL | undefined, limit: number, offset: number) {
  return db
    .select({ log: auditLogsTable, userName: users.name })
    .from(auditLogsTable)
    .leftJoin(users, eq(auditLogsTable.actorId, users.id))
    .where(where)
    .orderBy(desc(auditLogsTable.timestamp), desc(auditLogsTable.id))
    .limit(limit)
    .offset(offset);
}

async function queryRows(where: SQL | undefined, limit: number, offset: number): Promise<DbRow[]> {
  return withDeviceNames(await queryRowsUnnamed(where, limit, offset));
}

/** Hours back from the newest entry wanted: few steps, since a small account tries them all. */
const NEWEST_ENTRIES_WINDOWS_H = [1, 24, 512];
/** Up to this depth the windows are tried: a window that is too short holds fewer entries than this. */
const NEWEST_ENTRIES_MAX_DEPTH = 1_000;

/**
 * `queryRows` for an unfiltered page across several organizations. No index gives
 * their entries in time order, so the plain query reads and sorts all of them.
 * A full page from a window that only has a lower bound is the same page, and
 * (org_id, timestamp) serves the window. Otherwise the plain query answers.
 */
async function queryNewestRows(where: SQL | undefined, limit: number, offset: number, to?: string): Promise<DbRow[]> {
  if (offset + limit <= NEWEST_ENTRIES_MAX_DEPTH) {
    const end = Math.min(Date.now(), to ? new Date(to).getTime() : Infinity);
    for (const hours of NEWEST_ENTRIES_WINDOWS_H) {
      const rows = await queryRowsUnnamed(and(where, gte(auditLogsTable.timestamp, new Date(Math.max(0, end - hours * 3_600_000)))), limit, offset);
      if (rows.length === limit) return withDeviceNames(rows);
    }
  }
  return queryRows(where, limit, offset);
}

// Fast path for the dashboard widget (RecentActivity): the RLS CASE in
// breeze_has_org_access() cannot be pushed into audit_logs_org_timestamp_idx,
// so a plain ORDER BY timestamp DESC LIMIT N degrades to a Parallel Seq Scan
// over the whole table (~28s in prod). LATERAL per-org index scans gather N
// rows per accessible org, then top-N sort. ~9ms under RLS.
interface LateralAuditRow extends Record<string, unknown> {
  id: string;
  org_id: string | null;
  partner_id: string | null;
  timestamp: Date | string;
  actor_type: ActorType;
  actor_id: string;
  actor_email: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  resource_name: string | null;
  details: unknown;
  ip_address: string | null;
  user_agent: string | null;
  result: AuditResult;
  error_message: string | null;
  checksum: string | null;
  initiated_by: string | null;
  user_name: string | null;
}

async function queryLatestPerOrg(
  orgIds: string[],
  limit: number,
  excludeActions: string[] = [],
  // Partner-scope callers only (auditPartnerScopeId): also merge in the newest
  // partner-scoped rows (org_id NULL, partner_id = this) via their own partial
  // index (audit_logs_partner_scope_idx, #7696).
  partnerId: string | null = null,
  /** `auditPartnerReadCondition` for that caller. */
  partnerRowCondition?: SQL
): Promise<DbRow[]> {
  const orgIdsSql = sql.join(orgIds.map((id) => sql`${id}::uuid`), sql`, `);
  // Apply the exclude filter INSIDE the LATERAL subquery so the per-org
  // LIMIT N kicks in after filtering noise — otherwise we fetch N noisy rows
  // per org and drop them all.
  const excludeFilter = excludeActions.length > 0
    ? sql` AND audit_logs.action <> ALL(ARRAY[${sql.join(excludeActions.map((a) => sql`${a}`), sql`, `)}]::text[]) AND ${notCorrectionOf(excludeActions)}`
    : sql``;
  const partnerBranch = partnerId
    ? sql`
      UNION ALL
      (
        SELECT * FROM audit_logs
        WHERE audit_logs.org_id IS NULL
          AND audit_logs.partner_id = ${partnerId}::uuid${excludeFilter}${partnerRowCondition ? sql` AND ${partnerRowCondition}` : sql``}
        ORDER BY timestamp DESC, id DESC
        LIMIT ${limit}
      )`
    : sql``;
  const rows = await db.execute<LateralAuditRow>(sql`
    SELECT
      al.id, al.org_id, al.partner_id, al.timestamp, al.actor_type, al.actor_id,
      al.actor_email, al.action, al.resource_type, al.resource_id,
      al.resource_name, al.details, al.ip_address, al.user_agent,
      al.result, al.error_message, al.checksum, al.initiated_by,
      u.name AS user_name
    FROM (
      SELECT per_org.* FROM unnest(ARRAY[${orgIdsSql}]::uuid[]) AS o(org_id)
      CROSS JOIN LATERAL (
        SELECT * FROM audit_logs
        WHERE audit_logs.org_id = o.org_id${excludeFilter}
        ORDER BY timestamp DESC, id DESC
        LIMIT ${limit}
      ) per_org${partnerBranch}
    ) al
    LEFT JOIN users u ON al.actor_id = u.id
    ORDER BY al.timestamp DESC, al.id DESC
    LIMIT ${limit}
  `);
  return withDeviceNames(rows.map((r) => ({
    log: {
      id: r.id,
      orgId: r.org_id,
      partnerId: r.partner_id,
      timestamp: r.timestamp instanceof Date ? r.timestamp : dateFromSqlValue(r.timestamp),
      actorType: r.actor_type,
      actorId: r.actor_id,
      actorEmail: r.actor_email,
      action: r.action,
      resourceType: r.resource_type,
      resourceId: r.resource_id,
      resourceName: r.resource_name,
      details: r.details,
      ipAddress: r.ip_address,
      userAgent: r.user_agent,
      result: r.result,
      errorMessage: r.error_message,
      checksum: r.checksum,
      initiatedBy: r.initiated_by,
    } as DbRow['log'],
    userName: r.user_name ?? null,
  })));
}

async function countRows(where: SQL | undefined): Promise<number> {
  // Same users join as queryRows: the user filter matches users.name, so a
  // count over audit_logs alone fails with "missing FROM-clause entry for
  // table users". A left join on the users PK cannot change the count.
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(auditLogsTable)
    .leftJoin(users, eq(auditLogsTable.actorId, users.id))
    .where(where);
  return row?.count ?? 0;
}

/** The count only completes a sentence in the file, so it may not hold the download for long. */
const EXPORT_COUNT_TIMEOUT_MS = 5_000;

/** `countRows` in its own savepoint, with its own time limit. The caller catches outside it. */
function countRowsBounded(where: SQL | undefined): Promise<number> {
  return withDbTransaction(async () => {
    const priorMs = await tightenStatementTimeout(db, EXPORT_COUNT_TIMEOUT_MS);
    const count = await countRows(where);
    // A released savepoint keeps a local setting until the request ends; a rolled back one does not.
    if (lockTimeoutWasChanged(priorMs, EXPORT_COUNT_TIMEOUT_MS)) {
      await db.execute(sql`SELECT set_config('statement_timeout', ${`${priorMs}ms`}, true)`);
    }
    return count;
  });
}

/**
 * The rows of one export, newest first, and how many lines the filters match.
 * One row past the limit is read, so a complete file costs no count. `matched`
 * is null when a cut file's total could not be counted: the file is still given.
 */
async function queryExportRows(where: SQL | undefined): Promise<{ rows: DbRow[]; matched: number | null; cut: boolean }> {
  const read = await queryRows(where, AUDIT_EXPORT_MAX_ROWS + 1, 0);
  if (read.length <= AUDIT_EXPORT_MAX_ROWS) return { rows: read, matched: read.length, cut: false };
  let matched: number | null = null;
  try {
    // The trail grows while it is read, so the count is never taken below what was read.
    matched = Math.max(await countRowsBounded(where), read.length);
  } catch (err) {
    console.error('[audit-logs] the matching lines of a cut export could not be counted:', err);
  }
  return { rows: read.slice(0, AUDIT_EXPORT_MAX_ROWS), matched, cut: true };
}

/**
 * Last line of a cut CSV. It stands after the rows, so the header stays the
 * first line, and has as many cells as the header, so strict readers take it.
 */
function csvCutNote(rowCount: number, matched: number | null, width: number): string {
  const holds = matched === null
    ? `newest ${rowCount} matching lines, and more match`
    : `newest ${rowCount} of ${matched} matching lines`;
  const note = `INCOMPLETE: this file holds the ${holds}. Export a shorter date range to get the rest.`;
  return csvRow([note, ...Array<string>(Math.max(0, width - 1)).fill('')]);
}

/** What the reports count: actions. A correcting entry is none; it shows as `corrected` beside the count (#14783). */
async function fetchAllForReports(orgCond: SQL | undefined, filters: { from?: string; to?: string }): Promise<DbRow[]> {
  const where = and(buildFilterConditions(orgCond, filters), ne(auditLogsTable.action, AUDIT_CORRECTION_ACTION));
  return queryRows(where, 5000, 0);
}

/** How many of the counted entries have a correction. A corrected entry is still counted: the effect may stand. */
function countCorrected(rows: DbRow[], corrections: Corrections): number {
  return rows.filter((row) => corrections.has(row.log.id)).length;
}

/** `{ <name>: how many, <name>Corrected: how many of them were corrected }` */
function countWithCorrected<K extends string>(name: K, rows: DbRow[], corrections: Corrections) {
  return { [name]: rows.length, [`${name}Corrected`]: countCorrected(rows, corrections) } as Record<K | `${K}Corrected`, number>;
}

function normalizeExportColumns(columns: AuditExportColumn[] | undefined, includeDetails: boolean): AuditExportColumn[] {
  const requested = columns === undefined ? [...auditExportColumns] : columns;
  const isOrganization = (column: AuditExportColumn) => column === 'orgId' || column === 'orgName';
  const kept = requested.filter((column) => column !== 'correction' && !isOrganization(column) && (includeDetails || column !== 'details'));
  // Whoever exports what was done, or how it ended, is also told that it was
  // corrected, even with columns of their own choice (#14783).
  const marked = requested.some((column) => column === 'correction' || column === 'action' || column === 'result');
  // The organization came later than all the others and stands last, so that a
  // program that reads the file by position finds the others where they were.
  return [...kept, ...(marked ? ['correction' as const] : []), ...auditExportColumns.filter((column) => isOrganization(column) && requested.includes(column))];
}

/** What the lines of one export need beside their own rows. */
type ExportLookups = { corrections: Corrections; orgNames: Map<string, string> };

/** Reads only what an export with these columns shows, in the caller's own database context. */
async function exportLookups(rows: DbRow[], columns: AuditExportColumn[]): Promise<ExportLookups> {
  return {
    corrections: columns.includes('correction') ? await correctionsFor(rows) : new Map(),
    orgNames: columns.includes('orgName') ? await orgNamesFor(rows) : new Map(),
  };
}

/** The names of the organizations of these rows, without those that are never shown to people. */
async function orgNamesFor(rows: DbRow[]): Promise<Map<string, string>> {
  const orgIds = [...new Set(rows.map((row) => row.log.orgId).filter((id) => id !== null && id !== undefined))];
  if (orgIds.length === 0) return new Map();
  const found = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(and(inArray(organizations.id, orgIds), notHiddenOrgType()));
  return new Map(found.map((org) => [org.id, org.name]));
}

function correctionCell(row: DbRow, corrections: Corrections): string {
  const corrects = correctsOf(row.log);
  return corrects ? `corrects ${corrects.id}` : corrections.get(row.log.id)?.outcome ?? '';
}

function toExportRecord(row: DbRow, includeDetails: boolean, { corrections, orgNames }: ExportLookups): Record<AuditExportColumn, string> {
  const log = row.log;
  const actorName = resolveActorName(row, log.details as Record<string, unknown> | null);
  return {
    id: log.id,
    timestamp: log.timestamp.toISOString(),
    actorId: log.actorId,
    actorName,
    actorEmail: log.actorEmail ?? '',
    action: log.action,
    resourceType: log.resourceType,
    resourceId: log.resourceId ?? '',
    resourceName: log.resourceName ?? '',
    category: deriveCategory(log.action),
    result: log.result,
    ipAddress: log.ipAddress ?? '',
    userAgent: log.userAgent ?? '',
    details: includeDetails ? JSON.stringify(redactedDetails(log) ?? {}) : '',
    correction: correctionCell(row, corrections),
    orgId: log.orgId ?? '',
    orgName: (log.orgId && orgNames.get(log.orgId)) || ''
  };
}

function pickExportColumns(
  row: DbRow,
  columns: AuditExportColumn[],
  includeDetails: boolean,
  lookups: ExportLookups
): Record<string, string | null> {
  // A cell of a file can only be empty; JSON says that there is no organization as a whole entry does.
  const record = { ...toExportRecord(row, includeDetails, lookups), orgId: row.log.orgId ?? null };
  return Object.fromEntries(columns.map((column) => [column, record[column]]));
}

function toCsv(
  rows: DbRow[],
  lookups: ExportLookups,
  options: { columns?: AuditExportColumn[]; includeDetails?: boolean; cutOf?: number | null } = {}
): string {
  const includeDetails = options.includeDetails ?? true;
  const headers = normalizeExportColumns(options.columns, includeDetails);

  const csvRows = rows.map((row) => {
    const record = toExportRecord(row, includeDetails, lookups);
    return csvRow(headers.map((header) => record[header]));
  });

  const lines = [csvRow(headers), ...csvRows];
  if (options.cutOf !== undefined) lines.push(csvCutNote(rows.length, options.cutOf, headers.length));
  return lines.join('\n');
}

function summarizeUsers(rows: DbRow[], corrections: Corrections) {
  const byUser = new Map<string, { userId: string; userName: string; userEmail: string; actionCount: number; corrected: number; lastActiveAt: string }>();

  for (const row of rows) {
    const userId = row.log.actorId;
    const details = row.log.details as Record<string, unknown> | null;
    const actorName = resolveActorName(row, details);
    const corrected = corrections.has(row.log.id) ? 1 : 0;
    const existing = byUser.get(userId);
    if (!existing) {
      byUser.set(userId, {
        userId,
        userName: actorName,
        userEmail: row.log.actorEmail ?? '',
        actionCount: 1,
        corrected,
        lastActiveAt: row.log.timestamp.toISOString()
      });
      continue;
    }
    existing.actionCount += 1;
    existing.corrected += corrected;
    if (row.log.timestamp.getTime() > new Date(existing.lastActiveAt).getTime()) {
      existing.lastActiveAt = row.log.timestamp.toISOString();
    }
  }

  return Array.from(byUser.values()).sort((a, b) => b.actionCount - a.actionCount);
}

function countByKey(rows: DbRow[], corrections: Corrections, keyOf: (action: string) => string) {
  const counts = new Map<string, { count: number; corrected: number }>();
  for (const row of rows) {
    const key = keyOf(row.log.action);
    const entry = counts.get(key) ?? { count: 0, corrected: 0 };
    entry.count += 1;
    if (corrections.has(row.log.id)) entry.corrected += 1;
    counts.set(key, entry);
  }
  return Array.from(counts.entries()).sort(([, a], [, b]) => b.count - a.count);
}

function summarizeActions(rows: DbRow[], corrections: Corrections) {
  return countByKey(rows, corrections, (action) => action).map(([action, counts]) => ({ action, ...counts }));
}

function summarizeCategories(rows: DbRow[], corrections: Corrections) {
  return countByKey(rows, corrections, deriveCategory).map(([category, counts]) => ({ category, ...counts }));
}

// ============================================
// Routes
// ============================================

function paginatedListHandler(
  dataKey: string,
  mapFn: (row: DbRow) => object
) {
  return async (c: any) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);

    // Explicit per-request org scope from the org-selector dropdown. If the
    // caller asks for an org they cannot access, return 403 — do NOT silently
    // fall back to the full accessible-org set.
    const scope = resolveListOrgScope(auth, query.orgId);
    if (scope.denied) {
      return c.json({ error: 'Access denied' }, 403);
    }
    // BY DESIGN: the audit-log list is scoped to the org only, NOT the caller's
    // site allowlist. Audit trails are an org-level compliance record and must
    // stay complete for any org member with audit-read permission; partitioning
    // them by site would hide legitimate entries (and the loose details->>
    // 'rawActorId' device join is not a reliable site key anyway). The by-id
    // detail view applies an agent-actor site check as defence-in-depth; the
    // list intentionally does not. (Site-scope review decision, 2026-05-31.)
    // A pinned ?orgId= narrows to that single (accessible) org; otherwise the
    // standard condition spans every accessible org.
    //
    // Unpinned, a partner-scope caller also gets its own partner-scoped rows
    // (org_id NULL, partner_id = caller's partner — #7696). A pinned org is an
    // explicit "this org's events" filter, so partner rows are not included.
    const where = buildFilterConditions(scope.orgCond, query);
    // count(*) on audit_logs is 2-3s under RLS even with the org_timestamp
    // index. The dashboard widget that calls /logs?limit=5 doesn't need the
    // count — it never displays "X of Y total". Pass skipCount=true there.
    const skipCount = query.skipCount === 'true';
    // The LATERAL fast path applies none of these filters, so any of them
    // (userId included, #9671) must force the standard path.
    const hasFilters = !!(query.userId || query.user || query.action || query.resource || query.result || query.from || query.to);
    // excludeActions is compatible with the fast path — it's applied inside the
    // LATERAL subquery before the per-org LIMIT. The standard path picks it up
    // via buildFilterConditions(orgCond, query) above.
    const excludeActions = parseCommaList(query.excludeActions);
    // Fast-path org list: a pinned ?orgId= scopes the LATERAL per-org scan to
    // that single org; otherwise it spans every accessible org.
    const fastPathOrgIds: string[] | null = query.orgId
      ? [query.orgId]
      : (Array.isArray(auth.accessibleOrgIds) ? (auth.accessibleOrgIds as string[]) : null);
    const canUseFastPath =
      skipCount &&
      offset === 0 &&
      !hasFilters &&
      fastPathOrgIds !== null &&
      fastPathOrgIds.length > 0;
    const fastPathPartnerId = query.orgId ? null : auditPartnerScopeId(auth);
    // One organization alone is already read in time order from its index, and a
    // filter can leave every window short, so both keep the plain query. A partner's
    // own rows count as one more source to merge.
    const unfilteredAcrossOrgs = (fastPathOrgIds?.length ?? 0) + (fastPathPartnerId ? 1 : 0) > 1 && excludeActions.length === 0
      && !(query.userId || query.user || query.action || query.resource || query.result || query.from);
    const [total, rows] = await Promise.all([
      skipCount ? Promise.resolve(-1) : countRows(where),
      canUseFastPath
        ? queryLatestPerOrg(fastPathOrgIds as string[], limit, excludeActions, fastPathPartnerId, auditPartnerReadCondition(auth))
        : unfilteredAcrossOrgs
          ? queryNewestRows(where, limit, offset, query.to)
          : queryRows(where, limit, offset)
    ]);

    const corrections = await correctionsFor(rows);

    return c.json({
      // Arrow wrapper, not `rows.map(mapFn)`: map's index argument would land
      // in toFullEntry's `includeDetails` and drop details from row 0.
      [dataKey]: rows.map((row) => withCorrection(mapFn(row), row, corrections)),
      pagination: {
        page,
        limit,
        total,
        totalPages: total < 0 ? -1 : Math.ceil(total / limit)
      }
    });
  };
}

// GET / — used by AuditLogViewer (returns flattenEntry shape)
auditLogRoutes.get(
  '/',
  requireAuditLogRead,
  zValidator('query', listLogsSchema),
  paginatedListHandler('entries', flattenEntry)
);

// GET /logs — used by RecentActivity, UserActivityReport (returns full entry shape)
auditLogRoutes.get(
  '/logs',
  requireAuditLogRead,
  zValidator('query', listLogsSchema),
  paginatedListHandler('data', toFullEntry)
);

// GET /logs/:id — single entry detail
auditLogRoutes.get(
  '/logs/:id',
  requireAuditLogRead,
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const orgCond = auditLogReadCondition(auth);
    const conditions: SQL[] = [eq(auditLogsTable.id, id)];
    if (orgCond) conditions.push(orgCond);

    const [row] = await db
      .select({
        log: auditLogsTable,
        userName: users.name,
        deviceHostname: devices.hostname,
        deviceDisplayName: devices.displayName,
        deviceSiteId: devices.siteId,
      })
      .from(auditLogsTable)
      .leftJoin(users, eq(auditLogsTable.actorId, users.id))
      .leftJoin(
        devices,
        sql`${devices.agentId} = ${auditLogsTable.details}->>'rawActorId' AND ${auditLogsTable.actorType} = 'agent'`
      )
      .where(and(...conditions));

    if (!row) {
      return c.json({ error: 'Audit log not found' }, 404);
    }

    const perms = c.get('permissions') as UserPermissions | undefined;
    if (
      perms?.allowedSiteIds
      && row.log.actorType === 'agent'
      && (typeof row.deviceSiteId !== 'string' || !canAccessSite(perms, row.deviceSiteId))
    ) {
      return c.json({ error: 'Audit log not found or access denied' }, 403);
    }

    return c.json(withCorrection(toFullEntry(row), row, await correctionsFor([row])));
  }
);

// GET /search
auditLogRoutes.get(
  '/search',
  requireAuditLogRead,
  zValidator('query', searchSchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);

    // Same org scope as the list and the export: honours a pinned ?orgId=
    // (403 when inaccessible) so search results match the exported file.
    const scope = resolveListOrgScope(auth, query.orgId);
    if (scope.denied) {
      return c.json({ error: 'Access denied' }, 403);
    }
    const where = buildListWhere(scope.orgCond, query);

    const [total, rows] = await Promise.all([
      countRows(where),
      queryRows(where, limit, offset)
    ]);

    const corrections = await correctionsFor(rows);

    return c.json({
      data: rows.map((row) => withCorrection(toFullEntry(row), row, corrections)),
      query: query.q,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    });
  }
);

// POST /export — used by AuditExport component
auditLogRoutes.post(
  '/export',
  requireAuditLogExport,
  requireMfa(),
  zValidator('json', exportSchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');

    const orgCond = auditLogReadCondition(auth);
    const where = buildFilterConditions(orgCond, {
      ...(body.filters ?? {}),
      from: body.dateRange?.from,
      to: body.dateRange?.to
    });

    const { rows, matched, cut } = await queryExportRows(where);
    const exportColumns = normalizeExportColumns(body.columns, body.includeDetails);
    // JSON without chosen columns has whole entries, which carry the id of the organization alone.
    const wholeEntries = body.format === 'json' && body.columns === undefined;
    const lookups = await exportLookups(rows, wholeEntries ? ['correction'] : exportColumns);

    writeRouteAudit(c, {
      orgId: auth.orgId,
      action: 'audit_logs.export',
      resourceType: 'audit_log',
      details: {
        format: body.format,
        rowCount: rows.length,
        ...(cut ? { matchedCount: matched } : {}),
        filters: body.filters ?? {},
        dateRange: body.dateRange ?? {},
        columns: wholeEntries ? exportColumns.filter((column) => column !== 'orgName') : exportColumns,
        includeDetails: body.includeDetails
      }
    });

    if (body.format === 'csv') {
      c.header('Content-Type', 'text/csv');
      c.header('Content-Disposition', 'attachment; filename="audit-logs.csv"');
      return c.body(toCsv(rows, lookups, {
        columns: exportColumns,
        includeDetails: body.includeDetails,
        cutOf: cut ? matched : undefined
      }));
    }

    const data = wholeEntries
      ? rows.map((row) => withCorrection(toFullEntry(row, body.includeDetails), row, lookups.corrections))
      : rows.map((row) => pickExportColumns(row, exportColumns, body.includeDetails, lookups));

    return c.json({ data, total: rows.length, matched, truncated: cut });
  }
);

// GET /export — used by AuditLogViewer export button (CSV download)
// Accepts the same filter set as the list/search endpoints (#8366) and builds
// the WHERE through the same helpers, so the file matches what the viewer shows.
const exportGetSchema = z.object({
  userId: listLogsSchema.shape.userId,
  user: listLogsSchema.shape.user,
  action: listLogsSchema.shape.action,
  resource: listLogsSchema.shape.resource,
  result: listLogsSchema.shape.result,
  from: listLogsSchema.shape.from,
  to: listLogsSchema.shape.to,
  orgId: listLogsSchema.shape.orgId,
  excludeActions: listLogsSchema.shape.excludeActions,
  q: searchSchema.shape.q.optional(),
  columns: z.string().optional(),
  includeDetails: z.enum(['true', 'false']).optional().default('true')
});

auditLogRoutes.get(
  '/export',
  requireAuditLogExport,
  requireMfa(),
  zValidator('query', exportGetSchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { userId, columns, includeDetails: includeDetailsRaw } = query;
    const scope = resolveListOrgScope(auth, query.orgId);
    if (scope.denied) {
      return c.json({ error: 'Access denied' }, 403);
    }

    const includeDetails = includeDetailsRaw !== 'false';
    const parsedColumns = columns
      ?.split(',')
      .map((column) => column.trim())
      .filter((column): column is AuditExportColumn => (auditExportColumns as readonly string[]).includes(column));
    const exportColumns = normalizeExportColumns(parsedColumns, includeDetails);
    const where = buildListWhere(scope.orgCond, query);
    const { rows, matched, cut } = await queryExportRows(where);
    const lookups = await exportLookups(rows, exportColumns);

    // #9672: record the export in the trail that was exported. A partner
    // technician has no orgId of their own, so a pinned (accessible - checked
    // above) org wins; with none pinned the row stays partner-level.
    writeRouteAudit(c, {
      orgId: query.orgId ?? auth.orgId,
      action: 'audit_logs.export',
      resourceType: 'audit_log',
      details: {
        format: 'csv',
        rowCount: rows.length,
        ...(cut ? { matchedCount: matched } : {}),
        filters: {
          userId: userId ?? null,
          user: query.user ?? null,
          action: query.action ?? null,
          resource: query.resource ?? null,
          result: query.result ?? null,
          from: query.from ?? null,
          to: query.to ?? null,
          orgId: query.orgId ?? null,
          excludeActions: query.excludeActions ?? null,
          q: query.q ?? null
        },
        columns: exportColumns,
        includeDetails
      }
    });

    c.header('Content-Type', 'text/csv');
    c.header('Content-Disposition', 'attachment; filename="audit-logs.csv"');
    return c.body(toCsv(rows, lookups, { columns: exportColumns, includeDetails, cutOf: cut ? matched : undefined }));
  }
);

// GET /reports/user-activity
auditLogRoutes.get(
  '/reports/user-activity',
  requireAuditLogRead,
  zValidator('query', reportQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const orgCond = auditLogReadCondition(auth);
    const rows = await fetchAllForReports(orgCond, query);

    const corrections = await correctionsFor(rows);
    const actionsPerUser = summarizeUsers(rows, corrections);
    const recentActivity = rows.slice(0, 10).map((row) => withCorrection(toFullEntry(row), row, corrections));

    return c.json({
      totalUsers: actionsPerUser.length,
      totalEvents: rows.length,
      corrected: countCorrected(rows, corrections),
      actionsPerUser,
      topUsers: actionsPerUser.slice(0, 5),
      recentActivity
    });
  }
);

// GET /reports/security-events
auditLogRoutes.get(
  '/reports/security-events',
  requireAuditLogRead,
  zValidator('query', reportQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const orgCond = auditLogReadCondition(auth);
    const allRows = await fetchAllForReports(orgCond, query);

    const securityRows = allRows.filter((r) => securityActions.has(r.log.action));
    const corrections = await correctionsFor(securityRows);
    const byAction = summarizeActions(securityRows, corrections);
    const loginAttempts = securityRows.filter((r) => r.log.action.startsWith('user.login'));
    const failedLogins = securityRows.filter((r) => r.log.action === 'user.login.failed');
    const permissionChanges = securityRows.filter((r) => r.log.action === 'user.permission.change');

    return c.json({
      totalEvents: securityRows.length,
      corrected: countCorrected(securityRows, corrections),
      ...countWithCorrected('loginAttempts', loginAttempts, corrections),
      ...countWithCorrected('failedLogins', failedLogins, corrections),
      ...countWithCorrected('permissionChanges', permissionChanges, corrections),
      byAction,
      recentEvents: securityRows.slice(0, 10).map((row) => withCorrection(toFullEntry(row), row, corrections))
    });
  }
);

// GET /reports/compliance
auditLogRoutes.get(
  '/reports/compliance',
  requireAuditLogRead,
  zValidator('query', reportQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const orgCond = auditLogReadCondition(auth);
    const allRows = await fetchAllForReports(orgCond, query);

    const complianceRows = allRows.filter((r) =>
      complianceActions.has(r.log.action) || deriveCategory(r.log.action) === 'compliance'
    );
    const corrections = await correctionsFor(complianceRows);
    const byAction = summarizeActions(complianceRows, corrections);
    const dataAccess = complianceRows.filter((r) => dataAccessActions.has(r.log.action));
    const dataChanges = complianceRows.filter((r) => dataChangeActions.has(r.log.action));
    const exports = complianceRows.filter((r) => exportActions.has(r.log.action));

    return c.json({
      totalEvents: complianceRows.length,
      corrected: countCorrected(complianceRows, corrections),
      ...countWithCorrected('dataAccess', dataAccess, corrections),
      ...countWithCorrected('dataChanges', dataChanges, corrections),
      ...countWithCorrected('exports', exports, corrections),
      byAction,
      recentEvents: complianceRows.slice(0, 10).map((row) => withCorrection(toFullEntry(row), row, corrections))
    });
  }
);

// GET /stats
auditLogRoutes.get(
  '/stats',
  requireAuditLogRead,
  zValidator('query', reportQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const orgCond = auditLogReadCondition(auth);
    const rows = await fetchAllForReports(orgCond, query);

    const corrections = await correctionsFor(rows);
    const byCategory = summarizeCategories(rows, corrections);
    const byUser = summarizeUsers(rows, corrections).map((entry) => ({
      userId: entry.userId,
      userName: entry.userName,
      actionCount: entry.actionCount,
      corrected: entry.corrected
    }));

    return c.json({
      totalEvents: rows.length,
      corrected: countCorrected(rows, corrections),
      byCategory,
      byUser,
      range: {
        from: query.from ?? null,
        to: query.to ?? null
      }
    });
  }
);
