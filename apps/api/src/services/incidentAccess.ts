/**
 * Shared access rules for tracked incidents, used by the REST routes
 * (routes/incidents.ts, routes/incidentActions.ts, the incident feed) and the
 * AI incident tools (services/aiToolsIncident.ts, which also serve MCP), so
 * the doors cannot drift.
 *
 *  - `incidentDeviceReachCondition`: the read narrowing for a site- or
 *    device-restricted caller. An incident's only device axis is
 *    `incidents.affected_devices`. An incident naming devices is shown when it
 *    names at least one device the caller may see. An incident naming no
 *    device of its organization (none named, or every named device removed)
 *    is org-wide: the REST doors show it to a site-restricted member of the
 *    org; the assistant and a device-bound caller (an agent run tied to
 *    devices) do not see it.
 *  - `scopeIncidentsForCaller`: what of an admitted incident's own content
 *    the caller receives, at every door that returns it: its in-reach device
 *    ids, its in-reach related alert ids, and its timeline with each line
 *    about a device outside the caller's reach reduced to a bare line (no
 *    device, no agent text).
 *  - `incidentActionReachCondition`: the action rows the caller sees, placed
 *    by the device and site stored with the action. Evidence rows carry no
 *    device reference, so they follow the incident.
 *  - `incidentReferenceError`: on create, the related alert, affected device
 *    and assignee ids must belong to the incident's organization (and, for a
 *    restricted caller, the devices and alerts must be in the caller's reach).
 *
 * Device and alert ids are compared lowercase: rows stored before ids were
 * normalized on input may hold another case.
 */
import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  alerts, deviceCommands, deviceNetworkIsolations, devices, incidentActions, incidents, organizations,
  type IncidentTimelineEntry,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { assertAssigneeEligible, TicketServiceError } from './ticketService';
import { deviceScopeCondition, scopeDeviceIdsToCaller, siteAllowlistOf, siteScopeCondition } from './aiToolsSiteScope';
import { PG_UUID_REGEX } from '../utils/uuid';
import { alertSiteScopeCondition } from '../routes/alerts/helpers';

type ReachAuth = Pick<AuthContext, 'allowedSiteIds' | 'allowedDeviceIds'>;

/** `affected_devices` in lowercase, for comparison with `uuid::text`. */
const affectedDevicesLower = sql`lower(${incidents.affectedDevices}::text)::jsonb`;

/** True for a caller restricted on the site or exact-device axis. */
export function isReachRestricted(auth: ReachAuth): boolean {
  return siteAllowlistOf(auth as AuthContext) !== undefined || !!auth.allowedDeviceIds;
}

/** The device-row condition for a device the caller may reach. */
function deviceInReach(auth: ReachAuth): SQL | undefined {
  return and(
    siteScopeCondition(auth as AuthContext, devices.siteId),
    deviceScopeCondition(auth as AuthContext, devices.id),
  );
}

/**
 * Join for `alertInReach`: an alert's device, only while that device is in
 * the alert's organization (a device since moved to another organization
 * places none of the alerts it left behind). A left join, so a topology alert
 * keeps its row whatever became of its origin device.
 */
const alertDeviceJoin = and(eq(devices.id, alerts.deviceId), eq(devices.orgId, alerts.orgId))!;

/**
 * The alert-row condition for an alert the caller may reach, over `alerts`
 * left-joined to `devices` on `alertDeviceJoin`. Site axis: the alert
 * routes' own rule (a topology alert by its owning site, any other by its
 * device's current site, an org-level alert such as a backup workload alert
 * by no site-restricted caller). Exact-device axis: a device alert whose
 * device is on the list; a topology alert, or one with no device, is out of
 * reach.
 */
function alertInReach(auth: ReachAuth): SQL | undefined {
  const allowedSites = siteAllowlistOf(auth as AuthContext);
  return and(
    allowedSites !== undefined ? alertSiteScopeCondition([...allowedSites]) : undefined,
    auth.allowedDeviceIds
      ? and(isNull(alerts.topologySiteId), deviceScopeCondition(auth as AuthContext, devices.id))
      : undefined,
  );
}

export interface IncidentReachOptions {
  /**
   * Incidents naming no device of their organization: `shown` (default, the
   * REST doors) to a site-restricted member; `hidden` (the assistant) only
   * incidents naming a device in reach. Never shown to a device-bound caller.
   */
  deviceLess?: 'shown' | 'hidden';
}

/**
 * WHERE fragment over `incidents` for a caller restricted on the site or
 * exact-device axis; `undefined` for a caller restricted on neither. An empty
 * allowlist renders as a false `IN ()`, so only org-wide (device-less)
 * incidents match, and for a device-bound caller nothing does.
 */
export function incidentDeviceReachCondition(auth: ReachAuth, opts: IncidentReachOptions = {}): SQL | undefined {
  if (!isReachRestricted(auth)) return undefined;
  const namedOrgDevice = and(
    eq(devices.orgId, incidents.orgId),
    sql`${affectedDevicesLower} @> jsonb_build_array(${devices.id}::text)`,
  );
  const namesReachableDevice = sql`exists (select 1 from ${devices} where ${and(namedOrgDevice, deviceInReach(auth))})`;
  if (auth.allowedDeviceIds || opts.deviceLess === 'hidden') return namesReachableDevice;
  // No device of the org named: none at all, or each named device removed.
  const namesNoOrgDevice = sql`not exists (select 1 from ${devices} where ${namedOrgDevice})`;
  return or(namesNoOrgDevice, namesReachableDevice);
}

/**
 * The feed's device id for a tracked incident: the first named device the
 * caller may see (null when none), or the first named one for a caller
 * restricted on neither axis.
 */
export function incidentFirstReachableDeviceId(auth: ReachAuth): SQL<string | null> {
  if (!isReachRestricted(auth)) return sql<string | null>`(${incidents.affectedDevices}->>0)`;
  // Nested so the columns stay table-qualified inside the subquery when this
  // is a field of a single-table select.
  const first = sql`(select named.id from jsonb_array_elements_text(${incidents.affectedDevices})
    with ordinality as named(id, position)
    where exists (select 1 from ${devices} where ${and(
      eq(devices.orgId, incidents.orgId),
      sql`${devices.id}::text = lower(named.id)`,
      deviceInReach(auth),
    )})
    order by named.position limit 1)`;
  return sql<string | null>`${first}`;
}

/** The line a restricted caller receives in place of one about a device outside its reach. */
export const OUTSIDE_ACCESS_SUMMARY = 'Activity on a device outside your access';

/** What the timeline lines of one incident refer to, as the caller may see it. */
export interface TimelineReferenceIndex {
  incidentId: string;
  /** Action id → its incident and whether the caller sees it. */
  actions: Map<string, { incidentId: string; visible: boolean }>;
  /** Command id → the action that carries it. */
  actionByCommand: Map<string, string>;
  /** Isolation episode id → its action, and whether its device is in the caller's reach. */
  episodes: Map<string, { actionId: string | null; deviceInReach: boolean }>;
}

const stringField = (metadata: Record<string, unknown> | undefined, key: string): string | null => {
  const value = metadata?.[key];
  return typeof value === 'string' ? value : null;
};

/**
 * A restricted caller's view of one incident's timeline. A line that names
 * an action, an isolation episode or a device command is kept whole only
 * when the action it resolves to is one the caller sees (an episode with no
 * action: when its device is in reach). Any other such line, including one
 * whose reference no longer resolves, is reduced to its time, type and actor
 * with a fixed summary, so a responder still sees that something happened
 * (an out-of-site containment can move the incident to contained). Lines
 * naming none of these (creation, evidence, close, hand-recorded
 * containment) follow the incident.
 */
export function narrowTimeline(entries: readonly IncidentTimelineEntry[], index: TimelineReferenceIndex): IncidentTimelineEntry[] {
  const actionVisible = (actionId: string | null | undefined): boolean => {
    const action = actionId ? index.actions.get(actionId) : undefined;
    return !!action && action.incidentId === index.incidentId && action.visible;
  };
  return entries.map((entry) => {
    const actionId = stringField(entry.metadata, 'actionId');
    const isolationId = stringField(entry.metadata, 'isolationId');
    const commandId = stringField(entry.metadata, 'commandId');
    let visible: boolean;
    if (actionId) {
      visible = actionVisible(actionId);
    } else if (isolationId) {
      const episode = index.episodes.get(isolationId);
      visible = !!episode && (episode.actionId ? actionVisible(episode.actionId) : episode.deviceInReach);
    } else if (commandId) {
      visible = actionVisible(index.actionByCommand.get(commandId));
    } else {
      return entry;
    }
    if (visible) return entry;
    return { at: entry.at, type: entry.type, actor: entry.actor, summary: OUTSIDE_ACCESS_SUMMARY, metadata: { outsideAccess: true } };
  });
}

type IncidentContent = { id: string; orgId: string; affectedDevices: unknown; timeline?: unknown; relatedAlerts?: unknown };

const timelineOf = (value: unknown): IncidentTimelineEntry[] =>
  (Array.isArray(value) ? value : []) as IncidentTimelineEntry[];

const alertIdsOf = (value: unknown): string[] =>
  (Array.isArray(value) ? value : []).filter((id): id is string => typeof id === 'string');

/**
 * The one narrowing every door that returns incident content applies (REST
 * list, detail, report, the contain and close responses; the assistant's
 * timeline and report tools, which also serve MCP): for a caller restricted
 * on the site or exact-device axis, `affectedDevices` keeps only in-reach
 * ids, `relatedAlerts` (when the row carries it) only ids of alerts of the
 * incident's organization in reach (`alertInReach`), and `timeline` (when the
 * row carries it) goes through `narrowTimeline`. Rows are returned as
 * given for a caller restricted on neither axis, with no read.
 */
export async function scopeIncidentsForCaller<T extends IncidentContent>(auth: AuthContext, rows: T[]): Promise<T[]> {
  if (!isReachRestricted(auth) || rows.length === 0) return rows;

  // Device ids: one device scan per organization.
  const idsByOrg = new Map<string, Set<string>>();
  for (const row of rows) {
    const ids = idsByOrg.get(row.orgId) ?? new Set<string>();
    for (const id of Array.isArray(row.affectedDevices) ? row.affectedDevices : []) {
      if (typeof id === 'string') ids.add(id.toLowerCase());
    }
    idsByOrg.set(row.orgId, ids);
  }
  const allowedByOrg = new Map<string, Set<string>>();
  for (const [orgId, ids] of idsByOrg) {
    allowedByOrg.set(orgId, new Set((await scopeDeviceIdsToCaller(auth, orgId, [...ids])) ?? []));
  }

  // Timeline references: read only when some line names one.
  const referenced = { actions: false, episodes: [] as string[] };
  for (const row of rows) {
    for (const entry of timelineOf(row.timeline)) {
      if (stringField(entry.metadata, 'actionId') || stringField(entry.metadata, 'commandId')) referenced.actions = true;
      const isolationId = stringField(entry.metadata, 'isolationId');
      if (isolationId) referenced.episodes.push(isolationId);
    }
  }
  const actions = new Map<string, { incidentId: string; visible: boolean }>();
  const actionByCommand = new Map<string, string>();
  const episodes = new Map<string, { actionId: string | null; deviceInReach: boolean }>();
  if (referenced.actions || referenced.episodes.length > 0) {
    const reach = incidentActionReachCondition(auth);
    const actionRows = await db
      .select({
        id: incidentActions.id,
        incidentId: incidentActions.incidentId,
        commandId: sql<string | null>`${incidentActions.result}->>'commandId'`,
        visible: sql<boolean>`coalesce((${reach}), false)`,
      })
      .from(incidentActions)
      .where(inArray(incidentActions.incidentId, rows.map((row) => row.id)));
    for (const action of actionRows) {
      actions.set(action.id, { incidentId: action.incidentId, visible: action.visible === true });
      if (action.commandId) actionByCommand.set(action.commandId, action.id);
    }
  }
  const episodeIds = [...new Set(referenced.episodes)].filter((id) => PG_UUID_REGEX.test(id));
  if (episodeIds.length > 0) {
    const episodeRows = await db
      .select({
        id: deviceNetworkIsolations.id,
        actionId: deviceNetworkIsolations.incidentActionId,
        deviceInReach: sql<boolean>`exists (select 1 from ${devices} where ${and(
          eq(devices.id, deviceNetworkIsolations.deviceId),
          eq(devices.orgId, deviceNetworkIsolations.orgId),
          deviceInReach(auth),
        )})`,
      })
      .from(deviceNetworkIsolations)
      .where(inArray(deviceNetworkIsolations.id, episodeIds));
    for (const episode of episodeRows) {
      episodes.set(episode.id, { actionId: episode.actionId, deviceInReach: episode.deviceInReach === true });
    }
  }

  // Related alerts: one read, of the named alerts the caller may reach.
  const namedAlertIds = [...new Set(rows.flatMap((row) => alertIdsOf(row.relatedAlerts).map((id) => id.toLowerCase())))]
    .filter((id) => PG_UUID_REGEX.test(id));
  const reachableAlerts = new Set<string>();
  if (namedAlertIds.length > 0) {
    const alertRows = await db
      .select({ id: alerts.id, orgId: alerts.orgId })
      .from(alerts)
      .leftJoin(devices, alertDeviceJoin)
      // One uuid[] parameter for the whole page (the ids are checked against
      // PG_UUID_REGEX above): a page of incidents can name more related
      // alerts than PostgreSQL accepts as separate bind parameters.
      .where(and(sql`${alerts.id} = any(${`{${namedAlertIds.join(',')}}`}::uuid[])`, alertInReach(auth)));
    for (const alert of alertRows) reachableAlerts.add(`${alert.orgId}:${alert.id.toLowerCase()}`);
  }

  return rows.map((row) => {
    const allowed = allowedByOrg.get(row.orgId) ?? new Set<string>();
    const affectedDevices = (Array.isArray(row.affectedDevices) ? row.affectedDevices : [])
      .filter((id): id is string => typeof id === 'string' && allowed.has(id.toLowerCase()));
    const narrowed = {
      ...row,
      affectedDevices,
      ...('timeline' in row
        ? { timeline: narrowTimeline(timelineOf(row.timeline), { incidentId: row.id, actions, actionByCommand, episodes }) }
        : {}),
    };
    if (!('relatedAlerts' in row)) return narrowed;
    const relatedAlerts = alertIdsOf(row.relatedAlerts)
      .filter((id) => reachableAlerts.has(`${row.orgId}:${id.toLowerCase()}`));
    return { ...narrowed, relatedAlerts };
  });
}

/**
 * WHERE fragment over `incident_actions` for a restricted caller; `undefined`
 * for an unrestricted caller. An action is placed, in this order, by:
 *  1. the device and site stored with it (`result.deviceId`/`result.siteId`,
 *     written by every containment writer), whether or not its command row
 *     still exists;
 *  2. nothing, when it names no command either (recorded by hand): it
 *     follows the incident;
 *  3. for a row written before placement was stored, its command's device.
 * An action that none of these places (an older row whose command is gone)
 * is shown to organization-wide readers only: the incident's device list does
 * not bound where containment ran, since an action may target any device of
 * the incident's organization.
 */
export function incidentActionReachCondition(auth: ReachAuth): SQL | undefined {
  if (!isReachRestricted(auth)) return undefined;
  const allowedSites = siteAllowlistOf(auth as AuthContext);
  const storedDevice = sql`(${incidentActions.result}->>'deviceId')`;
  const storedSite = sql`(${incidentActions.result}->>'siteId')`;
  const commandId = sql`(${incidentActions.result}->>'commandId')`;
  const placedInReach = and(
    sql`${storedDevice} is not null`,
    allowedSites ? inArray(storedSite, [...allowedSites]) : undefined,
    auth.allowedDeviceIds ? inArray(storedDevice, [...auth.allowedDeviceIds]) : undefined,
  );
  const commandRow = sql`${deviceCommands.id}::text = ${commandId}`;
  const commandInReach = sql`exists (select 1 from ${deviceCommands}
    inner join ${devices} on ${devices.id} = ${deviceCommands.deviceId}
    where ${and(commandRow, deviceInReach(auth))})`;
  return or(
    placedInReach,
    and(
      sql`${storedDevice} is null`,
      or(
        sql`${commandId} is null`,
        commandInReach,
      ),
    ),
  );
}

/** Org condition plus the device reach condition, for loading one incident by id. */
export function incidentAccessConditions(
  incidentId: string,
  auth: AuthContext,
  opts: IncidentReachOptions = {},
): SQL[] {
  const conditions: SQL[] = [eq(incidents.id, incidentId)];
  const orgCondition = auth.orgCondition(incidents.orgId);
  if (orgCondition) conditions.push(orgCondition);
  const reach = incidentDeviceReachCondition(auth, opts);
  if (reach) conditions.push(reach);
  return conditions;
}

export interface IncidentReferences {
  relatedAlerts?: readonly string[] | null;
  affectedDevices?: readonly string[] | null;
  assignedTo?: string | null;
}

const unique = (ids: readonly string[] | null | undefined): string[] =>
  [...new Set((ids ?? []).map((id) => id.toLowerCase()))];

const ASSIGNEE_REFUSED = 'assignedTo must be a user who can work this organization';

/**
 * null when every referenced id belongs to `orgId` (and, for a site- or
 * device-restricted caller, every alert and device is in the caller's reach);
 * otherwise the 400 message (the same one whether a foreign id exists or not). Alerts and devices are
 * read in the caller's DB context; the assignee check reads users and
 * memberships in system context, as ticket assignment does, because partner
 * staff are hidden from an org-scope request by RLS yet may be assigned.
 */

export async function incidentReferenceError(
  orgId: string,
  auth: AuthContext,
  refs: IncidentReferences,
): Promise<string | null> {
  const alertIds = unique(refs.relatedAlerts);
  if (alertIds.length > 0) {
    const inOrg = and(eq(alerts.orgId, orgId), inArray(alerts.id, alertIds));
    const restricted = isReachRestricted(auth);
    const rows = restricted
      ? await db
        .select({ id: alerts.id })
        .from(alerts)
        .leftJoin(devices, alertDeviceJoin)
        .where(and(inOrg, alertInReach(auth)))
      : await db
        .select({ id: alerts.id })
        .from(alerts)
        .where(inOrg);
    if (rows.length !== alertIds.length) {
      return restricted
        ? 'relatedAlerts must name alerts in this organization that you can access'
        : 'relatedAlerts must name alerts in this organization';
    }
  }

  const deviceIds = unique(refs.affectedDevices);
  if (deviceIds.length > 0) {
    const rows = await db
      .select({ id: devices.id })
      .from(devices)
      .where(and(
        eq(devices.orgId, orgId),
        inArray(devices.id, deviceIds),
        siteScopeCondition(auth, devices.siteId),
        deviceScopeCondition(auth, devices.id),
      ));
    if (rows.length !== deviceIds.length) {
      return 'affectedDevices must name devices in this organization that you can access';
    }
  }

  if (refs.assignedTo) {
    // The ticket assignment rule (services/ticketService.ts), so an incident
    // and a ticket of the same org accept the same assignees: a user of the
    // org's partner who is active and may work the org's tickets (partner
    // staff with access to the org, or a member of the org).
    const [org] = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db.select({ partnerId: organizations.partnerId }).from(organizations).where(eq(organizations.id, orgId)).limit(1),
      ),
    );
    try {
      await assertAssigneeEligible(refs.assignedTo, org?.partnerId ?? null, orgId);
    } catch (err) {
      if (err instanceof TicketServiceError) return ASSIGNEE_REFUSED;
      throw err;
    }
  }

  return null;
}
