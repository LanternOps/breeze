import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link2, Link2Off, Plus } from "lucide-react";
import { useDialogReturnFocus } from "@/hooks/useDialogReturnFocus";
import { useRecordFetch } from "@/hooks/useRecordOrg";
import { usePermissions } from "../../lib/permissions";
import { runAction, handleActionError } from "../../lib/runAction";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import LinkGroupAddMemberDialog from "./LinkGroupAddMemberDialog";
import {
  addToLinkGroupInit,
  MAX_LINK_GROUP_ADD_PER_REQUEST,
  MAX_LINK_GROUP_SIZE,
} from "./linkGroupSelection";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import { LinkedProfilesList } from "./LinkedProfilesList";
import { LinkGroupName } from "./LinkGroupName";
import {
  linkedProfileRow,
  orderedMembers,
  type LinkedProfile,
  type LinkGroupSummary,
} from "./linkedProfileRows";

export type { LinkedProfile } from "./linkedProfileRows";

interface LinkGroupResponse {
  group: LinkGroupSummary | null;
  members: LinkedProfile[];
}

export default function DeviceLinkedProfilesTab({
  deviceId,
}: {
  deviceId: string;
}) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation("devices");
  // PATCH of a link group (add, unlink) asks for devices:write, DELETE for devices:delete.
  const { can } = usePermissions();
  const canWrite = can("devices", "write");
  const canDelete = can("devices", "delete");
  const [data, setData] = useState<LinkGroupResponse | null>(null);
  const [loading, setLoading] = useState(true);
  // 'none' = ok, 'denied' = 403 (a Retry can never succeed), 'other' = a
  // transient/5xx failure worth retrying.
  const [errorKind, setErrorKind] = useState<"none" | "denied" | "other">(
    "none",
  );
  const [busy, setBusy] = useState(false);
  // Dissolving the group is destructive and irreversible from this panel, so it
  // gets the same confirm step as every other destructive device flow (#2429).
  const [confirmDissolve, setConfirmDissolve] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  // #13493: picker for adding a guest VM / boot profile to this group.
  const [addOpen, setAddOpen] = useState(false);

  // An older answer never replaces a newer one.
  const readRef = useRef(0);
  const load = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}) => {
    const read = ++readRef.current;
    if (!quiet) setLoading(true);
    setErrorKind("none");
    try {
      const res = await fetchWithAuth(`/devices/${deviceId}/link-group`);
      if (read !== readRef.current) return;
      if (res.status === 403) {
        setErrorKind("denied");
        return;
      }
      if (!res.ok) {
        // Observability: a persistent 5xx on this panel should be visible in
        // the console rather than collapsing into a silent boolean.
        console.error(
          `Failed to load linked profiles for ${deviceId}: HTTP ${res.status}`,
        );
        setErrorKind("other");
        return;
      }
      const next = (await res.json()) as LinkGroupResponse;
      if (read === readRef.current) setData(next);
    } catch (err) {
      if (read !== readRef.current) return;
      console.error(`Failed to load linked profiles for ${deviceId}:`, err);
      setErrorKind("other");
    } finally {
      if (read === readRef.current) setLoading(false);
    }
  }, [deviceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const group = data?.group ?? null;
  const isVmHost = group?.kind === 'vm_host';
  const isHost = isVmHost && data?.members.find((m) => m.deviceId === deviceId)?.role === 'host';
  // vm_host (#2308): host first, then guests, preserving API order within each.
  const members = useMemo(() => orderedMembers(data?.members ?? [], group?.kind), [data, group?.kind]);
  // The same members as list rows, in the same order.
  const rows = useMemo(() => (group ? members.map((m) => linkedProfileRow(m, group)) : []), [members, group]);
  // Room left under the API's group-size ceiling, and never more than one
  // PATCH accepts.
  const addRoom = Math.max(
    0,
    Math.min(MAX_LINK_GROUP_ADD_PER_REQUEST, MAX_LINK_GROUP_SIZE - members.length),
  );

  const addMembers = async (addDeviceIds: string[]) => {
    if (!group || addDeviceIds.length === 0) return;
    const failure = t("deviceLinkedProfilesTab.addMember.addFailed");
    setBusy(true);
    try {
      await runAction({
        request: () =>
          // The picker caps the selection at addRoom (<= the per-request max).
          fetchWithAuth(`/devices/link-groups/${group.id}`, addToLinkGroupInit(addDeviceIds)),
        errorFallback: failure,
        successMessage: t("deviceLinkedProfilesTab.addMember.added", {
          count: addDeviceIds.length,
        }),
      });
    } catch (err) {
      // On failure the picker stays open with the selection intact; the
      // runAction toast says why.
      handleActionError(err, failure);
      return;
    } finally {
      setBusy(false);
    }
    setAddOpen(false);
    // Outside the try: load() reports its own failures in the panel, and a
    // reload problem must never read as "add failed" after a PATCH succeeded.
    await load();
  };

  // A late answer names only the group it was for.
  const renamed = (groupId: string, name: string | null) =>
    setData((current) => (current?.group?.id === groupId ? { ...current, group: { ...current.group, name } } : current));

  // This device is in no group now: shown at once, and read again behind that.
  const showUnlinked = () => {
    setData({ group: null, members: [] });
    void load({ quiet: true });
  };

  const asking = confirmUnlink || confirmDissolve;
  const emptyRef = useRef<HTMLDivElement>(null);
  const notePressed = useDialogReturnFocus(asking, asking, emptyRef);

  const unlinkThisDevice = async () => {
    if (!group) return;
    setBusy(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/devices/link-groups/${group.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ removeDeviceIds: [deviceId] }),
          }),
        errorFallback: t("recordWords.linked.unlinkFailed"),
        successMessage: t("recordWords.linked.unlinked"),
      });
      setConfirmUnlink(false);
      showUnlinked();
    } catch (err) {
      handleActionError(err, t("recordWords.linked.unlinkFailed"));
    } finally {
      setBusy(false);
    }
  };

  const dissolveGroup = async () => {
    if (!group) return;
    setBusy(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/devices/link-groups/${group.id}`, {
            method: "DELETE",
          }),
        errorFallback: t("recordWords.linked.removeFailed"),
        successMessage: t("recordWords.linked.removed"),
      });
      setConfirmDissolve(false);
      showUnlinked();
    } catch (err) {
      handleActionError(err, t("recordWords.linked.removeFailed"));
    } finally {
      // A refused removal keeps the question; the toast above it says why (#2429).
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="rounded-lg border bg-card p-6 text-sm text-muted-foreground">
        {t("deviceLinkedProfilesTab.loadingLinkedProfiles")}
      </div>
    );
  }

  if (errorKind === "denied") {
    return (
      <div
        className="rounded-lg border bg-card p-6"
        data-testid="linked-profiles-denied"
      >
        <p className="text-sm text-muted-foreground">
          {t("deviceLinkedProfilesTab.youDonTHaveAccessTo")}{" "}
        </p>
      </div>
    );
  }

  if (errorKind === "other") {
    return (
      <div
        className="rounded-lg border bg-card p-6"
        data-testid="linked-profiles-error"
      >
        <p className="text-sm text-destructive">
          {t("deviceLinkedProfilesTab.couldNotLoadLinkedProfiles")}
        </p>
        <button
          type="button"
          onClick={() => void load()}
          className="mt-3 rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
        >
          {t("deviceLinkedProfilesTab.retry")}{" "}
        </button>
      </div>
    );
  }

  if (!group) {
    return (
      <div
        ref={emptyRef}
        className="rounded-lg border bg-card p-6"
        data-testid="linked-profiles-empty"
      >
        <div className="flex items-center gap-2 text-sm font-medium">
          <Link2 className="h-4 w-4 text-muted-foreground" />
          {t("deviceLinkedProfilesTab.notPartOfALinkedGroup")}{" "}
        </div>
        <p className="mt-2 max-w-prose text-sm text-muted-foreground">
          {t("deviceLinkedProfilesTab.multiBootMachinesRunASeparate")}{" "}
          <span className="font-medium">
            {" "}
            {t("deviceLinkedProfilesTab.linkAsMultiBoot")}
          </span>{" "}
          {t("deviceLinkedProfilesTab.toGroupThemWhenOnlyOne")}{" "}
        </p>
        <p className="mt-2 max-w-prose text-sm text-muted-foreground">
          {t("recordWords.linked.vmHostHint", { action: t("deviceListV2.actions.linkVmHost") })}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="linked-profiles-tab" onClickCapture={notePressed}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Link2 className="h-4 w-4 shrink-0 text-muted-foreground" />
          <LinkGroupName
            key={group.id}
            groupId={group.id}
            name={group.name ?? null}
            fallback={isVmHost
              ? t("deviceLinkedProfilesTab.vmHostTitle")
              : t("deviceLinkedProfilesTab.multibootTitle")}
            onRenamed={renamed}
          />
          <span className="shrink-0 rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
            {isVmHost
              ? t("deviceLinkedProfilesTab.guests", { count: members.filter((m) => m.role === "guest").length })
              : `${members.length} ${t("deviceLinkedProfilesTab.profiles")}`}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {canWrite && (
            <button
              type="button"
              disabled={busy || addRoom === 0}
              onClick={() => setAddOpen(true)}
              data-testid="linked-profiles-add"
              title={
                addRoom === 0
                  ? t("deviceLinkedProfilesTab.addMember.groupFull", { max: MAX_LINK_GROUP_SIZE })
                  : undefined
              }
              className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              {isVmHost
                ? t("deviceLinkedProfilesTab.addMember.addGuest")
                : t("deviceLinkedProfilesTab.addMember.addProfile")}
            </button>
          )}
          {canWrite && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmUnlink(true)}
              data-testid="linked-profiles-unlink-self"
              className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
            >
              <Link2Off className="h-3.5 w-3.5" />
              {t("deviceLinkedProfilesTab.unlinkThisDevice")}{" "}
            </button>
          )}
          {canDelete && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmDissolve(true)}
              data-testid="linked-profiles-dissolve"
              className="inline-flex items-center gap-1.5 rounded-md border border-destructive/40 px-3 py-1.5 text-sm text-destructive hover:bg-destructive/10 disabled:opacity-50"
            >
              {t("deviceLinkedProfilesTab.removeLink")}{" "}
            </button>
          )}
        </div>
      </div>

      {addOpen && (
        <LinkGroupAddMemberDialog
          kind={isVmHost ? "vm_host" : "multiboot"}
          orgId={group.orgId ?? null}
          memberIds={members.map((m) => m.deviceId)}
          room={addRoom}
          busy={busy}
          onConfirm={(ids) => void addMembers(ids)}
          onClose={() => setAddOpen(false)}
        />
      )}

      {confirmUnlink && (
        <ConfirmDialog
          open
          onClose={() => {
            if (!busy) setConfirmUnlink(false);
          }}
          onConfirm={() => void unlinkThisDevice()}
          title={t("deviceLinkedProfilesTab.confirmUnlink.title")}
          // The server keeps no group without its host, or with one device left.
          message={
            isHost
              ? t("deviceLinkedProfilesTab.confirmUnlink.host", { count: members.length - 1 })
              : members.length <= 2
                ? t("deviceLinkedProfilesTab.confirmUnlink.last")
                : t("deviceLinkedProfilesTab.confirmUnlink.message", { count: members.length - 1 })
          }
          confirmLabel={t("deviceLinkedProfilesTab.confirmUnlink.confirm")}
          variant={isHost || members.length <= 2 ? "destructive" : "warning"}
          confirmTestId="linked-profiles-unlink-confirm"
          isLoading={busy}
        />
      )}

      {confirmDissolve && (
        <ConfirmDialog
          open
          onClose={() => {
            if (!busy) setConfirmDissolve(false);
          }}
          onConfirm={() => void dissolveGroup()}
          title={t("deviceLinkedProfilesTab.confirmDissolve.title")}
          message={t("deviceLinkedProfilesTab.confirmDissolve.message", {
            count: members.length,
          })}
          confirmLabel={t("deviceLinkedProfilesTab.confirmDissolve.confirm")}
          variant="destructive"
          confirmTestId="linked-profiles-dissolve-confirm"
          isLoading={busy}
        />
      )}

      <LinkedProfilesList rows={rows} deviceId={deviceId} isVmHost={isVmHost} />
    </div>
  );
}
