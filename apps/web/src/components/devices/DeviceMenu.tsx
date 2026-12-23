import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { MoreHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";
import { loadErrorFromThrown, readBody } from "../shared/states";
import { ENABLE_ENDPOINT_MESSAGING } from "@/lib/featureFlags";
import { usePermissions } from "../../lib/permissions";
import DeviceActions, { RECORD_HANDLERS } from "./DeviceActions";
import type { Device } from "./deviceTypes";
import { toRecordDevice } from "./deviceRecordRead";
import { buildDeviceActions, type DeviceRegistryActionId } from "./list/deviceActions";
import { useDeviceRecordActions } from "./useDeviceRecordActions";

/**
 * What a device's menu beside another record leaves out: the fields of the
 * device are edited in the Details tab of its own page, and Connect stands
 * beside the menu.
 */
const NEEDS_THE_RECORD: readonly DeviceRegistryActionId[] = ["edit-details", "connect-desktop"];

const TRIGGER =
  "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border bg-background transition hover:bg-muted pointer-coarse:h-11 pointer-coarse:w-11";

interface MenuProps {
  /** What the person calls the device. */
  name: string;
  testId: string;
  /** Actions the place already has elsewhere. */
  leaveOut?: readonly DeviceRegistryActionId[];
}

/**
 * The menu of the device record for a device that a ticket or an incident
 * shows: the same registry, questions and requests. After an action the host
 * reads the device again.
 */
export default function DeviceMenu({ device, reload, name, testId, leaveOut, defaultOpen, onOpenChange }: MenuProps & {
  device: Device;
  reload: () => unknown;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}): JSX.Element {
  const { t } = useTranslation("common");
  const { handleAction, dialogs } = useDeviceRecordActions({
    deviceId: device.id,
    device,
    reload,
    onRemoved: () => void reload(),
    onActed: () => void reload(),
  });
  return (
    <>
      <DeviceActions
        device={device}
        onAction={handleAction}
        onActed={() => void reload()}
        menuOnly={{
          label: t("list.row.menuLabel", { name }),
          testId,
          triggerClassName: TRIGGER,
          leaveOut: leaveOut ? [...NEEDS_THE_RECORD, ...leaveOut] : NEEDS_THE_RECORD,
          defaultOpen,
          onOpenChange,
        }}
      />
      {dialogs}
    </>
  );
}

/**
 * The same menu in a list that knows its devices by name only: the device is
 * read when somebody opens its menu, and again after an action. `onRead` hands
 * every answer to the row; `null` means that the device is no longer there.
 * A person who may run none of its actions gets no menu.
 */
export function DeviceMenuOnDemand({ deviceId, onRead, ...menu }: MenuProps & {
  deviceId: string;
  onRead: (device: Device | null) => void;
}): JSX.Element | null {
  const { t } = useTranslation(["common", "remote", "devices"]);
  const { t: tDevices } = useTranslation("devices");
  const { can } = usePermissions();
  const [device, setDevice] = useState<Device | null>(null);
  const [opening, setOpening] = useState(false);
  // Only the newest read may land, and none after the row is gone.
  const newest = useRef(0);
  useEffect(() => () => { newest.current += 1; }, []);
  const report = useRef(onRead);
  report.current = onRead;

  const read = useCallback(async (first: boolean) => {
    const turn = ++newest.current;
    if (first) setOpening(true);
    try {
      const answer = toRecordDevice(await readBody(await fetchWithAuth(`/devices/${deviceId}`)));
      if (turn !== newest.current) return;
      setDevice(answer);
      report.current(answer);
    } catch (err) {
      if (turn !== newest.current) return;
      const failure = loadErrorFromThrown(err);
      // An ended session: the redirect to the login is on its way.
      if (!failure) return;
      if (!first && failure.kind === "notFound") {
        setDevice(null);
        report.current(null);
        return;
      }
      console.error("[DeviceMenu] the device could not be read", deviceId, err);
      showToast({
        type: first ? "error" : "warning",
        message: t("remote:sessionHistory.connectAgain.readFailed", { device: menu.name }),
      });
    } finally {
      if (turn === newest.current) setOpening(false);
    }
  }, [deviceId, menu.name, t]);

  if (device) {
    return (
      <DeviceMenu
        {...menu}
        device={device}
        reload={() => read(false)}
        defaultOpen
        // Opened again later, the state it was read in may have passed.
        onOpenChange={(open) => { if (open) void read(false); }}
      />
    );
  }
  const mayAct = buildDeviceActions({ t: tDevices, can, handlers: RECORD_HANDLERS, messagingEnabled: ENABLE_ENDPOINT_MESSAGING })
    .some(({ id, surfaces }) => surfaces.includes("record") && !NEEDS_THE_RECORD.includes(id) && !menu.leaveOut?.includes(id));
  if (!mayAct) return null;
  const label = t("common:list.row.menuLabel", { name: menu.name });
  return (
    <button
      type="button"
      className={TRIGGER}
      aria-haspopup="menu"
      aria-expanded={false}
      aria-label={label}
      aria-busy={opening || undefined}
      title={label}
      data-testid={menu.testId}
      onClick={() => { if (!opening) void read(true); }}
    >
      <MoreHorizontal className={opening ? "h-4 w-4 animate-pulse" : "h-4 w-4"} aria-hidden="true" />
    </button>
  );
}
