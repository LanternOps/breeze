import { useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ActionError } from "@/lib/runAction";
import { decommissionDevice } from "../../services/deviceActions";
import { showToast } from "../shared/Toast";
import type { Device } from "./deviceTypes";
import ForcePermanentDeleteDialog, {
  permanentDeleteRequest,
  uninstallNotConfirmedState,
  uninstallReason,
  type UninstallState,
} from "./ForcePermanentDeleteDialog";

/**
 * Remove and Delete permanently for one device, once the person has confirmed:
 * the wait for Undo, the request, and "Delete anyway?" when the agent did not
 * confirm its uninstall. One copy for the device list, its cards, the record
 * page and every device menu, so that what waits is known to all of them.
 */

/** Devices whose removal waits for Undo or is being sent; at most one removal each. */
const removing = new Map<string, "undo" | "sending">();
const keyOf = (deviceId: string) => deviceId.toLowerCase();

/** The removal of this device waits for Undo or is being sent. */
export const isBeingRemoved = (deviceId: string): boolean => removing.has(keyOf(deviceId));

/** How long a removal waits for Undo. */
const UNDO_MS = 5000;

/** Marks the device while its request is on the way. */
function track(deviceId: string, request: Promise<unknown>): void {
  removing.set(keyOf(deviceId), "sending");
  void request.finally(() => removing.delete(keyOf(deviceId)));
}

/**
 * Sends a removal once its time for Undo is over, or at once when the page goes
 * away before that: the person confirmed it, so a reload must not drop it.
 * Returns what Undo calls; false = too late, the request is on its way.
 */
function removeAfterUndo(deviceId: string, send: (leaving: boolean) => Promise<unknown>): () => boolean {
  removing.set(keyOf(deviceId), "undo");
  let settled = false;
  const settle = () => {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
    window.removeEventListener("pagehide", onLeave);
    return true;
  };
  const start = (leaving: boolean) => {
    if (settle()) track(deviceId, send(leaving));
  };
  const onLeave = () => start(true);
  const timer = setTimeout(() => start(false), UNDO_MS);
  window.addEventListener("pagehide", onLeave);
  return () => {
    if (!settle()) return false;
    removing.delete(keyOf(deviceId));
    return true;
  };
}

/** A refused deletion that asks "Delete anyway?" on the page of `host`. */
interface Refusal {
  host: object;
  device: Device;
  name: string;
  state: UninstallState;
  /** The question was on the screen; a page that shows an error in place of its content does not draw it. */
  seen?: boolean;
}

/**
 * One question at a time on the whole page, in the order of the answers: the
 * one that is open keeps its device until the person has answered it.
 */
let asked: Refusal | null = null;
let waiting: Refusal[] = [];
const listeners = new Set<() => void>();
const readAsked = () => asked;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const show = (next: Refusal | null) => {
  asked = next;
  for (const listener of [...listeners]) listener();
};
/** The next question waits this long: a double click on one answer must not answer it too. */
const NEXT_QUESTION_MS = 600;
let restUntil = 0;
function askNext(): void {
  if (asked || waiting.length === 0) return;
  const rest = restUntil - Date.now();
  if (rest > 0) return void setTimeout(askNext, rest);
  show(waiting.shift()!);
}
function ask(refusal: Refusal): void {
  waiting.push(refusal);
  askNext();
}
/** The person answered the open question. */
function answered(): void {
  restUntil = Date.now() + NEXT_QUESTION_MS;
  show(null);
  askNext();
}
/** Takes back the questions of a page that goes away, and returns those nobody has seen. */
function withdraw(host: object): Refusal[] {
  const unseen = [asked, ...waiting].filter((refusal): refusal is Refusal => refusal?.host === host && !refusal.seen);
  waiting = waiting.filter((refusal) => refusal.host !== host);
  restUntil = 0; // The answered question went with its page.
  if (asked?.host === host) show(null);
  askNext();
  return unseen;
}

/** Beside the question: marks it as seen once both are drawn. */
function Seen({ refusal }: { refusal: Refusal }) {
  useEffect(() => { refusal.seen = true; }, [refusal]);
  return null;
}

export interface DeviceRemovalHost {
  /** The one device this place is about; absent for a list. Its questions end when it shows another. */
  deviceId?: string;
  /** What questions and messages call the device. */
  nameOf: (device: Device) => string;
  /** The device was removed or deleted, and this place still shows it. */
  onRemoved: () => unknown;
  onUnauthorized?: () => void;
  /** The confirm button of "Delete anyway?". */
  confirmTestId: string;
}

export function useDeviceRemoval({ deviceId, nameOf, onRemoved, onUnauthorized, confirmTestId }: DeviceRemovalHost): {
  /** Removes the device after the time for Undo. */
  remove: (device: Device, choice?: { uninstallAgent?: boolean }) => void;
  /** Deletes a removed device for good after the time for Undo. */
  deletePermanently: (device: Device) => void;
  dialog: ReactNode;
} {
  const { t } = useTranslation("devices");
  const host = useRef({}).current;
  const about = deviceId === undefined ? undefined : keyOf(deviceId);
  // Undefined once the person has gone to another page.
  const here = useRef<{ about?: string } | undefined>({ about });
  here.current = here.current && { about };
  const latest = useRef({ onRemoved, onUnauthorized });
  latest.current = { onRemoved, onUnauthorized };
  const isShown = (device: Device) =>
    here.current !== undefined && (here.current.about === undefined || here.current.about === keyOf(device.id));

  const sayRefused = (name: string) =>
    showToast({ type: "error", message: t("devicesPage.toasts.deleteFailed", { hostname: name }) });
  const sayNotConfirmed = ({ name, state }: Pick<Refusal, "name" | "state">) =>
    showToast({
      type: "error",
      message: `${t("devicesPage.toasts.deleteFailed", { hostname: name })}. ${uninstallReason(t, state)}`,
    });
  const say = useRef(sayNotConfirmed);
  say.current = sayNotConfirmed;

  useEffect(() => {
    here.current = { about };
    return () => {
      here.current = undefined;
      withdraw(host).forEach((refusal) => say.current(refusal));
    };
  }, [about, host]);

  const question = useSyncExternalStore(subscribe, readAsked, () => null);
  const own = question && question.host === host && (about === undefined || about === keyOf(question.device.id)) ? question : null;

  /** `force` only after the person chose "Delete anyway". */
  const sendDelete = async (device: Device, name: string, force: boolean, keepalive = false) => {
    try {
      await permanentDeleteRequest(device.id, {
        force,
        keepalive,
        errorFallback: t("devicesPage.toasts.deleteFailed", { hostname: name }),
        onUnauthorized: () => latest.current.onUnauthorized?.(),
      });
      // No warning branch: the API returns `{ success: true }` and nothing else since #2787.
      showToast({ type: "success", message: t("deviceRecord.toasts.deleted", { hostname: name }) });
      if (isShown(device)) void latest.current.onRemoved();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      const state = uninstallNotConfirmedState(err);
      // Asked only where the device is shown; elsewhere the refusal, which nothing has shown yet, is a message.
      if (state && isShown(device)) ask({ host, device, name, state });
      else if (state) sayNotConfirmed({ name, state });
      else if (!(err instanceof ActionError)) sayRefused(name);
    }
  };

  const refuse = (key: "deviceRecord.removalPending" | "deviceRecord.actionBusy") =>
    showToast({ type: "warning", message: t(/* i18n-dynamic */ key) });

  const start = (
    device: Device,
    message: string,
    cancelled: string,
    send: (leaving: boolean) => Promise<unknown>,
  ) => {
    const pending = removing.get(keyOf(device.id));
    if (pending) return refuse(pending === "undo" ? "deviceRecord.removalPending" : "deviceRecord.actionBusy");
    const undo = removeAfterUndo(device.id, send);
    showToast({
      type: "undo",
      message,
      duration: UNDO_MS,
      onUndo: () => {
        if (!undo()) return refuse("deviceRecord.actionBusy");
        showToast({ type: "success", message: cancelled, duration: 2000 });
      },
    });
  };

  const remove = (device: Device, choice?: { uninstallAgent?: boolean }) => {
    const name = nameOf(device);
    start(
      device,
      t("deviceRecord.toasts.removing", { hostname: name }),
      t("deviceDetailPage.decommissionCancelled"),
      async (leaving) => {
        try {
          await decommissionDevice(device.id, { uninstallAgent: choice?.uninstallAgent ?? true, keepalive: leaving });
          showToast({ type: "success", message: t("deviceRecord.toasts.removed", { hostname: name }) });
          if (isShown(device)) void latest.current.onRemoved();
        } catch (err) {
          const failed = t("deviceRecord.toasts.removeFailed", { hostname: name });
          showToast({ type: "error", message: err instanceof Error && err.message ? `${failed}: ${err.message}` : failed });
        }
      },
    );
  };

  const deletePermanently = (device: Device) => {
    const name = nameOf(device);
    start(
      device,
      t("deviceRecord.toasts.deleting", { hostname: name }),
      t("deviceDetailPage.permanentDeleteCancelled"),
      (leaving) => sendDelete(device, name, false, leaving),
    );
  };

  const dialog = own && (
    <>
      <Seen refusal={own} />
      <ForcePermanentDeleteDialog
        hostname={own.name}
        state={own.state}
        onClose={answered}
        onConfirm={() => {
          answered();
          track(own.device.id, sendDelete(own.device, own.name, true));
        }}
        confirmTestId={confirmTestId}
      />
    </>
  );

  return { remove, deletePermanently, dialog };
}
