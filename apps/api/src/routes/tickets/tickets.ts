import { commentAuthorRoleSql, commentChannelSql } from '../../services/ticketCommentProvenance';
import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { db, withDbTransaction } from '../../db';
import { tickets, ticketComments, ticketAlertLinks, devices, organizations, users, alerts, ticketStatuses, contacts, actionIntents } from '../../db/schema';
import { requireScope, requirePermission } from '../../middleware/auth';
import { alertInSiteScope, deviceInSiteScope, resolveTicketSiteFilter, ticketSiteScopeCondition } from './siteScope';
import { unreadRepliesCondition, unreadReplyCounts, waitingForTechnicianCondition } from './replyFilters';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { ticketSearchCondition } from '../../services/ticketSearch';
import { checklistCountsForTickets } from '../../services/ticketChecklistService';
import { withBusinessMinutesRemaining } from '../../services/businessCalendars/remaining';
import {
  changeTicketStatusSchema,
  assignTicketSchema, addTicketCommentSchema, listTicketsQuerySchema,
  editCommentSchema,
  ERROR_CODES,
} from '@breeze/shared';
import {
  type TicketActor,
  createTicket, changeTicketStatus, assignTicket, addTicketComment,
  linkAlertToTicket, unlinkAlertFromTicket, updateTicketFields,
  editTicketComment, deleteTicketComment, listRequestersForOrg,
  softDeleteTicket, restoreTicket,
  TicketServiceError
} from '../../services/ticketService';
import { assertTicketNotMerged, ticketMergedResponse } from '../../services/ticketMerge/errors';
import { lockTicketForWrite } from '../../services/ticketRowLock';
import { writeContactAudit } from '../../services/contacts/audit';
import {
  createStaffTicketSchema, updateStaffTicketSchema,
  assertRequesterContactSiteAccess, saveManualRequesterContact,
} from './requesterContacts';
import {
  evaluateTicketTriage,
  getTicketTriageSuggestion,
} from '../../services/ticketTriage';
import { emitTicketTriageFeedback } from '../../services/mlFeedbackEmitters';
import { ATTACHMENT_META_COLUMNS, ticketAttachments } from '../../db/schema/ticketAttachments';
import type { TicketAttachmentMeta } from '@breeze/shared';
import type { AuthContext } from '../../middleware/auth';
import { staffRouteDeviceLinkSource } from '../../services/ticketLinkProvenance';
import { loadAssistBlocks, loadAssistLive, loadContinuedAs, wantsPersonCondition, type TicketAssistDetailBlock } from './assistProjection';

// NOTE: authMiddleware is applied by the hub router in ./index.ts (alerts pattern) —
// requireScope/requirePermission below depend on c.get('auth') being populated there.
export const ticketsRoutes = new Hono();

const idParam = z.object({ id: z.string().guid() });
const triageEvaluationQuerySchema = z.object({
  labelWindowDays: z.coerce.number().int().min(1).max(365).default(90),
  orgId: z.string().guid().optional(),
});
const applyTriageSuggestionSchema = z.object({
  categoryId: z.string().guid().nullable().optional(),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
}).refine((value) => value.categoryId !== undefined || value.priority !== undefined, {
  message: 'At least one suggested field is required',
});
const rejectTriageSuggestionSchema = z.object({
  note: z.string().trim().max(500).optional(),
});
const statsQuerySchema = z.object({
  orgId: z.string().guid().optional(),
});

function triageSuggestionDedupeKey(suggestion: Awaited<ReturnType<typeof getTicketTriageSuggestion>>['suggestion']): string | undefined {
  if (!suggestion) return undefined;
  return [
    'reject',
    suggestion.modelVersion,
    suggestion.priority ?? 'none',
    suggestion.categoryId ?? 'none',
  ].join(':');
}

const OPEN_STATUSES = ['new', 'open', 'pending', 'on_hold'] as const;
const CLOSED_STATUSES = ['resolved', 'closed'] as const;

// Priority weight for triage sort: urgent first.
const PRIORITY_ORDER = sql`CASE ${tickets.priority}
  WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`;

// #8973 W3 (spec §4.3 reader 2): at-risk compares now() with the STORED 80%
// point of each unfrozen arm (services/ticketSlaDeadlines.ts writes it).
// SLA_BREACHED is unchanged. A stamped breach on either arm leaves at-risk.
// #8972: merged tombstones never count as breached / at-risk (spec §3.6).
const SLA_BREACHED = sql`(${tickets.slaBreachedAt} IS NOT NULL AND ${tickets.mergedIntoTicketId} IS NULL)`;
export const SLA_AT_RISK = sql`(
  ${tickets.mergedIntoTicketId} IS NULL
  AND ${tickets.slaBreachedAt} IS NULL
  AND ${tickets.status} IN ('new', 'open')
  AND ${tickets.slaPausedAt} IS NULL
  AND (
    (${tickets.firstResponseAt} IS NULL AND ${tickets.responseWarnAt} IS NOT NULL
      AND now() >= ${tickets.responseWarnAt})
    OR (${tickets.resolutionWarnAt} IS NOT NULL
      AND now() >= ${tickets.resolutionWarnAt})
  )
)`;

/** The human session behind a staff ticket route — always a `'user'` actor. */
export function actorFrom(c: { get: (k: 'auth') => AuthContext }): Extract<TicketActor, { kind: 'user' }> {
  const auth = c.get('auth');
  return { kind: 'user', userId: auth.user.id, name: auth.user.name, email: auth.user.email };
}

export function handleServiceError(c: { json: (b: unknown, s: number) => Response }, err: unknown): Response {
  // #8972 W1: a write reached a merged tombstone → 409 with the survivor id.
  const merged = ticketMergedResponse(c, err);
  if (merged) return merged;
  if (err instanceof TicketServiceError) {
    // `code` is optional on the error; include it when present so callers can
    // branch on a stable token instead of the message (W08 #3902 relies on
    // ATTACHMENT_NOT_CLAIMABLE reaching the client).
    return c.json({
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
      // e.g. EXTERNAL_ID_CONFLICT names the ticket already holding the id.
      ...(err.details ? { details: err.details } : {}),
    }, err.status);
  }
  throw err;
}

/**
 * Defense-in-depth app-layer scoping for ticket lookups.
 * RLS is the primary tenant-isolation layer; this adds an explicit WHERE
 * clause matching the house convention from alerts/helpers.ts.
 *
 * Callers must return 403 for a missing context BEFORE calling this function
 * (e.g. organization scope with no orgId). This function returns null → 404
 * as the fallback when the ticket is not visible in the caller's scope.
 *
 * - organization scope: adds eq(orgId); null orgId treated as not-found
 * - partner scope: adds eq(partnerId, auth.partnerId); null partnerId as not-found
 * - system scope: no extra condition (unrestricted)
 * - site axis: device-bound tickets are additionally gated by the caller's
 *   `allowedSiteIds` allowlist (see deviceInSiteScope).
 * - soft-delete: deleted tickets are treated as not-found (404) by default so
 *   every by-id mutation (status/assign/comment/patch/alerts/delete) rejects
 *   them. Pass `{ includeDeleted: true }` on the restore path, which needs to
 *   load the deleted row.
 */
export async function getScopedTicketOr404(
  auth: AuthContext,
  id: string,
  opts: { includeDeleted?: boolean } = {}
): Promise<(typeof tickets.$inferSelect) | null> {
  const conditions: SQL[] = [eq(tickets.id, id)];
  if (!opts.includeDeleted) conditions.push(isNull(tickets.deletedAt));

  if (auth.scope === 'organization') {
    if (!auth.orgId) return null; // 403 callers: treat as not-found for consistency
    conditions.push(eq(tickets.orgId, auth.orgId));
  } else if (auth.scope === 'partner') {
    if (!auth.partnerId) return null;
    conditions.push(eq(tickets.partnerId, auth.partnerId));
    const orgIds = auth.accessibleOrgIds ?? [];
    if (orgIds.length === 0) return null;
    conditions.push(inArray(tickets.orgId, orgIds));
  }
  // system scope: no extra condition

  const rows = await db
    .select()
    .from(tickets)
    .where(and(...conditions))
    .limit(1);

  const ticket = rows[0] ?? null;
  if (!ticket) return null;

  // Site-axis restriction (spec §7): a device-bound ticket is visible only when
  // its device's site is in the caller's allowlist. Deviceless (org-level)
  // tickets stay visible — they aren't site-bound (matches alerts semantics).
  if (ticket.deviceId && !(await deviceInSiteScope(auth, ticket.deviceId))) {
    return null;
  }
  return ticket;
}

// Site-axis helpers (deviceInSiteScope, ticketSiteScopeCondition) live in
// ./siteScope so the alerts routes can share them; re-exported here for
// existing consumers (tests pin the tri-state contract via this path).
export { deviceInSiteScope, ticketSiteScopeCondition };

/** Sentinel returned by buildScopeConditions when the caller context is broken. */
const SCOPE_MISSING = Symbol('SCOPE_MISSING');

/**
 * Build the scope conditions for bulk queries (stats, list).
 * Returns an array of SQL conditions to splice into a caller's conditions array,
 * or the SCOPE_MISSING sentinel when partner scope lacks a partnerId (broken context).
 * Caller is responsible for checking auth.orgId and returning 403 before calling
 * this when scope === 'organization' and orgId is missing.
 */
function buildScopeConditions(auth: AuthContext): SQL[] | typeof SCOPE_MISSING {
  const conditions: SQL[] = [];
  if (auth.scope === 'organization' && auth.orgId) {
    conditions.push(eq(tickets.orgId, auth.orgId));
  } else if (auth.scope === 'partner') {
    if (!auth.partnerId) return SCOPE_MISSING;
    conditions.push(eq(tickets.partnerId, auth.partnerId));
    const orgIds = auth.accessibleOrgIds ?? [];
    conditions.push(orgIds.length > 0 ? inArray(tickets.orgId, orgIds) : sql`false`);
  }
  return conditions;
}

// GET /tickets/stats — queue counts for tabs + dashboard widget
// MUST be registered BEFORE GET /:id or 'stats' is captured by the param route.
ticketsRoutes.get(
  '/stats',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  zValidator('query', statsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    if (query.orgId && !auth.canAccessOrg(query.orgId)) {
      return c.json({ error: 'Organization not found or access denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const scopeResult = buildScopeConditions(auth);
    if (scopeResult === SCOPE_MISSING) {
      return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const conditions: SQL[] = scopeResult;
    if (query.orgId) conditions.push(eq(tickets.orgId, query.orgId));
    // Site-axis restriction: stats must not leak counts for out-of-site
    // device-bound tickets (deviceless tickets remain counted).
    const siteCondition = ticketSiteScopeCondition(auth);
    if (siteCondition) conditions.push(siteCondition);
    conditions.push(isNull(tickets.deletedAt)); // soft-deleted tickets never count toward queue tabs
    conditions.push(isNull(tickets.mergedIntoTicketId)); // #8972: merged tombstones never count
    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    const rows = await db
      .select({
        status: tickets.status,
        assignedTo: tickets.assignedTo,
        breached: sql<boolean>`(${tickets.slaBreachedAt} IS NOT NULL)`,
        count: sql<number>`count(*)`
      })
      .from(tickets)
      .where(whereCondition)
      .groupBy(tickets.status, tickets.assignedTo, sql`(${tickets.slaBreachedAt} IS NOT NULL)`);

    let open = 0, unassigned = 0, mine = 0, breached = 0;
    for (const r of rows) {
      const n = Number(r.count);
      const isOpen = (OPEN_STATUSES as readonly string[]).includes(r.status as string);
      if (isOpen) {
        open += n;
        if (!r.assignedTo) unassigned += n;
        if (r.assignedTo === auth.user.id) mine += n;
        if (r.breached) breached += n;
      }
    }
    const slaRows = await db
      .select({ atRisk: sql<number>`count(*) FILTER (WHERE ${SLA_AT_RISK})` })
      .from(tickets)
      .where(whereCondition);
    const atRisk = Number(slaRows[0]?.atRisk ?? 0);
    return c.json({ data: { open, unassigned, mine, breached, atRisk } });
  }
);

ticketsRoutes.get(
  '/triage-evaluation',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  zValidator('query', triageEvaluationQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    if (auth.scope === 'partner' && !auth.partnerId) {
      return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }

    if (query.orgId && !auth.canAccessOrg(query.orgId)) {
      return c.json({ error: 'Organization not found or access denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }

    const orgIds = query.orgId
      ? [query.orgId]
      : auth.scope === 'organization'
        ? [auth.orgId as string]
        : auth.accessibleOrgIds?.length ? auth.accessibleOrgIds : undefined;

    const summary = await evaluateTicketTriage({
      orgIds,
      ...(auth.allowedSiteIds !== undefined ? { allowedSiteIds: auth.allowedSiteIds } : {}),
      labelWindowDays: query.labelWindowDays,
    });

    return c.json({ summary });
  }
);

// GET /tickets — partner-wide queue
ticketsRoutes.get(
  '/',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  zValidator('query', listTicketsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const q = c.req.valid('query');
    const offset = (q.page - 1) * q.limit;

    // Base tenant scope via the shared helper so the list path applies the same
    // partner org-access narrowing (inArray(orgId, accessibleOrgIds), fail-closed
    // on an empty list) as the stats and detail paths — defense-in-depth parity.
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const scopeResult = buildScopeConditions(auth);
    if (scopeResult === SCOPE_MISSING) {
      return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const conditions: SQL[] = scopeResult;
    if (q.orgId) {
      if (auth.scope !== 'system' && !auth.canAccessOrg(q.orgId)) {
        return c.json({ error: 'Organization not found or access denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
      }
      conditions.push(eq(tickets.orgId, q.orgId));
    }
    if (q.deviceId) {
      // Site gate on the explicit device filter (alerts pattern): a restricted
      // caller asking for a device outside their sites gets a hard 403, not an
      // empty list, so the failure is visible.
      if (!(await deviceInSiteScope(auth, q.deviceId))) {
        return c.json({ error: 'Device not found or access denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
      }
      conditions.push(eq(tickets.deviceId, q.deviceId));
    }
    if (q.siteId) {
      // #14528: tickets on this site's devices. 403 outside the caller's site
      // allowlist, 404 for a site the caller cannot see (see the helper).
      const siteFilter = await resolveTicketSiteFilter(auth, q.siteId);
      if (!siteFilter.ok) {
        const code = siteFilter.status === 403 ? ERROR_CODES.ACCESS_DENIED : ERROR_CODES.NOT_FOUND;
        return c.json({ error: siteFilter.error, code }, siteFilter.status);
      }
      conditions.push(siteFilter.condition);
    }
    const siteCondition = ticketSiteScopeCondition(auth);
    if (siteCondition) conditions.push(siteCondition);
    // Soft-delete: default list excludes deleted tickets. `deleted=only` returns
    // the admin "Archived" queue and requires tickets:manage (the same grant that
    // gates delete/restore) so viewers/technicians can't enumerate deleted rows.
    if (q.deleted === 'only') {
      const perms = c.get('permissions') as UserPermissions | undefined;
      const canManage = perms
        ? hasPermission(perms, PERMISSIONS.TICKETS_MANAGE.resource, PERMISSIONS.TICKETS_MANAGE.action)
        : false;
      if (!canManage) return c.json({ error: 'Viewing deleted tickets requires ticket management permission', code: ERROR_CODES.ACCESS_DENIED }, 403);
      conditions.push(sql`${tickets.deletedAt} IS NOT NULL`);
    } else {
      conditions.push(isNull(tickets.deletedAt));
    }
    // #8972: merged tombstones are hidden (list, search, closed filter) unless asked for.
    if (!q.showMerged) conditions.push(isNull(tickets.mergedIntoTicketId));
    // #8313: the ticket list's "Imported" filter (`#imported=1` in the web hash).
    if (q.imported) conditions.push(isNotNull(tickets.migrationWindowId));
    // #13240 W07: the "Wants a person" filter (`#wantsPerson=1` in the web hash).
    if (q.wantsPerson !== undefined) conditions.push(wantsPersonCondition(q.wantsPerson));
    if (q.unreadReplies !== undefined) conditions.push(unreadRepliesCondition(auth.user.id, q.unreadReplies));
    if (q.waitingForTechnician !== undefined) {
      conditions.push(waitingForTechnicianCondition(OPEN_STATUSES, q.waitingForTechnician));
    }
    if (q.status) conditions.push(eq(tickets.status, q.status));
    else if (q.statusGroup === 'open') conditions.push(inArray(tickets.status, [...OPEN_STATUSES]));
    else if (q.statusGroup === 'closed') conditions.push(inArray(tickets.status, [...CLOSED_STATUSES]));
    if (q.assignee === 'me') conditions.push(eq(tickets.assignedTo, auth.user.id));
    else if (q.assignee === 'unassigned') conditions.push(isNull(tickets.assignedTo));
    else if (q.assignee) conditions.push(eq(tickets.assignedTo, q.assignee));
    if (q.categoryId) conditions.push(eq(tickets.categoryId, q.categoryId));
    if (q.ticketType) conditions.push(inArray(tickets.ticketType, q.ticketType));
    if (q.priority) conditions.push(eq(tickets.priority, q.priority));
    if (q.slaState === 'breached') conditions.push(SLA_BREACHED);
    else if (q.slaState === 'at_risk') conditions.push(SLA_AT_RISK);
    else if (q.slaState === 'breaching') conditions.push(sql`(${SLA_BREACHED} OR ${SLA_AT_RISK})`);
    else if (q.slaState === 'ok') conditions.push(sql`(NOT ${SLA_BREACHED} AND NOT ${SLA_AT_RISK})`);
    // A blank (whitespace-only) box is no filter, like an empty one.
    const search = q.search?.trim();
    if (search) {
      // Subject / Breeze number substrings (ILIKE-escaped by the helper), or
      // the whole source number of an imported ticket (#8313).
      const visibleOrgIds = auth.scope === 'organization'
        ? [auth.orgId as string]
        : auth.scope === 'partner' ? (auth.accessibleOrgIds ?? []) : null;
      conditions.push(ticketSearchCondition(search, visibleOrgIds));
    }
    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    const orderBy =
      q.sort === 'newest' ? [desc(tickets.createdAt), desc(tickets.id)]
      : q.sort === 'oldest' ? [asc(tickets.createdAt), asc(tickets.id)]
      : q.sort === 'updated' ? [desc(tickets.updatedAt), desc(tickets.id)]
      : q.sort === 'due' ? [asc(tickets.dueDate), asc(tickets.id)]
      : [desc(SLA_BREACHED), desc(SLA_AT_RISK), PRIORITY_ORDER, asc(tickets.createdAt), asc(tickets.id)]; // triage: breaches surface first

    const rows = await db
      .select({
        id: tickets.id,
        internalNumber: tickets.internalNumber,
        subject: tickets.subject,
        status: tickets.status,
        priority: tickets.priority,
        source: tickets.source,
        ticketType: tickets.ticketType,
        orgId: tickets.orgId,
        orgName: organizations.name,
        deviceId: tickets.deviceId,
        deviceHostname: devices.hostname,
        assignedTo: tickets.assignedTo,
        assigneeName: users.name,
        // Triage rows show the requester beside org and device.
        submitterName: tickets.submitterName,
        categoryId: tickets.categoryId,
        dueDate: tickets.dueDate,
        slaBreachedAt: tickets.slaBreachedAt,
        firstResponseAt: tickets.firstResponseAt,
        responseSlaMinutes: tickets.responseSlaMinutes,
        resolutionSlaMinutes: tickets.resolutionSlaMinutes,
        slaPausedAt: tickets.slaPausedAt,
        slaPausedMinutes: tickets.slaPausedMinutes,
        slaBreachReason: tickets.slaBreachReason,
        // #8973 W3 stored deadlines (spec §4.3 readers 5–6).
        responseDueAt: tickets.responseDueAt,
        resolutionDueAt: tickets.resolutionDueAt,
        responseWarnAt: tickets.responseWarnAt,
        resolutionWarnAt: tickets.resolutionWarnAt,
        // #8973 W4: the business-calendar snapshot (null = 24×7).
        slaCalendarRevisionId: tickets.slaCalendarRevisionId,
        createdAt: tickets.createdAt,
        updatedAt: tickets.updatedAt,
        deletedAt: tickets.deletedAt,
        // #8313: the window that imported the ticket; null when live.
        migrationWindowId: tickets.migrationWindowId,
        // #8972: the merged marker for the "Merged" chip (rows appear only under showMerged=true).
        mergedIntoTicketId: tickets.mergedIntoTicketId,
        mergedAt: tickets.mergedAt,
        statusName: ticketStatuses.name,
        statusColor: ticketStatuses.color
      })
      .from(tickets)
      .leftJoin(organizations, eq(tickets.orgId, organizations.id))
      .leftJoin(devices, eq(tickets.deviceId, devices.id))
      .leftJoin(users, eq(tickets.assignedTo, users.id))
      .leftJoin(ticketStatuses, eq(tickets.statusId, ticketStatuses.id))
      .where(whereCondition)
      .orderBy(...orderBy)
      .limit(q.limit)
      .offset(offset);
    // #8973 W4: business minutes remaining, server-side, only for rows on a
    // calendar (one batch load per page); with none the client counts wall-clock.
    const withRemaining = await withBusinessMinutesRemaining(db, rows);
    // #13240 W05: the Assist request block, one batched lookup for the page.
    const assistBlocks = await loadAssistBlocks(withRemaining, auth);
    const unread = await unreadReplyCounts(auth.user.id, withRemaining.map(t => t.id));
    const data = withRemaining.map((t) => ({
      ...t, assist: assistBlocks.get(t.id)?.block ?? null, unreadReplies: unread.get(t.id) ?? 0,
    }));

    const countRows = await db
      .select({ count: sql<number>`count(*)` })
      .from(tickets)
      .where(whereCondition);
    const total = Number(countRows[0]?.count ?? 0);

    // #9180 — checklist progress for the queue: one grouped count for the page,
    // never a per-row fetch. Checklists are internal MSP procedure (spec #5783
    // §2): an organization-scoped caller gets no `checklist` key at all.
    if (auth.scope === 'organization' || data.length === 0) {
      return c.json({ data, pagination: { page: q.page, limit: q.limit, total } });
    }
    const counts = await checklistCountsForTickets(data.map((t) => t.id));
    const withChecklist = data.map((t) => ({ ...t, checklist: counts.get(t.id) ?? null }));
    return c.json({ data: withChecklist, pagination: { page: q.page, limit: q.limit, total } });
  }
);

// POST /tickets — manual creation
ticketsRoutes.post(
  '/',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('json', createStaffTicketSchema),
  async (c) => {
    const auth = c.get('auth');
    const { saveRequesterContact, ...body } = c.req.valid('json');

    // Mirror the alerts/rules convention: verify the caller can reach the target org.
    if (!auth.canAccessOrg(body.orgId)) {
      return c.json({ error: 'Access to this organization denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }

    // Site-axis guard: a site-restricted caller may only open device-bound
    // tickets for devices in their allowed sites (deviceless org-level tickets
    // are fine — they aren't site-bound).
    if (body.deviceId && !(await deviceInSiteScope(auth, body.deviceId))) {
      return c.json({ error: 'Device not found or access denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }

    try {
      await assertRequesterContactSiteAccess(auth, body.orgId, body.requesterContactId);
      // W03: technician for an interactive session, api for a key or MCP token.
      const save = async () => {
        const contact = saveRequesterContact ? await saveManualRequesterContact(auth, body.orgId, body) : null;
        const ticket = await createTicket(
          { ...body, ...(contact?.contactId ? { requesterContactId: contact.contactId } : {}),
            source: 'manual', deviceLinkSource: staffRouteDeviceLinkSource(auth) },
          actorFrom(c),
        );
        if (contact?.outcome === 'created' && contact.contactId) {
          writeContactAudit(c, { orgId: body.orgId, action: 'contact.create', contactId: contact.contactId,
            contactName: body.submitterName, details: { source: 'ticket_requester', roles: [], isPrimary: false } });
        }
        return { data: ticket, ...(contact ? { requesterContactLinked: contact.contactId !== null } : {}) };
      };
      return c.json(saveRequesterContact ? await withDbTransaction(save) : await save(), 201);
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

// GET /tickets/requesters?orgId= — selectable requesters (active portal users)
// for the ticket create/edit picker. Registered before GET /:id so the static
// segment isn't captured by the :id param (which would 400 on uuid validation).
ticketsRoutes.get(
  '/requesters',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  zValidator('query', z.object({ orgId: z.string().guid() })),
  async (c) => {
    const auth = c.get('auth');
    const { orgId } = c.req.valid('query');
    if (!auth.canAccessOrg(orgId)) {
      return c.json({ error: 'Access to this organization denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const data = await listRequestersForOrg(orgId);
    return c.json({ data });
  }
);

// GET /tickets/:id — full detail (ticket + comments + alert links)
/**
 * W03 (#4176): who confirmed the ticket's device, and whether its requester
 * contact is requester-trusted (W00 C5). The other provenance columns ride on
 * the ticket row itself. Each read runs only when the ticket names the row.
 */
async function loadTicketProvenanceDecoration(ticket: {
  orgId: string;
  deviceLinkConfirmedBy?: string | null;
  requesterContactId?: string | null;
}): Promise<{
  deviceLinkConfirmedByName: string | null;
  requesterContactTrust: { createdVia: string; confirmed: boolean } | null;
}> {
  let deviceLinkConfirmedByName: string | null = null;
  if (ticket.deviceLinkConfirmedBy) {
    const [confirmer] = await db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, ticket.deviceLinkConfirmedBy))
      .limit(1);
    deviceLinkConfirmedByName = confirmer?.name ?? null;
  }
  let requesterContactTrust: { createdVia: string; confirmed: boolean } | null = null;
  if (ticket.requesterContactId) {
    const [contact] = await db
      .select({ createdVia: contacts.createdVia, requesterConfirmedBy: contacts.requesterConfirmedBy })
      .from(contacts)
      .where(and(eq(contacts.id, ticket.requesterContactId), eq(contacts.orgId, ticket.orgId)))
      .limit(1);
    if (contact) requesterContactTrust = { createdVia: contact.createdVia, confirmed: contact.requesterConfirmedBy !== null };
  }
  return { deviceLinkConfirmedByName, requesterContactTrust };
}

ticketsRoutes.get(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const ticket = await getScopedTicketOr404(auth, id);
    if (!ticket) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    // Decorate with display names for the workbench breadcrumb / assignee chip.
    // Mirrors the list endpoint's join column choices; left joins keep missing
    // device/assignee as null. Strictly additive on top of the raw ticket row.
    const decorationRows = await db
      .select({
        orgName: organizations.name,
        deviceHostname: devices.hostname,
        assigneeName: users.name,
        statusName: ticketStatuses.name,
        statusColor: ticketStatuses.color
      })
      .from(tickets)
      .leftJoin(organizations, eq(tickets.orgId, organizations.id))
      .leftJoin(devices, eq(tickets.deviceId, devices.id))
      .leftJoin(users, eq(tickets.assignedTo, users.id))
      .leftJoin(ticketStatuses, eq(tickets.statusId, ticketStatuses.id))
      .where(eq(tickets.id, ticket.id))
      .limit(1);
    const { orgName = null, deviceHostname = null, assigneeName = null, statusName = null, statusColor = null } = decorationRows[0] ?? {};
    const { deviceLinkConfirmedByName, requesterContactTrust } = await loadTicketProvenanceDecoration(ticket);
    // #13240 W05: present only for a ticket with an Assist request row.
    // continuedAs names the live ticket only when this caller can open it.
    const assistRow = (await loadAssistBlocks([ticket], auth)).get(ticket.id);
    const live = assistRow ? await loadAssistLive(ticket.id, auth.user.id) : null;
    const continuedAs = assistRow?.folded
      ? await loadContinuedAs(ticket, (headId) => getScopedTicketOr404(auth, headId))
      : null;

    const commentRows = await db
      .select({
        ...getTableColumns(ticketComments),
        channel: commentChannelSql(ticketComments),
        authorRole: commentAuthorRoleSql(ticketComments, tickets),
      })
      .from(ticketComments)
      .innerJoin(tickets, eq(tickets.id, ticketComments.ticketId))
      .where(eq(ticketComments.ticketId, id))
      .orderBy(asc(ticketComments.createdAt));
    // W08 #3902: one extra query, grouped in memory — a join onto commentRows
    // would fan the comment rows out per attachment. ATTACHMENT_META_COLUMNS
    // keeps the (up to 10 MiB) `data` column out of every detail response
    // (spec D10); tickets.test.ts asserts the selected column set.
    const attachmentRows = await db
      .select(ATTACHMENT_META_COLUMNS)
      .from(ticketAttachments)
      .where(and(eq(ticketAttachments.ticketId, id), isNotNull(ticketAttachments.commentId)));
    const attachmentsByComment = new Map<string, TicketAttachmentMeta[]>();
    for (const row of attachmentRows) {
      // Belt for the braces: a pending row must never reach the feed even if
      // the predicate above were ever relaxed.
      if (!row.commentId) continue;
      const list = attachmentsByComment.get(row.commentId);
      if (list) list.push(row as unknown as TicketAttachmentMeta);
      else attachmentsByComment.set(row.commentId, [row as unknown as TicketAttachmentMeta]);
    }

    // W07: who approved a reviewed AI reply. A second small query (not a join
    // on the comment select) keyed by the page's reply_intent_ids and pinned to
    // the ticket's org, returning only the decider's name, so the staff read
    // never depends on the viewer being able to see the whole intent row.
    const replyIntentIds = [...new Set(commentRows
      .filter((row) => row.originPrincipalKind === 'ai_agent' && row.replyIntentId)
      .map((row) => row.replyIntentId as string))];
    const approverByIntent = new Map<string, string | null>();
    if (replyIntentIds.length > 0) {
      const approverRows = await db
        .select({ id: actionIntents.id, name: users.name })
        .from(actionIntents)
        .leftJoin(users, eq(users.id, actionIntents.decidedByUserId))
        .where(and(inArray(actionIntents.id, replyIntentIds), eq(actionIntents.orgId, ticket.orgId)));
      for (const r of approverRows) approverByIntent.set(r.id, r.name ?? null);
    }

    const comments = commentRows.map((row) => ({
      ...row,
      replyApprovedByName: row.originPrincipalKind === 'ai_agent' && row.replyIntentId
        ? (approverByIntent.get(row.replyIntentId) ?? null)
        : null,
      // #8313: who wrote an imported comment in its source (display only).
      originalAuthor: row.originalAuthorKind
        ? { name: row.authorName ?? null, email: row.originalAuthorEmail ?? null, kind: row.originalAuthorKind }
        : null,
      deleted: row.deletedAt != null,
      // Never ship the prior text of a deleted comment to the client.
      content: row.deletedAt != null ? '' : row.content,
      // ...nor its photos. Rows and objects survive so a restore is free.
      attachments: row.deletedAt != null ? [] : (attachmentsByComment.get(row.id) ?? []),
    }));

    const alertLinks = await db
      .select({
        id: ticketAlertLinks.id,
        alertId: ticketAlertLinks.alertId,
        linkType: ticketAlertLinks.linkType,
        alertTitle: alerts.title,
        alertSeverity: alerts.severity,
        alertStatus: alerts.status
      })
      .from(ticketAlertLinks)
      .leftJoin(alerts, eq(ticketAlertLinks.alertId, alerts.id))
      .where(eq(ticketAlertLinks.ticketId, id));

    // #8973 W4: non-null only when the ticket carries a calendar revision.
    const [withRemaining] = await withBusinessMinutesRemaining(db, [ticket]);
    return c.json({ data: { ...ticket, slaBusinessMinutesRemaining: withRemaining!.slaBusinessMinutesRemaining, orgName, deviceHostname, assigneeName, statusName, statusColor, deviceLinkConfirmedByName, requesterContactTrust, assist: assistRow ? ({ ...assistRow.block, live } satisfies TicketAssistDetailBlock) : null, continuedAs, comments, alertLinks } });
  }
);

ticketsRoutes.get(
  '/:id/triage-suggestion',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const ticket = await getScopedTicketOr404(auth, id);
    if (!ticket) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    const result = await getTicketTriageSuggestion(ticket);
    return c.json(result);
  }
);

ticketsRoutes.post(
  '/:id/triage-suggestion/apply',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', idParam),
  zValidator('json', applyTriageSuggestionSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const ticket = await getScopedTicketOr404(auth, id);
    if (!ticket) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    const suggestion = await getTicketTriageSuggestion(ticket);
    if (!suggestion.enabled) {
      return c.json({ error: 'Ticket triage suggestions are disabled', code: ERROR_CODES.TICKET_TRIAGE_DISABLED }, 409);
    }
    if (!suggestion.suggestion) {
      return c.json({ error: 'No ticket triage suggestion is currently available', code: ERROR_CODES.TICKET_TRIAGE_UNAVAILABLE }, 409);
    }
    if (body.priority !== undefined && body.priority !== suggestion.suggestion.priority) {
      return c.json({ error: 'Priority no longer matches the current suggestion', code: ERROR_CODES.TICKET_TRIAGE_PRIORITY_MISMATCH }, 409);
    }
    if (body.categoryId !== undefined && (suggestion.suggestion.categoryId === null || body.categoryId !== suggestion.suggestion.categoryId)) {
      return c.json({ error: 'Category no longer matches the current suggestion', code: ERROR_CODES.TICKET_TRIAGE_CATEGORY_MISMATCH }, 409);
    }

    try {
      const ticket = await updateTicketFields(id, body, {
        ...actorFrom(c),
        triageFeedbackSource: 'suggestion',
        triageFeedbackMetadata: {
          modelVersion: suggestion.suggestion.modelVersion,
          suggestedPriority: suggestion.suggestion.priority,
          suggestedCategoryId: suggestion.suggestion.categoryId,
          suggestedCategoryName: suggestion.suggestion.categoryName,
          confidence: suggestion.suggestion.confidence,
          reasons: suggestion.suggestion.reasons,
        },
      });
      return c.json({ data: ticket, suggestion: suggestion.suggestion });
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

ticketsRoutes.post(
  '/:id/triage-suggestion/reject',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', idParam),
  zValidator('json', rejectTriageSuggestionSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const ticket = await getScopedTicketOr404(auth, id);
    if (!ticket) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    const suggestion = await getTicketTriageSuggestion(ticket);
    if (!suggestion.enabled) {
      return c.json({ error: 'Ticket triage suggestions are disabled', code: ERROR_CODES.TICKET_TRIAGE_DISABLED }, 409);
    }
    if (!suggestion.suggestion) {
      return c.json({ error: 'No ticket triage suggestion is currently available', code: ERROR_CODES.TICKET_TRIAGE_UNAVAILABLE }, 409);
    }

    await emitTicketTriageFeedback({
      orgId: ticket.orgId,
      ticketId: id,
      eventType: 'ticket.triage_rejected',
      dedupeKey: triageSuggestionDedupeKey(suggestion.suggestion),
      outcome: 'rejected',
      actorUserId: auth.user.id,
      metadata: {
        source: 'ticket_triage_v0',
        acceptedSuggestion: false,
        rejectedSuggestion: true,
        modelVersion: suggestion.suggestion.modelVersion,
        suggestedPriority: suggestion.suggestion.priority,
        suggestedCategoryId: suggestion.suggestion.categoryId,
        suggestedCategoryName: suggestion.suggestion.categoryName,
        confidence: suggestion.suggestion.confidence,
        reasons: suggestion.suggestion.reasons,
        note: body.note,
      },
    });

    return c.json({ success: true, suggestion: suggestion.suggestion });
  }
);

// PATCH /tickets/:id — field updates (not status/assignee; those have dedicated routes).
// Delegates to ticketService.updateTicketFields so plain edits produce a system
// feed entry, an audit log, and a ticket.updated lifecycle event. The cross-org
// deviceId guard lives in the service (mirrors createTicket's check).
ticketsRoutes.patch(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', idParam),
  zValidator('json', updateStaffTicketSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { saveRequesterContact, ...body } = c.req.valid('json');
    // zod strips unknown keys, so status/assignee changes sent here would silently
    // vanish — reject them outright and point at the dedicated routes.
    // c.req.json() re-reads Hono's memoized body (zValidator already consumed the
    // stream); if Hono ever stops memoizing, this falls back to null and only the
    // hint is lost, never the 400 itself.
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (raw && 'status' in raw) {
      return c.json({ error: 'Status is not updatable via PATCH — use POST /tickets/:id/status' }, 400);
    }
    if (raw && ('assigneeId' in raw || 'assignedTo' in raw)) {
      return c.json({ error: 'Assignee is not updatable via PATCH — use POST /tickets/:id/assign' }, 400);
    }
    if (Object.keys(body).length === 0) return c.json({ error: 'No fields to update' }, 400);

    // #4617: the budget is the customer's spend ceiling under the approval
    // gate — a partner-staff decision. Organization scope cannot read the
    // time entries it is measured against (time_entries has no org-axis RLS).
    if (auth.scope === 'organization' && (body.budgetMinutes !== undefined || body.budgetAmount !== undefined)) {
      return c.json({ error: 'The ticket budget can only be set by partner staff', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    // Site-axis guard on the NEW device (the existing ticket's device was
    // already gated by getScopedTicketOr404 above).
    if (typeof body.deviceId === 'string' && !(await deviceInSiteScope(auth, body.deviceId))) {
      return c.json({ error: 'Device not found or access denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }

    try {
      await assertRequesterContactSiteAccess(auth, found.orgId, body.requesterContactId);
      // W03: technician for an interactive session, api for a key or MCP token.
      const save = async () => {
        // Contacts precede tickets: deleting a contact updates its linked tickets through the FK.
        // A failed ticket recheck rolls this resolution back with the enclosing savepoint.
        const contact = saveRequesterContact ? await saveManualRequesterContact(auth, found.orgId, body) : null;
        if (saveRequesterContact) {
          const locked = await lockTicketForWrite(db, id);
          if (!locked || locked.deletedAt || locked.orgId !== found.orgId || !(await getScopedTicketOr404(auth, id))) {
            throw new TicketServiceError('Ticket not found', 404);
          }
          assertTicketNotMerged(locked);
        }
        const ticket = await updateTicketFields(id, { ...body, ...(contact ? { submittedBy: null, requesterContactId: contact.contactId } : {}) }, actorFrom(c), undefined, {
          deviceLinkSource: staffRouteDeviceLinkSource(auth),
        });
        if (contact?.outcome === 'created' && contact.contactId) {
          writeContactAudit(c, { orgId: found.orgId, action: 'contact.create', contactId: contact.contactId,
            contactName: body.submitterName, details: { source: 'ticket_requester', roles: [], isPrimary: false } });
        }
        return { data: ticket, ...(contact ? { requesterContactLinked: contact.contactId !== null } : {}) };
      };
      return c.json(saveRequesterContact ? await withDbTransaction(save) : await save());
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

// POST /tickets/:id/status
ticketsRoutes.post(
  '/:id/status',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', idParam),
  zValidator('json', changeTicketStatusSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    try {
      const ticket = await changeTicketStatus(id,
        { status: body.status, statusId: body.statusId },
        { resolutionNote: body.resolutionNote, pendingReason: body.pendingReason, aiDraftId: body.aiDraftId },
        actorFrom(c)
      );
      return c.json({ data: ticket });
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

// POST /tickets/:id/assign
ticketsRoutes.post(
  '/:id/assign',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', idParam),
  zValidator('json', assignTicketSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { assigneeId } = c.req.valid('json');

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    try {
      const ticket = await assignTicket(id, assigneeId, actorFrom(c));
      return c.json({ data: ticket });
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

// DELETE /tickets/:id — soft-delete a ticket (Phase 6, issue #2140).
// tickets:manage (Partner Admin / Org Admin) — the same elevated grant that
// already gates deleting/editing another user's comment. Hides the ticket from
// every list/stats/by-id path; reversible via POST /:id/restore.
ticketsRoutes.delete(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_MANAGE.resource, PERMISSIONS.TICKETS_MANAGE.action),
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);
    try {
      const result = await softDeleteTicket(id, actorFrom(c));
      return c.json({ data: result });
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

// POST /tickets/:id/restore — undo a soft-delete (Phase 6). includeDeleted so
// the scope lookup can find the already-deleted row; same tickets:manage gate.
ticketsRoutes.post(
  '/:id/restore',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_MANAGE.resource, PERMISSIONS.TICKETS_MANAGE.action),
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id, { includeDeleted: true });
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);
    try {
      const ticket = await restoreTicket(id, actorFrom(c));
      return c.json({ data: ticket });
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

// POST /tickets/:id/comments
ticketsRoutes.post(
  '/:id/comments',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', idParam),
  zValidator('json', addTicketCommentSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    try {
      const result = await addTicketComment(id, body, actorFrom(c));
      // W08 #3902: echo the claimed attachment META back so the composer can
      // render the posted comment without a second round trip.
      return c.json({ data: { ...result.comment, attachments: result.attachments } }, 201);
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

const commentParam = z.object({ id: z.string().guid(), commentId: z.string().guid() });

// PATCH /tickets/:id/comments/:commentId — edit a comment body.
// tickets:write to reach it; author-or-tickets:manage enforced in the service.
ticketsRoutes.patch(
  '/:id/comments/:commentId',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', commentParam),
  zValidator('json', editCommentSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id, commentId } = c.req.valid('param');
    const body = c.req.valid('json');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);
    const perms = c.get('permissions') as UserPermissions | undefined;
    const canManageAny = perms ? hasPermission(perms, PERMISSIONS.TICKETS_MANAGE.resource, PERMISSIONS.TICKETS_MANAGE.action) : false;
    try {
      const comment = await editTicketComment(commentId, body, actorFrom(c), { canManageAny, expectedTicketId: id });
      return c.json({ data: comment });
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

// DELETE /tickets/:id/comments/:commentId — soft-delete a comment.
ticketsRoutes.delete(
  '/:id/comments/:commentId',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', commentParam),
  async (c) => {
    const auth = c.get('auth');
    const { id, commentId } = c.req.valid('param');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);
    const perms = c.get('permissions') as UserPermissions | undefined;
    const canManageAny = perms ? hasPermission(perms, PERMISSIONS.TICKETS_MANAGE.resource, PERMISSIONS.TICKETS_MANAGE.action) : false;
    try {
      const result = await deleteTicketComment(commentId, actorFrom(c), { canManageAny, expectedTicketId: id });
      return c.json({ data: result });
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

// POST /tickets/:id/alerts — link an alert
ticketsRoutes.post(
  '/:id/alerts',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', idParam),
  zValidator('json', z.object({ alertId: z.string().guid() })),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { alertId } = c.req.valid('json');

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    // Site-axis gate on the ALERT's device (the ticket's device was already
    // gated above): a site-restricted caller must not link alerts for devices
    // outside their allowed sites. The service's same-org check stays in
    // linkAlertToTicket — the route layer owns the site axis.
    const alertRows = await db
      .select({ deviceId: alerts.deviceId, topologySiteId: alerts.topologySiteId })
      .from(alerts)
      .where(eq(alerts.id, alertId))
      .limit(1);
    const alertRow = alertRows[0];
    if (!alertRow) return c.json({ error: 'Alert not found', code: ERROR_CODES.NOT_FOUND }, 404);
    // A site-owned topology alert follows its topology site (M3-D6).
    if (!(await alertInSiteScope(auth, alertRow))) {
      // Out-of-site alerts are invisible, not forbidden — same shape as the ticket gate.
      return c.json({ error: 'Alert not found', code: ERROR_CODES.NOT_FOUND }, 404);
    }

    try {
      const link = await linkAlertToTicket(id, alertId, actorFrom(c));
      return c.json({ data: link }, 201);
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

// DELETE /tickets/:id/alerts/:alertId
ticketsRoutes.delete(
  '/:id/alerts/:alertId',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', z.object({ id: z.string().guid(), alertId: z.string().guid() })),
  async (c) => {
    const auth = c.get('auth');
    const { id, alertId } = c.req.valid('param');

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    // Same site-axis gate as the link route: an out-of-site alert must be
    // invisible to a restricted caller even for unlink.
    const alertRows = await db
      .select({ deviceId: alerts.deviceId, topologySiteId: alerts.topologySiteId })
      .from(alerts)
      .where(eq(alerts.id, alertId))
      .limit(1);
    const alertRow = alertRows[0];
    if (!alertRow) return c.json({ error: 'Alert not found', code: ERROR_CODES.NOT_FOUND }, 404);
    // A site-owned topology alert follows its topology site (M3-D6).
    if (!(await alertInSiteScope(auth, alertRow))) {
      return c.json({ error: 'Alert not found', code: ERROR_CODES.NOT_FOUND }, 404);
    }

    try {
      await unlinkAlertFromTicket(id, alertId, actorFrom(c));
      return c.json({ success: true });
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);
