import { deviceLabelWithHostname } from "@/lib/deviceDisplayLabel";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { showToast } from "../shared/Toast";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import ChangeSiteModal from "./ChangeSiteModal";
import RemoveDeviceDialog from "./RemoveDeviceDialog";
import ForcePermanentDeleteDialog, {
  permanentDeleteRequest,
  uninstallNotConfirmedState,
  type UninstallState,
} from "./ForcePermanentDeleteDialog";
import ScriptPickerModal, { type Script, type ScriptRunAsSelection } from "./ScriptPickerModal";
import { toastUnknownScriptOutcome } from "./scriptOutcomeToast";
import MaintenanceModeDialog from "./MaintenanceModeDialog";
import MoveDeviceOrgDialog from "./MoveDeviceOrgDialog";
import SendMessageDialog from "../endpointMessages/SendMessageDialog";
import BulkGroupMembershipDialog from "./BulkGroupMembershipDialog";
import { isInMaintenance } from "../../lib/maintenanceResource";
import type { Device } from "./deviceTypes";
import type { DeviceActionOptions } from "./DeviceActions";
import { restartBitLockerOptions } from "./restartBitLockerChoice";
import { announceCommandQueued } from "./commandQueuedEvent";
import { fetchWithAuth } from "../../stores/auth";
import { RecordOrgProvider } from "@/hooks/useRecordOrg";
import {
  rebootAlreadyWaiting,
  sendDeviceCommand,
  executeScript,
  exitMaintenanceMode,
  decommissionDevice,
  clearDeviceSessions,
  sendWakeCommand,
  watchWakeOutcome,
  WakeCommandError,
  wakeFriendlyErrorMessage,
} from "../../services/deviceActions";
import { navigateTo } from "@/lib/navigation";
import { deployDevicesPath } from "@/lib/selectionHandoff";
import { runAction, ActionError } from "@/lib/runAction";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { admissionReasonMessage } from "../scripts/admissionReason";
import "../../lib/i18n";

/**
 * Devices whose removal waits for Undo or is being sent. A second one would
 * have an Undo of its own, and undoing one would not stop the other. Shared by
 * every menu of the page, and by one that comes back while the first waits.
 */
const removing = new Map<string, "undo" | "sending">();

/** How long a removal waits for Undo. */
const UNDO_MS = 5000;

/**
 * Sends a removal once its time for Undo is over, or at once when the page goes
 * away before that: the person confirmed it, so a reload must not drop it.
 * Returns what Undo calls; false = too late, the request is on its way.
 */
function removeAfterUndo(deviceId: string, send: (leaving: boolean) => Promise<unknown>): () => boolean {
  removing.set(deviceId, "undo");
  let settled = false;
  const settle = () => {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
    window.removeEventListener("pagehide", onLeave);
    return true;
  };
  const start = (leaving: boolean) => {
    if (!settle()) return;
    removing.set(deviceId, "sending");
    void send(leaving).finally(() => removing.delete(deviceId));
  };
  const onLeave = () => start(true);
  const timer = setTimeout(() => start(false), UNDO_MS);
  window.addEventListener("pagehide", onLeave);
  return () => {
    if (!settle()) return false;
    removing.delete(deviceId);
    return true;
  };
}

export interface DeviceRecordActionsHost {
  deviceId: string;
  /** The device as the host last read it; null until then. */
  device: Device | null;
  /** Reads the device again. */
  reload: () => unknown;
  /** The device was removed or deleted and the host still shows it. */
  onRemoved: () => void;
  /** A script was queued for the device the host still shows. */
  onScriptQueued?: (executionId?: string) => void;
  /** Where the fields of the device are edited; only its record has that place. */
  onEditDetails?: () => void;
  /** A command was sent for the device the host still shows, and nothing here reads it again. */
  onActed?: () => void;
}

/** What a question or a message calls the device: as the pages do, with its hostname. */
const named = (device: Device) => deviceLabelWithHostname(device.displayName, device.hostname);

/**
 * What the actions of a device's menu do, and the dialogs that ask first: one
 * copy for the record page and for a device shown on a ticket or an incident.
 * `handleAction` is the `onAction` of `DeviceActions`.
 */
export function useDeviceRecordActions({
  deviceId,
  device,
  reload,
  onRemoved,
  onScriptQueued,
  onEditDetails,
  onActed,
}: DeviceRecordActionsHost): {
  handleAction: (action: string, device: Device, opts?: DeviceActionOptions) => Promise<void | false>;
  dialogs: ReactNode;
} {
  const { t } = useTranslation("devices");
  // A ref, not state: it holds from the first press, before anything is redrawn.
  const actionInProgress = useRef(false);
  // The same, drawn: the page's own questions wait with it.
  const [sending, setSending] = useState(false);
  const markSending = (on: boolean) => {
    actionInProgress.current = on;
    setSending(on);
  };
  const refuse = (message: string): false => {
    showToast({ type: "warning", message });
    return false;
  };
  const refuseBusy = () => refuse(t("deviceRecord.actionBusy"));
  // #3987: Remove has to ask what happens to the agent before it runs.
  // DeviceActions asks in its own dialog and passes the answer down; any
  // caller that fires Remove without an answer gets the page's dialog.
  // Set = "asked, not yet answered".
  const [pendingRemove, setPendingRemove] = useState<Device | null>(null);
  // #5023: same gate for Delete permanently. Nothing is restorable afterwards
  // and the bulk version makes the operator type the device count, so a single
  // delete is asked about before the undo toast.
  const [pendingPermanentDelete, setPendingPermanentDelete] =
    useState<Device | null>(null);
  // #11153: the API refused a permanent delete because the agent never
  // confirmed its uninstall; confirming this dialog re-sends with force.
  const [forceDelete, setForceDelete] = useState<{
    device: Device;
    state: UninstallState;
  } | null>(null);
  const [changeSiteOpen, setChangeSiteOpen] = useState(false);
  const [scriptPickerOpen, setScriptPickerOpen] = useState(false);
  const [maintenanceDialogOpen, setMaintenanceDialogOpen] = useState(false);
  const [moveOrgDialogOpen, setMoveOrgDialogOpen] = useState(false);
  const [messageOpen, setMessageOpen] = useState(false);
  // Held as a list: the dialog reads its groups again when it is handed another one.
  const [addToGroup, setAddToGroup] = useState<Device[] | null>(null);
  // A question still open when the page shows another device was about the one
  // before: it closes unanswered, before anything is drawn (#14902).
  const [askingFor, setAskingFor] = useState(deviceId);
  if (askingFor !== deviceId) {
    setAskingFor(deviceId);
    setPendingRemove(null);
    setPendingPermanentDelete(null);
    setForceDelete(null);
    setChangeSiteOpen(false);
    setScriptPickerOpen(false);
    setMaintenanceDialogOpen(false);
    setMoveOrgDialogOpen(false);
    setMessageOpen(false);
    setAddToGroup(null);
  }

  // Track every in-flight wake watcher so that navigating away aborts the
  // long-running poll loop. Without this, watchWakeOutcome keeps polling
  // /devices/:id for up to 4 minutes after unmount and tries to render a
  // toast / setDevice on a dead component. (Todd's #789 review.) A Set is
  // used because a single device-detail page can only have one wake at a
  // time, but the abstraction matches the multi-target DevicesPage path
  // and is cheap.
  const wakeWatchersRef = useRef<Set<AbortController>>(new Set());
  useEffect(() => {
    const watchers = wakeWatchersRef.current;
    return () => {
      for (const ctrl of watchers) ctrl.abort();
      watchers.clear();
    };
  }, []);

  const shownDeviceId = useRef<string | null>(deviceId);
  shownDeviceId.current = deviceId;
  // No device once the person has gone to another page: an answer that comes
  // late must not take them away from there or write into its address.
  useEffect(() => {
    shownDeviceId.current = deviceId;
    return () => {
      shownDeviceId.current = null;
    };
  }, [deviceId]);
  // The id in the address may be written in capitals.
  const isShown = (shown: Device) => shownDeviceId.current?.toLowerCase() === shown.id.toLowerCase();

  // `force` is only ever true when the operator chose "Delete anyway" in the
  // force dialog after the API refused with UNINSTALL_NOT_CONFIRMED.
  const runPermanentDelete = async (device: Device, force: boolean, keepalive = false) => {
    try {
      await permanentDeleteRequest(device.id, {
        force,
        keepalive,
        errorFallback: t("devicesPage.toasts.deleteFailed", { hostname: named(device) }),
      });
      // No warning branch: the API returns `{ success: true }` and nothing
      // else since #2787.
      showToast({
        type: "success",
        message: t("deviceRecord.toasts.deleted", { hostname: named(device) }),
      });
      if (isShown(device)) onRemoved();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      // "Delete anyway?" is asked only on the page of the device it is about;
      // elsewhere the refusal, which nothing has shown yet, is a message.
      const state = uninstallNotConfirmedState(err);
      if (state && isShown(device)) {
        setForceDelete({ device, state });
        return;
      }
      if (state || !(err instanceof ActionError)) {
        showToast({
          type: "error",
          message: t("devicesPage.toasts.deleteFailed", { hostname: named(device) }),
        });
      }
    }
  };

  const handleAction = async (
    action: string,
    device: Device,
    // #3987: RemoveDeviceDialog's agent answer, present only for Remove;
    // #13204: the restart confirm's BitLocker answer, only for a restart.
    opts?: DeviceActionOptions,
  ): Promise<void | false> => {
    // Gate/execute split, mirroring DevicesPage. A `decommission` that carries
    // no agent answer has not been through a dialog yet — open one and come
    // back through here with `opts` set. Keying on the ABSENCE of `opts` (not on
    // the caller) means any present or future Remove trigger on this page is
    // gated by default; a caller that already asked is not asked twice.
    if (action === "decommission" && !opts) {
      setPendingRemove(device);
      return;
    }
    // #5023, same shape: `confirmed` is set only by this page's own dialog, so
    // any present or future Delete permanently trigger is gated by default.
    if (action === "permanent-delete" && !opts?.confirmed) {
      setPendingPermanentDelete(device);
      return;
    }
    if (actionInProgress.current) return refuseBusy();
    const removes = action === "decommission" || action === "permanent-delete";
    const removal = removes && removing.get(device.id);
    if (removal) return removal === "undo" ? refuse(t("deviceRecord.removalPending")) : refuseBusy();

    try {
      markSending(true);

      switch (action) {
        case "reboot":
        case "reboot_safe_mode":
        case "shutdown":
        case "lock": {
          // #13204: DeviceActions' restart confirm may answer "Don't suspend
          // BitLocker this time"; it reaches the request for a restart only.
          const restartOptions = restartBitLockerOptions(action, opts);
          const result = await (restartOptions
            ? sendDeviceCommand(device.id, action, undefined, restartOptions)
            : sendDeviceCommand(device.id, action));
          const label = {
            // The names of the menu.
            reboot: t("deviceListV2.actions.reboot"),
            reboot_safe_mode: t("deviceListV2.actions.rebootSafeMode"),
            shutdown: t("deviceListV2.actions.shutdown"),
            lock: t("deviceListV2.actions.lock"),
          }[action];
          // #5128 W2 — a 201 means "a row was inserted", not "the machine
          // acted"; `result.delivery` is the dispatch core's own outcome, so
          // an offline device gets the honest "runs when it reconnects" copy
          // instead of a false "command sent".
          //
          // 'queued_live' means the device IS online — only the immediate
          // socket push missed, and the next heartbeat (seconds away) claims
          // it. Only 'queued_offline' means "wait for it to reconnect".
          // 'cancelled' — the server refused it before delivery (e.g. the
          // requester's access changed); it will never run, so never "sent".
          if (result.delivery === "cancelled") {
            showToast({
              type: "error",
              message: t("devicesPage.toasts.commandCancelled", {
                action: label,
                hostname: named(device),
                reason: result.cancelReason ?? "unknown",
              }),
            });
            break;
          }
          showToast({
            type: "success",
            message: result.delivery !== "queued_offline"
              ? t("deviceRecord.toasts.commandSent", { action: label, hostname: named(device) })
              : result.deliverBy
                ? t("devicesPage.toasts.runsWhenOnline", { date: formatDateTime(result.deliverBy) })
                : t("devicesPage.toasts.runsWhenOnlineNoExpiry"),
          });
          if (result.delivery === "queued_offline") announceCommandQueued(device.id);
          break;
        }

        case "wake": {
          try {
            const wake = await sendWakeCommand(device.id);
            const hostname = named(device);
            showToast({
              type: "success",
              message: t("devicesPage.toasts.wakeSentWatching", { hostname, relay: wake.relay.hostname, broadcast: wake.broadcast }),
            });
            const wakeController = new AbortController();
            wakeWatchersRef.current.add(wakeController);
            void watchWakeOutcome(device.id, { signal: wakeController.signal })
              .then(async (outcome) => {
                if (outcome === "online") {
                  showToast({
                    type: "success",
                    message: t("devicesPage.toasts.deviceOnline", { hostname }),
                  });
                  await reload();
                } else if (outcome === "timeout") {
                  showToast({
                    type: "error",
                    message: t("devicesPage.toasts.wakeTimeout", { hostname }),
                  });
                }
                // 'aborted' is silent — user navigated away or page reloaded.
              })
              .finally(() => {
                wakeWatchersRef.current.delete(wakeController);
              });
          } catch (err) {
            if (err instanceof WakeCommandError) {
              const friendly =
                wakeFriendlyErrorMessage(err.code) ?? err.message;
              showToast({
                type: "error",
                message: `${named(device)}: ${friendly}`,
              });
            } else {
              throw err;
            }
          }
          break;
        }

        case "refresh": {
          await sendDeviceCommand(device.id, "refresh_inventory");
          showToast({
            type: "success",
            message: t("devicesPage.toasts.inventoryRefreshRequested", { hostname: named(device) }),
          });
          break;
        }

        case "maintenance": {
          // RMM-QA-176 D10: exit is a one-click, un-gated operation; ENTRY
          // needs a reason, a duration and possibly a step-up factor, so it
          // opens MaintenanceModeDialog instead of firing a request here.
          if (!isInMaintenance(device)) {
            setMaintenanceDialogOpen(true);
            return;
          }
          await exitMaintenanceMode(device.id);
          showToast({
            type: "success",
            message: t("deviceRecord.toasts.maintenanceEnded", { hostname: named(device) }),
          });
          // Refetch rather than assume: exit returns the device to its REAL
          // liveness state (online/offline by last-seen), never a blind
          // 'online'.
          await reload();
          return;
        }

        case "files":
          void navigateTo(`/remote/files/${device.id}`);
          return;

        case "remote-tools":
          void navigateTo(
            `/remote/tools?deviceId=${device.id}&deviceName=${encodeURIComponent(device.hostname)}&os=${device.os}`,
          );
          return;

        case "deploy-software":
          // Carry the device into the deploy wizard via the hash (#2866), with
          // its organization: the wizard works in the header's, which may be another.
          void navigateTo(deployDevicesPath([device.id], device.orgId));
          return;

        case "run-script":
          setScriptPickerOpen(true);
          return;

        case "edit-details":
          onEditDetails?.();
          return;

        case "change-site":
          setChangeSiteOpen(true);
          return;

        case "send-message":
          setMessageOpen(true);
          return;

        case "add-to-group":
          setAddToGroup([device]);
          return;

        case "move-org":
          // Spec 2026-09-18 device-move-org D5: the move needs a target org,
          // a target site and possibly a step-up factor, so it opens a dialog
          // instead of firing a request here.
          setMoveOrgDialogOpen(true);
          return;

        case "install-homebrew": {
          // Opt-in, per-device package-manager bootstrap. The pinned installer
          // URL + sha256 live server-side (services/homebrewBootstrap.ts) — the
          // browser never chooses what gets executed on the endpoint.
          try {
            await runAction({
              request: () =>
                fetchWithAuth(`/devices/${device.id}/homebrew-bootstrap`, {
                  method: "POST",
                }),
              errorFallback: t("deviceRecord.toasts.homebrewFailed", { hostname: named(device) }),
              successMessage: t("deviceRecord.toasts.homebrewQueued", { hostname: named(device) }),
            });
          } catch (err) {
            // 401 → the auth redirect is the feedback; any other ActionError was
            // already toasted by runAction.
            if (!(err instanceof ActionError)) throw err;
          }
          break;
        }

        case "restart-agent": {
          // #9234 step 1: the watchdog restarts the agent. 202 means queued —
          // the watchdog claims it on its next failover poll — so the copy
          // says "requested", never "restarted". Refusals (one already
          // waiting, watchdog not reporting, partner trust) come back as the
          // API's own message via runAction.
          try {
            await runAction({
              request: () =>
                fetchWithAuth(`/devices/${device.id}/agent-recovery`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ action: "restart_agent" }),
                }),
              errorFallback: t("deviceDetailPage.restartAgent.failed", { hostname: named(device) }),
              friendly: (code) =>
                code === "ALREADY_PENDING"
                  ? t("deviceDetailPage.restartAgent.alreadyPending", { hostname: named(device) })
                  : undefined,
              successMessage: t("deviceDetailPage.restartAgent.queued", { hostname: named(device) }),
            });
          } catch (err) {
            // 401 → the auth redirect is the feedback; any other ActionError was
            // already toasted by runAction.
            if (!(err instanceof ActionError)) throw err;
          }
          break;
        }

        case "clear-sessions": {
          const result = await clearDeviceSessions(device.id, device.orgId);
          showToast({
            type: "success",
            message: t("deviceRecord.toasts.sessionsCleared", { count: result.cleaned, hostname: named(device) }),
          });
          break;
        }

        case "decommission": {
          // The request waits 5 seconds, so that Undo can stop it.
          const undo = removeAfterUndo(device.id, async (leaving) => {
            try {
              await decommissionDevice(device.id, {
                uninstallAgent: opts?.uninstallAgent ?? true,
                keepalive: leaving,
              });
              showToast({
                type: "success",
                message: t("deviceRecord.toasts.removed", { hostname: named(device) }),
              });
              if (isShown(device)) onRemoved();
            } catch (err) {
              showToast({
                type: "error",
                message:
                  err instanceof Error
                    ? err.message
                    : t("deviceRecord.toasts.removeFailed", { hostname: named(device) }),
              });
            }
          });
          showToast({
            type: "undo",
            message: t("deviceRecord.toasts.removing", { hostname: named(device) }),
            duration: UNDO_MS,
            onUndo: () => {
              if (!undo()) return void refuseBusy();
              showToast({
                type: "success",
                message: t("deviceDetailPage.decommissionCancelled"),
                duration: 2000,
              });
            },
          });
          return;
        }

        case "restore": {
          // runAction surfaces the API's own refusal — e.g. "Device limit
          // reached" when the partner is at its device limit.
          try {
            await runAction({
              request: () =>
                fetchWithAuth(`/devices/${device.id}/restore`, {
                  method: "POST",
                }),
              errorFallback: t("deviceRecord.toasts.restoreFailed", { hostname: named(device) }),
              successMessage: t("deviceRecord.toasts.restored", { hostname: named(device) }),
            });
            await reload();
            return;
          } catch (err) {
            // 401 → the auth redirect is the feedback; any other ActionError was
            // already toasted by runAction.
            if (!(err instanceof ActionError)) throw err;
          }
          break;
        }

        case "permanent-delete": {
          // The request waits 5 seconds, so that Undo can stop it.
          const undo = removeAfterUndo(device.id, (leaving) => runPermanentDelete(device, false, leaving));
          showToast({
            type: "undo",
            message: t("deviceRecord.toasts.deleting", { hostname: named(device) }),
            duration: UNDO_MS,
            onUndo: () => {
              if (!undo()) return void refuseBusy();
              showToast({
                type: "success",
                message: t("deviceDetailPage.permanentDeleteCancelled"),
                duration: 2000,
              });
            },
          });
          return;
        }

        default:
          showToast({ type: "error", message: t("devicesPage.toasts.unknownAction", { action }) });
      }
      if (isShown(device)) onActed?.();
    } catch (err) {
      if (rebootAlreadyWaiting(action, err)) {
        showToast({ type: "warning", message: t("devicesPage.toasts.rebootAlreadyWaiting", { hostname: named(device) }) });
        // The one that waits may be newer than what the page shows.
        announceCommandQueued(device.id);
        return;
      }
      showToast({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : t("deviceRecord.toasts.actionFailed", { action, hostname: named(device) }),
      });
    } finally {
      markSending(false);
    }
  };

  const handleScriptSelect = async (
    script: Script,
    runAs: ScriptRunAsSelection,
    parameters?: Record<string, unknown>,
    targetSessionId?: number,
  ) => {
    if (!device) return;

    try {
      markSending(true);
      const result = await executeScript(script.id, [device.id], parameters, runAs, targetSessionId, device.orgId);
      const target = result.targets.find(candidate => candidate.requestedDeviceId === device.id);
      if (target?.admission === "admitted") {
        showToast({
          type: "success",
          message: t("devicesPage.toasts.scriptQueuedOne", { script: script.name, hostname: named(device) }),
        });
        if (isShown(device)) {
          onScriptQueued?.(target.executionId);
          onActed?.();
        }
      } else {
        showToast({
          type: "error",
          message: `${t("deviceDetailPage.failedToQueueScript")}: ${admissionReasonMessage(t, target?.reasonCode ?? target?.admission ?? "not_admitted")}`,
        });
      }
    } catch (err) {
      if (toastUnknownScriptOutcome(err, script.id, t)) return;
      showToast({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : t("deviceDetailPage.failedToQueueScript"),
      });
    } finally {
      markSending(false);
    }
  };

  const dialogs = device && (
    <RecordOrgProvider value={device.orgId || undefined}>
      {pendingRemove && (
        <RemoveDeviceDialog
          open
          targets={[{ hostname: named(pendingRemove), status: pendingRemove.status }]}
          onClose={() => setPendingRemove(null)}
          onConfirm={(choice) => {
            const target = pendingRemove;
            setPendingRemove(null);
            void handleAction("decommission", target, choice);
          }}
          confirmDisabled={sending}
          confirmTestId="detail-remove-confirm"
        />
      )}
      {forceDelete && (
        <ForcePermanentDeleteDialog
          hostname={named(forceDelete.device)}
          state={forceDelete.state}
          onClose={() => setForceDelete(null)}
          onConfirm={() => {
            const target = forceDelete.device;
            setForceDelete(null);
            void runPermanentDelete(target, true);
          }}
          confirmTestId="detail-permanent-delete-force-confirm"
        />
      )}
      {/* #5023 — the purge-framed confirm, reusing the SAME
          deviceActions.confirm.permanentDelete.* copy DevicesPage renders so
          the two screens read identically. The undo toast still follows on
          confirm; the dialog is what stops a single stray click from starting
          the countdown at all. */}
      {pendingPermanentDelete && (
        <ConfirmDialog
          open
          onClose={() => setPendingPermanentDelete(null)}
          onConfirm={() => {
            const target = pendingPermanentDelete;
            setPendingPermanentDelete(null);
            void handleAction("permanent-delete", target, { confirmed: true });
          }}
          title={t("deviceActions.confirm.permanentDelete.title", {
            hostname: named(pendingPermanentDelete),
          })}
          message={t("deviceActions.confirm.permanentDelete.message", {
            hostname: named(pendingPermanentDelete),
          })}
          confirmLabel={t("deviceActions.confirm.permanentDelete.confirm")}
          variant="destructive"
          confirmDisabled={sending}
          confirmTestId="detail-permanent-delete-confirm"
        />
      )}
      <ChangeSiteModal
        device={device}
        isOpen={changeSiteOpen}
        onClose={() => setChangeSiteOpen(false)}
        onSaved={() => {
          showToast({
            type: "success",
            message: t("deviceRecord.toasts.movedToSite", { hostname: named(device) }),
          });
          void reload();
        }}
      />
      <MaintenanceModeDialog
        open={maintenanceDialogOpen}
        devices={[{ id: device.id, hostname: named(device) }]}
        onClose={() => setMaintenanceDialogOpen(false)}
        onCompleted={() => {
          showToast({
            type: "success",
            message: t("deviceRecord.toasts.maintenanceStarted", { hostname: named(device) }),
          });
          void reload();
        }}
      />
      {moveOrgDialogOpen && (
        <MoveDeviceOrgDialog
          open
          device={{ id: device.id, hostname: named(device), orgId: device.orgId, orgName: device.orgName }}
          onClose={() => setMoveOrgDialogOpen(false)}
          onCompleted={({ targetOrgName, lost }) => {
            showToast({
              type: "success",
              message: [
                t("deviceDetailPage.movedToOrg", { hostname: named(device), orgName: targetOrgName }),
                lost && lost.customFieldValues > 0 && t("deviceDetailPage.movedLostValues", { count: lost.customFieldValues }),
                lost && lost.staticGroupMemberships > 0 && t("deviceDetailPage.movedLostGroups", { count: lost.staticGroupMemberships }),
              ].filter(Boolean).join(". "),
            });
            // Refetch rather than trust the echoed row: the route disconnects
            // the agent after commit, so status and org fields settle server-side.
            void reload();
          }}
        />
      )}
      {messageOpen && (
        <SendMessageDialog
          open
          onClose={() => setMessageOpen(false)}
          targets={{ deviceIds: [device.id] }}
          devices={[{ id: device.id, hostname: device.hostname, osType: device.os, agentVersion: device.agentVersion }]}
        />
      )}
      {addToGroup && (
        <BulkGroupMembershipDialog
          mode="add"
          devices={addToGroup}
          onClose={() => setAddToGroup(null)}
          onDone={() => {
            void reload();
            if (isShown(device)) onActed?.();
          }}
        />
      )}
      <ScriptPickerModal
        isOpen={scriptPickerOpen}
        onClose={() => setScriptPickerOpen(false)}
        onSelect={(...choice) => (actionInProgress.current ? refuseBusy() : handleScriptSelect(...choice))}
        deviceHostname={named(device)}
        // The switcher may stand on another organization than the device's.
        orgId={device.orgId || undefined}
        deviceOs={device.os}
        deviceId={device.id}
        helperLifecycleMode={device.helperLifecycleMode ?? null}
      />
    </RecordOrgProvider>
  );

  return { handleAction, dialogs };
}
