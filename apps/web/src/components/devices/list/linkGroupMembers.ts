/**
 * The members of link groups the page alone cannot speak for (#14316). The
 * list groups linked devices within the page shown, so a filter or a page
 * boundary can leave out a group's other members:
 * - a multi-boot machine whose profiles on the page are all offline may have
 *   its active profile online, filtered out or on another page, so marking the
 *   machine offline needs the whole group;
 * - a guest VM whose host is not on the page can still name its host.
 * Those groups are read from `GET /devices/link-groups/:groupId`, which lists
 * the members the caller may read (organization and site checked on the
 * server). A group that cannot be read, or whose answer is not a list of whole
 * members, stays unknown, and the list then claims nothing about it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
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
 * How long one group read may take, its body included: `fetchWithAuth`'s own
 * default, which it leaves out when the caller passes a signal.
 */
const READ_TIMEOUT_MS = 30_000;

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

/** The members of an answer; null when it has none, or any of them is malformed. */
function asMembers(body: unknown): LinkGroupMember[] | null {
  const list = (body as { members?: unknown } | null)?.members;
  if (!Array.isArray(list) || list.length === 0) return null;
  const out: LinkGroupMember[] = [];
  for (const m of list) {
    const r = (m ?? {}) as Record<string, unknown>;
    if (typeof r.deviceId !== 'string' || typeof r.status !== 'string' || typeof r.hostname !== 'string') return null;
    out.push({
      deviceId: r.deviceId,
      hostname: r.hostname,
      displayName: typeof r.displayName === 'string' ? r.displayName : null,
      status: r.status,
      role: typeof r.role === 'string' ? r.role : null,
    });
  }
  return out;
}

async function readGroup(groupId: string, signal: AbortSignal): Promise<LinkGroupMember[]> {
  const res = await fetchWithAuth(`/devices/link-groups/${encodeURIComponent(groupId)}`, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const members = asMembers(await res.json());
  if (!members) throw new Error('the answer is not a list of members');
  return members;
}

/** The members with this device's status changed; the same array when it is no member, or has that status. */
function withStatus(members: readonly LinkGroupMember[], deviceId: string, status: string): readonly LinkGroupMember[] {
  if (!members.some((m) => m.deviceId === deviceId && m.status !== status)) return members;
  return members.map((m) => (m.deviceId === deviceId ? { ...m, status } : m));
}

interface GroupRead {
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  /** Statuses heard since the read was sent, by device id. */
  heard: Map<string, string>;
}

interface GroupReader {
  /** The groups to know now: a new one is read, one no longer asked for is dropped, the rest are left alone. */
  want(groupIds: readonly string[]): void;
  /** A device's status changed: newer than the answer of any read in flight. */
  heard(deviceId: string, status: string): void;
  stop(): void;
}

/**
 * Reads groups a few at a time, so a page with many of them does not send all
 * at once. `onRead` gets each answer as it lands, null for a group that could
 * not be read (logged here); nothing for a dropped group or after `stop`.
 */
function groupReader(onRead: (groupId: string, members: readonly LinkGroupMember[] | null) => void): GroupReader {
  const asked = new Set<string>();
  let queue: string[] = [];
  const inFlight = new Map<string, GroupRead>();

  const drop = (groupId: string) => {
    asked.delete(groupId);
    queue = queue.filter((id) => id !== groupId);
    const read = inFlight.get(groupId);
    if (!read) return;
    inFlight.delete(groupId);
    clearTimeout(read.timer);
    read.controller.abort();
  };

  const pump = () => {
    while (inFlight.size < READS_AT_ONCE && queue.length > 0) {
      const groupId = queue.shift()!;
      const controller = new AbortController();
      // Given up at once, also when the request is still waiting for something that ignores the signal.
      const timer = setTimeout(() => {
        const timedOut = new DOMException(`Request timed out after ${READ_TIMEOUT_MS / 1000}s`, 'TimeoutError');
        land(null, timedOut);
        controller.abort(timedOut);
      }, READ_TIMEOUT_MS);
      const read: GroupRead = { controller, timer, heard: new Map() };
      inFlight.set(groupId, read);
      const land = (members: LinkGroupMember[] | null, err?: unknown) => {
        if (inFlight.get(groupId) !== read) return;
        inFlight.delete(groupId);
        clearTimeout(timer);
        if (!members) console.warn(`[devices] link group ${groupId} could not be read; its rows claim nothing about it`, err);
        let current: readonly LinkGroupMember[] | null = members;
        if (current) for (const [deviceId, status] of read.heard) current = withStatus(current, deviceId, status);
        onRead(groupId, current);
        pump();
      };
      readGroup(groupId, controller.signal).then(
        (members) => land(members),
        (err: unknown) => land(null, err),
      );
    }
  };

  return {
    want(groupIds) {
      const wanted = new Set(groupIds);
      for (const id of [...asked]) if (!wanted.has(id)) drop(id);
      for (const id of wanted) {
        if (asked.has(id)) continue;
        asked.add(id);
        queue.push(id);
      }
      pump();
    },
    heard(deviceId, status) {
      for (const read of inFlight.values()) read.heard.set(deviceId, status);
    },
    stop() {
      for (const id of [...asked]) drop(id);
    },
  };
}

/**
 * The members of each group in `groupIds`, as each read lands. All are read
 * again whenever `rows` (the page) is read again, so the statuses are as fresh
 * as the page; until then the last answer stands, and a read that fails takes
 * it away. A change of `groupIds` alone (a live status event) reads only the
 * groups that are new, and forgets those that left. `onStatus` takes every
 * live status event: a member off the page is known here only, so its change
 * is applied to the answers held and to those on their way.
 */
export function useLinkGroupMembers(
  groupIds: readonly string[],
  rows: readonly DeviceRow[] | null,
): { members: LinkGroupMembers; onStatus(deviceId: string, status: string): void } {
  const [members, setMembers] = useState<LinkGroupMembers>(NO_MEMBERS);
  const reader = useRef<GroupReader | null>(null);
  const key = groupIds.join(',');

  // Before the effect that asks: a page read again starts with a reader that has read nothing.
  useEffect(() => {
    const own = groupReader((groupId, list) =>
      setMembers((prev) => {
        if (!list && !prev.has(groupId)) return prev;
        const next = new Map(prev);
        if (list) next.set(groupId, list);
        else next.delete(groupId);
        return next;
      }),
    );
    reader.current = own;
    return () => own.stop();
  }, [rows]);

  useEffect(() => {
    const ids = key ? key.split(',') : [];
    setMembers((prev) => ([...prev.keys()].every((id) => ids.includes(id)) ? prev : new Map([...prev].filter(([id]) => ids.includes(id)))));
    reader.current?.want(ids);
  }, [key, rows]);

  const onStatus = useCallback((deviceId: string, status: string) => {
    reader.current?.heard(deviceId, status);
    setMembers((prev) => {
      let next: Map<string, readonly LinkGroupMember[]> | null = null;
      for (const [groupId, list] of prev) {
        const changed = withStatus(list, deviceId, status);
        if (changed !== list) (next ??= new Map(prev)).set(groupId, changed);
      }
      return next ?? prev;
    });
  }, []);

  return { members, onStatus };
}
