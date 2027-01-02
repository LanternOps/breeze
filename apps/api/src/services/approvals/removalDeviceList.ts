/**
 * #14795: the devices an approval of an assistant software removal is for.
 *
 * `manage_software_inventory` action `remove` pins the exact `deviceIds` the
 * approver is asked about (effectDigest.ts, #8959 W7), but the approval only
 * said "from the N listed devices" and listed none. This module names them for
 * the person reading the approval:
 *
 *  - **From the pin.** The ids are the call's `deviceIds`, normalised the way
 *    the pin normalises them (lowercased, deduplicated). Nothing here changes
 *    the pin or what a release runs.
 *  - **Resolved at read time, under the reader's access.** A device is named
 *    only when it is still in the intent's organization AND the reader may read
 *    it now: the organization, `devices.read` (approvals path) and the device's
 *    CURRENT site (the `devices` row, never a stored copy). A device the reader
 *    may not read is counted in `notViewable`, never named; one that is no
 *    longer in the organization (deleted, or moved to another) is counted in
 *    `notFound`.
 *  - **Batched.** One `devices` read and one `organizations` read per page,
 *    whatever its size, plus one permission resolution per distinct org
 *    (memoised by the caller's authorizer).
 *
 * System-scoped for the same reason `resolveTargetDevices` is: the reader's
 * ambient request context may not make the intent's org visible (a partner
 * approver has no `organization_users` row). The org pin and the access
 * predicate below are the authorization decision, made explicitly.
 */
import { inArray } from 'drizzle-orm';
import type { AiApprovalDeviceList } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { devices } from '../../db/schema/devices';
import { organizations } from '../../db/schema/orgs';
import { siteAccessCheck, type AuthContext } from '../../middleware/auth';
import { canAccessOrg, canAccessSite, hasPermission, PERMISSIONS } from '../permissions';
import { getDeciderPermissionsForOrg } from './deciderPermissions';
import { captureException } from '../sentry';

/** Shape-only UUID guard: `devices.id` is a uuid, so junk would raise 22P02 and fail the whole read. */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One pinned device as the access predicate judges it: its current org and site. */
export interface PinnedDeviceRow {
  id: string;
  orgId: string;
  siteId: string;
  hostname: string;
  displayName: string | null;
}

/**
 * The pinned device ids of a removal call, lowercased and deduplicated as the
 * pin does (effectDigest.ts `manage_software_inventory:remove`), or null for
 * any other call. Non-string entries are dropped (the pin refuses a call that
 * has any, so no such intent exists).
 */
export function removalPinnedDeviceIds(toolName: string | null | undefined, args: unknown): string[] | null {
  if (toolName !== 'manage_software_inventory' || !args || typeof args !== 'object') return null;
  const input = args as Record<string, unknown>;
  if (input.action !== 'remove' || !Array.isArray(input.deviceIds)) return null;
  const ids = [...new Set(
    input.deviceIds.filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase()),
  )];
  return ids.length > 0 ? ids : null;
}

/**
 * Build the list from loaded rows. Pure. A row outside `orgId` counts as not
 * found; a row the predicate refuses counts as not viewable and contributes no
 * field at all. Named devices are sorted by the name a person sees.
 */
export function buildApprovalDeviceList(
  pinnedIds: string[],
  orgId: string,
  orgName: string | null,
  rows: ReadonlyMap<string, PinnedDeviceRow>,
  canView: (device: PinnedDeviceRow) => boolean,
): AiApprovalDeviceList {
  const named: AiApprovalDeviceList['devices'] = [];
  let notViewable = 0;
  let notFound = 0;
  for (const id of pinnedIds) {
    const row = rows.get(id);
    if (!row || row.orgId !== orgId) notFound += 1;
    else if (!canView(row)) notViewable += 1;
    else named.push({ id: row.id, displayName: row.displayName, hostname: row.hostname });
  }
  const label = (d: { displayName: string | null; hostname: string }) => d.displayName?.trim() || d.hostname;
  named.sort((a, b) => label(a).localeCompare(label(b)));
  return { orgName, devices: named, total: pinnedIds.length, notViewable, notFound };
}

/** The devices and org names a page needs, in two reads (system scope, see the module comment). */
async function loadPinned(deviceIds: string[], orgIds: string[]) {
  const queryable = deviceIds.filter((id) => UUID_SHAPE.test(id));
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const deviceRows = queryable.length > 0
        ? await db
          .select({
            id: devices.id, orgId: devices.orgId, siteId: devices.siteId,
            hostname: devices.hostname, displayName: devices.displayName,
          })
          .from(devices)
          .where(inArray(devices.id, queryable))
        : [];
      const orgRows = orgIds.length > 0
        ? await db
          .select({ id: organizations.id, name: organizations.name })
          .from(organizations)
          .where(inArray(organizations.id, orgIds))
        : [];
      return {
        // `devices.id` comes back in Postgres' canonical lowercase, matching the normalised pin.
        devicesById: new Map(deviceRows.map((row) => [row.id.toLowerCase(), row])),
        orgNames: new Map(orgRows.map((row) => [row.id, row.name])),
      };
    }, 'approvals.removalDeviceList'),
  );
}

export interface RemovalApprovalEntry {
  key: string;
  toolName: string | null;
  args: unknown;
  /** The linked intent's org; an entry without one gets no list. */
  orgId: string | null;
}

/**
 * The device list of every removal approval on a page, read for APPROVER
 * `userId`: their live permissions for each row's org, resolved in the partner
 * that owns it (`getDeciderPermissionsForOrg`, the decide rules' source). A
 * device is named when that approver may access the org, holds `devices.read`
 * and may access the device's current site. Entries that are not removals are
 * absent from the result.
 */
export async function resolveApprovalDeviceLists(
  userId: string,
  entries: RemovalApprovalEntry[],
): Promise<Map<string, AiApprovalDeviceList>> {
  const removals = entries.flatMap((entry) => {
    const ids = entry.orgId ? removalPinnedDeviceIds(entry.toolName, entry.args) : null;
    return ids ? [{ key: entry.key, orgId: entry.orgId as string, ids }] : [];
  });
  if (removals.length === 0) return new Map();

  const orgIds = [...new Set(removals.map((r) => r.orgId))];
  const { devicesById, orgNames } = await loadPinned([...new Set(removals.flatMap((r) => r.ids))], orgIds);
  // Sequential: each resolution opens its own system context; a page rarely spans more than a few orgs.
  const permsByOrg = new Map<string, Awaited<ReturnType<typeof getDeciderPermissionsForOrg>>>();
  for (const orgId of orgIds) permsByOrg.set(orgId, await getDeciderPermissionsForOrg(userId, orgId));

  const out = new Map<string, AiApprovalDeviceList>();
  for (const { key, orgId, ids } of removals) {
    const perms = permsByOrg.get(orgId) ?? null;
    const mayRead = !!perms
      && canAccessOrg(perms, orgId)
      && hasPermission(perms, PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
    out.set(key, buildApprovalDeviceList(ids, orgId, orgNames.get(orgId) ?? null, devicesById,
      (device) => mayRead && canAccessSite(perms!, device.siteId)));
  }
  return out;
}

/** The slice of a chat caller's auth the card's list is cut to. */
export type DeviceListCallerReach = Pick<AuthContext, 'canAccessOrg' | 'allowedSiteIds' | 'allowedDeviceIds'>;

/**
 * The device list for the chat approval card, read for the chat CALLER (the
 * person the card is shown to): the org must be in their reach, and the
 * device's current site and id inside their site allowlist and exact-device
 * ceiling. Null for any call that is not a removal. Never fatal: a card is
 * presentation, so a failed read is reported and the card shows no list (the
 * approval itself is unaffected). The read runs in its own system-scoped
 * transaction (`runOutsideDbContext`), so a failure cannot poison an ambient
 * request transaction.
 */
export async function resolveCallerRemovalDeviceList(
  toolName: string,
  input: Record<string, unknown>,
  orgId: string | null,
  reach: DeviceListCallerReach,
): Promise<AiApprovalDeviceList | null> {
  const ids = orgId ? removalPinnedDeviceIds(toolName, input) : null;
  if (!ids || !orgId) return null;
  try {
    const { devicesById, orgNames } = await loadPinned(ids, [orgId]);
    const inSites = siteAccessCheck(reach.allowedSiteIds);
    const mayReadOrg = typeof reach.canAccessOrg === 'function' && reach.canAccessOrg(orgId);
    return buildApprovalDeviceList(ids, orgId, orgNames.get(orgId) ?? null, devicesById,
      (device) => mayReadOrg
        && inSites(device.siteId)
        && (!reach.allowedDeviceIds || reach.allowedDeviceIds.includes(device.id)));
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    console.error('[approvals] Failed to resolve the removal device list for the chat card:', err);
    return null;
  }
}
