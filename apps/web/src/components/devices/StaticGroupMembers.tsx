import type { DragEvent } from "react";
import { FolderInput } from "lucide-react";
import { useTranslation } from "react-i18next";
import { fetchWithAuth } from "@/stores/auth";
import { acquire } from "@/lib/fetchLimiter";
import { deviceDisplayLabel } from "@/lib/deviceDisplayLabel";
import { ActionMenu } from "../shared/ActionMenu";
import { EntityLink } from "../shared/EntityLink";
import { LoadErrorState, StateRegion, readBody, useRead } from "../shared/states";
import { DeviceMenuOnDemand } from "./DeviceMenu";
import { formatOsLabel } from "./formatOsLabel";
import type { DeviceRegistryActionId } from "./list/deviceActions";
import "../../lib/i18n";

/** The groups on this page change through Move, which reads them again. */
const NOT_BESIDE_MOVE: readonly DeviceRegistryActionId[] = ["add-to-group"];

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
 * static group, moved from its menu, or acted on. The page's own device read holds the first devices only: when
 * members are missing from it, the group says so and reads them itself.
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
  const total = Math.max(count, deviceIds.length);
  const knownMembers = deviceIds.map((id) => known.get(id)).filter((member): member is GroupMember => Boolean(member));
  const incomplete = knownMembers.length < total;
  // The ids are part of the key: a group whose members changed is read again.
  const read = useRead(knownSettled && incomplete ? `${groupId}:${deviceIds.join(",")}` : null, (_key, signal) => readMembers(groupId, signal),
    // The wait for a free slot counts too: every group on the page asks, a few at a time.
    { timeoutMs: 60_000 });
  const members = read.data ?? knownMembers;

  if (total === 0) {
    return <p className="mt-3 text-xs text-muted-foreground">{t("deviceGroupsPage.dropDevicesHereOrAssignThem")}</p>;
  }
  return (
    <StateRegion label={t("deviceGroupsPage.devices")} className="mt-3 space-y-2">
      {members.length > 0 && (
        <div className="flex max-h-60 flex-wrap gap-2 overflow-y-auto">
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
      {read.error ? (
        <LoadErrorState
          error={read.error}
          onRetry={read.reload}
          title={t("deviceGroupsPage.members.loadFailed", { shown: members.length, count: total })}
          size="sm"
          testId={`group-members-${groupId}-error`}
        />
      ) : members.length < total && (
        <p role="status" className="text-xs text-muted-foreground">
          {read.data
            ? t("deviceGroupsPage.members.showing", { shown: members.length, count: total })
            : t("deviceGroupsPage.members.readingRest", { shown: members.length, count: total })}
        </p>
      )}
    </StateRegion>
  );
}
