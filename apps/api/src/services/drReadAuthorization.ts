import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { devices, drPlanGroups } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { isSiteRestrictedPrincipalKind } from './resilienceSiteAuthorization';

export const DR_READ_CANDIDATE_CHUNK_SIZE = 100;
const DR_READ_IN_QUERY_CHUNK_SIZE = 500;

/**
 * Ceiling on how far a restricted list read will scan for visible rows.
 *
 * Filtering happens after the database returns candidates, so a caller who can
 * see nothing in a large org would otherwise walk the whole table one 100-row
 * keyset page at a time (50k hidden executions ≈ 1,500 queries per request).
 * That is a self-inflicted denial of service on a read a restricted tech can
 * issue at will. The scan stops at the cap and returns whatever was visible so
 * far — a short page, never a leaked one.
 */
export const DR_READ_MAX_CANDIDATE_PAGES = 20;
export const DR_READ_MAX_CANDIDATES = DR_READ_CANDIDATE_CHUNK_SIZE * DR_READ_MAX_CANDIDATE_PAGES;

type GroupRef = { planId: string; devices: unknown };
type ExecutionRef = { planId: string; results: unknown };

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) return null;
  return value as string[];
}

function groupIds(groups: GroupRef[]): string[] | null {
  const ids: string[] = [];
  for (const group of groups) {
    const parsed = stringArray(group.devices);
    if (!parsed) return null;
    ids.push(...parsed);
  }
  return [...new Set(ids)];
}

function executionIds(results: unknown): string[] | null {
  if (!results || typeof results !== 'object' || Array.isArray(results)) return null;
  const doc = results as Record<string, unknown>;
  const groupResults = doc.groupResults;
  const queued = doc.queuedCommands;
  const failures = doc.failedDispatches;
  const planned = doc.plannedGroups;
  if (!Array.isArray(groupResults) || !Array.isArray(queued) || !Array.isArray(failures) || !Array.isArray(planned)) return null;
  const ids: string[] = [];
  for (const group of groupResults) {
    if (!group || typeof group !== 'object' || !Array.isArray((group as any).devices)) return null;
    for (const item of (group as any).devices) {
      const id = item && typeof item === 'object' ? ((item as any).deviceId ?? (item as any).id) : null;
      if (typeof id !== 'string') return null;
      ids.push(id);
    }
  }
  for (const entry of [...queued, ...failures]) {
    if (!entry || typeof entry !== 'object') return null;
    const id = (entry as any).deviceId;
    if (id !== undefined && typeof id !== 'string') return null;
    if (typeof id === 'string') ids.push(id);
  }
  // `results.authorizedDeviceIds` is declared in drExecutionService.ts as
  // "Historical audit context only. Never authorization authority." That
  // contract holds here: the field can only ADD ids to the must-be-visible
  // set, never admit a row, so reading it tightens the boundary rather than
  // deriving authority from it. It is optional and explicitly nullable, so an
  // absent or null value means "no extra ids" — not a malformed document.
  if (doc.authorizedDeviceIds !== undefined && doc.authorizedDeviceIds !== null) {
    const historical = stringArray(doc.authorizedDeviceIds);
    if (!historical) return null;
    ids.push(...historical);
  }
  return [...new Set(ids)];
}

/**
 * The sites a caller may read DR resources for: `null` = unrestricted, `[]` =
 * nothing, otherwise the allowlist.
 *
 * NOTE the asymmetry with `siteRestriction()` in routes/dr.ts, which maps an
 * unrecognised principal kind to `null` (unrestricted) because every mutation
 * there is already behind `requirePermission`. This read boundary is also
 * reached by shared AI/MCP and autonomous tool execution, where no such
 * middleware runs, so an unrecognised kind is denied outright instead. Keep
 * both behaviours deliberate: converging them is a security change, not a
 * cleanup.
 */
export function drReadSiteCeiling(auth: AuthContext, override?: string[]): string[] | null {
  const kind = auth.principal?.kind;
  if (kind === 'system') return null;
  if (!isSiteRestrictedPrincipalKind(kind)) return [];
  return override ?? auth.allowedSiteIds ?? null;
}

function chunks<T>(values: T[], size = DR_READ_IN_QUERY_CHUNK_SIZE): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) {
    result.push(values.slice(offset, offset + size));
  }
  return result;
}

export type DrReadCursor = { createdAt: Date; id: string };

type DrReadScan<T> = {
  limit: number;
  load: (cursor: DrReadCursor | undefined, chunkSize: number) => Promise<T[]>;
  filter: (rows: T[]) => Promise<T[]>;
};

/**
 * `stoppedAt` is the last candidate read when the scan ended at its cap with
 * older candidates possibly left: the place to go on from. It may be a row the
 * caller cannot see, so it leaves the server only sealed (drExecutionCursor.ts).
 */
export async function scanReadableDrRows<T extends DrReadCursor>(
  input: DrReadScan<T>,
): Promise<{ rows: T[]; stoppedAt: DrReadCursor | null }> {
  const visible: T[] = [];
  let cursor: DrReadCursor | undefined;
  let pages = 0;
  let scanned = 0;
  let exhausted = false;
  while (
    visible.length < input.limit
    && pages < DR_READ_MAX_CANDIDATE_PAGES
    && scanned < DR_READ_MAX_CANDIDATES
  ) {
    const candidates = await input.load(cursor, DR_READ_CANDIDATE_CHUNK_SIZE);
    if (candidates.length === 0) {
      exhausted = true;
      break;
    }
    pages += 1;
    scanned += candidates.length;
    visible.push(...await input.filter(candidates));
    const last = candidates.at(-1)!;
    cursor = { createdAt: last.createdAt, id: last.id };
    if (candidates.length < DR_READ_CANDIDATE_CHUNK_SIZE) {
      exhausted = true;
      break;
    }
  }
  const filled = visible.length >= input.limit;
  return { rows: visible.slice(0, input.limit), stoppedAt: exhausted || filled ? null : cursor ?? null };
}

/** The rows alone, for a reader that answers one short page and no cursor. */
export async function collectReadableDrRows<T extends DrReadCursor>(input: DrReadScan<T>): Promise<T[]> {
  return (await scanReadableDrRows(input)).rows;
}

/**
 * True when neither DR read axis narrows this caller, i.e. the whole filter is
 * a no-op and the cheap single-query path is safe.
 *
 * The exact-device axis is INDEPENDENT of the site axis (#6086): a device-less
 * analysis run carries `allowedDeviceIds` with `allowedSiteIds` undefined, and
 * `drReadSiteCeiling` reports that as `null` — unrestricted. Every caller that
 * short-circuits on the site ceiling alone must use this instead.
 */
export function drReadUnrestricted(auth: AuthContext, override?: string[]): boolean {
  return drReadSiteCeiling(auth, override) === null && !auth.allowedDeviceIds;
}

async function readableKeys(
  auth: AuthContext,
  orgId: string,
  named: Array<{ key: string; ids: string[] | null }>,
  override?: string[],
): Promise<Set<string>> {
  // Upper and lower case name the same device; the database answers in lower case.
  const entries = named.map(({ key, ids }) => ({ key, ids: ids?.map((id) => id.toLowerCase()) ?? null }));
  const sites = drReadSiteCeiling(auth, override);
  const allowedDevices = auth.allowedDeviceIds ? new Set(auth.allowedDeviceIds) : null;
  if (sites !== null && sites.length === 0) return new Set();
  if (sites === null && allowedDevices === null) return new Set(entries.map((entry) => entry.key));
  // Exact-device axis. Unlike the site axis below, a missing device row does
  // NOT excuse an id here: the id itself is the sensitive fact (a DR plan
  // naming a machine the run was never bound to), and an allowlist is a closed
  // set that cannot be satisfied by a row that no longer exists.
  const deviceDenies = (id: string) => allowedDevices !== null && !allowedDevices.has(id);
  const visibleOn = (denies: (id: string) => boolean) =>
    new Set(entries.filter((entry) => entry.ids !== null && !entry.ids.some(denies)).map((entry) => entry.key));
  if (sites === null) return visibleOn(deviceDenies);
  const allIds = [...new Set(entries.flatMap((entry) => entry.ids ?? []))];
  const rows: Array<{ id: string; siteId: string | null }> = [];
  for (const idChunk of chunks(allIds)) {
    rows.push(...await db.select({ id: devices.id, siteId: devices.siteId }).from(devices)
      .where(and(eq(devices.orgId, orgId), inArray(devices.id, idChunk))));
  }
  const allowed = new Set(sites);
  const resolved = new Map(rows.map((row) => [row.id, row.siteId]));
  // An id with no surviving device row in this org cannot be a restore target,
  // so — exactly as `authorizeStoredDevices` decides on the write side in
  // routes/dr.ts — it does not gate the read. `dr_plan_groups.devices` is jsonb
  // with no foreign key and is not scrubbed by the device cascade, so a single
  // decommissioned machine would otherwise wedge the whole plan (and all of its
  // execution history) out of view for every restricted technician, forever.
  // A device that DOES still exist and sits outside the ceiling — or carries no
  // site at all — still denies the whole resource.
  const denies = (id: string) => {
    if (deviceDenies(id)) return true;
    const siteId = resolved.get(id);
    if (siteId === undefined) return false;
    return siteId === null || !allowed.has(siteId);
  };
  return visibleOn(denies);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A rebuild host as a plan, an execution or a recovery of `orgId` names it. */
export type DrHostRef = { orgId: string; deviceId: string };
export type DrHostOpenable = (orgId: string, deviceId: string) => boolean;

/**
 * Which of these hosts the caller may open: a device of the organization that
 * names it, inside the caller's site and exact-device ceilings. An id with no
 * such device is not one of them, for any caller; that includes a device that
 * has since moved to another organization. The caller has already been let in
 * to the naming plan or recovery. Upper and lower case name the same device.
 */
export async function openableDrHosts(
  named: readonly DrHostRef[], auth: AuthContext, override?: string[],
): Promise<DrHostOpenable> {
  const sites = drReadSiteCeiling(auth, override);
  const allowedDevices = auth.allowedDeviceIds ? new Set(auth.allowedDeviceIds) : null;
  const wanted = named.map((ref) => ({ ...ref, deviceId: ref.deviceId.toLowerCase() })).filter(({ deviceId }) =>
    UUID_PATTERN.test(deviceId) && (allowedDevices === null || allowedDevices.has(deviceId)));
  const homeOrg = new Map<string, string>();
  if (sites?.length !== 0) {
    const orgIds = [...new Set(wanted.map((ref) => ref.orgId))];
    for (const idChunk of chunks([...new Set(wanted.map((ref) => ref.deviceId))])) {
      const rows = await db.select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId }).from(devices)
        .where(and(inArray(devices.id, idChunk), inArray(devices.orgId, orgIds)));
      for (const row of rows) {
        if (sites === null || (row.siteId !== null && sites.includes(row.siteId))) homeOrg.set(row.id, row.orgId);
      }
    }
  }
  return (orgId, deviceId) => homeOrg.get(deviceId.toLowerCase()) === orgId;
}

export async function filterReadableDrPlans<T extends { id: string }>(
  rows: T[], auth: AuthContext, orgId: string, override?: string[],
): Promise<T[]> {
  const sites = drReadSiteCeiling(auth, override);
  if (rows.length === 0 || drReadUnrestricted(auth, override)) return rows;
  if (sites !== null && sites.length === 0) return [];
  const groups: GroupRef[] = [];
  for (const planIds of chunks(rows.map((row) => row.id))) {
    groups.push(...await db.select({ planId: drPlanGroups.planId, devices: drPlanGroups.devices })
      .from(drPlanGroups).where(and(eq(drPlanGroups.orgId, orgId), inArray(drPlanGroups.planId, planIds))));
  }
  const byPlan = new Map<string, GroupRef[]>();
  for (const group of groups) byPlan.set(group.planId, [...(byPlan.get(group.planId) ?? []), group]);
  const visible = await readableKeys(auth, orgId, rows.map((row) => ({ key: row.id, ids: groupIds(byPlan.get(row.id) ?? []) })), override);
  return rows.filter((row) => visible.has(row.id));
}

export async function drGroupsReadable(groups: GroupRef[], auth: AuthContext, orgId: string, override?: string[]) {
  return (await readableKeys(auth, orgId, [{ key: 'resource', ids: groupIds(groups) }], override)).has('resource');
}

export async function filterReadableDrExecutions<T extends ExecutionRef>(
  rows: T[], auth: AuthContext, orgId: string, override?: string[],
): Promise<T[]> {
  const sites = drReadSiteCeiling(auth, override);
  if (rows.length === 0 || drReadUnrestricted(auth, override)) return rows;
  if (sites !== null && sites.length === 0) return [];
  const planIds = [...new Set(rows.map((r) => r.planId))];
  const groups: GroupRef[] = [];
  for (const planIdChunk of chunks(planIds)) {
    groups.push(...await db.select({ planId: drPlanGroups.planId, devices: drPlanGroups.devices })
      .from(drPlanGroups).where(and(eq(drPlanGroups.orgId, orgId), inArray(drPlanGroups.planId, planIdChunk))));
  }
  const byPlan = new Map<string, GroupRef[]>();
  for (const group of groups) byPlan.set(group.planId, [...(byPlan.get(group.planId) ?? []), group]);
  const entries = rows.map((row) => {
    const current = groupIds(byPlan.get(row.planId) ?? []);
    const historical = executionIds(row.results);
    const union = current && historical ? [...new Set([...current, ...historical])] : null;
    return { key: row as T, ids: union };
  });
  const visible = await readableKeys(auth, orgId, entries.map((entry, index) => ({ key: String(index), ids: entry.ids })), override);
  return entries.filter((_entry, index) => visible.has(String(index))).map((entry) => entry.key);
}
