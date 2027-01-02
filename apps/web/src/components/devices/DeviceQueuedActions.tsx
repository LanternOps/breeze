import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Clock } from "lucide-react";
import { fetchWithAuth } from "@/stores/auth";
import { runAction, ActionError } from "@/lib/runAction";
import { usePermissions } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { focusMain } from "@/lib/mainFocus";
import { deviceScriptsHref } from "@/lib/deviceScriptsLink";
import { claimSamePageHashClick } from "@/lib/samePageHashClick";
import { ENTITY_LINK_CLASS } from "../shared/EntityLink";
import { focusLost } from "../shared/overlayFocus";
import { COMMAND_QUEUED_EVENT } from "./commandQueuedEvent";
import { useQueuedActionName } from "./queuedActionName";
import { useDeviceTimezone } from "./deviceTimezone";
import "../../lib/i18n";

type QueuedCommand = {
  id: string;
  type: string;
  createdAt: string;
  executedAt?: string | null;
  targetRole?: string;
  deliverBy: string | null;
  createdBy: string | null;
  /** Of a script, for a person who may read scripts. An older API does not send it. */
  scriptName?: string | null;
  payload?: unknown;
};

// #8296 — mirrors POWER_STATE_BARRIER_TYPES (apps/api/src/services/
// commandClaimEligibility.ts): these are held at claim time while any
// delivered (`sent`) command is still running on the device.
// `force_reboot` (#8729) is in the server barrier set too.
const POWER_COMMAND_TYPES = new Set(["reboot", "shutdown", "reboot_safe_mode", "force_reboot"]);

// Mirrors MARK_FAILED_MIN_AGE_MS on POST /devices/:id/commands/:cmdId/mark-failed.
// The server enforces it (409 TOO_RECENT); this only decides whether to show
// the button or the "in N min" hint.
const MARK_FAILED_MIN_AGE_MINUTES = 10;

function runningMinutes(command: QueuedCommand, now: number): number {
  const startedAt = Date.parse(command.executedAt ?? command.createdAt);
  if (Number.isNaN(startedAt)) return 0;
  return Math.max(0, Math.floor((now - startedAt) / 60_000));
}

/** What one read asks for. A full answer may leave some out. */
const READ_LIMIT = 50;
/** Rows before "Show all": the running commands first, then the waiting ones. */
const SHOWN_FIRST = 5;
/** The device whose rows were all shown last: the card goes with its tab, and the choice stays. */
let allShownFor: string | null = null;

type DeviceQueuedActionsProps = {
  deviceId: string;
};

const cancelButtonId = (commandId: string) => `queued-action-cancel-${commandId}`;

/** The run that a queued script belongs to. */
function scriptRunId(command: QueuedCommand): string | undefined {
  if (command.type !== "script") return undefined;
  const id = (command.payload as { executionId?: unknown } | null | undefined)?.executionId;
  return typeof id === "string" && id ? id : undefined;
}

// #5128 W2 — the device page's "Queued actions" list: pending device_commands
// rows for this device, with a Cancel affordance. Hidden entirely when there
// is nothing queued (design §H) — including while the initial fetch is still
// in flight, so there's no empty-frame flash on every device page load.
export default function DeviceQueuedActions({ deviceId }: DeviceQueuedActionsProps) {
  const timezone = useDeviceTimezone();
  const { t } = useTranslation("devices");
  const actionName = useQueuedActionName();
  // UX gate; cancel and mark-failed both require devices.execute.
  const { can } = usePermissions();
  const canExecute = can("devices", "execute");
  // A run opens for the people who may read scripts, as on the Scripts tab.
  const canReadScripts = can("scripts", "read");
  const [rows, setRows] = useState<QueuedCommand[]>([]);
  const [loaded, setLoaded] = useState(false);
  // A load FAILURE (non-401 HTTP error, thrown fetch, bad body) is not the
  // same state as "this device genuinely has nothing queued" — collapsing
  // them (both rendering nothing) would tell an operator a device has no
  // pending work when the truth is "we couldn't check". Only the 401 case
  // stays silent: the auth redirect owns telling the user about that one.
  const [loadError, setLoadError] = useState(false);
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(new Set());
  // #8296 — delivered commands still running on the device. Only fetched when
  // a power command is queued, because that is the only case where they hold
  // something back.
  const [runningRows, setRunningRows] = useState<QueuedCommand[]>([]);
  // Whether each of the two reads came back full.
  const [rowsCut, setRowsCut] = useState(false);
  const [runningCut, setRunningCut] = useState(false);
  const [allFor, setAllFor] = useState(allShownFor);
  const showAll = allFor === deviceId;
  const [markingIds, setMarkingIds] = useState<Set<string>>(new Set());
  const [now, setNow] = useState(() => Date.now());

  // The running commands are supplementary: a failure to load them hides the
  // hold banner but must not turn the queued list itself into an error state.
  const loadRunning = useCallback(async (outdated: () => boolean) => {
    try {
      const res = await fetchWithAuth(`/devices/${deviceId}/commands?status=sent&limit=${READ_LIMIT}`);
      if (outdated()) return;
      if (!res.ok) {
        if (res.status !== 401) {
          console.error(`[DeviceQueuedActions] failed to load running commands: HTTP ${res.status}`);
        }
        setRunningRows([]);
        return;
      }
      const json = await res.json();
      if (outdated()) return;
      const data: QueuedCommand[] = Array.isArray(json?.data) ? json.data : [];
      setRunningRows(data);
      setRunningCut(data.length >= READ_LIMIT);
    } catch (err) {
      if (outdated()) return;
      console.error('[DeviceQueuedActions] failed to load running commands', err);
      setRunningRows([]);
    }
  }, [deviceId]);

  // The newest read wins: a command can be queued while the first one is on its way.
  const newestRead = useRef(0);
  const load = useCallback(async () => {
    const read = ++newestRead.current;
    const outdated = () => read !== newestRead.current;
    setLoadError(false);
    try {
      const res = await fetchWithAuth(`/devices/${deviceId}/commands?status=pending&limit=${READ_LIMIT}`);
      if (outdated()) return;
      if (res.status === 401) {
        return;
      }
      if (!res.ok) {
        console.error(`[DeviceQueuedActions] failed to load pending commands: HTTP ${res.status}`);
        setLoadError(true);
        setRows([]);
        setRunningRows([]);
        return;
      }
      const json = await res.json();
      if (outdated()) return;
      const data: QueuedCommand[] = Array.isArray(json?.data) ? json.data : [];
      setRows(data);
      setRowsCut(data.length >= READ_LIMIT);
      if (data.some((row) => POWER_COMMAND_TYPES.has(row.type))) {
        await loadRunning(outdated);
        if (outdated()) return;
      } else {
        setRunningRows([]);
      }
      setNow(Date.now());
    } catch (err) {
      if (outdated()) return;
      console.error('[DeviceQueuedActions] failed to load pending commands', err);
      setLoadError(true);
      setRows([]);
      setRunningRows([]);
    } finally {
      if (!outdated()) setLoaded(true);
    }
  }, [deviceId, loadRunning]);

  useEffect(() => {
    setLoaded(false);
    setLoadError(false);
    setRows([]);
    setRunningRows([]);
    void load();
  }, [load]);

  useEffect(() => {
    const onQueued = (event: Event) => {
      if ((event as CustomEvent<{ deviceId: string }>).detail.deviceId === deviceId) void load();
    };
    window.addEventListener(COMMAND_QUEUED_EVENT, onQueued);
    return () => window.removeEventListener(COMMAND_QUEUED_EVENT, onQueued);
  }, [deviceId, load]);

  const heldPowerRow = rows.find((row) => POWER_COMMAND_TYPES.has(row.type));
  // The barrier counts only running commands for the SAME target role
  // (commandDispatch.ts in-flight count), so only those are holding it.
  const heldRole = heldPowerRow?.targetRole ?? "agent";
  const holdingRows = heldPowerRow
    ? runningRows.filter((row) => (row.targetRole ?? "agent") === heldRole)
    : [];
  const showHold = !loadError && !!heldPowerRow && holdingRows.length > 0;

  const shownRunning = showAll ? holdingRows : holdingRows.slice(0, SHOWN_FIRST);
  const shownRows = showAll ? rows : rows.slice(0, SHOWN_FIRST - shownRunning.length);
  const total = holdingRows.length + rows.length;
  const toggleAll = () => {
    allShownFor = showAll ? null : deviceId;
    setAllFor(allShownFor);
  };

  // Keep the "running for N min" age and the Mark failed eligibility current
  // while the banner is on screen.
  useEffect(() => {
    if (!showHold) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [showHold]);

  const handleMarkFailed = async (commandId: string) => {
    if (markingIds.has(commandId)) return;
    setMarkingIds((prev) => new Set(prev).add(commandId));
    try {
      await runAction({
        request: () => fetchWithAuth(`/devices/${deviceId}/commands/${commandId}/mark-failed`, { method: "POST" }),
        errorFallback: t("queuedActions.powerHold.markFailedFailed"),
        successMessage: t("queuedActions.powerHold.markedFailed"),
      });
      void load();
    } catch (err) {
      // 409 means the row is no longer running (its result landed, or the
      // reaper got there first) or it is younger than the server allows —
      // reload so the banner reflects the device's real state. Any
      // ActionError was already toasted by runAction; 401 belongs to the
      // auth redirect.
      if (err instanceof ActionError && err.status === 409) {
        void load();
      }
    } finally {
      setMarkingIds((prev) => {
        const next = new Set(prev);
        next.delete(commandId);
        return next;
      });
    }
  };

  // The row whose Cancel has the keyboard, and the rows after it. When that row
  // goes, the focus goes to the next one that is still there, else to the heading.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const cancelledRow = useRef<{ id: string; after: string[] } | null>(null);
  useLayoutEffect(() => {
    const cancelled = cancelledRow.current;
    if (!cancelled || rows.some((row) => row.id === cancelled.id)) return;
    cancelledRow.current = null;
    // The person is somewhere else by now.
    if (!focusLost()) return;
    const next = cancelled.after
      .map((id) => document.getElementById(cancelButtonId(id)))
      .find((button) => button !== null);
    const target = next ?? headingRef.current;
    if (target) target.focus();
    else focusMain(); // The card went with its last row.
  }, [rows]);

  const handleCancel = async (commandId: string) => {
    if (cancellingIds.has(commandId)) return;
    if (document.activeElement?.id === cancelButtonId(commandId)) {
      const at = rows.findIndex((row) => row.id === commandId);
      cancelledRow.current = { id: commandId, after: rows.slice(at + 1).map((row) => row.id) };
    }
    setCancellingIds((prev) => new Set(prev).add(commandId));
    try {
      await runAction({
        request: () => fetchWithAuth(`/devices/${deviceId}/commands/${commandId}/cancel`, { method: "POST" }),
        errorFallback: t("queuedActions.cancelFailed"),
        successMessage: t("queuedActions.cancelled"),
      });
      setRows((prev) => prev.filter((row) => row.id !== commandId));
      // A full answer left some out: the next one of them takes the free place.
      if (rowsCut) void load();
    } catch (err) {
      // 409 means the agent claimed the row between this list load and the
      // click — reload so the (no-longer-pending) row is dropped from view
      // instead of leaving a Cancel button on work that can't be cancelled.
      // Any other ActionError was already toasted by runAction.
      if (err instanceof ActionError && err.status === 409) {
        void load();
      } else if (cancelledRow.current?.id === commandId) {
        cancelledRow.current = null;
      }
    } finally {
      setCancellingIds((prev) => {
        const next = new Set(prev);
        next.delete(commandId);
        return next;
      });
    }
  };

  if (!loaded) return null;
  // Genuinely empty (no error) stays hidden entirely (design §H). A load
  // failure is handled below instead — it must never look identical to
  // "nothing queued".
  if (!loadError && rows.length === 0) return null;

  return (
    <div className="rounded-lg border bg-card p-4 shadow-xs" data-testid="device-queued-actions">
      <div className="flex items-center gap-2">
        <Clock className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        <h3 ref={headingRef} tabIndex={-1} className="text-sm font-semibold">{t("queuedActions.title")}</h3>
      </div>
      {showHold && heldPowerRow && (
        <div
          data-testid="power-hold-banner"
          className="mt-3 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm"
        >
          <p role="status" className="flex items-center gap-2 font-medium text-warning-ink">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            {t("queuedActions.powerHold.title", { action: actionName(heldPowerRow.type) })}
          </p>
          <ul className="mt-2 space-y-2">
            {shownRunning.map((running) => {
              const minutes = runningMinutes(running, now);
              const eligible = minutes >= MARK_FAILED_MIN_AGE_MINUTES;
              return (
                <li
                  key={running.id}
                  data-testid="power-hold-running-row"
                  className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1"
                >
                  <p className="min-w-0 flex-1 basis-48 text-xs text-foreground/80">
                    {t("queuedActions.powerHold.body", {
                      action: actionName(heldPowerRow.type),
                      command: actionName(running.type),
                      minutes,
                    })}
                    {!eligible && canExecute && (
                      <>
                        {" "}
                        {t("queuedActions.powerHold.markFailedIn", {
                          minutes: MARK_FAILED_MIN_AGE_MINUTES - minutes,
                        })}
                      </>
                    )}
                  </p>
                  {eligible && canExecute && (
                    <button
                      type="button"
                      data-testid="power-hold-mark-failed"
                      onClick={() => handleMarkFailed(running.id)}
                      disabled={markingIds.has(running.id)}
                      className="shrink-0 rounded-md border px-2 py-1 text-xs font-medium text-foreground/80 transition hover:bg-muted hover:text-foreground disabled:opacity-50"
                    >
                      {t("queuedActions.powerHold.markFailed")}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {loadError ? (
        <p className="mt-3 text-sm text-muted-foreground">
          {t("queuedActions.loadFailed")}{" "}
          <button
            type="button"
            data-testid="queued-actions-retry"
            onClick={() => void load()}
            className="font-medium text-primary hover:underline"
          >
            {t("common:actions.retry")}
          </button>
        </p>
      ) : shownRows.length > 0 && (
        <ul className="mt-3 space-y-2">
          {shownRows.map((row) => {
            const runId = canReadScripts ? scriptRunId(row) : undefined;
            const kind = actionName(row.type);
            const name = row.scriptName || kind;
            const nameId = `queued-action-name-${row.id}`;
            return (
            <li
              key={row.id}
              data-testid="queued-action-row"
              className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm"
            >
              <div className="min-w-0">
                <p id={nameId} className={cn("font-medium", !runId && "truncate")}>
                  {/* The link cuts its own name: a cut around it would hide the focus ring. */}
                  {runId ? (
                    <a
                      href={deviceScriptsHref(deviceId, runId)}
                      onClick={(event) => claimSamePageHashClick(event)}
                      data-testid="queued-action-run-link"
                      className={ENTITY_LINK_CLASS}
                    >
                      <span className="min-w-0 truncate" title={name}>{name}</span>
                    </a>
                  ) : (
                    name
                  )}
                </p>
                <p className="text-xs text-muted-foreground sm:truncate">
                  {/* `createdBy` is a bare user id (no name join on this
                      endpoint) — a raw UUID would be meaningless to an
                      operator, so this only distinguishes human- from
                      system-initiated, not who specifically. */}
                  {row.scriptName && `${kind} · `}
                  {t("queuedActions.requestedBy", {
                    who: row.createdBy ? t("queuedActions.aUser") : t("queuedActions.system"),
                  })}
                  {row.deliverBy && (
                    <>
                      {" · "}
                      {t("queuedActions.expires", { date: formatDateTime(row.deliverBy, { timeZone: timezone }) })}
                    </>
                  )}
                </p>
              </div>
              {canExecute && (
                <button
                  type="button"
                  data-testid="queued-action-cancel"
                  id={cancelButtonId(row.id)}
                  aria-describedby={nameId}
                  onClick={() => handleCancel(row.id)}
                  // Not `disabled`, which would drop the focus.
                  aria-disabled={cancellingIds.has(row.id) || undefined}
                  className="shrink-0 rounded-md border px-2 py-1 text-xs font-medium text-muted-foreground transition hover:bg-muted hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                >
                  {t("queuedActions.cancel")}
                </button>
              )}
            </li>
            );
          })}
        </ul>
      )}
      {total > SHOWN_FIRST && (
        <button
          type="button"
          data-testid="queued-actions-toggle"
          aria-expanded={showAll}
          onClick={toggleAll}
          className="mt-3 rounded-sm text-sm font-medium text-primary hover:underline"
        >
          {showAll
            ? t("queuedActions.showFewer")
            : rowsCut || (showHold && runningCut)
              ? t("queuedActions.showAllOrMore", { number: total })
              : t("queuedActions.showAll", { number: total })}
        </button>
      )}
    </div>
  );
}
