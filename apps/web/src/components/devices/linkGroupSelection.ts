/**
 * Decide what a bulk "Link as VM host + guests" / "Link as multi-boot" action
 * should do with the current selection (#13493).
 *
 * Creating a group (`POST /devices/link-groups`) is refused with a 409 when any
 * selected device is already linked, so extending an existing group needs
 * `PATCH /devices/link-groups/:groupId` with `addDeviceIds` instead. The API
 * gives every added member of a vm_host group the `guest` role, so the group's
 * existing host stays the host — the selection never chooses a new one.
 */

/** `addDeviceIds` is `.max(10)` in the API's updateLinkGroupSchema. */
export const MAX_LINK_GROUP_ADD_PER_REQUEST = 10;

/** Mirrors `MAX_LINK_GROUP_SIZE` in apps/api/src/services/deviceLinkGroups.ts. */
export const MAX_LINK_GROUP_SIZE = 10;

export type LinkGroupKind = 'vm_host' | 'multiboot';

export interface LinkSelectionDevice {
  id: string;
  hostname: string;
  displayName?: string | null;
  linkGroupId?: string | null;
  linkGroupRole?: 'host' | 'guest' | null;
}

export type LinkSelectionErrorCode =
  /** Linked devices from two or more groups are selected. */
  | 'spans_groups'
  /** The one group the selection touches is of the other kind. */
  | 'kind_mismatch'
  /** Every selected device is already in the group. */
  | 'nothing_to_add'
  /** More unlinked devices than one PATCH accepts. */
  | 'too_many';

export type LinkSelectionPlan =
  | { action: 'create' }
  | { action: 'add'; groupId: string; addDeviceIds: string[] }
  /** `names` are the display names of the already-linked devices at issue. */
  | { action: 'error'; code: LinkSelectionErrorCode; names: string[] };

export function deviceLabel(d: Pick<LinkSelectionDevice, 'hostname' | 'displayName'>): string {
  return d.displayName || d.hostname;
}

export function planLinkSelection(
  selection: LinkSelectionDevice[],
  kind: LinkGroupKind,
): LinkSelectionPlan {
  const linked = selection.filter((d) => d.linkGroupId);
  if (linked.length === 0) return { action: 'create' };

  const groupIds = [...new Set(linked.map((d) => d.linkGroupId!))];
  if (groupIds.length > 1) {
    return { action: 'error', code: 'spans_groups', names: linked.map(deviceLabel) };
  }

  // Only vm_host members carry a role (#2308); multiboot members are peers.
  const existingKind: LinkGroupKind = linked.some((d) => d.linkGroupRole === 'host' || d.linkGroupRole === 'guest')
    ? 'vm_host'
    : 'multiboot';
  if (existingKind !== kind) {
    return { action: 'error', code: 'kind_mismatch', names: linked.map(deviceLabel) };
  }

  const addDeviceIds = selection.filter((d) => !d.linkGroupId).map((d) => d.id);
  if (addDeviceIds.length === 0) return { action: 'error', code: 'nothing_to_add', names: [] };
  if (addDeviceIds.length > MAX_LINK_GROUP_ADD_PER_REQUEST) {
    return { action: 'error', code: 'too_many', names: [] };
  }
  return { action: 'add', groupId: groupIds[0]!, addDeviceIds };
}

/** The PATCH that adds devices to an existing link group. */
export function addToLinkGroupInit(addDeviceIds: string[]): RequestInit {
  return {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ addDeviceIds }),
  };
}
