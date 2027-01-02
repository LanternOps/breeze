/**
 * Link groups on the device list, as the earlier list drew them. Within the
 * page shown, `groupLinkedDevices` (linkedDevices.ts) decides the groups; this
 * file lays them out through `ObjectList.arrangeRows`.
 *
 * VM hosts (#14460, #2308): the guest VMs of a host are drawn directly under
 * their host, which keeps its sorted place. The host carries the
 * expand/collapse control and the guest count; guests carry the nesting mark;
 * host and guests carry the group's left edge. A collapsed host leaves its
 * guests out and shows one "N guest VMs hidden" line in their place.
 *
 * On the Devices lists a host also says how many of its guests are not among
 * the page's rows (#14585): the server sends the host's whole number of guests
 * (`vmGuestTotal`), and a small link beside the toggle opens the full list, its
 * Linked Profiles tab. A host with none of its guests on the page has the link
 * and no toggle. The guests may be on another page or filtered out, so the link
 * claims neither.
 *
 * Multi-boot machines (#14464, #2138), while "Collapse linked inactive
 * profiles" is on (Appearance, default on):
 * - exactly one profile online: it leads, in its sorted place; its offline
 *   profiles are folded into "expected offline" lines under it. The line, and
 *   a toggle on the active profile, unfold them into rows under it.
 * - no profile on the page online: the profiles are drawn one after another, at
 *   the first one's place; the group's left edge and a mark come with the read
 *   of the link group, below.
 * - two or more online: plain rows, as before.
 * With the setting off, the profiles are plain rows in the server's order.
 *
 * The grid (#14506) draws the same VM host toggle and "N hidden" line around
 * the host's card, with the same collapsed state, so a host collapsed in one
 * view is collapsed in the other. It never folds multi-boot profiles.
 *
 * A group whose members are on different pages is drawn ungrouped. What the
 * page alone cannot tell is read from the link group (#14316,
 * `linkGroupMembers.ts`): an all-offline group is marked only when no profile
 * the read returns is online, also one filtered out or on another page; a guest
 * whose host is not on the page names its host. The rows and their order come
 * from the page alone, so a read that lands, fails or runs again never moves a
 * row under the pointer: it only adds or takes away a mark.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, CornerDownRight, Link2 } from 'lucide-react';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { readLinkedProfileCollapsePreference, subscribeLinkedProfileCollapse } from '../../../lib/appearance';
import { formatLastSeen } from '../../../lib/formatTime';
import type { ArrangedRow } from '../../shared/list/types';
import { groupLinkedDevices } from '../linkedDevices';
import { linkGroupsToRead, noMemberOnline, useLinkGroupMembers, type LinkGroupMember, type LinkGroupMembers } from './linkGroupMembers';
import { OSIcon } from '../osIcons';
import { formatDeviceOsVersion } from '../osDisplay';

function rowLabel(row: DeviceRow): string {
  return row.displayName || row.hostname;
}

function toggled(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** One device of the page, in drawing order, with its place in a link group. */
export type LinkGroupEntry =
  | { kind: 'plain'; row: DeviceRow }
  /** `guestCount`: its guests on the page, drawn or collapsed. `missing`: its guests that are not (#14585). */
  | { kind: 'vmHost'; row: DeviceRow; groupId: string; guestCount: number; missing: number }
  /** A host with guests, none of them on the page (#14585). */
  | { kind: 'vmHostAlone'; row: DeviceRow; missing: number }
  | { kind: 'vmGuest'; row: DeviceRow; groupId: string; lead: DeviceRow }
  /** A guest whose host is not on the page (#14316): drawn in its place, naming the host once it is known. */
  | { kind: 'vmGuestOf'; row: DeviceRow; host: LinkGroupMember | null }
  /** The active profile, with the expected offline profiles that follow it. */
  | { kind: 'profileLead'; row: DeviceRow; groupId: string; folded: DeviceRow[] }
  /** An expected offline profile of an active one. */
  | { kind: 'profile'; row: DeviceRow; groupId: string; lead: DeviceRow }
  /** A profile of a group with none online on the page; `lead` is its first (null for that one). `marked`: the read bears it out. */
  | { kind: 'offlineProfile'; row: DeviceRow; lead: DeviceRow | null; marked: boolean };

/**
 * The page in drawing order, every member of a group next to the others.
 * `collapseProfiles` is the "Collapse linked inactive profiles" setting: off,
 * multi-boot profiles are plain rows. `members` holds the link groups read
 * because the page does not settle them (`linkGroupsToRead`). `countMissing`:
 * a VM host counts its guests that are not on the page (#14585).
 */
export function planLinkGroups(
  rows: DeviceRow[],
  collapseProfiles: boolean,
  members: LinkGroupMembers = new Map(),
  countMissing = false,
): LinkGroupEntry[] {
  // The total is absent on a static list and from an older server: nothing is claimed then.
  const missingGuests = (host: DeviceRow, onPage: number) =>
    countMissing ? Math.max(0, (host.vmGuestTotal ?? 0) - onPage) : 0;
  const plan = groupLinkedDevices(rows, collapseProfiles);
  const hostByGroup = new Map<string, DeviceRow>();
  for (const r of plan) if (r.vmRole === 'host' && r.vmGroupId) hostByGroup.set(r.vmGroupId, r.device);
  // The profiles of each all-offline group on this page, in page order.
  const offlineByGroup = new Map<string, DeviceRow[]>();
  for (const r of plan) {
    const groupId = r.device.linkGroupId;
    if (!r.offlineGroup || !groupId) continue;
    offlineByGroup.set(groupId, [...(offlineByGroup.get(groupId) ?? []), r.device]);
  }

  const out: LinkGroupEntry[] = [];
  const placed = new Set<string>();
  for (const r of plan) {
    const { device } = r;
    const groupId = device.linkGroupId;
    const host = r.vmGroupId ? hostByGroup.get(r.vmGroupId) : undefined;
    if (r.vmRole && r.vmGroupId && host) {
      out.push(
        r.vmRole === 'host'
          ? {
              kind: 'vmHost',
              row: device,
              groupId: r.vmGroupId,
              guestCount: r.vmGuestCount ?? 0,
              missing: missingGuests(device, r.vmGuestCount ?? 0),
            }
          : { kind: 'vmGuest', row: device, groupId: r.vmGroupId, lead: host },
      );
      continue;
    }
    if (groupId && r.inactiveSiblings.length > 0) {
      out.push({ kind: 'profileLead', row: device, groupId, folded: r.inactiveSiblings });
      for (const sibling of r.inactiveSiblings) {
        out.push({ kind: 'profile', row: sibling, groupId, lead: device });
      }
      continue;
    }
    if (groupId && r.offlineGroup) {
      if (placed.has(device.id)) continue;
      // Marked only when it holds beyond the page; drawn together either way.
      const group = members.get(groupId);
      const marked = group !== undefined && noMemberOnline(group, rows);
      out.push({ kind: 'offlineProfile', row: device, lead: null, marked });
      for (const member of offlineByGroup.get(groupId) ?? []) {
        if (member.id === device.id) continue;
        placed.add(member.id);
        out.push({ kind: 'offlineProfile', row: member, lead: device, marked });
      }
      continue;
    }
    if (groupId && device.linkGroupRole === 'guest') {
      out.push({ kind: 'vmGuestOf', row: device, host: members.get(groupId)?.find((m) => m.role === 'host') ?? null });
      continue;
    }
    const missing = device.linkGroupRole === 'host' ? missingGuests(device, 0) : 0;
    out.push(missing > 0 ? { kind: 'vmHostAlone', row: device, missing } : { kind: 'plain', row: device });
  }
  return out;
}

/** What the grid draws above and below one device's card. */
export interface GridParts {
  /** The VM host toggle and its missing guests, or the caption naming a grouped device's lead. */
  above?: ReactNode;
  /** A collapsed VM host's "N hidden" line. */
  below?: ReactNode;
}

export interface LinkGroupLayout {
  /** The device list's `arrangeRows`. */
  arrangeRows(rows: DeviceRow[]): ArrangedRow<DeviceRow>[];
  /**
   * For the grid, by device id, from the page `arrangeRows` last laid out:
   * the grid is handed only the drawn rows, which no longer show how many
   * guests a collapsed host has.
   */
  gridParts(deviceId: string): GridParts | undefined;
  /** How many rows of the page `arrangeRows` last left out (collapsed guests, folded profiles). */
  hiddenCount(): number;
  /** Takes each live status event, on the page or not: a linked device off the page may take a mark away. */
  onStatus(deviceId: string, status: string): void;
}

/**
 * The lead of a row whose link group is not known (yet): empty, but there, so
 * the name beside it is not drawn anew, losing the keyboard, when a read lands.
 */
const NO_LEAD = <></>;

/**
 * Collapsed VM hosts and expanded multi-boot machines are remembered for this
 * visit only, keyed by link group: every host starts expanded, every
 * multi-boot machine folded. The table, the cards and the grid share that
 * state, so switching views keeps it. With `grid` multi-boot profiles are
 * never folded: the grid draws no multi-boot toggle, it only orders them.
 */
export function useLinkGroupLayout({
  testId,
  grid,
  multiboot = false,
  rows = null,
  liveRow,
}: {
  testId: string;
  /** The grid view is shown (the list was handed a `gridCard`). */
  grid: boolean;
  /**
   * On for the Devices lists. Off (the default): multi-boot profiles are plain
   * rows whatever the setting says, and no VM host counts its missing guests.
   */
  multiboot?: boolean;
  /** The page as last read: reading it again reads its link groups again (#14316). */
  rows?: readonly DeviceRow[] | null;
  /** The live changes drawn over `rows`: a group they leave with no profile online is read too. */
  liveRow?: (row: DeviceRow) => DeviceRow;
}): LinkGroupLayout {
  const { t } = useTranslation('devices');
  const [collapseSetting, setCollapseSetting] = useState(() => readLinkedProfileCollapsePreference() === 'on');
  useEffect(() => subscribeLinkedProfileCollapse((value) => setCollapseSetting(value === 'on')), []);
  const collapseProfiles = multiboot && collapseSetting;
  const [collapsedHosts, setCollapsedHosts] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedProfiles, setExpandedProfiles] = useState<ReadonlySet<string>>(() => new Set());
  const toggleHost = useCallback((groupId: string) => setCollapsedHosts((prev) => toggled(prev, groupId)), []);
  const toggleProfiles = useCallback((groupId: string) => setExpandedProfiles((prev) => toggled(prev, groupId)), []);
  const gridPartsRef = useRef<ReadonlyMap<string, GridParts>>(new Map());
  const hiddenRef = useRef(0);
  const toRead = useMemo(
    // The grid draws no offline mark, so there only a guest's host is worth a read.
    () => linkGroupsToRead(liveRow ? (rows ?? []).map(liveRow) : (rows ?? []), collapseProfiles && !grid),
    [rows, liveRow, collapseProfiles, grid],
  );
  const { members, onStatus } = useLinkGroupMembers(toRead, rows);

  const arrangeRows = useCallback(
    (rows: DeviceRow[]): ArrangedRow<DeviceRow>[] => {
      /** Expands from the line, then gives the keyboard the toggle in the same layout (table, cards or grid). */
      const expandFromLine = (event: MouseEvent<HTMLElement>, toggleTestId: string, expand: () => void) => {
        const toggle = event.currentTarget
          .closest(`table, ul, [data-testid="${testId}-grid"]`)
          ?.querySelector<HTMLElement>(`[data-testid="${toggleTestId}"]`);
        expand();
        if (toggle) requestAnimationFrame(() => toggle.focus());
      };
      const offlineMark = (row: DeviceRow) => {
        const title = t('deviceListV2.multiboot.allOffline');
        return (
          <span
            className="inline-flex items-center text-muted-foreground"
            title={title}
            data-testid={`${testId}-multiboot-offline-${row.id}`}
          >
            <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="sr-only">{title}</span>
          </span>
        );
      };

      /** "+3 not on this page" on a VM host, to the full list of its guests (#14585). */
      const missingLink = (row: DeviceRow, missing: number) => {
        const label = t('deviceListV2.vmHost.fullList', { count: row.vmGuestTotal ?? missing, host: rowLabel(row) });
        return (
          <a
            href={`/devices/${row.id}#linked-profiles`}
            title={label}
            aria-label={label}
            // On a phone card a long translation is cut, not the host's name.
            className="inline-block max-w-[7.5rem] truncate rounded px-1 text-xs font-normal text-muted-foreground hover:text-foreground hover:underline sm:max-w-none"
            data-testid={`${testId}-vm-missing-${row.id}`}
          >
            {t('deviceListV2.vmHost.missing', { count: missing })}
          </a>
        );
      };

      /** The grid's caption over a grouped device that follows its group's lead: one line, whatever the name's length. */
      const gridCaption = (row: DeviceRow, leadName: string, vm: boolean) => {
        const text = vm
          ? t('deviceListV2.vmHost.guestOf', { host: leadName })
          : t('deviceListV2.multiboot.profileOf', { name: leadName });
        const Icon = vm ? CornerDownRight : Link2;
        return (
          <p
            className="flex h-4 items-center gap-1 text-xs text-muted-foreground"
            title={text}
            data-testid={`${testId}-grid-${vm ? 'vm-guest' : 'multiboot-member'}-${row.id}`}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="line-clamp-1 min-w-0 break-all">{text}</span>
          </p>
        );
      };

      const out: ArrangedRow<DeviceRow>[] = [];
      const parts = new Map<string, GridParts>();
      for (const entry of planLinkGroups(rows, collapseProfiles, members, multiboot)) {
        const { row } = entry;
        switch (entry.kind) {
          case 'plain':
            out.push({ row });
            break;
          case 'vmGuest': {
            if (collapsedHosts.has(entry.groupId)) break;
            if (grid) parts.set(row.id, { above: gridCaption(row, rowLabel(entry.lead), true) });
            const guestOf = t('deviceListV2.vmHost.guestOf', { host: rowLabel(entry.lead) });
            out.push({
              row,
              grouped: true,
              lead: (
                <span
                  className="inline-flex items-center pl-3 text-muted-foreground"
                  title={guestOf}
                  data-testid={`${testId}-vm-guest-${row.id}`}
                >
                  <CornerDownRight className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="sr-only">{guestOf}</span>
                </span>
              ),
            });
            break;
          }
          case 'vmGuestOf': {
            // The host is filtered out or on another page: named here, not drawn.
            if (!entry.host) {
              // Unknown yet, or unreadable. The grid keeps the caption's line, so the name moves no card.
              if (grid) parts.set(row.id, { above: <p className="h-4" aria-hidden="true" /> });
              out.push({ row, lead: NO_LEAD });
              break;
            }
            const hostName = entry.host.displayName || entry.host.hostname;
            if (grid) parts.set(row.id, { above: gridCaption(row, hostName, true) });
            const guestOf = t('deviceListV2.vmHost.guestOf', { host: hostName });
            out.push({
              row,
              lead: (
                <span
                  className="inline-flex max-w-[12rem] items-center gap-1 text-xs text-muted-foreground"
                  title={guestOf}
                  data-testid={`${testId}-vm-guest-of-${row.id}`}
                >
                  <CornerDownRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate" aria-hidden="true">
                    {hostName}
                  </span>
                  <span className="sr-only">{guestOf}</span>
                </span>
              ),
            });
            break;
          }
          case 'vmHostAlone': {
            // No guest here to collapse, so no toggle, also when the host was collapsed on an earlier page.
            const link = missingLink(row, entry.missing);
            out.push({ row, lead: link });
            if (grid) parts.set(row.id, { above: <div className="flex items-center">{link}</div> });
            break;
          }
          case 'vmHost': {
            const { groupId, guestCount: count, missing } = entry;
            const closed = collapsedHosts.has(groupId);
            const name = rowLabel(row);
            const toggleTestId = `${testId}-vm-toggle-${row.id}`;
            const toggle = (
              <button
                type="button"
                data-print="keep"
                aria-expanded={!closed}
                aria-label={
                  closed
                    ? t('deviceListV2.vmHost.show', { count, host: name })
                    : t('deviceListV2.vmHost.hide', { count, host: name })
                }
                title={t('deviceListV2.vmHost.hostTitle', { count })}
                onClick={() => toggleHost(groupId)}
                className="inline-flex h-6 items-center gap-0.5 rounded px-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                data-testid={toggleTestId}
              >
                {closed ? (
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span className="tabular-nums" aria-hidden="true">
                  {count}
                </span>
              </button>
            );
            const lead =
              missing > 0 ? (
                <>
                  {toggle}
                  {missingLink(row, missing)}
                </>
              ) : (
                toggle
              );
            const hiddenLine = closed ? (
              <button
                type="button"
                data-print="keep"
                // The line goes away on expand: focus moves to the host's toggle.
                onClick={(event) => expandFromLine(event, toggleTestId, () => toggleHost(groupId))}
                className="inline-flex items-center gap-1.5 pl-6 text-xs text-muted-foreground hover:text-foreground hover:underline"
                data-testid={`${testId}-vm-expand-${row.id}`}
              >
                <CornerDownRight className="h-3.5 w-3.5" aria-hidden="true" />
                {t('deviceListV2.vmHost.hidden', { count })}
              </button>
            ) : undefined;
            out.push({ row, grouped: true, lead, after: hiddenLine });
            // Outside the card, so a click on either never reaches the card's own.
            if (grid) parts.set(row.id, { above: <div className="flex items-center">{lead}</div>, below: hiddenLine });
            break;
          }
          case 'profileLead': {
            const { groupId, folded } = entry;
            const closed = !grid && !expandedProfiles.has(groupId);
            const count = folded.length;
            const name = rowLabel(row);
            const toggleTestId = `${testId}-multiboot-toggle-${row.id}`;
            out.push({
              row,
              grouped: true,
              lead: (
                <button
                  type="button"
                  aria-expanded={!closed}
                  aria-label={
                    closed
                      ? t('deviceListV2.multiboot.show', { count, name })
                      : t('deviceListV2.multiboot.hide', { count, name })
                  }
                  title={t('deviceListV2.multiboot.leadTitle', { count })}
                  onClick={() => toggleProfiles(groupId)}
                  className="inline-flex h-6 items-center gap-0.5 rounded px-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                  data-testid={toggleTestId}
                >
                  {closed ? (
                    <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              ),
              after: closed ? (
                <button
                  type="button"
                  aria-expanded={false}
                  title={t('deviceListV2.multiboot.show', { count, name })}
                  // The line goes away on expand: focus moves to the active profile's toggle.
                  onClick={(event) => expandFromLine(event, toggleTestId, () => toggleProfiles(groupId))}
                  className="flex w-full flex-col items-start gap-1 pl-7 text-left text-xs text-muted-foreground hover:text-foreground"
                  data-testid={`${testId}-multiboot-expand-${row.id}`}
                >
                  <span className="sr-only">{t('deviceListV2.multiboot.show', { count, name })}</span>
                  {folded.map((profile) => (
                    <span
                      key={profile.id}
                      className="flex flex-wrap items-center gap-x-3 gap-y-0.5"
                      data-testid={`${testId}-multiboot-folded-${profile.id}`}
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <OSIcon os={(profile.os ?? '') as 'windows' | 'macos' | 'linux'} className="h-3.5 w-3.5" />
                        <span className="font-medium">
                          {formatDeviceOsVersion(profile.os, profile.osVersion) || profile.hostname}
                        </span>
                        <span>{t('deviceListV2.multiboot.inactive')}</span>
                      </span>
                      <span className="inline-flex items-center whitespace-nowrap rounded-full border px-1.5 py-px text-[11px] font-medium">
                        {t('deviceListV2.multiboot.expectedOffline')}
                      </span>
                      {profile.lastSeenAt && (
                        <span>
                          {t('deviceListV2.multiboot.lastSeen', { time: formatLastSeen(profile.lastSeenAt) })}
                        </span>
                      )}
                      {profile.agentVersion && (
                        <span>{t('deviceListV2.multiboot.agentVersion', { version: profile.agentVersion })}</span>
                      )}
                    </span>
                  ))}
                </button>
              ) : undefined,
            });
            break;
          }
          case 'offlineProfile':
            if (grid && entry.lead) parts.set(row.id, { above: gridCaption(row, rowLabel(entry.lead), false) });
            out.push(entry.marked ? { row, grouped: true, lead: offlineMark(row) } : { row, lead: NO_LEAD });
            break;
          case 'profile': {
            if (grid) parts.set(row.id, { above: gridCaption(row, rowLabel(entry.lead), false) });
            if (!grid && !expandedProfiles.has(entry.groupId)) break;
            const profileOf = t('deviceListV2.multiboot.profileOf', { name: rowLabel(entry.lead) });
            out.push({
              row,
              grouped: true,
              lead: (
                <span
                  className="inline-flex items-center pl-3 text-muted-foreground"
                  title={profileOf}
                  data-testid={`${testId}-multiboot-member-${row.id}`}
                >
                  <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="sr-only">{profileOf}</span>
                </span>
              ),
            });
            break;
          }
        }
      }
      if (grid) gridPartsRef.current = parts;
      hiddenRef.current = rows.length - out.length;
      return out;
    },
    [collapseProfiles, collapsedHosts, expandedProfiles, grid, members, multiboot, t, testId, toggleHost, toggleProfiles],
  );

  const gridParts = useCallback((deviceId: string) => gridPartsRef.current.get(deviceId), []);
  const hiddenCount = useCallback(() => hiddenRef.current, []);

  return { arrangeRows, gridParts, hiddenCount, onStatus };
}
