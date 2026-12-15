import { StartChatMenuItem, startChatDeviceFrom, useCanStartChat, useStartChat, START_CHAT_ACTION_ID } from "./startChat/useStartChat";
import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useMenuKeyboard } from "../billing/shared/menuKeyboard";
import { usePermissions } from "../../lib/permissions";
import {
  MessageSquarePlus,
  Play,
  RotateCcw,
  RotateCw,
  RefreshCw,
  Monitor,
  Pencil,
  Power,
  Shield,
  MoreHorizontal,
  Wrench,
  Trash2,
  XCircle,
  Package,
  Beer,
  MapPin,
  Zap,
  ChevronDown,
  ArrowRightLeft,
  PackageCheck,
} from "lucide-react";
import type { Device, DeviceStatus } from "./DeviceList";
import ConnectDesktopButton from "../remote/ConnectDesktopButton";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import RemoveDeviceDialog from "./RemoveDeviceDialog";
import { useIsolationMenu } from "./networkIsolation/useIsolationMenu";
import ForceRebootDialog from "./ForceRebootDialog";
import RunVendorUpdatesDialog from "./RunVendorUpdatesDialog";
import { announceOemRunQueued, readOemStatus } from "./vendorUpdatesApi";
import { showToast } from "../shared/Toast";
import { isCommandQueueable } from "./bulkActionGating";
import {
  DEVICE_RECORD_ACTION_IDS,
  buildDeviceActions,
  deviceLiveSessionReason,
  type DeviceAction,
  type DeviceActionHandler,
} from "./list/deviceActions";
import type { RowFacts } from "../shared/list/types";
import type { DeviceBulkActionId, DeviceRowClass } from "@breeze/shared";
import {
  agentSupportsForceReboot,
  agentSupportsOemObserve,
  agentSupportsOemUpdates,
  FORCE_REBOOT_MIN_AGENT_VERSION,
  OEM_OBSERVE_MIN_AGENT_VERSION,
  OEM_UPDATE_MIN_AGENT_VERSION,
  type OemLane,
} from "@breeze/shared";
import { DelegateToOperatorButton } from "../aiOperator/DelegateToOperatorButton";
import { isInMaintenance } from "../../lib/maintenanceResource";
import { useCanMoveDeviceOrg } from "@/lib/moveOrgCapability";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";

// CORRECTION (#2426): an earlier version of this comment claimed that Run
// Script / Power / Reboot / Refresh "require an actively-connected agent" and
// that "the API rejects it with 'Device is not online'". **That was wrong**,
// and it propagated into two PRs before anyone checked it against the API.
// Two genuinely different categories live on this page:
//
//   LIVE SESSION — Connect Desktop, Remote Terminal, Remote Tools. These hand
//   off a socket, so they really do need `status === 'online'`. The string
//   "Device is not online" comes ONLY from these routes (`terminalWs`,
//   `desktopWs`, `tunnelWs`, `tunnels`, `bootMetrics`, `remote/sessions`).
//
//   QUEUED COMMAND — Run Script, Reboot, Reboot to Safe Mode, Shutdown,
//   Refresh. These insert a `device_commands` row with `status:'pending'` (no
//   TTL) and the agent claims it on its NEXT poll/heartbeat. The only status
//   the API refuses is `decommissioned`: `routes/devices/commands.ts` (:89,
//   :157, :268, :437), and for scripts the shared `executeScriptOnDevices`
//   service (`services/scriptExecution.ts:118`) — which drops decommissioned
//   devices from the target set and returns `status:'queued'` for the rest.
//   (The gate lives in that service, not in `routes/scripts.ts`.) So a script
//   queued against an offline device IS delivered — it runs when the machine
//   comes back. That is a feature, not a doomed request.
//
// Consequence: gating a queued command on `!== 'online'` does not prevent a
// doomed request, it REMOVES working functionality. The only status that can
// never service a queued command is `decommissioned` (agent-less by definition).
//
// Run Script is gated that way here (#13116): `isCommandQueueable` /
// `notQueueableTitle` from bulkActionGating.ts, as the DeviceList row menu and
// grid card do. When the device is not online (and not decommissioned) it
// stays enabled, is labelled "Run script when online", and its title says the
// run waits for the next check-in. A decommissioned device gets it disabled,
// with the `notQueueableTitle` reason.
//
// The `!online` gates BELOW on the other queued commands — refresh, reboot,
// reboot_safe_mode, shutdown, and the Power dropdown trigger — are still
// stricter than the API requires. Left online-only on purpose, pending a
// product call: a reboot or shutdown that fires hours later, when the device
// returns, is a different outcome from the one the technician asked for.
//
// Known inconsistency that follows: the DeviceList row menu and the grid card
// offer Reboot for an offline device, while this action bar does not. When
// aligning it, drop the `online` gate on the power items below: their label,
// permission and `appliesTo` reason already come from the list's registry.
//
// #13852 W3a3: the actions this page shares with the device list (Run script,
// the power commands, Wake, Deploy software, maintenance, Move to site,
// Remove, Restore, Delete permanently) read the list's action registry
// (`list/deviceActions.ts`, the `record` surface) for their label, the
// permission that offers them and the reason that disables them, so a device
// in a given state is gated the same way here as in the list. The live-session
// reason (`deviceLiveSessionReason`) is the one the list's Connect gives.
//
// The `!online` gates on Connect Desktop and Remote Tools are correct — those
// are live sessions.
// Do not copy the queued-command gates to new surfaces, and do not "fix" a
// missing gate by adding one; gate queued commands on `decommissioned`
// (see DeviceList.tsx). Wake (Wake-on-LAN) targets offline devices by design
// and is never gated.
// Header button variants (#9026): one height for the whole row; the filled
// variant is reserved for the single primary action.
const HEADER_BUTTON =
  "inline-flex h-9 items-center gap-2 rounded-md px-4 text-sm font-medium transition";
const FILLED_BUTTON = `${HEADER_BUTTON} bg-primary text-primary-foreground hover:opacity-90 aria-disabled:cursor-progress`;
const OUTLINE_BUTTON = `${HEADER_BUTTON} border bg-background hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:text-muted-foreground aria-disabled:hover:bg-background`;

function isDeviceOnline(device: Device): boolean {
  return device.status === "online";
}

type DeviceTranslation = ReturnType<typeof useTranslation<"devices">>["t"];

type RecordActionId = (typeof DEVICE_RECORD_ACTION_IDS)[number];

// This page runs every action through its own `handleAction` (the dialogs stay
// here); the registry supplies the label, permission and reason. A handler is
// what makes the registry offer an action, so each record action gets one.
const presenceOnly: DeviceActionHandler = async () => {};
const RECORD_HANDLERS: Partial<Record<DeviceBulkActionId, DeviceActionHandler>> = Object.fromEntries(
  DEVICE_RECORD_ACTION_IDS.map((id) => [id, presenceOnly]),
);

/** The list registry's record-surface actions this user is offered, by id. */
function recordActions(
  t: DeviceTranslation,
  can: ReturnType<typeof usePermissions>["can"],
): ReadonlyMap<RecordActionId, DeviceAction> {
  const actions = buildDeviceActions({ t, can, handlers: RECORD_HANDLERS, messagingEnabled: false });
  return new Map(
    actions.filter((a) => a.surfaces.includes("record")).map((a) => [a.id as RecordActionId, a]),
  );
}

/** The facts the registry gates on, for this device. */
function recordFacts(device: Device): RowFacts {
  return {
    class: (device.deviceClass ?? "agent") as DeviceRowClass,
    status: device.status,
    orgId: device.orgId,
    siteId: device.siteId || null,
    decommissioned: device.status === "decommissioned",
  };
}

// Mirrors WATCHDOG_STALE_MS in apps/api/src/services/commandQueue.ts: past
// this the API refuses a watchdog command because nothing will claim it.
const WATCHDOG_STALE_MS = 10 * 60 * 1000;

/** What the confirm for "Restart agent" says about the watchdog (#9234). */
function watchdogStateSentence(device: Device, t: DeviceTranslation): string {
  if (!device.watchdogLastSeen) {
    return t("deviceActions.confirm.restartAgent.watchdogNeverSeen");
  }
  const seenAt = new Date(device.watchdogLastSeen).getTime();
  const date = formatDateTime(device.watchdogLastSeen);
  if (Number.isNaN(seenAt) || Date.now() - seenAt > WATCHDOG_STALE_MS) {
    return t("deviceActions.confirm.restartAgent.watchdogStale", { date });
  }
  return t("deviceActions.confirm.restartAgent.watchdogLastSeen", { date });
}

/**
 * Extra answers a confirm dialog collected from the operator (#3987). Today
 * only Remove has one: whether to queue the agent uninstall. Passed through to
 * the page-level handler, which turns it into the DELETE body.
 */
export interface DeviceActionOptions {
  uninstallAgent?: boolean;
  /**
   * Set by a page-owned confirm dialog to mean "this already passed a gate,
   * execute it" (#5023). Never sent by an action trigger — a handler keying on
   * its absence is therefore gated for every present and future caller, which
   * is the same guarantee `uninstallAgent`'s absence gives Remove.
   */
  confirmed?: boolean;
}

type DeviceActionsProps = {
  device: Device;
  onAction?: (action: string, device: Device, opts?: DeviceActionOptions) => void | Promise<void>;
  compact?: boolean;
  /** Page-level secondary actions (e.g. the Wisp link) rendered in the same
   *  wrapping row as the device actions, so they never sit in a separate column
   *  that squeezes into a two-line button. */
  extraActions?: ReactNode;
};

type ModalType =
  | "none"
  | "reboot"
  | "reboot_safe_mode"
  | "shutdown"
  | "maintenance"
  | "decommission"
  | "clear-sessions"
  | "install-homebrew"
  | "restart-agent";

type ModalConfigEntry = {
  title: string;
  message: string;
  confirmLabel: string;
  variant: "destructive" | "warning";
};

// Copy + variant for each confirm action. Rendered via the shared ConfirmDialog
// (which owns the focus trap, Escape, scroll-lock, portal, and animation) rather
// than a bespoke modal. `destructive` = irreversible/offline-inducing; everything
// else is `warning`.
function getModalConfig(
  // `decommission` is deliberately absent: RemoveDeviceDialog owns the Remove
  // copy (#3987) because Remove asks a question rather than posing a yes/no.
  type: Exclude<ModalType, "none" | "decommission">,
  device: Device,
  t: DeviceTranslation,
): ModalConfigEntry {
  switch (type) {
    case "reboot":
      return {
        title: t("deviceActions.confirm.reboot.title"),
        message: t("deviceActions.confirm.reboot.message", {
          hostname: device.hostname,
        }),
        confirmLabel: t("deviceActions.confirm.reboot.confirm"),
        variant: "warning",
      };
    case "reboot_safe_mode":
      return {
        title: t("deviceActions.confirm.rebootSafeMode.title"),
        message: t("deviceActions.confirm.rebootSafeMode.message", {
          hostname: device.hostname,
        }),
        confirmLabel: t("deviceActions.confirm.rebootSafeMode.confirm"),
        variant: "warning",
      };
    case "shutdown":
      return {
        title: t("deviceActions.confirm.shutdown.title"),
        message: t("deviceActions.confirm.shutdown.message", {
          hostname: device.hostname,
        }),
        confirmLabel: t("deviceActions.confirm.shutdown.confirm"),
        variant: "destructive",
      };
    // RMM-QA-176 D10: only EXIT still confirms. Entry needs a reason, a
    // duration and possibly a step-up factor, none of which a yes/no confirm
    // can collect — `handleAction` routes it to the parent's
    // MaintenanceModeDialog instead, so this case is only reached for exit.
    // (The `deviceActions.confirm.enterMaintenance.*` keys stay in the locale
    // files: nothing else reads them, and deleting a key across eight locales
    // to re-add it later is churn.)
    case "maintenance":
      return {
        title: t("deviceActions.confirm.exitMaintenance.title"),
        message: t("deviceActions.confirm.exitMaintenance.message", {
          hostname: device.hostname,
        }),
        confirmLabel: t("deviceActions.confirm.exitMaintenance.confirm"),
        variant: "warning",
      };
    case "install-homebrew":
      return {
        title: t("deviceActions.confirm.installHomebrew.title"),
        message: t("deviceActions.confirm.installHomebrew.message"),
        confirmLabel: t("deviceActions.confirm.installHomebrew.confirm"),
        variant: "warning",
      };
    case "restart-agent":
      // #9234: name the machine and say what the watchdog last told us, so the
      // tech knows before confirming whether anything is there to take it.
      return {
        title: t("deviceActions.confirm.restartAgent.title"),
        message: `${t("deviceActions.confirm.restartAgent.message", {
          hostname: device.hostname,
        })} ${watchdogStateSentence(device, t)}`,
        confirmLabel: t("deviceActions.confirm.restartAgent.confirm"),
        variant: "warning",
      };
    case "clear-sessions":
      return {
        title: t("deviceActions.confirm.clearSessions.title"),
        message: t("deviceActions.confirm.clearSessions.message", {
          hostname: device.hostname,
        }),
        confirmLabel: t("deviceActions.confirm.clearSessions.confirm"),
        variant: "warning",
      };
  }
}

// Menu-button pattern shared by the "…" and Power menus (#9025), built on the
// same useMenuKeyboard hook the other action menus use: aria-expanded/haspopup
// live on the trigger (the first [aria-haspopup] inside the root), the popup is
// role="menu", focus moves in on open, arrows/Home/End/Tab are handled, and
// Escape or an outside mousedown closes (Escape also returns focus).
const DropdownContext = createContext<{
  open: boolean;
  listRef: RefObject<HTMLDivElement | null>;
  rootRef: RefObject<HTMLDivElement | null>;
  onKeyDown: (e: ReactKeyboardEvent) => void;
}>({ open: false, listRef: { current: null }, rootRef: { current: null }, onKeyDown: () => {} });

function DropdownRoot({
  open,
  onClose,
  children,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { listRef, onKeyDown: onMenuKeyDown } = useMenuKeyboard(open, onClose);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      // The popup is portalled out of the root (#9030), so check it too —
      // otherwise a press on an item closes the menu before its click lands.
      if (rootRef.current?.contains(target) || listRef.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [open, onClose]);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (!open) return;
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
      rootRef.current?.querySelector<HTMLElement>("[aria-haspopup]")?.focus();
      return;
    }
    // The popup is portalled to the end of <body> (#9030), so a natural Tab
    // from an item would leave the page. Hand focus to the trigger first (no
    // preventDefault): the browser's Tab / Shift+Tab then moves on from there.
    if (e.key === "Tab") {
      rootRef.current?.querySelector<HTMLElement>("[aria-haspopup]")?.focus();
      onClose();
      return;
    }
    onMenuKeyDown(e);
  };

  return (
    <DropdownContext.Provider value={{ open, listRef, rootRef, onKeyDown }}>
      <div ref={rootRef} className="relative" onKeyDown={onKeyDown}>
        {children}
      </div>
    </DropdownContext.Provider>
  );
}

// #9030: Refresh's explanation used to be a 150-character `title`, which a
// keyboard or touch user never sees; it is now a short visible second line.
function RefreshLabel() {
  const { t } = useTranslation("devices");
  return (
    <span className="flex flex-col">
      <span>{t("deviceActions.refresh")}</span>
      <span className="text-xs text-muted-foreground">{t("deviceActions.reRunAgentInventoryCollectorsSo")}</span>
    </span>
  );
}

const MENU_GAP_PX = 4;

// #9030: the popup renders through a portal with `position: fixed`, anchored
// below its trigger (flipping above when there is no room), so it floats over
// the tab strip instead of being stacked under or clipped by it, and is wide
// enough that no item label wraps. React events still bubble through the
// portal to DropdownRoot, so its keyboard handling is unchanged. `sheet` is
// the phone bottom sheet (#9028), which positions itself.
function DropdownPopup({
  children,
  sheetClassName,
  testId,
  label,
}: {
  children: ReactNode;
  /** Render as a self-positioned sheet with these classes instead of anchoring. */
  sheetClassName?: string;
  testId?: string;
  label?: string;
}) {
  const { open, listRef, rootRef } = useContext(DropdownContext);
  const [style, setStyle] = useState<CSSProperties>({ position: "fixed", top: 0, right: 0 });

  // A server gate can disable the focused item after the popup has opened.
  // Keep arrow keys and Escape working if the browser drops focus to body.
  const focusedItem = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const item = focusedItem.current;
    if (!open || !item?.matches(":disabled") || !listRef.current?.contains(item)) return;
    if (document.activeElement === item || document.activeElement === document.body) {
      listRef.current.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
    }
  });

  useLayoutEffect(() => {
    if (!open || sheetClassName) return;
    const place = () => {
      const trigger = rootRef.current?.querySelector<HTMLElement>("[aria-haspopup]");
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const menuHeight = listRef.current?.offsetHeight ?? 0;
      const below = rect.bottom + MENU_GAP_PX;
      const flip =
        below + menuHeight > window.innerHeight && rect.top > window.innerHeight - rect.bottom;
      setStyle({
        position: "fixed",
        top: flip ? Math.max(MENU_GAP_PX, rect.top - MENU_GAP_PX - menuHeight) : below,
        right: Math.max(0, window.innerWidth - rect.right),
      });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, sheetClassName, listRef, rootRef]);

  if (!open || typeof document === "undefined") return null;
  return createPortal(
    <div
      ref={listRef}
      onFocusCapture={(event) => { focusedItem.current = event.target; }}
      role="menu"
      aria-label={label}
      data-testid={testId}
      // aria-disabled items stay focusable so their reason (title) is
      // reachable by keyboard; their activation is swallowed here.
      onClickCapture={(e) => {
        if ((e.target as HTMLElement).closest('[aria-disabled="true"]')) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      style={sheetClassName ? undefined : style}
      className={
        sheetClassName ??
        "fixed z-50 min-w-[14rem] rounded-md border bg-card py-1 shadow-lg"
      }
    >
      {children}
    </div>,
    document.body,
  );
}

export default function DeviceActions({
  device,
  onAction,
  compact = false,
  extraActions,
}: DeviceActionsProps) {
  const { t } = useTranslation("devices");
  const { can, permissions } = usePermissions();
  // `can` is rebuilt every render; `permissions` is what it reads.
  const record = useMemo(() => recordActions(t, can), [t, permissions]);
  const facts = recordFacts(device);
  /** The registry's reason this action cannot run on this device; undefined when it can. */
  const recordReason = (id: RecordActionId): string | undefined => {
    const verdict = record.get(id)?.appliesToFacts?.(facts) ?? true;
    return verdict === true ? undefined : verdict.reason;
  };
  const recordLabel = (id: RecordActionId): string => record.get(id)?.label ?? "";
  const startChat = useStartChat();
  const canStartChat = useCanStartChat();
  // UX gate; POST /devices/:id/commands requires devices.execute.
  // #10838: and the server must not have hidden it (wakeAvailability.show).
  const canWake = record.has("wake") && device.wakeAvailability?.show !== false;
  // UX gate; every /system-tools route (including the process, service, file
  // and registry listings) runs a live command on the device and requires
  // devices.execute, so read-only roles are not offered Remote Tools.
  const canUseRemoteTools = can("devices", "execute");
  // UX gate; POST /devices/:id/agent-recovery requires devices:recover_agent
  // (#9234). Deliberately NOT gated on `online`: a silent agent is exactly when
  // the watchdog restart is needed.
  const canRecoverAgent =
    can("devices", "recover_agent") && device.status !== "decommissioned";
  // UX gates; the routes behind these three check the same permission.
  // Refresh queues `refresh_inventory` (devices.execute); Edit details opens the
  // Details tab's editors (devices.write); Clear Sessions is DELETE
  // /remote/sessions/stale (devices.read).
  const canRefreshInventory = can("devices", "execute");
  const canEditDetails = can("devices", "write");
  const canClearSessions = can("devices", "read");
  const canMoveOrg = useCanMoveDeviceOrg();
  // #8729: POST /devices/:id/force-reboot requires devices.execute (plus an
  // interactive session, MFA and a step-up the dialog collects).
  const canForceReboot = can("devices", "execute");
  const [forceRebootOpen, setForceRebootOpen] = useState(false);
  // #11065 W04: POST /devices/:id/oem-updates/run requires devices.execute (plus an
  // interactive session and MFA). Offered only when the status route names a lane,
  // so with the feature off this action shows nowhere. Windows only in v1.
  const canRunVendorUpdates = can("devices", "execute");
  const asksForVendorLane = canRunVendorUpdates && device.os === "windows";
  const [vendorLane, setVendorLane] = useState<OemLane | null>(null);
  // #11281: every category gate closed means the run can only come back 409 lane_closed.
  const [vendorLaneClosed, setVendorLaneClosed] = useState(false);
  // #12227: observe mode runs a read-only check with its own, higher agent minimum.
  const [vendorObserve, setVendorObserve] = useState(false);
  const [vendorUpdatesOpen, setVendorUpdatesOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [powerMenuOpen, setPowerMenuOpen] = useState(false);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const powerTriggerRef = useRef<HTMLButtonElement>(null);
  const [modalType, setModalType] = useState<ModalType>("none");
  const [loading, setLoading] = useState(false);
  const offlineReasonId = useId();
  const remoteToolsReasonId = useId();
  // #9028: at phone width the header keeps one primary plus an "Actions" sheet.
  const isPhone = useMediaQuery("(max-width: 767px)");

  // NOTE: `online` gates BOTH live-session buttons (correctly) and the power /
  // refresh queued commands (more strictly than the API requires; Run Script is
  // gated on `isCommandQueueable` instead, below) — see the category note at
  // the top of this file. It is not evidence that a queued command needs an
  // online agent. Wake (Wake-on-LAN) is exempt and gated on `=== 'offline'`.
  const online = isDeviceOnline(device);
  const offlineTitle = deviceLiveSessionReason(device.status, t);
  // #13116: Run Script is a queued command, gated like the list row menu and
  // grid card: disabled only when the API would refuse it (decommissioned).
  // Not online but queueable means the run waits for the next check-in, and
  // the label and title say so before the click.
  const canRunScript = record.has("run-script");
  const runScriptUnavailableTitle = recordReason("run-script");
  const runScriptQueuesForLater = !online && isCommandQueueable(device.status);
  const runScriptLabel = runScriptQueuesForLater
    ? t("deviceActions.runScriptQueuedLabel")
    : recordLabel("run-script");
  const maintenanceId: RecordActionId = isInMaintenance(device) ? "maintenance-off" : "maintenance-on";
  const canMaintenance = record.has(maintenanceId);
  const maintenanceLabel = recordLabel(maintenanceId);
  const canReboot = record.has("reboot");
  const canRebootSafeMode = device.os === "windows" && record.has("reboot-safe-mode");
  const canShutdown = record.has("shutdown");
  const canDeploySoftware = record.has("deploy-software");
  const canMoveSite = record.has("move-site");
  // The Power menu is drawn only when it holds something this user may do.
  const showPowerMenu = canReboot || canRebootSafeMode || canShutdown || canForceReboot || canMaintenance;
  const runScriptTitle =
    runScriptUnavailableTitle ??
    (runScriptQueuesForLater
      ? t("deviceActions.runScriptQueuedHint", { reason: offlineTitle })
      : undefined);

  const closeMenus = () => {
    setMenuOpen(false);
    setPowerMenuOpen(false);
  };

  useEffect(() => {
    setVendorLane(null);
    setVendorLaneClosed(false);
    setVendorObserve(false);
    setVendorUpdatesOpen(false);
    if (!asksForVendorLane) return;
    let current = true;
    void readOemStatus(device.id).then((read) => {
      if (!current) return;
      if (read.kind === "ok") {
        setVendorLane(read.view.lane);
        // Observe mode closes every gate by design but still accepts a read-only check (#12227).
        const observe = read.view.observe === true;
        setVendorObserve(observe);
        setVendorLaneClosed(!observe && Object.values(read.view.gates).every((gate) => gate === "closed"));
      }
      // Hidden is the safe answer, and the section on the Patches tab offers a retry.
      else if (read.kind === "error") console.warn(`[DeviceActions] could not read vendor update status for ${device.id}`);
    });
    return () => {
      current = false;
    };
  }, [asksForVendorLane, device.id]);

  const isolationMenu = useIsolationMenu(device, can("devices", "execute"), menuOpen, closeMenus);

  const handleAction = async (action: string) => {
    // #8729: owned here, not by the page: the dialog collects the typed
    // hostname and the step-up itself.
    if (action === "force_reboot") {
      openForceReboot();
      return;
    }
    if (action === "run_vendor_updates") {
      openVendorUpdates();
      return;
    }
    // Return focus to the open menu's trigger before the item unmounts, so a
    // dialog opened by the action restores focus there rather than to <body>.
    if (menuOpen) moreTriggerRef.current?.focus();
    else if (powerMenuOpen) powerTriggerRef.current?.focus();
    if (
      action === "reboot" ||
      action === "reboot_safe_mode" ||
      action === "shutdown" ||
      // Entry falls THROUGH to the parent (see getModalConfig); only exit
      // confirms here.
      (action === "maintenance" && isInMaintenance(device)) ||
      action === "decommission" ||
      action === "clear-sessions" ||
      action === "install-homebrew" ||
      action === "restart-agent"
    ) {
      setModalType(action);
      closeMenus();
      return;
    }

    setLoading(true);
    try {
      await onAction?.(action, device);
    } finally {
      setLoading(false);
      closeMenus();
    }
  };

  const handleConfirm = async (opts?: DeviceActionOptions) => {
    if (modalType === "none") return;

    setLoading(true);
    try {
      // Only Remove collects an answer. Forwarding a bare `undefined` for every
      // other action would change its call arity for no reason, so the two
      // shapes stay distinct.
      await (opts
        ? onAction?.(modalType, device, opts)
        : onAction?.(modalType, device));
      setModalType("none");
    } finally {
      setLoading(false);
    }
  };

  // #8729: disabled with its reason, so nobody starts the MFA step for a device
  // that cannot do it. The server's 409s (DEVICE_OFFLINE,
  // AGENT_UPGRADE_REQUIRED) stay the real check.
  const forceRebootSupported = agentSupportsForceReboot(device.agentVersion);
  const forceRebootTitle = !online
    ? offlineTitle
    : !forceRebootSupported
      ? t("deviceActions.forceRebootAgentUpgradeRequired", { version: FORCE_REBOOT_MIN_AGENT_VERSION })
      : t("deviceActions.forceRebootHint");
  const openForceReboot = () => {
    if (menuOpen) moreTriggerRef.current?.focus();
    else if (powerMenuOpen) powerTriggerRef.current?.focus();
    closeMenus();
    setForceRebootOpen(true);
  };
  const forceRebootMenuItem = canForceReboot && (
    <button
      type="button"
      data-testid="device-power-action-force-reboot"
      onClick={openForceReboot}
      aria-disabled={(!online || !forceRebootSupported) || undefined}
      title={forceRebootTitle}
      role="menuitem"
      tabIndex={-1}
      className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm text-destructive hover:bg-destructive/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
    >
      <RotateCcw className="h-4 w-4" />
      {t("deviceActions.forceRebootNow")}
    </button>
  );
  const forceRebootDialog = forceRebootOpen && (
    <ForceRebootDialog
      open
      device={{ id: device.id, hostname: device.hostname, os: device.os }}
      onClose={() => setForceRebootOpen(false)}
      onCompleted={() =>
        showToast({
          type: "success",
          message: t("deviceActions.forceRebootQueued", { hostname: device.hostname }),
        })
      }
    />
  );

  // Disabled with its reason. A run only starts on a device that is online now, and
  // the server's 409s stay the real check (see the note at the top of this file:
  // this is not a queued command).
  const vendorUpdatesSupported = vendorObserve
    ? agentSupportsOemObserve(device.agentVersion)
    : agentSupportsOemUpdates(device.agentVersion);
  const vendorMinAgentVersion = vendorObserve ? OEM_OBSERVE_MIN_AGENT_VERSION : OEM_UPDATE_MIN_AGENT_VERSION;
  const vendorUpdatesReason = !online
    ? offlineTitle
    : !vendorUpdatesSupported
      ? t("deviceActions.runVendorUpdatesAgentUpgradeRequired", { version: vendorMinAgentVersion })
      : vendorLaneClosed
        ? t("runVendorUpdatesDialog.refusal.laneClosed")
        : undefined;
  const openVendorUpdates = () => {
    if (vendorUpdatesReason) return;
    if (menuOpen) moreTriggerRef.current?.focus();
    closeMenus();
    setVendorUpdatesOpen(true);
  };
  const runVendorUpdatesMenuItem = vendorLane && (
    <button
      type="button"
      data-testid="device-action-run-vendor-updates"
      onClick={openVendorUpdates}
      aria-disabled={vendorUpdatesReason ? true : undefined}
      title={vendorUpdatesReason ?? t("deviceActions.runVendorUpdatesHint")}
      role="menuitem"
      tabIndex={-1}
      className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
    >
      <PackageCheck className="h-4 w-4" />
      {t("deviceActions.runVendorUpdates")}
    </button>
  );
  const runVendorUpdatesDialog = vendorUpdatesOpen && vendorLane && (
    <RunVendorUpdatesDialog
      open
      device={{ id: device.id, hostname: device.hostname }}
      lane={vendorLane}
      onClose={() => setVendorUpdatesOpen(false)}
      onCompleted={() => announceOemRunQueued(device.id)}
    />
  );

  const closeModal = () => {
    if (!loading) {
      setModalType("none");
    }
  };

  const modalCfg =
    modalType === "none" || modalType === "decommission"
      ? null
      : getModalConfig(modalType, device, t);

  // Same JSX, testids, and handlers rendered by both the compact and full
  // menu below — computed once so the two variants can't drift.
  const removed = device.status === "decommissioned";
  const removeOrRestoreItems = removed ? (
    <>
      {record.has("restore") && (
        <button
          type="button"
          data-testid="device-action-restore"
          onClick={() => handleAction("restore")}
          role="menuitem"
          tabIndex={-1}
          className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm text-success hover:bg-success/10"
        >
          <RotateCcw className="h-4 w-4" />
          {recordLabel("restore")}
        </button>
      )}
      {record.has("permanent-delete") && (
        <button
          type="button"
          data-testid="device-action-permanent-delete"
          onClick={() => handleAction("permanent-delete")}
          role="menuitem"
          tabIndex={-1}
          className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm text-destructive hover:bg-destructive/10"
        >
          <Trash2 className="h-4 w-4" />
          {recordLabel("permanent-delete")}
        </button>
      )}
    </>
  ) : record.has("decommission") ? (
    <button
      type="button"
      data-testid="device-action-remove"
      onClick={() => handleAction("decommission")}
      role="menuitem"
      tabIndex={-1}
      className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm text-destructive hover:bg-destructive/10"
    >
      <Trash2 className="h-4 w-4" />
      {recordLabel("decommission")}{" "}
    </button>
  ) : null;
  const hasRemoveOrRestore = removed ? record.has("restore") || record.has("permanent-delete") : record.has("decommission");
  // With its divider, so a user offered none of them sees no trailing rule.
  const removeOrRestoreMenuItems = hasRemoveOrRestore && (
    <>
      <hr className="my-1" />
      {removeOrRestoreItems}
    </>
  );

  const chatGate = menuOpen && canStartChat && (device.deviceClass ?? "agent") === "agent" && device.status !== "decommissioned"
    ? startChat.gateFor(device.id)
    : undefined;
  const openChat = () => {
    moreTriggerRef.current?.focus();
    closeMenus();
    startChat.open(startChatDeviceFrom(device));
  };
  const chatMenuItem = chatGate && <StartChatMenuItem menuRole gate={chatGate} onSelect={openChat} />;

  // One copy for the compact and desktop "…" menus (the phone sheet builds its
  // own via sheetItem), so the two cannot drift.
  const restartAgentMenuItem = canRecoverAgent ? (
    <button
      type="button"
      data-testid="device-action-restart-agent"
      onClick={() => handleAction("restart-agent")}
      role="menuitem"
      tabIndex={-1}
      className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
    >
      <RotateCw className="h-4 w-4" />
      {t("deviceActions.restartAgent")}
    </button>
  ) : null;

  if (compact) {
    return (
      <>
        <DropdownRoot open={menuOpen} onClose={closeMenus}>
          <button
            type="button"
            ref={moreTriggerRef}
            data-testid="device-actions-menu"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={t("deviceActions.moreActions")}
            title={t("deviceActions.moreActions")}
            onClick={() => setMenuOpen(!menuOpen)}
            className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted"
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </button>
          <DropdownPopup>
              {isolationMenu.item}
              {canRunScript && (
<button
                type="button"
                onClick={() => handleAction("run-script")}
                aria-disabled={runScriptUnavailableTitle ? true : undefined}
                title={runScriptTitle}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                <Play className="h-4 w-4" />
                {runScriptLabel}{" "}
              </button>
)}
              {chatMenuItem}
              <ConnectDesktopButton
                deviceId={device.id}
                compact
                disabled={!online}
                disabledTitle={offlineTitle}
                isHeadless={device.isHeadless}
                desktopAccess={device.desktopAccess}
                remoteAccessPolicy={device.remoteAccessPolicy}
                helperLifecycleMode={device.helperLifecycleMode}
              />
              {canUseRemoteTools && (
                <button
                  type="button"
                  onClick={() => handleAction("remote-tools")}
                  aria-disabled={
                    !online || device.remoteAccessPolicy?.remoteTools === false
                      ? true
                      : undefined
                  }
                  title={
                    offlineTitle ??
                    (device.remoteAccessPolicy?.remoteTools === false
                      ? `Remote tools disabled by policy${device.remoteAccessPolicy?.policyName ? ` "${device.remoteAccessPolicy.policyName}"` : ""}`
                      : undefined)
                  }
                  role="menuitem"
                  tabIndex={-1}
                  className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                >
                  <Wrench className="h-4 w-4" />
                  {t("deviceActions.remoteTools")}{" "}
                </button>
              )}
{canRefreshInventory && (
              <button
                type="button"
                onClick={() => handleAction("refresh")}
                aria-disabled={(!online) || undefined}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                <RefreshCw className="h-4 w-4" />
                <RefreshLabel />{" "}
              </button>
)}
              {canReboot && (
<button
                type="button"
                onClick={() => handleAction("reboot")}
                aria-disabled={(!online) || undefined}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                <RotateCcw className="h-4 w-4" />
                {recordLabel("reboot")}{" "}
              </button>
)}
              {forceRebootMenuItem}
              {canWake && device.status === "offline" && (
                <button
                  type="button"
                  onClick={() => handleAction("wake")}
                  role="menuitem"
                  tabIndex={-1}
                  className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
                >
                  <Zap className="h-4 w-4" />
                  {recordLabel("wake")}{" "}
                </button>
              )}
              {canRebootSafeMode && (
                <button
                  type="button"
                  onClick={() => handleAction("reboot_safe_mode")}
                  aria-disabled={(!online) || undefined}
                  role="menuitem"
                  tabIndex={-1}
                  className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm text-warning hover:bg-warning/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                >
                  <Shield className="h-4 w-4" />
                  {recordLabel("reboot-safe-mode")}{" "}
                </button>
              )}
              {runVendorUpdatesMenuItem}
              {canDeploySoftware && (
<button
                type="button"
                onClick={() => handleAction("deploy-software")}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
              >
                <Package className="h-4 w-4" />
                {recordLabel("deploy-software")}{" "}
              </button>
)}
{device.os === "macos" && (
                <button
                  type="button"
                  data-testid="device-install-homebrew"
                  onClick={() => handleAction("install-homebrew")}
                  role="menuitem"
                  tabIndex={-1}
                  className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
                >
                  <Beer className="h-4 w-4" />
                  {t("deviceActions.installHomebrew")}{" "}
                </button>
              )}
{canClearSessions && (
                            <button
                type="button"
                onClick={() => handleAction("clear-sessions")}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
              >
                <XCircle className="h-4 w-4" />
                {t("deviceActions.clearSessions")}{" "}
              </button>
)}
              {restartAgentMenuItem}
              <hr className="my-1" />
              {canMoveSite && (
<button
                type="button"
                onClick={() => handleAction("change-site")}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
              >
                <MapPin className="h-4 w-4" />
                {recordLabel("move-site")}{" "}
              </button>
)}
              {canMaintenance && (
<button
                type="button"
                onClick={() => handleAction("maintenance")}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
              >
                <Shield className="h-4 w-4" />
                {maintenanceLabel}
              </button>
)}
              {removeOrRestoreMenuItems}
            </DropdownPopup>
        </DropdownRoot>

        {forceRebootDialog}
        {runVendorUpdatesDialog}
        {startChat.dialog}
        {isolationMenu.dialog}
        {modalType === "decommission" ? (
          <RemoveDeviceDialog
            open
            targets={[{ hostname: device.hostname, status: device.status }]}
            onClose={closeModal}
            onConfirm={(choice) => void handleConfirm(choice)}
            isLoading={loading}
            confirmTestId="device-actions-remove-confirm"
          />
        ) : modalCfg && (
          <ConfirmDialog
            open
            onClose={closeModal}
            onConfirm={() => void handleConfirm()}
            title={modalCfg.title}
            message={modalCfg.message}
            confirmLabel={modalCfg.confirmLabel}
            variant={modalCfg.variant}
            isLoading={loading}
          />
        )}
      </>
    );
  }

  // #9026: exactly one filled primary — Run Script while online, Wake while
  // offline (Run Script, still enabled for queueing, drops to outline then).
  // Anything unavailable renders as the outline variant (never a
  // faded filled button) and stays focusable via aria-disabled, with its reason
  // wired through aria-describedby so keyboard and screen-reader users get it.
  // A queued Run Script is not unavailable: its hint is its `title` (the
  // accessible description when nothing sets aria-describedby) and, on phones,
  // the visible reason line.
  const showWake = canWake && device.status === "offline";
  const remoteToolsPolicyTitle =
    device.remoteAccessPolicy?.remoteTools === false
      ? `Remote tools disabled by policy${device.remoteAccessPolicy?.policyName ? ` "${device.remoteAccessPolicy.policyName}"` : ""}`
      : undefined;
  const remoteToolsTitle = offlineTitle ?? remoteToolsPolicyTitle;
  const remoteToolsUnavailable =
    !online || device.remoteAccessPolicy?.remoteTools === false;

  const reasonSpans = (
    <>
      {offlineTitle && (
        <span id={offlineReasonId} className="sr-only">
          {offlineTitle}
        </span>
      )}
      {remoteToolsTitle && remoteToolsTitle !== offlineTitle && (
        <span id={remoteToolsReasonId} className="sr-only">
          {remoteToolsTitle}
        </span>
      )}
    </>
  );

  // #9028: phone width — the same primary rule, then one "Actions" button that
  // opens a bottom sheet listing every other header action. A disabled item
  // shows its reason as a visible second line (no hover on touch screens).
  const renderPhoneRow = () => {
    const sheetItem = (opts: {
      action: string;
      label: string;
      icon: ReactNode;
      reason?: string;
      tone?: "warning" | "destructive";
      testId?: string;
      onSelect?: () => void;
    }) => (
      <button
        key={opts.action}
        type="button"
        role="menuitem"
        tabIndex={-1}
        data-testid={opts.testId}
        disabled={!!opts.onSelect && !!opts.reason}
        title={opts.onSelect ? opts.reason : undefined}
        aria-disabled={opts.reason ? true : undefined}
        onClick={() => {
          if (opts.reason) return;
          if (opts.onSelect) opts.onSelect();
          else void handleAction(opts.action);
        }}
        className={`flex min-h-11 w-full items-start gap-3 px-4 py-2.5 text-left text-sm hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:text-muted-foreground aria-disabled:hover:bg-transparent ${
          opts.tone === "destructive"
            ? "text-destructive"
            : opts.tone === "warning"
              ? "text-warning"
              : ""
        }`}
      >
        <span className="mt-0.5 shrink-0" aria-hidden="true">
          {opts.icon}
        </span>
        <span className="min-w-0">
          <span className="block">{opts.label}</span>
          {opts.reason && <span className="block text-xs text-muted-foreground">{opts.reason}</span>}
        </span>
      </button>
    );
    const queuedReason = online ? undefined : offlineTitle;
    return (
      <div data-testid="device-header-actions" className="flex w-full flex-wrap items-center gap-2">
        {reasonSpans}
        {showWake ? (
          <button
            type="button"
            onClick={() => {
              if (!loading) void handleAction("wake");
            }}
            aria-disabled={loading || undefined}
            title={t("deviceActions.sendAWakeOnLanPacket")}
            className={`${FILLED_BUTTON} flex-1 justify-center`}
          >
            <Zap className="h-4 w-4" aria-hidden="true" />
            {recordLabel("wake")}
          </button>
        ) : canRunScript ? (
          <button
            type="button"
            onClick={() => {
              if (!runScriptUnavailableTitle && !loading) void handleAction("run-script");
            }}
            aria-disabled={runScriptUnavailableTitle || loading ? true : undefined}
            title={runScriptTitle}
            aria-describedby={runScriptUnavailableTitle ? offlineReasonId : undefined}
            className={`${online ? FILLED_BUTTON : OUTLINE_BUTTON} flex-1 justify-center`}
          >
            <Play className="h-4 w-4" aria-hidden="true" />
            {runScriptLabel}
          </button>
        ) : null}
        <DropdownRoot open={menuOpen} onClose={closeMenus}>
          <button
            type="button"
            ref={moreTriggerRef}
            data-testid="device-actions-sheet-trigger"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => {
              if (loading) return;
              setMenuOpen(!menuOpen);
            }}
            aria-disabled={loading ? true : undefined}
            className={OUTLINE_BUTTON}
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            {t("common:labels.actions")}
          </button>
          {menuOpen && (
            <div
              aria-hidden="true"
              className="fixed inset-0 z-40 bg-background/60"
              onClick={closeMenus}
            />
          )}
          <DropdownPopup
            testId="device-actions-sheet"
            label={t("common:labels.actions")}
            sheetClassName="fixed inset-x-0 bottom-0 z-50 max-h-[75vh] overflow-y-auto rounded-t-xl border-t bg-card pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] shadow-lg"
          >
            {isolationMenu.item}
            {showWake && canRunScript &&
              sheetItem({
                action: "run-script",
                label: runScriptLabel,
                icon: <Play className="h-4 w-4" />,
                reason: runScriptUnavailableTitle,
              })}
            {chatGate && sheetItem({
              action: START_CHAT_ACTION_ID,
              label: t("devices:startChat.menuLabel"),
              icon: <MessageSquarePlus className="h-4 w-4" />,
              reason: chatGate.disabledReason,
              testId: "device-action-start-chat",
              onSelect: openChat,
            })}
            <ConnectDesktopButton
              deviceId={device.id}
              compact
              disabled={!online}
              disabledTitle={offlineTitle}
              isHeadless={device.isHeadless}
              desktopAccess={device.desktopAccess}
              remoteAccessPolicy={device.remoteAccessPolicy}
              helperLifecycleMode={device.helperLifecycleMode}
            />
            {canUseRemoteTools &&
              sheetItem({
                action: "remote-tools",
                label: t("deviceActions.remoteTools"),
                icon: <Wrench className="h-4 w-4" />,
                reason: remoteToolsUnavailable ? remoteToolsTitle : undefined,
              })}
            <DelegateToOperatorButton
              orgId={device.orgId}
              deviceId={device.id}
              deviceLabel={device.displayName || device.hostname}
              orgLabel={device.orgName}
              source={{ kind: "device", id: device.id }}
              className="flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-muted"
            />
            <hr className="my-1" />
            {canReboot &&
              sheetItem({
              action: "reboot",
              label: recordLabel("reboot"),
              icon: <RotateCcw className="h-4 w-4" />,
              reason: queuedReason,
            })}
            {canForceReboot &&
              sheetItem({
                action: "force_reboot",
                label: t("deviceActions.forceRebootNow"),
                icon: <RotateCcw className="h-4 w-4" />,
                reason: !online || !forceRebootSupported ? forceRebootTitle : undefined,
                tone: "destructive",
                testId: "device-power-action-force-reboot",
              })}
            {canRebootSafeMode &&
              sheetItem({
                action: "reboot_safe_mode",
                label: recordLabel("reboot-safe-mode"),
                icon: <Shield className="h-4 w-4" />,
                reason: queuedReason,
                tone: "warning",
              })}
            {canShutdown &&
              sheetItem({
              action: "shutdown",
              label: recordLabel("shutdown"),
              icon: <Power className="h-4 w-4" />,
              reason: queuedReason,
              tone: "destructive",
            })}
            {canRefreshInventory &&
sheetItem({
              action: "refresh",
              label: t("deviceActions.refresh"),
              icon: <RefreshCw className="h-4 w-4" />,
              reason: queuedReason,
            })}
            {canMaintenance &&
              sheetItem({
              action: "maintenance",
              label: maintenanceLabel,
              icon: <Shield className="h-4 w-4" />,
            })}
            <hr className="my-1" />
            {vendorLane &&
              sheetItem({
                action: "run_vendor_updates",
                label: t("deviceActions.runVendorUpdates"),
                icon: <PackageCheck className="h-4 w-4" />,
                reason: vendorUpdatesReason,
                testId: "device-action-run-vendor-updates",
              })}
            {canDeploySoftware &&
              sheetItem({
              action: "deploy-software",
              label: recordLabel("deploy-software"),
              icon: <Package className="h-4 w-4" />,
            })}
            {device.os === "macos" &&
              sheetItem({
                action: "install-homebrew",
                label: t("deviceActions.installHomebrew"),
                icon: <Beer className="h-4 w-4" />,
                testId: "device-install-homebrew",
              })}
            {canClearSessions &&
sheetItem({
              action: "clear-sessions",
              label: t("deviceActions.clearSessions"),
              icon: <XCircle className="h-4 w-4" />,
            })}
            {canRecoverAgent &&
              sheetItem({
                action: "restart-agent",
                label: t("deviceActions.restartAgent"),
                icon: <RotateCw className="h-4 w-4" />,
                testId: "device-action-restart-agent",
              })}
            {canMoveSite &&
              sheetItem({
              action: "change-site",
              label: recordLabel("move-site"),
              icon: <MapPin className="h-4 w-4" />,
            })}
            {canMoveOrg &&
              sheetItem({
                action: "move-org",
                label: t("deviceActions.moveOrg"),
                icon: <ArrowRightLeft className="h-4 w-4" />,
                testId: "device-action-move-org",
              })}
            {canEditDetails &&
sheetItem({
              action: "edit-details",
              label: t("deviceActions.editDetails"),
              icon: <Pencil className="h-4 w-4" />,
            })}
            {removeOrRestoreMenuItems}
          </DropdownPopup>
        </DropdownRoot>
        {/* Touch has no hover: when the primary (Run Script) is unavailable,
            say why in plain sight instead of leaving a tap that does nothing;
            when it will wait for the device (#13116), say that instead. */}
        {!showWake && canRunScript && runScriptTitle && (
          <p data-testid="device-phone-primary-reason" className="w-full text-xs text-muted-foreground">
            {runScriptTitle}
          </p>
        )}
        {/* Secondary page actions come after the primary + menu pair so the
            primary keeps the first row to itself. */}
        {extraActions}
      </div>
    );
  };

  return (
    <>
      {/* Desktop row is right-aligned so a second row of buttons ends flush
          with the first instead of leaving a ragged right edge beside the title. */}
      {isPhone ? renderPhoneRow() : (
      <div data-testid="device-header-actions" className="flex flex-wrap items-center gap-2 2xl:justify-end">
        {reasonSpans}
        {extraActions}
        {/* When the device is offline, Wake is the one action that matters —
            promote it to the primary header button instead of burying it in the
            Power dropdown, where every other action is disabled anyway. */}
        {showWake && (
          <button
            type="button"
            onClick={() => {
              if (!loading) void handleAction("wake");
            }}
            aria-disabled={loading || undefined}
            title={t("deviceActions.sendAWakeOnLanPacket")}
            className={FILLED_BUTTON}
          >
            <Zap className="h-4 w-4" aria-hidden="true" />
            {recordLabel("wake")}{" "}
          </button>
        )}
        {canRunScript && (
          <button
            type="button"
            onClick={() => {
              if (!runScriptUnavailableTitle && !loading) void handleAction("run-script");
            }}
            aria-disabled={runScriptUnavailableTitle || loading ? true : undefined}
            title={runScriptTitle}
            aria-describedby={runScriptUnavailableTitle ? offlineReasonId : undefined}
            className={online ? FILLED_BUTTON : OUTLINE_BUTTON}
          >
            <Play className="h-4 w-4" aria-hidden="true" />
            {runScriptLabel}{" "}
          </button>
        )}
        {/* W08 of #5205 (#5246). Renders nothing unless the AI Operator flags
            are on, so this row is unchanged for every deployment that has not
            enabled the feature (decision D2: internal/test orgs only). No
            `online` gate: a task is durable work with its own deadline, not an
            immediate command — the coordinator waits for the device rather
            than the technician having to. */}
        <DelegateToOperatorButton
          orgId={device.orgId}
          deviceId={device.id}
          deviceLabel={device.displayName || device.hostname}
          orgLabel={device.orgName}
          source={{ kind: "device", id: device.id }}
          className={OUTLINE_BUTTON}
        />
        <ConnectDesktopButton
          deviceId={device.id}
          disabled={!online}
          disabledTitle={offlineTitle}
          isHeadless={device.isHeadless}
          desktopAccess={device.desktopAccess}
          remoteAccessPolicy={device.remoteAccessPolicy}
          helperLifecycleMode={device.helperLifecycleMode}
          remoteAccessProviders={device.remoteAccessProviders}
          remoteAccessDefaultProviderId={device.remoteAccessDefaultProviderId}
        />
        {canUseRemoteTools && (
          <button
            type="button"
            onClick={() => {
              if (!remoteToolsUnavailable && !loading) void handleAction("remote-tools");
            }}
            aria-disabled={remoteToolsUnavailable || loading ? true : undefined}
            title={remoteToolsTitle}
            aria-describedby={
              remoteToolsTitle
                ? remoteToolsTitle === offlineTitle
                  ? offlineReasonId
                  : remoteToolsReasonId
                : undefined
            }
            className={OUTLINE_BUTTON}
          >
            <Wrench className="h-4 w-4" aria-hidden="true" />
            {t("deviceActions.remoteTools")}{" "}
          </button>
        )}
        {showPowerMenu && (
        <DropdownRoot open={powerMenuOpen} onClose={closeMenus}>
          <button
            type="button"
            onClick={() => {
              if (!online || loading) return;
              setPowerMenuOpen(!powerMenuOpen);
              setMenuOpen(false);
            }}
            aria-disabled={!online || loading ? true : undefined}
            title={offlineTitle}
            aria-describedby={offlineTitle ? offlineReasonId : undefined}
            ref={powerTriggerRef}
            data-testid="device-power-menu"
            aria-haspopup="menu"
            aria-expanded={powerMenuOpen}
            className={OUTLINE_BUTTON}
          >
            <Power className="h-4 w-4" />
            {t("deviceActions.power")}{" "}
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
          </button>
          <DropdownPopup>
              {canReboot && (
<button
                type="button"
                onClick={() => handleAction("reboot")}
                aria-disabled={(!online) || undefined}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                <RotateCcw className="h-4 w-4" />
                {recordLabel("reboot")}{" "}
              </button>
)}
              {forceRebootMenuItem}
              {canRebootSafeMode && (
                <button
                  type="button"
                  onClick={() => handleAction("reboot_safe_mode")}
                  aria-disabled={(!online) || undefined}
                  role="menuitem"
                  tabIndex={-1}
                  className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm text-warning hover:bg-warning/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                >
                  <Shield className="h-4 w-4" />
                  {recordLabel("reboot-safe-mode")}{" "}
                </button>
              )}
              {canShutdown && (
<button
                type="button"
                onClick={() => handleAction("shutdown")}
                aria-disabled={(!online) || undefined}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm text-destructive hover:bg-destructive/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                <Power className="h-4 w-4" />
                {recordLabel("shutdown")}{" "}
              </button>
)}
              <hr className="my-1" />
              {/* #4936: maintenance is a DB flag, not an agent command, so it
                  carries no `!online` gate of its own — it is the action you
                  want immediately before the Reboot above. Same label logic and
                  same ConfirmDialog route as the "…" menu entry. NOTE: the
                  Power BUTTON keeps its pre-existing `!online` gate (#2013), so
                  for a device already in maintenance this dropdown cannot open
                  and exit stays on the "…" menu; relaxing that gate is pinned by
                  test and deliberately not touched here. */}
              {canMaintenance && (
<button
                type="button"
                data-testid="device-power-action-maintenance"
                onClick={() => handleAction("maintenance")}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
              >
                <Shield className="h-4 w-4" />
                {maintenanceLabel}
              </button>
)}
            </DropdownPopup>
        </DropdownRoot>
        )}
        <DropdownRoot open={menuOpen} onClose={closeMenus}>
          <button
            type="button"
            ref={moreTriggerRef}
            data-testid="device-actions-menu"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={t("deviceActions.moreActions")}
            title={t("deviceActions.moreActions")}
            onClick={() => {
              if (loading) return;
              setMenuOpen(!menuOpen);
              setPowerMenuOpen(false);
            }}
            aria-disabled={loading ? true : undefined}
            className="flex h-9 w-9 items-center justify-center rounded-md border bg-background transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </button>
          <DropdownPopup>
              {isolationMenu.item}
              {chatMenuItem}
{canRefreshInventory && (
              <button
                type="button"
                onClick={() => handleAction("refresh")}
                aria-disabled={(!online || loading) || undefined}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                <RefreshCw className="h-4 w-4" />
                <RefreshLabel />{" "}
              </button>
)}
              {canMaintenance && (
<button
                type="button"
                onClick={() => handleAction("maintenance")}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
              >
                <Shield className="h-4 w-4" />
                {maintenanceLabel}
              </button>
)}
              {runVendorUpdatesMenuItem}
              {canDeploySoftware && (
<button
                type="button"
                onClick={() => handleAction("deploy-software")}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
              >
                <Package className="h-4 w-4" />
                {recordLabel("deploy-software")}{" "}
              </button>
)}
{device.os === "macos" && (
                <button
                  type="button"
                  data-testid="device-install-homebrew"
                  onClick={() => handleAction("install-homebrew")}
                  role="menuitem"
                  tabIndex={-1}
                  className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
                >
                  <Beer className="h-4 w-4" />
                  {t("deviceActions.installHomebrew")}{" "}
                </button>
              )}
{canClearSessions && (
                            <button
                type="button"
                onClick={() => handleAction("clear-sessions")}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
              >
                <XCircle className="h-4 w-4" />
                {t("deviceActions.clearSessions")}{" "}
              </button>
)}
              {restartAgentMenuItem}
              {canMoveSite && (
<button
                type="button"
                onClick={() => handleAction("change-site")}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
              >
                <MapPin className="h-4 w-4" />
                {recordLabel("move-site")}{" "}
              </button>
)}
              {/* Full menu only: DeviceDetailPage is the one host that handles
                  "move-org"; the compact variant has no consumer that would. */}
              {canMoveOrg && (
                <button
                  type="button"
                  data-testid="device-action-move-org"
                  onClick={() => handleAction("move-org")}
                  role="menuitem"
                  tabIndex={-1}
                  className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
                >
                  <ArrowRightLeft className="h-4 w-4" />
                  {t("deviceActions.moveOrg")}{" "}
                </button>
              )}
{canEditDetails && (
              <button
                type="button"
                onClick={() => handleAction("edit-details")}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
              >
                <Pencil className="h-4 w-4" />
                {t("deviceActions.editDetails")}{" "}
              </button>
)}
              {removeOrRestoreMenuItems}
            </DropdownPopup>
        </DropdownRoot>
      </div>
      )}

      {forceRebootDialog}
      {runVendorUpdatesDialog}
      {startChat.dialog}
      {isolationMenu.dialog}
      {modalType === "decommission" ? (
        <RemoveDeviceDialog
          open
          targets={[{ hostname: device.hostname, status: device.status }]}
          onClose={closeModal}
          onConfirm={(choice) => void handleConfirm(choice)}
          isLoading={loading}
          confirmTestId="device-actions-remove-confirm"
        />
      ) : modalCfg && (
        <ConfirmDialog
          open
          onClose={closeModal}
          onConfirm={() => void handleConfirm()}
          title={modalCfg.title}
          message={modalCfg.message}
          confirmLabel={modalCfg.confirmLabel}
          variant={modalCfg.variant}
          isLoading={loading}
        />
      )}
    </>
  );
}
