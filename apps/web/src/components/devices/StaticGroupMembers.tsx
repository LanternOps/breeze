import { useEffect, useId, useRef, useState, type DragEvent } from "react";
import { FolderInput } from "lucide-react";
import { useTranslation } from "react-i18next";
import { fetchWithAuth } from "@/stores/auth";
import { acquire } from "@/lib/fetchLimiter";
import { deviceDisplayLabel } from "@/lib/deviceDisplayLabel";
import { formatNumber } from "@/lib/i18n/format";
import { ActionMenu } from "../shared/ActionMenu";
import { EntityLink } from "../shared/EntityLink";
import { LoadErrorState, StateRegion, readBody, useRead } from "../shared/states";
import { DeviceMenuOnDemand } from "./DeviceMenu";
import { formatOsLabel } from "./formatOsLabel";
import type { DeviceRegistryActionId } from "./list/deviceActions";
import "../../lib/i18n";

/** The groups on this page change through Move, which reads them again. */
const NOT_BESIDE_MOVE: readonly DeviceRegistryActionId[] = ["add-to-group"];

const TEXT_BUTTON = "inline-flex min-h-6 items-center text-sm text-primary hover:underline pointer-coarse:min-h-11";

/** A group of so many members shows them without a press. */
const SHOWN_AT_ONCE = 5;
/** How many a press shows: each is a link and two menus, and a group can have hundreds. */
const STEP = 50;

export type GroupMember = {
  id: string;
  hostname?: string | null;
  displayName?: string | null;
  osType?: string | null;
};

/** Every member the caller may see, from the group's own endpoint. */
async function readMembers(groupId: string, signal: AbortSignal): Promise<GroupMember[]> {
  // A page can hold many groups; they take turns.
  const release = await acquire("device-group-members", undefined, signal);
  try {
    const body = await readBody<{ data?: Array<GroupMember & { deviceId: string }> }>(
      await fetchWithAuth(`/device-groups/${groupId}/devices`, { signal }),
    );
    // Without a list the answer says nothing about the group: not an empty group.
    if (!Array.isArray(body?.data)) throw new Error("The group's members came back without a list");
    return body.data.map(({ deviceId, hostname, displayName, osType }) => ({ id: deviceId, hostname, displayName, osType }));
  } finally {
    release();
  }
}

/**
 * The devices of a static group, each a link and each to be dragged to another
 * static group, moved from its menu, or acted on. More than a few are behind "Show members", a step at a time.
 * The page's own device read holds the first devices only: when members that are to be shown are missing from it,
 * the group says so and reads them itself. What is not shown is not read.
 */
export function StaticGroupMembers({
  groupId,
  deviceIds,
  count,
  known,
  knownSettled,
  draggable,
  onDragStart,
  onDragEnd,
  moveTargets,
  onMove,
  onRemoved,
  nameOrganization,
}: {
  groupId: string;
  deviceIds: string[];
  /** Groups of several organizations are listed: a device's questions and messages say whose it is. */
  nameOrganization?: boolean;
  /** How many devices the group has, as its count says. */
  count: number;
  /** The devices the page has read. */
  known: ReadonlyMap<string, GroupMember>;
  /** That read has ended, whether or not it worked. */
  knownSettled: boolean;
  draggable: boolean;
  onDragStart: (event: DragEvent, member: GroupMember) => void;
  onDragEnd: () => void;
  /** The groups a device can be moved to without dragging it. */
  moveTargets: ReadonlyArray<{ id: string; name: string }>;
  onMove: (member: GroupMember, targetGroupId: string) => void;
  /** A device's own menu took it out of the fleet. */
  onRemoved: () => void;
}) {
  const { t } = useTranslation("devices");
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const total = Math.max(count, deviceIds.length);
  const few = total <= SHOWN_AT_ONCE;
  const [open, setOpen] = useState(few);
  // Shown once, it stays so when a change brings the group over the limit.
  if (few && !open) setOpen(true);
  const [limit, setLimit] = useState(STEP);
  const wanted = open ? Math.min(limit, total) : 0;

  // The last answer stays for the devices it names while the group is read again after a change.
  const lastRead = useRef<ReadonlyMap<string, GroupMember>>(new Map());
  const memberOf = (id: string) => lastRead.current.get(id) ?? known.get(id);
  const incomplete = deviceIds.slice(0, wanted).filter(memberOf).length < wanted;
  // The ids are part of the key: a group whose members changed is read again. An answer for these ids stays in
  // force, also when every device that is shown is known by then: who it leaves out is no member.
  const key = `${groupId}:${deviceIds.join(",")}`;
  const answeredKey = useRef<string | null>(null);
  const read = useRead(knownSettled && (incomplete || answeredKey.current === key) ? key : null, async (_key, signal) => {
    const members = await readMembers(groupId, signal);
    return new Map(members.map((member) => [member.id, member]));
  },
    // The wait for a free slot counts too: every open group on the page asks, a few at a time.
    { timeoutMs: 60_000 });
  const answer = read.data;
  useEffect(() => {
    if (!answer) return;
    lastRead.current = answer;
    answeredKey.current = key;
  }, [answer, key]);

  // In the order of the group, and before an answer only from the places that are shown: a later one takes nobody
  // away who is a member. An answer for these ids decides who is a member.
  const ids = answer && new Set(deviceIds);
  const inOrder = answer && ids
    ? [...deviceIds.flatMap((id) => answer.get(id) ?? []), ...[...answer.values()].filter(({ id }) => !ids.has(id))]
    : deviceIds.slice(0, wanted).flatMap((id) => memberOf(id) ?? []);
  const members = inOrder.slice(0, wanted);
  // The group's number also counts devices this person may not see; the answer holds all that can be shown.
  const rest = (answer ? inOrder.length : total) - limit;
  const counts = { shown: formatNumber(members.length), formatted: formatNumber(total) };

  // The button goes with the last members, and while the next ones are read: the focus goes on to the first of
  // those that came, unless the person went elsewhere meanwhile.
  const focusFrom = useRef<number | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const link = focusFrom.current === null ? null : listRef.current?.children[focusFrom.current]?.querySelector("a");
    if (!link) return;
    focusFrom.current = null;
    const active = document.activeElement;
    if (!active || active === document.body || active === moreRef.current) link.focus();
  }, [members.length]);
  // Nothing came: the way on is to try again.
  const failed = Boolean(read.error);
  useEffect(() => {
    if (!failed || focusFrom.current === null) return;
    focusFrom.current = null;
    if (!document.activeElement || document.activeElement === document.body) {
      document.querySelector<HTMLElement>(`[data-testid="group-members-${groupId}-error"] button`)?.focus();
    }
  }, [failed, groupId]);

  if (total === 0) {
    return <p className="mt-3 text-xs text-muted-foreground">{t("deviceGroupsPage.dropDevicesHereOrAssignThem")}</p>;
  }
  return (
    <StateRegion label={t("deviceGroupsPage.devices")} className="mt-3 space-y-2">
      {!few && (
        <button
          type="button"
          data-testid={`group-members-toggle-${groupId}`}
          aria-expanded={open}
          aria-controls={members.length > 0 ? listId : undefined}
          onClick={() => {
            focusFrom.current = null;
            setOpen(!open);
            setLimit(STEP);
          }}
          className={TEXT_BUTTON}
        >
          {open ? t("partnerGroups.hideMembers") : t("deviceGroupsPage.members.show", { formatted: formatNumber(total) })}
        </button>
      )}
      {members.length > 0 && (
        <div id={listId} ref={listRef} className="flex max-h-60 flex-wrap gap-2 overflow-y-auto">
          {members.map((member) => (
            <div
              key={member.id}
              data-testid={`group-member-${groupId}-${member.id}`}
              draggable={draggable}
              onDragStart={(event) => onDragStart(event, member)}
              onDragEnd={onDragEnd}
              className="flex max-w-full cursor-grab items-center gap-2 rounded-full border bg-background px-3 text-xs text-muted-foreground transition hover:border-primary/40"
            >
              <EntityLink
                kind="device"
                id={member.id}
                name={deviceDisplayLabel(member.displayName, member.hostname, member.id)}
                className="font-medium"
              />
              {member.osType && <span className="shrink-0">{formatOsLabel(member.osType, null)}</span>}
              {moveTargets.length > 0 && (
                <ActionMenu
                  label={t("deviceGroupsPage.move.menuLabel", { device: deviceDisplayLabel(member.displayName, member.hostname, member.id) })}
                  testId={`group-member-move-${groupId}-${member.id}`}
                  trigger={<FolderInput className="h-4 w-4" aria-hidden="true" />}
                  triggerClassName="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition hover:bg-muted pointer-coarse:h-11 pointer-coarse:w-11"
                  items={moveTargets.map((target) => ({
                    id: target.id,
                    label: target.name,
                    disabled: !draggable,
                    onSelect: () => onMove(member, target.id),
                  }))}
                />
              )}
              <DeviceMenuOnDemand
                deviceId={member.id}
                name={deviceDisplayLabel(member.displayName, member.hostname, member.id)}
                testId={`group-member-actions-${groupId}-${member.id}`}
                leaveOut={NOT_BESIDE_MOVE}
                nameOrganization={nameOrganization}
                onRead={(device) => { if (!device || device.status === "decommissioned") onRemoved(); }}
              />
            </div>
          ))}
        </div>
      )}
      {open && (read.error ? (
        <LoadErrorState
          error={read.error}
          onRetry={read.reload}
          title={t("deviceGroupsPage.members.loadFailed", { count: total, ...counts })}
          size="sm"
          testId={`group-members-${groupId}-error`}
        />
      ) : members.length < total && (
        <p role="status" className="text-xs text-muted-foreground">
          {answer || !incomplete
            ? t("deviceGroupsPage.members.showing", { count: total, ...counts })
            : t("deviceGroupsPage.members.readingRest", { count: total, ...counts })}
        </p>
      ))}
      {open && rest > 0 && members.length === limit && (
        <button
          ref={moreRef}
          type="button"
          data-testid={`group-members-more-${groupId}`}
          onClick={() => {
            focusFrom.current = limit;
            setLimit(limit + STEP);
          }}
          className={TEXT_BUTTON}
        >
          {t("deviceGroupsPage.members.showMore", { formatted: formatNumber(Math.min(STEP, rest)) })}
        </button>
      )}
    </StateRegion>
  );
}
