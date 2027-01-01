import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import { MoreHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";
import { loadErrorFromThrown, readBody } from "../shared/states";
import DeviceActions, { useMayActOnDevices } from "./DeviceActions";
import type { Device } from "./deviceTypes";
import { nextDeviceRead, toRecordDevice, untilNewestRead } from "./deviceRecordRead";
import type { DeviceRegistryActionId } from "./list/deviceActions";
import { watchForNextStep, type NextStepWatch } from "./nextStep";
import { useDeviceRecordActions, type DeviceChange } from "./useDeviceRecordActions";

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
  /** Devices of other organizations stand beside this one: questions and messages say whose it is. */
  nameOrganization?: boolean;
  /** Actions the place already has elsewhere. */
  leaveOut?: readonly DeviceRegistryActionId[];
  /** The device was moved, removed or restored here; the answer about its new state comes later, or not at all. */
  onChanged?: (change: DeviceChange) => void;
}

/**
 * The menu of the device record for a device that a ticket or an incident
 * shows: the same registry, questions and requests. After an action the host
 * reads the device again, and also (`look`) each time the menu opens: the page
 * may have been open for hours. What is known stays on screen meanwhile.
 */
export default function DeviceMenu({ device, reload, look, name, testId, leaveOut, nameOrganization, onChanged, defaultOpen }: MenuProps & {
  device: Device;
  reload: () => unknown;
  /** Settles once its answer is on screen, or could not be had. */
  look: () => Promise<unknown>;
  /** Its device has just been read. */
  defaultOpen?: boolean;
}): JSX.Element {
  const { t } = useTranslation("common");
  const { handleAction, dialogs } = useDeviceRecordActions({
    deviceId: device.id,
    device,
    reload,
    onRemoved: () => {
      onChanged?.({ removed: true });
      void reload();
    },
    onChanged,
    onActed: () => void reload(),
    nameOrganization,
  });
  const [checking, setChecking] = useState(false);
  const newestLook = useRef(0);
  const lookAgain = () => {
    const turn = ++newestLook.current;
    setChecking(true);
    void look().finally(() => { if (turn === newestLook.current) setChecking(false); });
  };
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
          nameOrganization,
          checking,
          onOpenChange: (open) => { if (open) lookAgain(); },
        }}
      />
      {dialogs}
    </>
  );
}

/**
 * The same menu in a list that knows its devices by name only: the device is
 * read when somebody opens its menu, and again after an action. It opens when
 * the answer comes, unless the person went on to something else: then it is
 * only ready. `onRead` hands every answer to the row, with the number of its
 * request; `null` means that the device is no longer there. `before` is this
 * menu's answer before that one, and undefined for the first: a device found
 * removed then keeps its menu, for Restore is in it. `acted` says that the
 * answer follows an action, not only another opening of the menu.
 * A person who may run none of its actions gets no menu.
 */
export function DeviceMenuOnDemand({ deviceId, onRead, ...menu }: MenuProps & {
  deviceId: string;
  onRead: (device: Device | null, asked: number, before?: Device, acted?: boolean) => void;
}): JSX.Element | null {
  const { t } = useTranslation(["common", "remote", "devices"]);
  const mayAct = useMayActOnDevices(menu.leaveOut ? [...NEEDS_THE_RECORD, ...menu.leaveOut] : NEEDS_THE_RECORD);
  const [device, setDevice] = useState<Device | null>(null);
  const [opening, setOpening] = useState(false);
  // Only the newest read may land. `onRead` hears it also when this menu went
  // meanwhile: an older list answer took it away, and the row decides anew.
  const newest = useRef(0);
  const newestRead = useRef<Promise<unknown> | null>(null);
  const here = useRef(true);
  const press = useRef<NextStepWatch | null>(null);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
      press.current?.stop();
    };
  }, []);
  const [openNow, setOpenNow] = useState(false);
  // The button is drawn anew once the device is known: it keeps the focus it had.
  const place = useRef<HTMLDivElement>(null);
  const hadFocus = useRef(false);
  useLayoutEffect(() => {
    if (device && hadFocus.current) place.current?.querySelector("button")?.focus();
    hadFocus.current = false;
  }, [device]);
  const report = useRef(onRead);
  report.current = onRead;

  const before = useRef<Device | undefined>(undefined);
  // Kept until an answer comes: a read that fails, or gives way to a newer one, does not lose it.
  const acted = useRef(false);
  const tell = useCallback((answer: Device | null, asked: number, earlier?: Device) => {
    const after = acted.current;
    acted.current = false;
    report.current(answer, asked, earlier, after);
  }, []);
  const read = useCallback(async (first: boolean) => {
    const turn = ++newest.current;
    if (first) setOpening(true);
    const asked = nextDeviceRead();
    try {
      const answer = toRecordDevice(await readBody(await fetchWithAuth(`/devices/${deviceId}`)));
      if (turn !== newest.current) return;
      if (first) {
        const wentOn = press.current?.wentOn() ?? false;
        setOpenNow(!wentOn);
        hadFocus.current = wentOn && Boolean(place.current?.contains(document.activeElement));
      }
      setDevice(answer);
      const earlier = before.current;
      before.current = answer;
      tell(answer, asked, earlier);
    } catch (err) {
      if (turn !== newest.current) return;
      const failure = loadErrorFromThrown(err);
      // An ended session: the redirect to the login is on its way.
      if (!failure) return;
      if (!first && failure.kind === "notFound") {
        setDevice(null);
        tell(null, asked, before.current);
        before.current = undefined;
        return;
      }
      if (!here.current) return;
      console.error("[DeviceMenu] the device could not be read", deviceId, err);
      showToast({
        type: first ? "error" : "warning",
        message: t("remote:sessionHistory.connectAgain.readFailed", { device: menu.name }),
      });
    } finally {
      if (first) press.current?.stop();
      if (turn === newest.current) setOpening(false);
    }
  }, [deviceId, menu.name, t, tell]);

  if (device) {
    const again = () => untilNewestRead(newestRead, read(false));
    return (
      <div ref={place} className="contents">
        <DeviceMenu {...menu} device={device} reload={() => { acted.current = true; return again(); }} look={again} defaultOpen={openNow} />
      </div>
    );
  }
  if (!mayAct) return null;
  const label = t("common:list.row.menuLabel", { name: menu.name });
  return (
    <div ref={place} className="contents">
      <button
        type="button"
        className={TRIGGER}
        aria-haspopup="menu"
        aria-expanded={false}
        aria-label={label}
        aria-busy={opening || undefined}
        title={label}
        data-testid={menu.testId}
        onClick={(event) => {
          // Pressed again after something else: it is wanted again. One read answers both.
          press.current?.stop();
          press.current = watchForNextStep(event.currentTarget);
          if (!opening) void read(true);
        }}
      >
        <MoreHorizontal className={opening ? "h-4 w-4 animate-pulse" : "h-4 w-4"} aria-hidden="true" />
      </button>
    </div>
  );
}
