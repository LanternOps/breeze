import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, asc, desc, eq, ilike, inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db } from '../db';
import { alerts, devices, organizations, scripts, sites, tickets, ticketStatuses } from '../db/schema';
import { flowsEnabled } from '../config/env';
import { authMiddleware, type AuthContext } from '../middleware/auth';
import { isAutomationPrincipal } from '../middleware/principalKind';
import { listFlows } from '../services/flows/service';
import { alertSiteScopeCondition } from './alerts/helpers';
import { ticketNumberTerm, ticketSearchCondition, ticketSourceNumberMatch } from '../services/ticketSearch';
import { getUserPermissions, hasPermission, PERMISSIONS, type UserPermissions } from '../services/permissions';
import { buildScopeConditions, SCOPE_MISSING, ticketListReachConditions } from './tickets/siteScope';
import { notHiddenOrgType, notInHiddenOrgCondition } from '../services/unassignedPool/visibility';
import { escapeLike } from '../utils/sql';
import {
  deviceIdentifierHits,
  deviceIdentifierRank,
  parseDeviceIdentifiers,
  type DeviceMatch,
  type DeviceMatchField,
} from './searchDeviceIdentifiers';
import { readOptionalPart, type OptionalSearchPart } from './searchOptionalRead';

const searchQuerySchema = z.object({
  q: z.string().trim().min(1).max(100).refine((text) => !text.includes('\0'), 'q must not contain a NUL'),
  // Caps the record categories (devices, sites, scripts, alerts) together.
  // Organizations (#14527) and tickets (#12752) are added beside them, each at
  // most one category's share.
  limit: z.coerce.number().int().min(1).max(50).optional(),
  // Hard narrowing to one org: the palette's "This customer only" toggle.
  // It can never widen past the caller's access (#9612).
  orgId: z.string().uuid().optional(),
  // Ranking hint only (#11803): the org selected in the header. Its matches sort
  // first inside each category; every other accessible org still appears.
  preferOrgId: z.string().uuid().optional(),
  // What a device is found by. `name` (the default) is the hostname, display
  // name and last user; `identifiers` adds the serial number, IP address and
  // MAC address, and says in `match` which of them it was.
  deviceFields: z.enum(['name', 'identifiers']).optional(),
  // A kind of result that is returned only when asked for, so that a caller
  // that does not know it keeps its answer.
  include: z.enum(['flows']).optional()
});

/**
 * Leading ORDER BY term that sorts the preferred org's rows first, or no term
 * at all without a preference (a bare constant would read as a column position).
 */
function preferFirst(preferOrgId: string | undefined, matches: (orgId: string) => SQL): SQL[] {
  if (!preferOrgId) return [];
  return [asc(sql`CASE WHEN ${matches(preferOrgId)} THEN 0 ELSE 1 END`)];
}

/**
 * Relevance rank for a case-insensitive match of `q`: 0 = some column equals
 * it exactly, 1 = some column starts with it, 2 = substring only. Callers
 * already filter on a substring match, so 2 is the floor. `starts_with` rather
 * than LIKE so `%` / `_` in the query are not wildcards here.
 */
function matchRank(q: string, columns: PgColumn[]): SQL {
  return rankMatches(columns.map((column) => ({ column, q })));
}

/** {@link matchRank} with a term per column, and other conditions that count as exact. */
function rankMatches(terms: Array<{ column: PgColumn; q: string }>, alsoExact: SQL[] = []): SQL {
  const exact = sql.join([...terms.map(({ column, q }) => sql`lower(${column}) = lower(${q})`), ...alsoExact], sql` OR `);
  const prefix = sql.join(terms.map(({ column, q }) => sql`starts_with(lower(${column}), lower(${q}))`), sql` OR `);
  return sql`CASE WHEN ${exact} THEN 0 WHEN ${prefix} THEN 1 ELSE 2 END`;
}

// Settings results are intentionally NOT served here (#8365): the web palette
// builds them from its settings page catalogue (localized, gated like the nav).

type DeviceSearchRow = {
  id: string;
  orgId: string;
  title: string | null;
  hostname: string | null;
  status: string | null;
  lastUser: string | null;
  match?: DeviceMatch;
};

function deviceSearchResult(row: DeviceSearchRow): Record<string, unknown> {
  const displayName = row.title?.trim() || null;
  const hostname = row.hostname?.trim() || null;
  const title = displayName || hostname || 'Unknown device';
  const descriptionParts = [
    displayName && hostname && displayName !== hostname ? hostname : null,
    row.status,
    row.lastUser
  ];

  return {
    id: row.id,
    type: 'devices',
    orgId: row.orgId,
    title,
    description: descriptionParts.filter(Boolean).join(' · ') || undefined,
    ...(row.match ? { match: row.match } : {})
  };
}

type TicketSearchRow = {
  id: string;
  orgId: string;
  internalNumber: string | null;
  ticketNumber: string;
  subject: string;
  status: string;
  statusName: string | null;
};

function ticketSearchResult(row: TicketSearchRow) {
  return {
    id: row.id,
    type: 'tickets',
    orgId: row.orgId,
    // The number the ticket list shows; a ticket without one has only the older code.
    title: `${row.internalNumber ?? row.ticketNumber} · ${row.subject}`,
    description: row.statusName ?? row.status,
    href: `/tickets/${row.id}`
  };
}

/**
 * WHERE and rank for ticket results (#12752). The WHERE is what GET /tickets
 * returns the caller without filters (every status); null when that list refuses
 * the caller's context.
 * `buildScopeConditions` is the list's own tenant condition and also pins the
 * partner; `ticketListReachConditions` adds the deleted, organization, site and
 * device limits. Both are shared, so search and the list cannot drift.
 *
 * The rank follows the match: the two numbers ignore one leading `#`, the
 * subject keeps it, and a whole imported source number is an exact match.
 */
function ticketMatch(
  auth: AuthContext,
  q: string,
  selectedOrgId: string | undefined,
  selectedOrgCondition: SQL | undefined,
): { where: SQL; rank: SQL } | null {
  if (auth.scope === 'organization' && !auth.orgId) return null;
  const tenant = buildScopeConditions(auth);
  if (tenant === SCOPE_MISSING) return null;
  const listOrgIds = auth.scope === 'organization'
    ? [auth.orgId as string]
    : auth.scope === 'partner' ? (auth.accessibleOrgIds ?? []) : null;
  // The selected organization already passed canAccessOrg.
  const visibleOrgIds = selectedOrgId ? [selectedOrgId] : listOrgIds;
  const where = and(
    ...tenant,
    ...ticketListReachConditions(auth),
    selectedOrgCondition,
    isNull(tickets.mergedIntoTicketId),
    ticketSearchCondition(q, visibleOrgIds),
  )!;
  // A lone `#` stays literal, or it would be a prefix of every number.
  const number = ticketNumberTerm(q) || q;
  const rank = rankMatches(
    [
      { column: tickets.internalNumber, q: number },
      { column: tickets.ticketNumber, q: number },
      { column: tickets.subject, q },
    ],
    [ticketSourceNumberMatch(q, visibleOrgIds)],
  );
  return { where, rank };
}

export const searchRoutes = new Hono();

searchRoutes.use('*', authMiddleware);

searchRoutes.get('/', zValidator('query', searchQuerySchema), async (c) => {
  const auth = c.get('auth') as AuthContext;
  const { q, limit = 20, orgId: selectedOrgId, preferOrgId, deviceFields, include } = c.req.valid('query');
  // Validate before any query runs. canAccessOrg is the caller's own access
  // list (system scope: any org), so narrowing can only ever shrink it. The
  // ranking hint is checked the same way: it filters nothing, but answering it
  // for a foreign org would still confirm that org's id (#11803).
  for (const requested of [selectedOrgId, preferOrgId]) {
    if (requested && !auth.canAccessOrg(requested)) {
      return c.json({ error: 'Access denied to this organization' }, 403);
    }
  }
  // One category's share of `limit`, split over the four record categories.
  // Organizations (#14527) and tickets (#12752) each get the same share outside
  // `limit`, so the four return exactly what they did before (five each on the
  // palette's default request) and a full page of records never crowds out the
  // organization or the ticket.
  const perCategoryLimit = Math.max(1, Math.min(8, Math.ceil(limit / 4)));
  // Each read asks for one row more than the answer gives: with that row there
  // is more than the person sees, and no second query has to count.
  const readLimit = perCategoryLimit + 1;
  const searchTerm = `%${escapeLike(q)}%`;
  // Pass the token scope, as requirePermission does (#5733): the resolver's
  // platform-admin branch needs it, and without it a system token resolved to
  // null and every category below came back empty.
  const userPerms = await getUserPermissions(auth.user.id, {
    partnerId: auth.partnerId || undefined,
    orgId: auth.orgId || undefined,
    scope: auth.scope,
  });

  const canReadDevices = Boolean(
    userPerms && hasPermission(userPerms, PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  );
  const canReadScripts = Boolean(
    userPerms && hasPermission(userPerms, PERMISSIONS.SCRIPTS_READ.resource, PERMISSIONS.SCRIPTS_READ.action),
  );
  const canReadAlerts = Boolean(
    userPerms && hasPermission(userPerms, PERMISSIONS.ALERTS_READ.resource, PERMISSIONS.ALERTS_READ.action),
  );
  // The Sites list's own permission (#14526): without it, no site results.
  const canReadSites = Boolean(
    userPerms && hasPermission(userPerms, PERMISSIONS.SITES_READ.resource, PERMISSIONS.SITES_READ.action),
  );
  // Organizations (#14527) only for callers who can open the organization
  // record: GET /orgs/organizations/:id is partner or system scope with
  // organizations:read. An organization-scope caller gets none, and no error.
  const searchOrganizations = (auth.scope === 'partner' || auth.scope === 'system') && Boolean(
    userPerms && hasPermission(userPerms, PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action),
  );

  // The ticket list's own permission (#12752): without it, no ticket results.
  const canReadTickets = Boolean(
    userPerms && hasPermission(userPerms, PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  );

  // Flows as GET /flows gives them (routes/flows.ts): the switch, no machine
  // principal (its requireScope), automations:read. That route takes every scope.
  const machinePrincipal = isAutomationPrincipal(auth);
  const searchFlows = include === 'flows' && flowsEnabled() && !machinePrincipal
    && Boolean(userPerms && hasPermission(userPerms, 'automations', 'read'));

  // The caller's access condition, AND-ed with the selected org when one is
  // given. Narrowing is additive, never a replacement for the access check.
  const orgConditionFor = (column: PgColumn): SQL | undefined => {
    const access = typeof auth?.orgCondition === 'function' ? auth.orgCondition(column) : undefined;
    if (!selectedOrgId) return access;
    return access ? and(access, eq(column, selectedOrgId)) : eq(column, selectedOrgId);
  };

  // Scripts are dual-axis (org_id XOR partner_id), so a strict org condition
  // hides every partner-wide script from global search — a tech could see a
  // script on /scripts and get zero results for its exact name in Cmd+K.
  //
  // Gated on `scope === 'partner'` deliberately: an org-scoped token carries a
  // partnerId but never passes `breeze_has_partner_access`, so widening the
  // app-layer condition for it would ask for rows RLS refuses to return —
  // RLS is stricter than the app layer here, and the two must not disagree.
  const scriptsOrgCondition = (() => {
    const orgOwned = orgConditionFor(scripts.orgId);
    // No org condition at all means a system-scoped caller with no selected
    // org: already unfiltered.
    if (!orgOwned) return undefined;
    // A system caller narrowed to one org still sees that org's partner-wide
    // scripts — the partner is the selected org's own.
    if (auth?.scope === 'system' && selectedOrgId) {
      return or(
        orgOwned,
        and(
          isNull(scripts.orgId),
          sql`${scripts.partnerId} = (SELECT ${organizations.partnerId} FROM ${organizations} WHERE ${organizations.id} = ${selectedOrgId})`,
        ),
      );
    }
    if (auth?.scope !== 'partner' || !auth.partnerId) return orgOwned;
    // The selected org (when given) passed canAccessOrg, so it belongs to this
    // partner and the partner-wide branch stays correct under narrowing.
    return or(orgOwned, and(isNull(scripts.orgId), eq(scripts.partnerId, auth.partnerId)));
  })();

  // Site-axis narrowing (app-layer only; RLS does NOT enforce site isolation).
  // mirrors core.ts:~424-435 / reports/data.ts:~67-72.
  const allowedSiteIds = (userPerms as UserPermissions | null)?.allowedSiteIds;
  const deviceSiteCondition = allowedSiteIds
    ? allowedSiteIds.length > 0
      ? inArray(devices.siteId, allowedSiteIds)
      : sql`false`
    : undefined;
  // A site-restricted caller finds only the sites on their list; an empty list
  // finds none, so the query is not run at all (searchSites below).
  const searchSites = canReadSites && !(allowedSiteIds && allowedSiteIds.length === 0);
  const siteAllowCondition = allowedSiteIds && allowedSiteIds.length > 0
    ? inArray(sites.id, allowedSiteIds)
    : undefined;
  // Alerts follow their OWNING site (a topology policy alert's topology site,
  // M3-D6), never only the origin device's — the shared alert predicate.
  const alertSiteCondition = alertSiteScopeCondition(allowedSiteIds);

  const deviceQuery = or(
    ilike(devices.hostname, searchTerm),
    ilike(devices.displayName, searchTerm),
    ilike(devices.lastUser, searchTerm)
  );
  const scriptQuery = and(
    isNull(scripts.deletedAt),
    or(
      ilike(scripts.name, searchTerm),
      ilike(scripts.description, searchTerm)
    )
  );
  const alertQuery = or(
    ilike(alerts.title, searchTerm),
    ilike(alerts.message, searchTerm)
  );

  // Deterministic order before LIMIT (#9612): an unordered LIMIT returned an
  // arbitrary subset, so an exact match could be cut and results reshuffled
  // between runs. The preferred org first (#11803), then relevance, then name,
  // then id as the stable tiebreak.
  const devicePreferred = preferFirst(preferOrgId, (orgId) => sql`${devices.orgId} = ${orgId}`);
  const deviceNameOrder = [
    asc(sql`lower(coalesce(nullif(btrim(${devices.displayName}), ''), ${devices.hostname}))`),
    asc(devices.id),
  ];
  const deviceOrder = [
    ...devicePreferred,
    asc(matchRank(q, [devices.hostname, devices.displayName])),
    ...deviceNameOrder,
  ];
  // A partner-wide script runs in every org of its partner, so it counts as the
  // preferred org's own; another partner's partner-wide script (system scope)
  // does not.
  const scriptOrder = [
    ...preferFirst(preferOrgId, (orgId) => sql`(${scripts.orgId} = ${orgId} OR (${scripts.orgId} IS NULL AND ${scripts.partnerId} = (SELECT ${organizations.partnerId} FROM ${organizations} WHERE ${organizations.id} = ${orgId})))`),
    asc(matchRank(q, [scripts.name])),
    asc(sql`lower(${scripts.name})`),
    asc(scripts.id),
  ];
  const siteOrder = [
    ...preferFirst(preferOrgId, (orgId) => sql`${sites.orgId} = ${orgId}`),
    asc(matchRank(q, [sites.name])),
    asc(sql`lower(${sites.name})`),
    asc(sites.id),
  ];
  const organizationOrder = [
    ...preferFirst(preferOrgId, (orgId) => sql`${organizations.id} = ${orgId}`),
    asc(matchRank(q, [organizations.name])),
    asc(sql`lower(${organizations.name})`),
    asc(organizations.id),
  ];
  // Alerts are events: newest first is the useful order.
  const alertOrder = [
    ...preferFirst(preferOrgId, (orgId) => sql`${alerts.orgId} = ${orgId}`),
    desc(alerts.triggeredAt),
    asc(alerts.id),
  ];

  // Every way to find a device stays inside the same organizations and sites.
  const deviceReach = and(orgConditionFor(devices.orgId), deviceSiteCondition);
  const deviceWhereCondition = and(deviceReach, deviceQuery);
  const deviceColumns = {
    id: devices.id,
    orgId: devices.orgId,
    title: devices.displayName,
    hostname: devices.hostname,
    status: devices.status,
    lastUser: devices.lastUser
  };
  // Null unless the caller asked for identifiers and the text can be one.
  const deviceIdentifiers = deviceFields === 'identifiers' ? parseDeviceIdentifiers(q) : null;

  // Sites: the caller's organization condition (RLS on `sites` is org-axis
  // only), the site allowlist (app-layer only, never enforced by RLS), and the
  // hidden organizations' sites left out, as the Sites list does.
  const siteWhereCondition = and(
    orgConditionFor(sites.orgId),
    siteAllowCondition,
    notInHiddenOrgCondition(sites.orgId),
    ilike(sites.name, searchTerm),
  );

  // Organizations: the caller's organization condition (a partner user limited
  // to some organizations finds only those), without the hidden organizations
  // or deleted ones, as the Organizations list.
  const organizationWhereCondition = and(
    orgConditionFor(organizations.id),
    notHiddenOrgType(),
    isNull(organizations.deletedAt),
    ilike(organizations.name, searchTerm),
  );

  const ticketQuery = canReadTickets
    ? ticketMatch(auth, q, selectedOrgId, orgConditionFor(tickets.orgId))
    : null;

  const [readDevices, readSites, readScripts, readAlerts, readOrganizations, readTickets] = await Promise.all([
    canReadDevices
      ? db
          .select(deviceColumns)
          .from(devices)
          .where(deviceWhereCondition)
          .orderBy(...deviceOrder)
          .limit(readLimit)
      : Promise.resolve([]),
    searchSites
      ? db
          .select({ id: sites.id, orgId: sites.orgId, title: sites.name })
          .from(sites)
          .where(siteWhereCondition)
          .orderBy(...siteOrder)
          .limit(readLimit)
      : Promise.resolve([]),
    canReadScripts
      ? db
          .select({
            id: scripts.id,
            orgId: scripts.orgId,
            title: scripts.name,
            description: scripts.description
          })
          .from(scripts)
          .where(scriptsOrgCondition ? and(scriptsOrgCondition as never, scriptQuery as never) : scriptQuery)
          .orderBy(...scriptOrder)
          .limit(readLimit)
      : Promise.resolve([]),
    canReadAlerts
      ? allowedSiteIds
        ? db
          .select({
            id: alerts.id,
            orgId: alerts.orgId,
            title: alerts.title,
            message: alerts.message,
            severity: alerts.severity
          })
          .from(alerts)
          .leftJoin(devices, eq(alerts.deviceId, devices.id))
          .where(and(orgConditionFor(alerts.orgId), alertSiteCondition, alertQuery))
          .orderBy(...alertOrder)
          .limit(readLimit)
        : db
          .select({
            id: alerts.id,
            orgId: alerts.orgId,
            title: alerts.title,
            message: alerts.message,
            severity: alerts.severity
          })
          .from(alerts)
          .where(orgConditionFor(alerts.orgId) ? and(orgConditionFor(alerts.orgId) as never, alertQuery as never) : alertQuery)
          .orderBy(...alertOrder)
          .limit(readLimit)
      : Promise.resolve([]),
    searchOrganizations
      ? db
          .select({ id: organizations.id, title: organizations.name })
          .from(organizations)
          .where(organizationWhereCondition)
          .orderBy(...organizationOrder)
          .limit(readLimit)
      : Promise.resolve([]),
    ticketQuery
      ? db
          .select({
            id: tickets.id,
            orgId: tickets.orgId,
            internalNumber: tickets.internalNumber,
            ticketNumber: tickets.ticketNumber,
            subject: tickets.subject,
            status: tickets.status,
            statusName: ticketStatuses.name
          })
          .from(tickets)
          .leftJoin(ticketStatuses, eq(tickets.statusId, ticketStatuses.id))
          .where(ticketQuery.where)
          // Among equals the most recently updated ticket is the useful one.
          .orderBy(
            ...preferFirst(preferOrgId, (orgId) => sql`${tickets.orgId} = ${orgId}`),
            asc(ticketQuery.rank),
            desc(tickets.updatedAt),
            asc(tickets.id),
          )
          .limit(readLimit)
      : Promise.resolve([])
  ]);

  const given = <T>(rows: T[]): T[] => rows.slice(0, perCategoryLimit);
  const deviceNameRows = given(readDevices);
  const siteRows = given(readSites);
  const scriptRows = given(readScripts);
  const alertRows = given(readAlerts);
  const organizationRows = given(readOrganizations);
  const ticketRows = given(readTickets);

  // What the answer can do without comes after the batch, one at a time and
  // each with a time limit: the names are returned whatever happens here.
  const incomplete: OptionalSearchPart[] = [];
  const optional = async <T>(part: OptionalSearchPart, wanted: boolean, read: () => Promise<T[]>): Promise<T[]> => {
    if (!wanted) return [];
    const rows = await readOptionalPart(c, part, read);
    if (rows === null) incomplete.push(part);
    return rows ?? [];
  };
  const namedDeviceIds = deviceNameRows.map((row) => row.id);
  const readIdentifiers = await optional('identifiers', canReadDevices && deviceIdentifiers !== null, async () =>
    db
      .select({
        ...deviceColumns,
        matchField: sql<DeviceMatchField>`hit.field`,
        matchValue: sql<string>`hit.value`
      })
      .from(devices)
      .innerJoin(deviceIdentifierHits(deviceIdentifiers!, orgConditionFor), sql`hit.device_id = ${devices.id}`)
      .where(and(deviceReach, namedDeviceIds.length > 0 ? notInArray(devices.id, namedDeviceIds) : undefined))
      .orderBy(...devicePreferred, asc(deviceIdentifierRank), ...deviceNameOrder)
      .limit(readLimit));
  const deviceIdentifierRows = given(readIdentifiers);
  // The read of the list of flows itself, so that both reach the same rows.
  const readFlows = await optional('flows', searchFlows, async () =>
    (await listFlows(auth, { search: q, orgId: selectedOrgId, preferOrgId, limit: readLimit })).flows);

  const flowRows = given(readFlows);

  const results: Array<Record<string, unknown> & { orgId: string | null }> = [
    ...deviceNameRows.map((row) => deviceSearchResult(row) as Record<string, unknown> & { orgId: string }),
    ...siteRows.map((row) => ({
      id: row.id,
      type: 'sites',
      orgId: row.orgId,
      title: row.title,
      href: `/sites/${row.id}`
    })),
    ...scriptRows.map((row) => ({
      id: row.id,
      type: 'scripts',
      // null = partner-wide: the script belongs to no single customer.
      orgId: row.orgId ?? null,
      title: row.title,
      description: row.description || undefined
    })),
    ...alertRows.map((row) => ({
      id: row.id,
      type: 'alerts',
      orgId: row.orgId,
      title: row.title,
      description: row.severity || row.message || undefined
    }))
  ].slice(0, limit);
  // The kinds of which something was read that the answer does not hold, also
  // because `limit` cut it off. `identifiers` are the devices found by one.
  const shown = (type: string) => results.filter((row) => row.type === type).length;
  const more = ([
    ['devices', readDevices.length > shown('devices')],
    ['sites', readSites.length > shown('sites')],
    ['scripts', readScripts.length > shown('scripts')],
    ['alerts', readAlerts.length > shown('alerts')],
    ['organizations', readOrganizations.length > organizationRows.length],
    ['tickets', readTickets.length > ticketRows.length],
    ['flows', readFlows.length > flowRows.length],
    ['identifiers', readIdentifiers.length > deviceIdentifierRows.length],
  ] as const).flatMap(([kind, isMore]) => (isMore ? [kind] : []));
  // Beside `limit` and after the names, so that they take no place from any of them.
  results.push(...deviceIdentifierRows.map(({ matchField, matchValue, ...row }) =>
    deviceSearchResult({ ...row, match: { field: matchField, value: matchValue } }) as Record<string, unknown> & { orgId: string }));

  const ticketResults = ticketRows.map(ticketSearchResult);
  // Beside `limit`, as organizations and tickets.
  const flowResults = flowRows.map((flow) => ({
    id: flow.id,
    type: 'flows',
    // null = partner-wide: the flow belongs to no single customer.
    orgId: flow.orgId,
    title: flow.name,
    description: flow.status,
    href: `/flows/${flow.id}`
  }));

  // Label every result with its customer (#11803). One lookup for the few ids
  // on this page, in the caller's own context, so RLS decides which names it
  // may read; a name it cannot read stays null rather than failing the search.
  const orgIds = [...new Set([...results, ...ticketResults, ...flowResults].map((r) => r.orgId).filter((id): id is string => typeof id === 'string'))];
  const orgNames = new Map<string, string>();
  if (orgIds.length > 0) {
    const orgRows = await db
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(inArray(organizations.id, orgIds));
    for (const row of orgRows) orgNames.set(row.id, row.name);
  }

  const withOrgName = <T extends { orgId: string | null }>(r: T) =>
    ({ ...r, orgName: r.orgId ? orgNames.get(r.orgId) ?? null : null });

  return c.json({
    results: [
      ...results.map(withOrgName),
      // The organization is its own label: no orgId, no orgName.
      ...organizationRows.map((row) => ({
        id: row.id,
        type: 'organizations',
        title: row.title,
        href: `/organizations/${row.id}`
      })),
      ...ticketResults.map(withOrgName),
      ...flowResults.map(withOrgName),
    ],
    // Only when there is more of a kind than `results` holds.
    ...(more.length > 0 ? { more } : {}),
    // Only when an optional part could not be read: the list is not complete.
    ...(incomplete.length > 0 ? { incomplete } : {}),
  });
});
