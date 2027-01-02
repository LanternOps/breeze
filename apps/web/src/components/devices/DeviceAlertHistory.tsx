import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Bell, BellOff, Calendar, CheckCircle, Loader2, Ticket, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatDateTime as formatUserDateTime } from "@/lib/dateTimeFormat";
import { fetchAndApplyPreferences, fetchWithAuth } from "../../stores/auth";
import { useRecordFetch } from "@/hooks/useRecordOrg";
import HashLink from "../shared/HashLink";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import { usePermissions } from "../../lib/permissions";
import { useAlertActions } from "../alerts/useAlertActions";
import AlertActionDialogs from "../alerts/AlertActionDialogs";
import { isOpenTicketStatus, severityConfig, statusConfig, type AlertSeverity, type AlertStatus } from "../alerts/alertConfig";
import AlertStaleNote, { type AlertStaleFields } from "../alerts/AlertStaleNote";
import AlertSuppressedUntil from "../alerts/AlertSuppressedUntil";
import AlertVerdictBadge, { submitVerdictFeedback } from "../alerts/AlertVerdictBadge";
import { offersPsaTicket, usePsaTicket } from "../alerts/usePsaTicket";
import CreateTicketFromAlertDialog from "../alerts/CreateTicketFromAlertDialog";
import ResolveButton from "../alerts/ResolveButton";
import type { AlertAiVerdictSummaryDto } from "@breeze/shared";
import { useOrgStore } from "../../stores/orgStore";
import { useListFocus } from "../shared/list/useListFocus";
import { MAX_TAB_ROWS, TAB_ROWS_STEP, tabRowsWanted, useTabFilters } from "./useTabFilters";

type AlertItem = AlertStaleFields & {
  id?: string;
  title?: string;
  severity?: string;
  level?: string;
  message?: string;
  summary?: string;
  status?: string;
  createdAt?: string;
  timestamp?: string;
  suppressedUntil?: string | null;
  // Only GET /alerts (see `canRead`) sends this and the stale fields.
  aiVerdict?: AlertAiVerdictSummaryDto | null;
};

type DeviceAlertHistoryProps = {
  deviceId: string;
  timezone?: string;
  showFilters?: boolean;
  limit?: number;
  /** Told after an action on an alert: the number on the tab may be another now. */
  onChanged?: () => void;
};

const STATUSES = ["active", "acknowledged", "suppressed", "resolved", "dismissed"] as const;
const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
/** The most rows GET /alerts gives at a time. */
const LIST_PAGE = 100;

/** How far the clock of a zone is ahead of UTC at a moment, in ms. */
function zoneOffset(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  return wall - Math.floor(at / 1000) * 1000;
}

/** The first or the last moment of a day in the zone the rows are written in; undefined for no day. */
function dayBound(day: string, edge: "start" | "end", timeZone: string): string | undefined {
  const wall = Date.parse(`${day}T${edge === "start" ? "00:00:00.000" : "23:59:59.999"}Z`);
  if (Number.isNaN(wall)) return undefined;
  // Twice: the first answer may lie on the other side of a clock change.
  const guess = wall - zoneOffset(wall, timeZone);
  return new Date(wall - zoneOffset(guess, timeZone)).toISOString();
}

type ActionableItem = { id: string; title: string; status: string };
type LinkedTicket = { internalNumber: string | null; status: string };

const ROW_BUTTON = "inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

function formatDateTime(value: string | undefined, timezone: string | undefined, missing: string) {
  if (!value) return missing;
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : formatUserDateTime(date, timezone ? { timeZone: timezone } : undefined);
}

export default function DeviceAlertHistory({
  deviceId,
  timezone,
  showFilters = true,
  limit,
  onChanged,
}: DeviceAlertHistoryProps) {
  const { t } = useTranslation("devices");
  const { t: ta } = useTranslation("alerts");
  const { can, permissions } = usePermissions();
  const recordFetch = useRecordFetch();
  // An action changes its row or takes it out of the list, and the pressed button with it.
  const listRef = useRef<HTMLDivElement>(null);
  useListFocus(listRef, t("deviceAlertHistory.alertHistory"));
  // UX gate only — mirrors requirePermission on the /alerts/:id/* routes.
  const canAck = can("alerts", "acknowledge");
  const canWrite = can("alerts", "write");
  // Only GET /alerts takes a severity or the status suppressed, and it asks for this permission.
  const canRead = can("alerts", "read");
  // What POST /ai/agents/verdicts/:id/feedback asks for.
  const canVote = can("ai_agents", "read");
  // As on the Alerts list: a ticket in Breeze, or in the PSA that keeps the tickets.
  const serviceManagementMode = useOrgStore((s) => s.serviceManagementMode);
  const canCreateTicket = serviceManagementMode === "native" && can("tickets", "write");
  const psaTicket = usePsaTicket(serviceManagementMode);
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [siteTimezone, setSiteTimezone] = useState<string | undefined>(
    timezone,
  );
  const [filters, setFilters] = useTabFilters("alerts", {
    alertStatus: "", alertFrom: "", alertTo: "", alertSeverity: "", alertRows: "",
  });
  const statusWanted = STATUSES.find((s) => s === filters.alertStatus) ?? "";
  const status = statusWanted === "suppressed" && !canRead ? "" : statusWanted;
  const severityWanted = SEVERITIES.find((s) => s === filters.alertSeverity) ?? "";
  const severity = canRead ? severityWanted : "";
  // The link names a filter that needs the permission, and whether it is there is not known yet.
  const [permissionsFailed, setPermissionsFailed] = useState(false);
  const undecided = (severityWanted !== "" || statusWanted === "suppressed") && permissions === undefined && !permissionsFailed;
  // The shell reads them once for a session; a filter that waits for them asks itself.
  useEffect(() => {
    if (!undecided) return;
    let left = false;
    void fetchAndApplyPreferences().then(() => {
      if (!left) setPermissionsFailed(true);
    });
    return () => { left = true; };
  }, [undecided]);
  const size = tabRowsWanted(filters.alertRows);
  // A day is asked for once it is whole and applied; until then it is only typed.
  const [startDateInput, setStartDateInput] = useState("");
  const [endDateInput, setEndDateInput] = useState("");
  useEffect(() => {
    setStartDateInput(filters.alertFrom);
    setEndDateInput(filters.alertTo);
  }, [filters.alertFrom, filters.alertTo]);
  const [more, setMore] = useState(false);
  // "Show more" is being read: the rows stay on the page.
  const [growing, setGrowing] = useState(false);
  const growingRef = useRef(false);
  const grow = (on: boolean) => {
    growingRef.current = on;
    setGrowing(on);
  };
  // The older ones could not be read; the rows already shown stay.
  const [moreFailed, setMoreFailed] = useState(false);

  // Use provided timezone, fetched siteTimezone, or browser default
  const effectiveTimezone =
    timezone ??
    siteTimezone ??
    Intl.DateTimeFormat().resolvedOptions().timeZone;

  const start = dayBound(filters.alertFrom, "start", effectiveTimezone);
  const end = dayBound(filters.alertTo, "end", effectiveTimezone);

  // Only the newest read may draw: one that left before a later action or range
  // would bring the old rows back. It also ends the spinner of the read it replaces.
  const newestRead = useRef(0);
  const fetchAlerts = useCallback(
    async (opts?: { silent?: boolean }) => {
      const read = ++newestRead.current;
      if (!opts?.silent) setLoading(true);
      if (!opts?.silent) setError(false);
      if (!opts?.silent) setMoreFailed(false);
      const grows = growingRef.current;
      try {
        const params = new URLSearchParams();
        if (status) params.set("status", status);
        if (start) params.set("startDate", start);
        if (end) params.set("endDate", end);
        if (severity || status === "suppressed") {
          const found = new Map<string, AlertItem>();
          let total = 0;
          for (let page = 1; page === 1 || (found.size < size && (page - 1) * LIST_PAGE < total); page++) {
            const query = new URLSearchParams({ deviceId });
            if (severity) query.set("severity", severity);
            params.forEach((value, key) => query.set(key, value));
            query.set("page", String(page));
            query.set("limit", String(Math.min(size, LIST_PAGE)));
            const response = await recordFetch(`/alerts?${query}`);
            if (!response.ok) throw new Error(`GET /alerts answered ${response.status}`);
            const json = await response.json();
            if (read !== newestRead.current) return;
            const listed = json?.data as (AlertItem & { id: string; triggeredAt?: string })[];
            total = Number(json?.pagination?.total ?? 0);
            // The time of an alert on this tab is the time it was raised.
            for (const row of listed) found.set(row.id, { ...row, createdAt: row.triggeredAt ?? row.createdAt });
            if (listed.length === 0) break;
          }
          setAlerts([...found.values()].slice(0, size));
          setMore(total > size);
          setMoreFailed(false);
          return;
        }
        // One more than is shown tells whether there are older ones.
        params.set("limit", String(size + 1));
        const response = await fetchWithAuth(
          `/devices/${deviceId}/alerts?${params}`,
        );
        if (!response.ok) throw new Error(`GET /devices/:id/alerts answered ${response.status}`);
        const json = await response.json();
        if (read !== newestRead.current) return;
        const payload = json?.data ?? json;
        const rows: AlertItem[] = Array.isArray(payload) ? payload : [];
        setAlerts(rows.slice(0, size));
        setMore(rows.length > size);
        setMoreFailed(false);
        if (json?.timezone || json?.siteTimezone) {
          setSiteTimezone(json.timezone ?? json.siteTimezone);
        }
      } catch (err) {
        if (read !== newestRead.current) return;
        // A silent post-action refetch must not replace an already-patched list
        // with the blocking error screen; the action itself succeeded.
        if (opts?.silent) {
          console.error("[device-alerts] post-action refetch failed", err);
          // It took the place of the read of the older ones.
          if (grows) setMoreFailed(true);
          return;
        }
        if (grows) {
          console.error("[device-alerts] older alerts could not be read", err);
          setMoreFailed(true);
          return;
        }
        console.error("[device-alerts] alerts could not be read", err);
        setError(true);
      } finally {
        if (read === newestRead.current) {
          setLoading(false);
          grow(false);
        }
      }
    },
    [start, end, status, severity, size, deviceId],
  );

  // Other alerts are wanted: the rows on the page are no part of the answer.
  useEffect(() => grow(false), [start, end, status, severity, deviceId]);
  useEffect(() => {
    // The address is read after the first draw: that first read is not the answer.
    if (undecided) newestRead.current++;
    else void fetchAlerts();
  }, [fetchAlerts, undecided]);

  const patchAlert = useCallback((id: string, patch: Record<string, unknown>) => {
    setAlerts((prev) => prev.map((a) => (a.id === id ? { ...a, ...patch } : a)));
  }, []);

  const actions = useAlertActions<ActionableItem>({
    // Silent refetch: no full-tab spinner, the row updates in place.
    refresh: () => {
      onChanged?.();
      return fetchAlerts({ silent: true });
    },
    patchAlert,
  });

  // A ticket from a row. The dialog opens with the answer, so it can say that one
  // is already open, or that this could not be checked.
  const [rowTicket, setRowTicket] = useState<{ alert: ActionableItem; severity: string; open: LinkedTicket | null; checkFailed: boolean } | null>(null);
  const newestRowTicket = useRef(0);
  // The alert whose tickets are being read for it.
  const [ticketCheckFor, setTicketCheckFor] = useState<string | null>(null);
  const requestTicket = async (alert: ActionableItem, severity: string) => {
    const request = ++newestRowTicket.current;
    setTicketCheckFor(alert.id);
    let open: LinkedTicket | null = null;
    let checkFailed = false;
    try {
      const response = await recordFetch(`/alerts/${alert.id}/tickets`);
      if (!response.ok) throw new Error(`GET /alerts/:id/tickets answered ${response.status}`);
      const linked = (await response.json())?.data as LinkedTicket[];
      open = linked.find((ticket) => isOpenTicketStatus(ticket.status)) ?? null;
    } catch (err) {
      console.error("[device-alerts] linked tickets could not be read", err);
      checkFailed = true;
    }
    if (request !== newestRowTicket.current) return;
    setTicketCheckFor(null);
    setRowTicket({ alert, severity, open, checkFailed });
  };
  // Not offered any more, so not finished either, and not back when it is offered again.
  useEffect(() => {
    if (canCreateTicket) return;
    newestRowTicket.current += 1;
    setTicketCheckFor(null);
    setRowTicket(null);
  }, [canCreateTicket]);
  // A form or an answer still to come would name an alert of the device before.
  useEffect(() => () => {
    newestRowTicket.current += 1;
    setTicketCheckFor(null);
    setRowTicket(null);
  }, [deviceId]);

  const visibleAlerts = useMemo(() => {
    if (!limit) return alerts;
    return alerts.slice(0, limit);
  }, [alerts, limit]);

  const handleApply = () => setFilters({ alertFrom: startDateInput, alertTo: endDateInput, alertRows: "" });

  const handleClear = () => {
    setStartDateInput("");
    setEndDateInput("");
    setFilters({ alertStatus: "", alertFrom: "", alertTo: "", alertSeverity: "", alertRows: "" });
  };
  const filtered = Boolean(status || severity || filters.alertFrom || filters.alertTo);

  return (
    <div ref={listRef} className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex shrink-0 items-center gap-2 max-sm:shrink">
          <AlertTriangle className="h-4 w-4 shrink-0 text-muted-foreground" />
          <h2 className="text-lg font-semibold sm:whitespace-nowrap">
            {t("deviceAlertHistory.alertHistory")}
          </h2>
        </div>
        {/* #9030: the date filter is secondary to the list — outline/ghost
            controls, right-aligned. */}
        {showFilters && (
          <div className="flex flex-wrap items-center gap-2 text-sm sm:justify-end">
            <select
              aria-label={t("deviceAlertHistory.statusFilter")}
              data-testid="device-alert-status-filter"
              value={status}
              onChange={(event) => setFilters({ alertStatus: event.target.value, alertRows: "" })}
              className="h-9 max-w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="">{t("deviceAlertHistory.anyStatus")}</option>
              {STATUSES.filter((value) => canRead || value !== "suppressed").map((value) => (
                <option key={value} value={value}>{ta(/* i18n-dynamic */ `alertDetails.status.${value}`)}</option>
              ))}
            </select>
            {canRead && (
              <select
                aria-label={ta("alertList.severity")}
                data-testid="device-alert-severity-filter"
                value={severity}
                onChange={(event) => setFilters({ alertSeverity: event.target.value, alertRows: "" })}
                className="h-9 max-w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="">{t("deviceAlertHistory.anySeverity")}</option>
                {SEVERITIES.map((value) => (
                  <option key={value} value={value}>{ta(/* i18n-dynamic */ `alertList.severityLabel.${value}`)}</option>
                ))}
              </select>
            )}
            <div className="relative">
              <Calendar className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="date"
                aria-label={t("deviceAlertHistory.from")}
                value={startDateInput}
                onChange={(event) => setStartDateInput(event.target.value)}
                className="h-9 rounded-md border bg-background pl-8 pr-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <span className="text-xs text-muted-foreground">
              {t("deviceAlertHistory.to")}
            </span>
            <div className="relative">
              <Calendar className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="date"
                aria-label={t("deviceAlertHistory.to")}
                value={endDateInput}
                onChange={(event) => setEndDateInput(event.target.value)}
                className="h-9 rounded-md border bg-background pl-8 pr-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <button
              type="button"
              onClick={handleApply}
              className="h-9 rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted"
            >
              {t("deviceAlertHistory.apply")}{" "}
            </button>
            <button
              type="button"
              onClick={handleClear}
              className="h-9 rounded-md px-3 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {t("deviceAlertHistory.clear")}{" "}
            </button>
          </div>
        )}
      </div>
      {showFilters && severityWanted && !canRead && !undecided && (
        <p className="mt-3 text-sm text-muted-foreground">{t("deviceAlertHistory.severityNotAllowed")}</p>
      )}
      {showFilters && statusWanted === "suppressed" && !canRead && !undecided && (
        <p className="mt-3 text-sm text-muted-foreground">{t("deviceAlertHistory.suppressedNotAllowed")}</p>
      )}
      {/* #9030: one border — rows are a divided list inside the tab card, not
          bordered cards nested in it. */}
      <div className="mt-4 divide-y border-t">
        {loading && !growing ? (
          <div role="status" className="py-12 text-center">
            <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
            <p className="mt-3 text-sm text-muted-foreground">
              {t("deviceAlertHistory.loadingAlertHistory")}
            </p>
          </div>
        ) : error ? (
          <div className="py-6 text-center">
            <p className="text-sm text-destructive">{t("deviceAlertHistory.failedToFetchAlertHistory")}</p>
            <button
              type="button"
              onClick={() => void fetchAlerts()}
              className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              {t("deviceAlertHistory.retry")}
            </button>
          </div>
        ) : visibleAlerts.length === 0 ? (
          <p className="pt-4 text-sm text-muted-foreground">
            {filtered
              ? t("deviceAlertHistory.noneMatch")
              : t("deviceAlertHistory.noAlertsReportedForThisDevice")}
          </p>
        ) : (
          visibleAlerts.map((alert, index) => {
            const severity = (
              alert.severity ||
              alert.level ||
              "info"
            ).toLowerCase();
            const known = severityConfig[severity as AlertSeverity];
            const alertId = alert.id;
            const status = (alert.status || "").toLowerCase();
            const title = alert.title || alert.summary || alert.message || t("recordWords.alertReported");
            const message = alert.message;
            const actionable: ActionableItem | null = alertId
              ? { id: alertId, title, status }
              : null;
            const isSubmitting = !!alertId && actions.submittingIds.has(alertId);
            // While one action of the alert runs the others wait; not `disabled`, which would drop the focus.
            const press = (act: () => void, waits = isSubmitting) => ({ onClick: waits ? undefined : act, "aria-disabled": waits || undefined });
            const offersPsa = psaTicket.mayCreate && offersPsaTicket(serviceManagementMode, status);
            const isOpen = status === "active" || status === "acknowledged";
            const showSuppress =
              status !== "suppressed" &&
              status !== "resolved" &&
              status !== "dismissed";
            return (
              <div
                key={
                  alert.id ??
                  `${alert.message ?? alert.summary ?? "alert"}-${index}`
                }
                data-testid={alertId ? `device-alert-row-${alertId}` : undefined}
                data-focus-row={alertId}
                className="py-4"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    {alertId ? (
                      <a
                        href={`/alerts/${alertId}`}
                        data-testid={`device-alert-link-${alertId}`}
                        data-focus-first=""
                        className="text-sm font-medium hover:underline"
                      >
                        {title}
                      </a>
                    ) : (
                      <p className="text-sm font-medium">{title}</p>
                    )}
                    {message && message !== title && (
                      <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground" title={message}>{message}</p>
                    )}
                    <p className="mt-1 text-xs text-muted-foreground">
                      {formatDateTime(
                        alert.createdAt || alert.timestamp,
                        effectiveTimezone,
                        t("recordWords.notReported"),
                      )}
                    </p>
                    {alertId && (
                      <AlertSuppressedUntil
                        status={status}
                        suppressedUntil={alert.suppressedUntil}
                        className="mt-1"
                      />
                    )}
                    <AlertStaleNote status={status} stale={alert.stale} deviceOfflineSince={alert.deviceOfflineSince} className="mt-1" />
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {alert.aiVerdict && (
                      <AlertVerdictBadge
                        compact
                        verdict={alert.aiVerdict}
                        onFeedback={canVote ? (value) => submitVerdictFeedback(alert.aiVerdict!.id, value) : undefined}
                      />
                    )}
                    {status && (
                      <span
                        data-testid={alertId ? `device-alert-status-${alertId}` : undefined}
                        className={cn(
                          "inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium",
                          statusConfig[status as AlertStatus]?.color ?? "bg-muted/40 text-muted-foreground",
                        )}
                      >
                        {ta(/* i18n-dynamic */ `alertDetails.status.${status}`, { defaultValue: status })}
                      </span>
                    )}
                    <span
                      className={cn(
                        "inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium",
                        known ? [known.bg, known.border, known.color] : "bg-muted/40 text-foreground",
                      )}
                    >
                      {ta(/* i18n-dynamic */ `alertList.severityLabel.${severity}`, { defaultValue: severity })}
                    </span>
                  </div>
                </div>
                {actionable && (canAck || canWrite || canCreateTicket || offersPsa) && (
                  <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
                    {isSubmitting && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />}
                    {canAck && status === "active" && (
                      <button
                        type="button"
                        data-testid={`device-alert-ack-${actionable.id}`}
                        {...press(() => void actions.acknowledge(actionable))}
                        aria-label={ta("alertList.acknowledgeAlert", { title })}
                        className={ROW_BUTTON}
                      >
                        <CheckCircle className="h-3.5 w-3.5" />
                        {ta("alertList.ack")}
                      </button>
                    )}
                    {canWrite && isOpen && (
                      <ResolveButton
                        alertTitle={title}
                        look="row"
                        disabled={isSubmitting}
                        testId={`device-alert-resolve-${actionable.id}`}
                        onResolve={() => actions.requestResolve(actionable)}
                      />
                    )}
                    {canWrite && showSuppress && (
                      <button
                        type="button"
                        data-testid={`device-alert-suppress-${actionable.id}`}
                        {...press(() => actions.requestSuppress(actionable))}
                        aria-label={ta("alertList.suppressAlert", { title })}
                        className={ROW_BUTTON}
                      >
                        <BellOff className="h-3.5 w-3.5" />
                        {ta("alertList.suppress")}
                      </button>
                    )}
                    {canWrite && status === "suppressed" && (
                      <button
                        type="button"
                        data-testid={`device-alert-unsuppress-${actionable.id}`}
                        {...press(() => void actions.unsuppress(actionable))}
                        title={ta("alertActions.endSuppressionHint")}
                        aria-label={ta("alertActions.endSuppressionFor", { title })}
                        className={ROW_BUTTON}
                      >
                        <Bell className="h-3.5 w-3.5" />
                        {ta("alertActions.endSuppression")}
                      </button>
                    )}
                    {canCreateTicket && (
                      <button
                        type="button"
                        data-testid={`device-alert-create-ticket-${actionable.id}`}
                        {...press(() => void requestTicket(actionable, severity), isSubmitting || ticketCheckFor === actionable.id)}
                        title={ta("alertDetails.createALinkedTicketPreFilledFrom")}
                        aria-label={ta("alertList.createTicketFor", { title })}
                        className={ROW_BUTTON}
                      >
                        <Ticket className="h-3.5 w-3.5" aria-hidden="true" />
                        {ta("alertDetails.createTicket")}
                      </button>
                    )}
                    {offersPsa && (
                      <button
                        type="button"
                        data-testid={`device-alert-create-psa-ticket-${actionable.id}`}
                        {...press(() => void psaTicket.create(actionable.id), isSubmitting || psaTicket.pendingIds.has(actionable.id))}
                        aria-label={ta("alertList.createPsaTicketFor", { title })}
                        className={ROW_BUTTON}
                      >
                        <Ticket className="h-3.5 w-3.5" aria-hidden="true" />
                        {ta("alertDetailPage.createPsaTicket")}
                      </button>
                    )}
                    {canWrite && status !== "dismissed" && (
                      <button
                        type="button"
                        data-testid={`device-alert-dismiss-${actionable.id}`}
                        {...press(() => actions.requestDismiss(actionable))}
                        title={ta("alertDetails.dismissHint")}
                        aria-label={ta("alertList.dismissAlert", { title })}
                        className={ROW_BUTTON}
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        {ta("alertList.dismiss")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
      {!limit && (!loading || growing) && !error && more && (
        <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
          <span>{t("deviceAlertHistory.newestShown", { count: alerts.length })}</span>
          {moreFailed && (
            <span role="alert" className="text-destructive">{t("deviceAlertHistory.failedToFetchAlertHistory")}</span>
          )}
          {(moreFailed || size < MAX_TAB_ROWS) && <button
            type="button"
            // Not `disabled`, which would drop the focus.
            aria-disabled={growing || undefined}
            onClick={() => {
              if (growingRef.current) return;
              grow(true);
              if (moreFailed) void fetchAlerts();
              else setFilters({ alertRows: String(size + TAB_ROWS_STEP) });
            }}
            className="rounded-md border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            {moreFailed ? t("deviceAlertHistory.retry") : t("deviceAlertHistory.showMore")}
          </button>}
        </div>
      )}
      {limit && alerts.length > limit && (
        <HashLink
          hash="alerts"
          className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
        >
          {t("deviceAlertHistory.viewAll")} {alerts.length}{" "}
          {t("deviceAlertHistory.alerts")}{" "}
          <span aria-hidden="true">{t("deviceAlertHistory.text")}</span>
        </HashLink>
      )}
      <AlertActionDialogs actions={actions} />
      {canCreateTicket && rowTicket && (
        <CreateTicketFromAlertDialog
          alertId={rowTicket.alert.id}
          alertTitle={rowTicket.alert.title}
          alertSeverity={rowTicket.severity}
          hasOpenTicket={rowTicket.open !== null}
          openTicketNumber={rowTicket.open?.internalNumber ?? null}
          duplicateCheckFailed={rowTicket.checkFailed}
          onClose={() => setRowTicket(null)}
          onCreated={() => {
            setRowTicket(null);
            onChanged?.();
          }}
        />
      )}
    </div>
  );
}
