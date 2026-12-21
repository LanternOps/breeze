/**
 * The members of link groups the page alone cannot speak for (#14316). The
 * list groups linked devices within the page shown, so a filter or a page
 * boundary can leave out a group's other members:
 * - a multi-boot machine whose profiles on the page are all offline may have
 *   its active profile online, filtered out or on another page, so "all boot
 *   profiles of this machine are offline" needs the whole group;
 * - a guest VM whose host is not on the page can still name its host.
 * Those groups are read from `GET /devices/link-groups/:groupId`, which lists
 * the members the caller may read (organization and site checked on the
 * server). A group that cannot be read stays unknown, and the list then claims
 * nothing about it.
 */
import { useEffect, useMemo, useState } from 'react';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { fetchWithAuth } from '../../../stores/auth';

/** One member of a link group, as the list reads it. */
export interface LinkGroupMember {
  deviceId: string;
  hostname: string;
  displayName: string | null;
  status: string;
  /** 'host' | 'guest' in a VM host group; null for a multi-boot profile. */
  role: string | null;
}

export type LinkGroupMembers = ReadonlyMap<string, readonly LinkGroupMember[]>;

const NO_MEMBERS: LinkGroupMembers = new Map();
/** Group reads in flight at once. */
const READS_AT_ONCE = 4;

/**
 * The link groups of `rows` whose members the page does not settle: a VM
 * group with a guest on the page and no host, and, while multi-boot profiles
 * are grouped (`multiboot`), a multi-boot group with two or more profiles on
 * the page and none of them online.
 */
export function linkGroupsToRead(rows: readonly DeviceRow[], multiboot: boolean): string[] {
  const byGroup = new Map<string, DeviceRow[]>();
  for (const row of rows) {
    if (!row.linkGroupId) continue;
    byGroup.set(row.linkGroupId, [...(byGroup.get(row.linkGroupId) ?? []), row]);
  }
  const out: string[] = [];
  for (const [groupId, members] of byGroup) {
    const vm = members.some((m) => m.linkGroupRole === 'host' || m.linkGroupRole === 'guest');
    if (vm) {
      if (!members.some((m) => m.linkGroupRole === 'host') && members.some((m) => m.linkGroupRole === 'guest')) out.push(groupId);
      continue;
    }
    if (multiboot && members.length >= 2 && members.every((m) => m.status !== 'online')) out.push(groupId);
  }
  return out.sort();
}

/** True when no member of the group is online: the page's rows for members on it, the group's read for the rest. */
export function noMemberOnline(members: readonly LinkGroupMember[], pageRows: readonly DeviceRow[]): boolean {
  const onPage = new Map(pageRows.map((row) => [row.id, row.status]));
  return members.every((m) => (onPage.get(m.deviceId) ?? m.status) !== 'online');
}

function asMembers(body: unknown): LinkGroupMember[] | null {
  const list = (body as { members?: unknown } | null)?.members;
  if (!Array.isArray(list)) return null;
  return list.flatMap((m): LinkGroupMember[] => {
    const r = m as Record<string, unknown>;
    if (typeof r.deviceId !== 'string' || typeof r.status !== 'string') return [];
    return [
      {
        deviceId: r.deviceId,
        hostname: typeof r.hostname === 'string' ? r.hostname : '',
        displayName: typeof r.displayName === 'string' ? r.displayName : null,
        status: r.status,
        role: typeof r.role === 'string' ? r.role : null,
      },
    ];
  });
}

/**
 * Reads the members of each group in `groupIds`, again whenever `rows` (the
 * page) is read again, so the statuses are as fresh as the page. A group that
 * cannot be read is left out of the result.
 */
export function useLinkGroupMembers(groupIds: readonly string[], rows: readonly DeviceRow[] | null): LinkGroupMembers {
  const [members, setMembers] = useState<LinkGroupMembers>(NO_MEMBERS);
  const key = groupIds.join(',');
  const ids = useMemo(() => (key ? key.split(',') : []), [key]);
  useEffect(() => {
    if (ids.length === 0) {
      setMembers(NO_MEMBERS);
      return undefined;
    }
    const controller = new AbortController();
    const readGroup = async (groupId: string): Promise<[string, LinkGroupMember[]] | null> => {
      try {
        const res = await fetchWithAuth(`/devices/link-groups/${encodeURIComponent(groupId)}`, { signal: controller.signal });
        if (!res.ok) {
          console.warn(`[devices] link group ${groupId} could not be read (HTTP ${res.status}); its rows claim nothing about it`);
          return null;
        }
        const list = asMembers(await res.json());
        return list ? [groupId, list] : null;
      } catch (err) {
        if (!controller.signal.aborted) console.warn(`[devices] link group ${groupId} could not be read`, err);
        return null;
      }
    };
    // A few reads at a time, so a page with many such groups does not send them all at once.
    const results: Array<[string, LinkGroupMember[]] | null> = [];
    let next = 0;
    const worker = async () => {
      while (next < ids.length && !controller.signal.aborted) {
        const index = next++;
        results[index] = await readGroup(ids[index]!);
      }
    };
    void Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, ids.length) }, worker)).then(() => {
      if (controller.signal.aborted) return;
      setMembers(new Map(results.filter((r): r is [string, LinkGroupMember[]] => r != null)));
    });
    return () => controller.abort();
  }, [ids, rows]);
  return members;
}
