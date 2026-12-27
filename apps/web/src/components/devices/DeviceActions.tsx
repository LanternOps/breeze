import { startChatDeviceFrom, useCanStartChat, useStartChat, START_CHAT_ACTION_ID } from "./startChat/useStartChat";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { usePermissions } from "../../lib/permissions";
import { ChevronDown, MoreHorizontal, Power, Wrench } from "lucide-react";
import type { OemLane } from "@breeze/shared";
import type { Device } from "./deviceTypes";
import { connectionStatus, useRedrawAtMaintenanceEnd, withConnection } from "./deviceConnection";
import ConnectDesktopButton, { type ConnectDesktopItem } from "../remote/ConnectDesktopButton";
import { ActionMenu } from "../shared/ActionMenu";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import RemoveDeviceDialog from "./RemoveDeviceDialog";
import { useIsolationMenu } from "./networkIsolation/useIsolationMenu";
import ForceRebootDialog from "./ForceRebootDialog";
import RestartBitLockerChoiceBox from "./RestartBitLockerChoiceBox";
import { isRestartAction, isWindowsOs, restartBitLockerAnswer } from "./restartBitLockerChoice";
import type { RestartBitLockerOptions } from "../../services/deviceActions";
import RunVendorUpdatesDialog from "./RunVendorUpdatesDialog";
import { announceOemRunQueued, readOemStatus } from "./vendorUpdatesApi";
import { showToast } from "../shared/Toast";
import {
  DEVICE_ACTION_ICONS,
  DEVICE_MENU_HANDLERS,
  buildDeviceActions,
  deviceLiveSessionReason,
  deviceMenuEntries,
  deviceMenuFacts,
  type DeviceRegistryActionId,
} from "./list/deviceActions";
import { DEVICE_RECORD_ONLY_ACTION_IDS, type DeviceRecordFacts } from "./list/deviceRecordActions";
import { deviceMenuItems, POWER_IDS } from "./deviceRecordMenu";
import { MenuSlot } from "./MenuSlot";
import { LOCK_OFFLINE_WAIT_MINUTES, lockSkipReasons, partitionLockTargets } from "./lockEligibility";
import { REBOOT_QUESTION, rebootTiming } from "./rebootQuestion";
import { ENABLE_ENDPOINT_MESSAGING } from "@/lib/featureFlags";
import { DelegateToOperatorButton } from "../aiOperator/DelegateToOperatorButton";
import { isInMaintenance } from "../../lib/maintenanceResource";
import { useCanMoveDeviceOrg } from "@/lib/moveOrgCapability";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { deviceLabelWithHostname } from "@/lib/deviceDisplayLabel";
import { watchForNextStep, type NextStepWatch } from "./nextStep";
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
// Run Script is gated that way (#13116) by the registry, here as in the device
// row menus and the grid card. When the device is not online (and not
// decommissioned) it stays enabled, is labelled "Run script when online", and
// its title says the run waits for the next check-in. A decommissioned device gets it disabled,
// with the registry's reason.
//
// Reboot follows the same rule (#14905, owner's ruling): "Reboot when online",
// and its question says that the reboot waits for the next check-in, with the
// text the device list uses (`rebootQuestion.ts`). The Power menu opens when at
// least one item in it can be used, so only a removed device keeps it shut.
//
// Shut down, Reboot to Safe Mode, Force reboot and Refresh stay online-only,
// on purpose, also where the API would queue them: a device with a waiting shut
// down turns off as soon as it returns.
//
// #13852 W3a3, #14030: the actions this page shares with the device list (Run
// script, Start chat, the power commands, Wake, Deploy software, maintenance,
// Move to site, Edit details, Remove, Restore, Delete permanently) read the
// list's action registry (`list/deviceActions.ts`, the `record` surface) for
// their label, icon, the permission that offers them and the reason that
// disables them, so a device in a given state is gated the same way here as in
// the list and on the card. The actions only this page has are registry entries
// too (`list/deviceRecordActions.ts`, #14902). Every entry this page does not
// draw as a button goes into More actions. The live-session reason
// (`deviceLiveSessionReason`) is the one the list's Connect gives.
//
// The `!online` gates on Connect Desktop and Remote Tools are correct — those
// are live sessions. "Online" is the connection state (`connectionStatus`):
// maintenance is shown beside it and takes no action away.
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

type DeviceTranslation = ReturnType<typeof useTranslation<"devices">>["t"];

/** The name `DeviceDetailPage` runs an action under, where it differs from the registry's. */
const PAGE_ACTIONS: Partial<Record<DeviceRegistryActionId, string>> = {
  "move-site": "change-site",
  "maintenance-on": "maintenance",
  "maintenance-off": "maintenance",
  "reboot-safe-mode": "reboot_safe_mode",
  "refresh-inventory": "refresh",
};
/** The menu entry behind a question asked here, where its name differs. */
const ASKED_ENTRY: Partial<Record<ModalType, DeviceRegistryActionId>> = {
  reboot_safe_mode: "reboot-safe-mode",
  maintenance: "maintenance-off",
};
/** What the server refuses with "not online" until a device in maintenance has reported again. */
const NEEDS_STORED_ONLINE: ReadonlySet<DeviceRegistryActionId> = new Set<DeviceRegistryActionId>([
  "connect-desktop", "force-reboot", "vendor-updates",
]);
/** Actions whose question is asked here and waits for the device's state itself. */
const ASKS_HERE: ReadonlySet<DeviceRegistryActionId> = new Set<DeviceRegistryActionId>([
  "reboot", "reboot-safe-mode", "shutdown", "lock", "maintenance-off", "decommission", "clear-sessions", "install-homebrew",
  "restart-agent", "force-reboot",
]);

const RECORD_HANDLERS = {
  ...DEVICE_MENU_HANDLERS,
  ...Object.fromEntries(DEVICE_RECORD_ONLY_ACTION_IDS.map((id) => [id, async () => {}])),
};

const { wake: WakeIcon, "run-script": ScriptIcon } = DEVICE_ACTION_ICONS;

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
 * Extra answers a confirm dialog collected from the operator (#3987). Remove
 * asks whether to queue the agent uninstall, which the page-level handler
 * turns into the DELETE body. Reboot and Reboot to Safe Mode on a Windows
 * device may carry `bitLockerChoice: 'none'` (#13204), "Don't suspend
 * BitLocker this time", which the handler passes to the restart request.
 */
export interface DeviceActionOptions extends RestartBitLockerOptions {
  uninstallAgent?: boolean;
  /**
   * Set by a page-owned confirm dialog to mean "this already passed a gate,
   * execute it" (#5023). Never sent by an action trigger — a handler keying on
   * its absence is therefore gated for every present and future caller, which
   * is the same guarantee `uninstallAgent`'s absence gives Remove.
   */
  confirmed?: boolean;
}

export type DeviceActionsProps = {
  device: Device;
  /** Resolves to `false` when the action was not started and the page has said why:
   *  the question it was confirmed in then stays open. */
  onAction?: (action: string, device: Device, opts?: DeviceActionOptions) => void | Promise<void | false>;
  /** Page-level secondary actions (e.g. the Wisp link) rendered in the same
   *  wrapping row as the device actions, so they never sit in a separate column
   *  that squeezes into a two-line button. */
  extraActions?: ReactNode;
  /** The menu alone, for a device that another record shows (`DeviceMenu`). */
  menuOnly?: DeviceMenuOnly;
  /** A dialog that is asked here sent its request; every other action goes through `onAction`. */
  onActed?: () => void;
};

export interface DeviceMenuOnly {
  label: string;
  testId: string;
  triggerClassName?: string;
  /** Entries that need the record's own page, or that the place offers beside the menu. */
  leaveOut?: readonly DeviceRegistryActionId[];
  defaultOpen?: boolean;
  /** The device is being read again: nothing is sent before its state is known. */
  checking?: boolean;
  onOpenChange?: (open: boolean) => void;
}

type ModalType =
  | "none"
  | "reboot"
  | "reboot_safe_mode"
  | "shutdown"
  | "lock"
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
  const hostname = deviceLabelWithHostname(device.displayName, device.hostname);
  switch (type) {
    case "reboot": {
      const question = REBOOT_QUESTION[rebootTiming(device)];
      return {
        title: t(/* i18n-dynamic */ `deviceActions.confirm.${question}.title`),
        message: t(/* i18n-dynamic */ `deviceActions.confirm.${question}.message`, { hostname }),
        confirmLabel: t(/* i18n-dynamic */ `deviceActions.confirm.${question}.confirm`),
        variant: "warning",
      };
    }
    case "reboot_safe_mode":
      return {
        title: t("deviceActions.confirm.rebootSafeMode.title"),
        message: t("deviceActions.confirm.rebootSafeMode.message", { hostname }),
        confirmLabel: t("deviceActions.confirm.rebootSafeMode.confirm"),
        variant: "warning",
      };
    case "shutdown":
      return {
        title: t("deviceActions.confirm.shutdown.title"),
        message: t("deviceActions.confirm.shutdown.message", { hostname }),
        confirmLabel: t("deviceActions.confirm.shutdown.confirm"),
        variant: "destructive",
      };
    case "lock":
      return {
        title: t("deviceActions.confirm.lock.title"),
        // An offline device is locked only if it comes back in time (#14375).
        message: connectionStatus(device) === "online"
          ? t("deviceActions.confirm.lock.message", { hostname })
          : t("deviceActions.confirm.lock.messageOffline", { hostname, minutes: LOCK_OFFLINE_WAIT_MINUTES }),
        confirmLabel: t("deviceActions.confirm.lock.confirm"),
        variant: "warning",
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
        message: t("deviceActions.confirm.exitMaintenance.message", { hostname }),
        confirmLabel: t("deviceActions.confirm.exitMaintenance.confirm"),
        variant: "warning",
      };
    case "install-homebrew":
      return {
        title: t("deviceActions.confirm.installHomebrew.title"),
        message: t("deviceActions.confirm.installHomebrew.message", { hostname }),
        confirmLabel: t("deviceActions.confirm.installHomebrew.confirm"),
        variant: "warning",
      };
    case "restart-agent":
      // #9234: name the machine and say what the watchdog last told us, so the
      // tech knows before confirming whether anything is there to take it.
      return {
        title: t("deviceActions.confirm.restartAgent.title"),
        message: `${t("deviceActions.confirm.restartAgent.message", { hostname })} ${watchdogStateSentence(device, t)}`,
        confirmLabel: t("deviceActions.confirm.restartAgent.confirm"),
        variant: "warning",
      };
    case "clear-sessions":
      return {
        title: t("deviceActions.confirm.clearSessions.title"),
        message: t("deviceActions.confirm.clearSessions.message", { hostname }),
        confirmLabel: t("deviceActions.confirm.clearSessions.confirm"),
        variant: "warning",
      };
  }
}

/** Why the agent cannot lock this device, by the rule the API applies (#14375). */
function lockRefusal(device: Device, t: DeviceTranslation): string | undefined {
  const { eligible, skipped } = partitionLockTargets([device]);
  return eligible.length > 0 ? undefined : t("deviceActions.lockUnavailable", { reasons: lockSkipReasons(skipped, t) });
}

/** Whether this person may run any action of a device's menu but the ones left out; for a menu whose device is not read yet. */
export function useMayActOnDevices(leaveOut: readonly DeviceRegistryActionId[]): boolean {
  const { t } = useTranslation("devices");
  const { can } = usePermissions();
  return buildDeviceActions({ t, can, handlers: RECORD_HANDLERS, messagingEnabled: ENABLE_ENDPOINT_MESSAGING })
    .some(({ id, surfaces }) => surfaces.includes("record") && !leaveOut.includes(id));
}

const MORE_TRIGGER =
  "flex h-9 w-9 items-center justify-center rounded-md border bg-background transition hover:bg-muted";

/** A question, a dialog or a request in flight belongs to one device: another device starts afresh. */
export default function DeviceActions(props: DeviceActionsProps) {
  return <DeviceRecordActions key={props.device.id} {...props} />;
}

function DeviceRecordActions({
  device,
  onAction,
  extraActions,
  menuOnly,
  onActed,
}: DeviceActionsProps) {
  const { t } = useTranslation("devices");
  const { can, permissions } = usePermissions();
  const canMoveOrg = useCanMoveDeviceOrg();
  // `can` is rebuilt every render; `permissions` is what it reads.
  const actions = useMemo(() => buildDeviceActions({
    t,
    can,
    handlers: canMoveOrg ? RECORD_HANDLERS : { ...RECORD_HANDLERS, "move-org": undefined },
    messagingEnabled: ENABLE_ENDPOINT_MESSAGING,
  }), [t, permissions, canMoveOrg]);
  const startChat = useStartChat();
  const canStartChat = useCanStartChat();
  const [forceRebootOpen, setForceRebootOpen] = useState(false);
  // #11065 W04: offered only when the status route names a lane, so with the
  // feature off this action shows nowhere. Windows only in v1.
  const vendorLanePossible = can("devices", "execute") && device.os === "windows";
  const [vendorLane, setVendorLane] = useState<OemLane | null>(null);
  // #11281: every category gate closed means the run can only come back 409 lane_closed.
  const [vendorLaneClosed, setVendorLaneClosed] = useState(false);
  // #12227: observe mode runs a read-only check with its own, higher agent minimum.
  const [vendorObserve, setVendorObserve] = useState(false);
  const [vendorUpdatesOpen, setVendorUpdatesOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(menuOnly?.defaultOpen ?? false);
  // Beside another record nothing is asked about the device before its menu is wanted.
  const [menuWanted, setMenuWanted] = useState(!menuOnly || menuOpen);
  const onMenuOpenChange = (open: boolean) => {
    setMenuOpen(open);
    if (open) setMenuWanted(true);
  };
  const leftOut = (id: DeviceRegistryActionId) => menuOnly?.leaveOut?.includes(id) ?? false;
  const [modalType, setModalType] = useState<ModalType>("none");
  // #13204: the restart confirm's "Don't suspend BitLocker this time" box.
  // Cleared whenever a confirm opens or closes, so it never reaches another
  // restart.
  const [skipBitLockerSuspend, setSkipBitLockerSuspend] = useState(false);
  const [loading, setLoading] = useState(false);
  // Holds from the first press, before `loading` is drawn: a double click runs once.
  const running = useRef(false);
  const offlineReasonId = useId();
  const remoteToolsReasonId = useId();
  // #9028: at phone width the header keeps one primary; everything else is in More actions.
  const isPhone = useMediaQuery("(max-width: 767px)");

  const asksForVendorLane = vendorLanePossible && menuWanted;
  useRedrawAtMaintenanceEnd(device);
  // Maintenance refuses no queued command. The connection state decides, as it does once the device reports again.
  const connection = connectionStatus(device);
  const online = connection === "online";
  const offlineTitle = deviceLiveSessionReason(connection, t);
  // `NEEDS_STORED_ONLINE` are the exception: the server takes them only while the stored status is `online`.
  // Remote tools open; one that needs such a session says so itself until the next heartbeat.
  const sessionTitle = deviceLiveSessionReason(device.status, t);
  const facts: DeviceRecordFacts = {
    os: device.os,
    agentVersion: device.agentVersion,
    remoteAccessPolicy: device.remoteAccessPolicy,
    vendorUpdates: vendorLane && { lane: vendorLane, closed: vendorLaneClosed, observe: vendorObserve },
  };
  // Beside another record, an action without a question of its own here waits
  // until the device is read. `isolation`: which of Isolate and Release it is.
  const [waiting, setWaiting] = useState<{ id: DeviceRegistryActionId; label: string; press: NextStepWatch; isolation?: string } | null>(null);
  const isolationMenu = useIsolationMenu(device, can("devices", "execute") && !leftOut("isolation"), menuOpen || waiting?.isolation !== undefined, onActed);
  const entries = deviceMenuEntries(actions, { ...withConnection(deviceMenuFacts(device), device), record: facts }, "record")
    // The server's refusals of Start chat are stated in its dialog; who may start one is this page's to ask (#14316).
    .filter(({ id }) => (id !== START_CHAT_ACTION_ID || canStartChat) && (id !== "reboot-safe-mode" || device.os === "windows"))
    .filter(({ id }) => !leftOut(id))
    // Isolation is an item only with its dialog behind it.
    .filter(({ id }) => id !== "isolation" || isolationMenu.item)
    // Reboot waits for the device; the other power commands stay online-only (see the comment at the top).
    .map((entry) => (POWER_IDS.includes(entry.id) && entry.id !== "reboot" && !entry.disabledReason ? { ...entry, disabledReason: offlineTitle } : entry))
    .map((entry) => (entry.id === "lock" && !entry.disabledReason ? { ...entry, disabledReason: lockRefusal(device, t) } : entry))
    .map((entry) => (NEEDS_STORED_ONLINE.has(entry.id) && !entry.disabledReason ? { ...entry, disabledReason: sessionTitle } : entry));
  const record = new Map(entries.map((entry) => [entry.id, entry]));
  const deviceName = deviceLabelWithHostname(device.displayName, device.hostname);
  const checking = menuOnly?.checking ?? false;
  /** Why the device's present state does not allow an action, if it does not. */
  const refusal = (id: DeviceRegistryActionId): string | undefined => {
    const entry = record.get(id);
    return entry ? entry.disabledReason : t("deviceRecord.notPossibleNow");
  };
  // The state may have changed under an open question: beside another record for
  // every action, on the device's own page for the power commands.
  const asked: DeviceRegistryActionId | null = forceRebootOpen ? "force-reboot"
    : modalType === "none" ? null : ASKED_ENTRY[modalType] ?? (modalType as DeviceRegistryActionId);
  const askedRefusal = asked && (menuOnly || POWER_IDS.includes(asked)) && !loading ? refusal(asked) : undefined;
  const askedBlocked = askedRefusal !== undefined || (asked !== null && checking);
  const askedNote = askedRefusal !== undefined ? (
    <p role="alert" className="mt-3 text-sm text-warning-ink">{askedRefusal}</p>
  ) : askedBlocked ? (
    <p role="status" className="mt-3 text-sm text-muted-foreground">{t("deviceRecord.checkingState")}</p>
  ) : null;
  // #13116: Run Script is a queued command, gated like the list row menu and
  // grid card: disabled only when the API would refuse it (decommissioned).
  // Not online but queueable means the run waits for the next check-in, and
  // the label and title say so before the click.
  const runScript = record.get("run-script");
  const runScriptTitle = runScript?.disabledReason ?? runScript?.hint;
  const wake = record.get("wake");
  const remoteTools = record.get("remote-tools");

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


  // The menu has handed focus back to its trigger by now, so a dialog opened
  // here restores focus there.
  const handleAction = async (action: string) => {
    if (running.current) return;
    if (
      action === "reboot" ||
      action === "reboot_safe_mode" ||
      action === "shutdown" ||
      action === "lock" ||
      // Entry falls THROUGH to the parent (see getModalConfig); only exit
      // confirms here.
      (action === "maintenance" && isInMaintenance(device)) ||
      action === "decommission" ||
      action === "clear-sessions" ||
      action === "install-homebrew" ||
      action === "restart-agent"
    ) {
      setSkipBitLockerSuspend(false);
      setModalType(action);
      return;
    }

    running.current = true;
    setLoading(true);
    try {
      await onAction?.(action, device);
    } finally {
      running.current = false;
      setLoading(false);
    }
  };

  const notStarted = (action: string) => t("deviceRecord.notStarted", { action, hostname: deviceName });
  useEffect(() => () => waiting?.press.stop(), [waiting]);
  useEffect(() => {
    if (!waiting || checking || (waiting.isolation && !isolationMenu.fresh)) return;
    const { id, label, press, isolation } = waiting;
    const reason = refusal(id) ?? (isolation === undefined ? undefined
      : isolationMenu.item?.testId === isolation ? isolationMenu.item.reason : t("deviceRecord.notPossibleNow"));
    setWaiting(null);
    if (reason !== undefined) showToast({ type: "warning", message: `${label}: ${reason}` });
    else if (press.wentOn()) showToast({ type: "warning", message: notStarted(label) });
    else if (isolation !== undefined) isolationMenu.item?.open();
    else choose(id);
    // Runs once the read is over, with the entries of that render.
  }, [waiting, checking, isolationMenu.fresh]);
  const wait = (id: DeviceRegistryActionId, label: string, isolation?: string) =>
    setWaiting({ id, label, isolation, press: watchForNextStep(document.activeElement) });
  // Opened again, the menu takes another choice: also when no answer comes.
  const onOpened = (open: boolean) => {
    if (open && waiting) {
      setWaiting(null);
      showToast({ type: "warning", message: notStarted(waiting.label) });
    }
    menuOnly?.onOpenChange?.(open);
  };

  const choose = (id: DeviceRegistryActionId) => {
    if (checking && !ASKS_HERE.has(id)) {
      wait(id, record.get(id)?.label ?? "");
      return;
    }
    // Owned here, not by the page: each dialog collects its own answers and sends the request (#8729, #11065).
    if (id === "force-reboot") setForceRebootOpen(true);
    else if (id === "vendor-updates") setVendorUpdatesOpen(true);
    else if (id === START_CHAT_ACTION_ID) startChat.open(startChatDeviceFrom(device));
    else void handleAction(PAGE_ACTIONS[id] ?? id);
  };

  const bitLockerBoxVisible = isRestartAction(modalType) && isWindowsOs(device.os);

  const handleConfirm = async (opts?: DeviceActionOptions) => {
    if (modalType === "none" || running.current) return;

    running.current = true;
    setLoading(true);
    try {
      // Only Remove and a ticked BitLocker box collect an answer. Forwarding a
      // bare `undefined` for every other action would change its call arity
      // for no reason, so the two shapes stay distinct.
      const restart = restartBitLockerAnswer(bitLockerBoxVisible, skipBitLockerSuspend);
      const answer = opts || restart ? { ...opts, ...restart } : undefined;
      const started = await (answer
        ? onAction?.(modalType, device, answer)
        : onAction?.(modalType, device));
      if (started === false) return;
      setModalType("none");
      setSkipBitLockerSuspend(false);
    } finally {
      running.current = false;
      setLoading(false);
    }
  };

  const forceRebootDialog = forceRebootOpen && (
    <ForceRebootDialog
      open
      device={{ id: device.id, hostname: device.hostname, name: deviceName, os: device.os }}
      blocked={askedBlocked}
      note={askedNote}
      onClose={() => setForceRebootOpen(false)}
      onCompleted={() => {
        showToast({
          type: "success",
          message: t("deviceActions.forceRebootQueued", { hostname: deviceName }),
        });
        onActed?.();
      }}
    />
  );

  const runVendorUpdatesDialog = vendorUpdatesOpen && vendorLane && (
    <RunVendorUpdatesDialog
      open
      device={{ id: device.id, hostname: deviceName }}
      lane={vendorLane}
      onClose={() => setVendorUpdatesOpen(false)}
      onCompleted={() => {
        announceOemRunQueued(device.id);
        onActed?.();
      }}
    />
  );

  const closeModal = () => {
    if (!loading) {
      setModalType("none");
      setSkipBitLockerSuspend(false);
    }
  };

  // Null when hidden:
  // ConfirmDialog spaces any non-null child, even one that renders nothing.
  const restartBitLockerBox = bitLockerBoxVisible ? (
    <RestartBitLockerChoiceBox
      visible
      checked={skipBitLockerSuspend}
      onChange={setSkipBitLockerSuspend}
    />
  ) : null;

  const modalCfg =
    modalType === "none" || modalType === "decommission"
      ? null
      : getModalConfig(modalType, device, t);

  // What a wide screen draws as a button or in the Power menu is left out of its
  // More actions. Its Power menu opens when an item in it can be used. It does not
  // for a removed device, and Reboot, the one of them the list offers too, is then
  // in More with its reason.
  const powerEntries = entries.filter(({ id }) => POWER_IDS.includes(id));
  const powerOpens = powerEntries.some(({ disabledReason }) => disabledReason === undefined);
  const inHeader = (id: DeviceRegistryActionId): boolean => {
    if (menuOnly) return false;
    if (id === "wake") return true;
    if (isPhone) return id === "run-script" && !wake;
    if (id === "reboot") return powerOpens;
    return id === "run-script" || id === "connect-desktop" || id === "remote-tools" || POWER_IDS.includes(id);
  };
  const powerItems = deviceMenuItems(powerEntries, choose);
  const chooseIsolation = () => {
    const item = isolationMenu.item;
    // Its last answer may be as old as the page.
    if (menuOnly && item && (checking || !isolationMenu.fresh)) wait("isolation", item.label, item.testId);
    else item?.open();
  };
  const moreMenu = (connect?: ConnectDesktopItem) => (
    <MenuSlot busy={loading} pending={waiting !== null} onOpenChange={onMenuOpenChange}>
      <ActionMenu
        // The name of the button is the word on it, which a phone shows.
        label={menuOnly?.label ?? (isPhone ? t("common:labels.actions") : t("deviceActions.moreActions"))}
        testId={menuOnly?.testId ?? "device-actions-menu"}
        defaultOpen={menuOnly?.defaultOpen}
        onOpenChange={onOpened}
        items={deviceMenuItems(entries.filter(({ id }) => !inHeader(id)), choose, {
          isolation: isolationMenu.item ? { ...isolationMenu.item, onSelect: chooseIsolation } : undefined,
          "connect-desktop": connect && { ...connect, onSelect: connect.start },
        })}
        triggerClassName={menuOnly?.triggerClassName ?? (isPhone && !menuOnly ? OUTLINE_BUTTON : MORE_TRIGGER)}
        trigger={isPhone && !menuOnly ? (
          <>
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            {t("common:labels.actions")}
          </>
        ) : undefined}
      />
    </MenuSlot>
  );

  // #9026: exactly one filled primary — Run Script while online, Wake while
  // offline (Run Script, still enabled for queueing, drops to outline then).
  // Anything unavailable renders as the outline variant (never a
  // faded filled button) and stays focusable via aria-disabled, with its reason
  // wired through aria-describedby so keyboard and screen-reader users get it.
  // A queued Run Script is not unavailable: its hint is its `title` (the
  // accessible description when nothing sets aria-describedby) and, on phones,
  // the visible reason line.
  const remoteToolsTitle = remoteTools?.disabledReason;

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

  const powerLabel = (
    <>
      <Power className="h-4 w-4" aria-hidden="true" />
      {t("deviceActions.power")}
      <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
    </>
  );
  const connect = {
    deviceId: device.id,
    disabled: sessionTitle !== undefined,
    disabledTitle: sessionTitle,
    isHeadless: device.isHeadless,
    desktopAccess: device.desktopAccess,
    remoteAccessPolicy: device.remoteAccessPolicy,
    helperLifecycleMode: device.helperLifecycleMode,
    remoteAccessDefaultProviderId: device.remoteAccessDefaultProviderId,
    noDefaultTool: device.noDefaultRemoteTool,
  };
  const wakeButton = wake && (
    <button
      type="button"
      data-device-action="wake"
      onClick={() => {
        if (!loading) void handleAction("wake");
      }}
      aria-disabled={loading || undefined}
      title={t("deviceActions.sendAWakeOnLanPacket")}
      className={`${FILLED_BUTTON} ${isPhone ? "flex-1 justify-center" : ""}`}
    >
      <WakeIcon className="h-4 w-4" aria-hidden="true" />
      {wake.label}
    </button>
  );
  const runScriptButton = runScript && (
    <button
      type="button"
      data-device-action="run-script"
      onClick={() => {
        if (!runScript.disabledReason && !loading) void handleAction("run-script");
      }}
      aria-disabled={runScript.disabledReason || loading ? true : undefined}
      title={runScriptTitle}
      aria-describedby={runScript.disabledReason ? offlineReasonId : undefined}
      className={`${online ? FILLED_BUTTON : OUTLINE_BUTTON} ${isPhone ? "flex-1 justify-center" : ""}`}
    >
      <ScriptIcon className="h-4 w-4" aria-hidden="true" />
      {runScript.label}
    </button>
  );
  // W08 of #5205 (#5246). Renders nothing unless the AI Operator flags are on
  // (decision D2: internal/test orgs only). No `online` gate: a task is durable
  // work with its own deadline, not an immediate command — the coordinator
  // waits for the device rather than the technician having to. A button of its
  // own on every screen: it owns the question it asks.
  const delegateButton = (
    <DelegateToOperatorButton
      orgId={device.orgId}
      deviceId={device.id}
      deviceLabel={device.displayName || device.hostname}
      orgLabel={device.orgName}
      source={{ kind: "device", id: device.id }}
      className={OUTLINE_BUTTON}
    />
  );

  // #9028: phone width — the same primary rule, then More actions with the rest.
  // The row is positioned: Connect Desktop's cards hang from it, not from the
  // small trigger, so they stay on the screen.
  const phoneRow = (
    <div data-testid="device-header-actions" className="relative flex w-full flex-wrap items-center gap-2">
      {reasonSpans}
      {wakeButton || runScriptButton}
      <ConnectDesktopButton {...connect} renderMenu={moreMenu} />
      {/* Touch has no hover: when the primary (Run Script) is unavailable,
          say why in plain sight instead of leaving a tap that does nothing;
          when it will wait for the device (#13116), say that instead. */}
      {!wake && runScriptTitle && (
        <p data-testid="device-phone-primary-reason" className="w-full text-xs text-muted-foreground">
          {runScriptTitle}
        </p>
      )}
      {/* Secondary page actions come after the primary + menu pair so the
          primary keeps the first row to itself. */}
      {extraActions}
      {delegateButton}
    </div>
  );

  return (
    <>
      {menuOnly ? moreMenu() : isPhone ? phoneRow : (
      <div data-testid="device-header-actions" className="flex flex-wrap items-center gap-2">
        {reasonSpans}
        {extraActions}
        {/* When the device is offline, Wake is the one action that matters —
            promote it to the primary header button instead of burying it in the
            Power dropdown. */}
        {wakeButton}
        {runScriptButton}
        {delegateButton}
        <ConnectDesktopButton
          {...connect}
          remoteAccessProviders={device.remoteAccessProviders}
        />
        {remoteTools && (
          <button
            type="button"
            onClick={() => {
              if (!remoteToolsTitle && !loading) void handleAction("remote-tools");
            }}
            aria-disabled={remoteToolsTitle || loading ? true : undefined}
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
            {remoteTools.label}
          </button>
        )}
        {powerItems.length > 0 && (
          <MenuSlot
            busy={loading}
            unavailable={powerOpens || offlineTitle === undefined ? undefined : { reason: offlineTitle, describedBy: offlineReasonId }}
          >
            <ActionMenu
              label={t("deviceActions.power")}
              testId="device-power-menu"
              items={powerItems}
              triggerClassName={OUTLINE_BUTTON}
              trigger={powerLabel}
            />
          </MenuSlot>
        )}
        {moreMenu()}
      </div>
      )}

      {forceRebootDialog}
      {runVendorUpdatesDialog}
      {startChat.dialog}
      {isolationMenu.dialog}
      {modalType === "decommission" ? (
        <RemoveDeviceDialog
          open
          targets={[{ hostname: deviceName, status: device.status }]}
          onClose={closeModal}
          onConfirm={(choice) => void handleConfirm(choice)}
          isLoading={loading}
          confirmDisabled={askedBlocked}
          note={askedNote}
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
          confirmDisabled={askedBlocked}
        >
          {restartBitLockerBox || askedNote ? <>{restartBitLockerBox}{askedNote}</> : null}
        </ConfirmDialog>
      )}
    </>
  );
}
