import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { keepHashAcrossOrgSwitch } from "@/lib/orgSwitch";
import ThreatFilterBar from "./ThreatFilterBar";
import { THREATS_PAGE_LINK, threatsHashAcrossOrgSwitch } from "./threatsHash";
import { useThreatFilter } from "./useThreatFilter";
import { threatHref } from "./scansHash";
import {
  AlertTriangle,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Undo2,
} from "lucide-react";
import {
  cn,
  formatNumber,
} from "@/lib/utils";
import { fetchWithAuth } from "@/stores/auth";
import { formatDate } from "@/lib/dateTimeFormat";
import AccessDenied from "../shared/AccessDenied";
import { EmptyState } from "../shared/EmptyState";
import ReadFailed from "../shared/ReadFailed";
import { UnreadableFilterState } from "../shared/filter/UnreadableFilterState";
import { LoadErrorState, LoadingState, MissingValue, NoMatchState, StateRegion, loadErrorFromThrown, readBody, type LoadError } from "../shared/states";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import ThreatsPager from "./ThreatsPager";
import { severityLabel, threatCategoryLabel, threatStatusLabel } from "./securityLabels";
import {
  ResponsiveTable,
  DataCard,
  CardField,
} from "../shared/ResponsiveTable";
import { writeHashKeys } from '../../lib/hashParams';
import { DeviceMenuOnDemand } from "../devices/DeviceMenu";
import { ActionMenu, type ActionMenuItem } from "../shared/ActionMenu";
import { usePermissions } from "@/lib/permissions";
import { DeviceCell } from '../shared/list';
import { useListSelection } from '../shared/list/useListSelection';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { ActionError, runAction } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { useOrgStore } from '../../stores/orgStore';
import { ThreatActionDialog, threatActionLabel, type ThreatActionRequest, type ThreatTarget } from './ThreatActionDialog';
import ThreatPath from './ThreatPath';
import { BULK_THREAT_ACTIONS, canTickThreat, offeredThreatActions, type BreezeThreatAction } from './threatActions';
import { claimThreatRequests, releaseThreatRequests, threatRequestKey, useThreatRequests } from './threatRequests';
import { claimSamePageHashClick } from "@/lib/samePageHashClick";
import { SEVERITY_CHIP } from "../shared/chipTones";

type Threat = {
  id: string;
  deviceId: string;
  orgId?: string;
  deviceName: string;
  deviceDisplayName?: string | null;
  name: string;
  category: string;
  severity: string;
  status: string;
  detectedAt: string;
  filePath: string;
  providerId?: string;
};
type Pagination = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
};
/** The device has carried the request out once the status says so. */
const isSettled = (action: BreezeThreatAction, status: string): boolean =>
  status === "removed" || status === "restored" || (action === "quarantine" && status === "quarantined");
const severityBadge: Record<string, string> = {
  critical: SEVERITY_CHIP.critical,
  high: SEVERITY_CHIP.high,
  medium: SEVERITY_CHIP.medium,
  low: SEVERITY_CHIP.low,
};
const statusBadge: Record<string, string> = {
  active: "bg-destructive/15 text-destructive-ink border-destructive/30",
  quarantined: "bg-warning/15 text-warning-ink border-warning/30",
  removed: "bg-success/15 text-success-ink border-success/30",
  restored: "bg-muted text-muted-foreground border-border",
};
const ACTION_ICON = { quarantine: ShieldAlert, remove: ShieldCheck, restore: Undo2 };
const PAGE_SIZE = 50;
type Summary = { total: number; active: number; quarantined: number; critical: number };
const NO_THREATS: Threat[] = [];
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
const threatId = (threat: Threat) => threat.id;
const MENU_TRIGGER =
  "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border bg-background transition hover:bg-muted pointer-coarse:h-11 pointer-coarse:w-11";
/** `row`: asked from the menu of one threat, not for the ticked ones. */
type Question = ThreatActionRequest & { row?: true };
export default function VulnerabilitiesPage() {
  const { t } = useTranslation("security");
  const [readThreats, setThreats] = useState<Threat[]>(NO_THREATS);
  const [pagination, setPagination] = useState<Pagination>({
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
  });
  // Null when the answer counts none: the list of one device has no summary.
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  // Separate from `error`: a refetch clears the load error, not the action error.
  const [actionError, setActionError] = useState<string>();
  // Every filter is in the address, for the dashboard's links and for Back from a threat.
  const { state: filterState, supports, path, deviceName, rememberDevices } = useThreatFilter(THREATS_PAGE_LINK, PAGE_SIZE);
  const { held } = filterState;
  useEffect(
    () => keepHashAcrossOrgSwitch(() => writeHashKeys("", threatsHashAcrossOrgSwitch(window.location.hash, THREATS_PAGE_LINK), [])),
    [],
  );
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  // Which list is asked for, and which one is on screen.
  const listKey = JSON.stringify([currentOrgId, path]);
  const [shownListKey, setShownListKey] = useState<string | null>(null);
  const shownRef = useRef({ listKey: "", page: 1 });
  const refused = error?.kind === "forbidden";
  // The rows of another filter, or of a refused list, are not shown, counted or acted on.
  const listIsCurrent = !held && !refused && shownListKey === listKey;
  const threats = listIsCurrent ? readThreats : NO_THREATS;
  useEffect(() => rememberDevices(threats), [threats, rememberDevices]);
  // Another filter, search or organization clears the selection together with
  // the rows it was made on; ticks on other pages of the same list stay.
  const presentIds = useMemo(
    () =>
      pagination.totalPages <= 1
        ? new Set(threats.map((row) => row.id))
        : undefined,
    [pagination.totalPages, threats],
  );
  const isSelectable = useCallback(
    (row: Threat): true | { reason: string } =>
      canTickThreat(row.status) ||
      { reason: t("threatActionDialog.onlyActive") },
    [t],
  );
  const selection = useListSelection<Threat>({
    getRowId: threatId,
    isSelectable,
    resetKey: `${listKey}|${refused}`,
    presentIds,
  });
  const ticked = selection.tickedRows();
  const { untickRows } = selection;
  const [question, setQuestion] = useState<Question | null>(null);
  // What the routes that quarantine, remove and restore ask for.
  const canAct = usePermissions().can("devices", "execute");
  // A question about rows that are no longer the list's goes with them.
  useIsomorphicLayoutEffect(() => setQuestion(null), [listKey, refused]);
  const [sending, setSending] = useState(false);
  const inFlight = useThreatRequests();
  // A request from anywhere on the page blocks a second one for the same threat.
  const acting =
    sending || [...ticked.keys()].some((id) => inFlight.has(threatRequestKey(id)));
  // The rows of another page stay until the asked one is read: nothing is done with them.
  const [turning, setTurning] = useState(false);
  const blocked = acting || turning;
  // Requests sent from this page that the device has not confirmed, by threat id.
  // It may also have refused or failed one: the list does not say. The server's answer has no such state, so a reload loses it.
  const [sent, setSent] = useState<Record<string, BreezeThreatAction>>({});
  const abortRef = useRef<AbortController | null>(null);
  const requestedPageRef = useRef(1);
  const failedRef = useRef<string | null>(null);
  const fetchData = useCallback(
    async (page = 1) => {
      abortRef.current?.abort();
      if (path === null) {
        // Nothing to ask for: the filter is held, or not complete yet.
        failedRef.current = null;
        setError(null);
        setLoading(false);
        setTurning(false);
        return;
      }
      setLoading(true);
      setTurning(shownRef.current.listKey === listKey && shownRef.current.page !== page);
      const controller = new AbortController();
      abortRef.current = controller;
      requestedPageRef.current = page;
      // What failed before was another list or page.
      const asked = `${listKey}|${page}`;
      if (failedRef.current !== asked) setError(null);
      try {
        const res = await fetchWithAuth(`${path}&page=${page}`, {
          signal: controller.signal,
        });
        const json = await readBody<any>(res);
        // A newer read has taken over; this answer is for another question.
        if (controller.signal.aborted) return;
        if (!Array.isArray(json.data))
          throw new Error("[VulnerabilitiesPage] the answer holds no list");
        const rows = json.data as Threat[];
        // A page past the last one is not an empty list: read the last one.
        const lastPage = Math.max(1, json.pagination?.totalPages ?? 1);
        if (rows.length === 0 && page > lastPage) return void fetchDataRef.current(lastPage);
        setError(null);
        setShownListKey(listKey);
        shownRef.current = { listKey, page };
        // A ticked threat that the device has dealt with meanwhile is let go.
        untickRows(rows.filter((row) => !canTickThreat(row.status)));
        setThreats(rows);
        const statusById = new Map(
          rows.map((row) => [row.id, row.status]),
        );
        setSent((marks) =>
          Object.fromEntries(
            Object.entries(marks).filter(([id, action]) => {
              const current = statusById.get(id);
              return current === undefined || !isSettled(action, current);
            }),
          ),
        );
        if (json.pagination) setPagination(json.pagination);
        setSummary(json.summary ?? null);
        setTurning(false);
      } catch (err) {
        if (controller.signal.aborted) return;
        console.error("[VulnerabilitiesPage] fetch error:", err);
        const failure = loadErrorFromThrown(err);
        // Null: the session ended, and the auth redirect takes over.
        if (failure === null) return;
        setTurning(false);
        setError(failure);
        failedRef.current = asked;
        if (failure.kind === "forbidden") {
          // Nothing that was read before may come back while another list, or this one, is read.
          shownRef.current = { listKey: "", page: 1 };
          setShownListKey(null);
          setThreats(NO_THREATS);
          setLoading(false);
          return;
        }
        // The pager still leads back from a page that could not be read.
        if (shownRef.current.listKey === listKey) setPagination((known) => ({ ...known, page }));
        // Rows may stay after a failed refresh, but only of this list and page.
        if (shownRef.current.listKey !== listKey || shownRef.current.page !== page) setThreats(NO_THREATS);
        if (shownRef.current.listKey !== listKey) setShownListKey(null);
      }
      setLoading(false);
    },
    [listKey],
  );
  useEffect(() => {
    fetchData();
    return () => abortRef.current?.abort();
  }, [fetchData]);
  // The filters stay usable while a batch goes out, so the read after it must be
  // the one for the filters and page of that moment.
  const fetchDataRef = useRef(fetchData);
  fetchDataRef.current = fetchData;
  const ask = (action: BreezeThreatAction) => {
    if (blocked || !listIsCurrent || ticked.size === 0) return;
    setQuestion({
      action,
      targets: [...ticked.values()].map(({ row }) => ({ ...row, threatName: row.name })),
    });
  };
  // Sends exactly what the question named, whatever the list shows by now.
  const handleBulkAction = async (action: BreezeThreatAction, targets: ThreatTarget[], row?: true) => {
    setActionError(undefined);
    setSending(true);
    const doneIds = new Set<string>();
    const held = claimThreatRequests(targets.map(({ id }) => threatRequestKey(id)));
    let failedCount = 0;
    let failureReason = "";
    let sentCount = 0;
    try {
      for (const { id } of targets) {
        const key = threatRequestKey(id);
        if (!held.has(key)) {
          failedCount += 1;
          failureReason = t("threatActionDialog.threatInFlight");
          continue;
        }
        try {
          // One toast and one error line for the whole batch, not one per threat.
          await runAction({
            request: () =>
              fetchWithAuth(`/security/threats/${id}/${action}`, {
                method: "POST",
              }),
            errorFallback: t("securityVulnerabilitiesPage.requestFailed"),
            suppressErrorToast: () => true,
          });
          doneIds.add(id);
          sentCount += 1;
          setSent((marks) => ({ ...marks, [id]: action }));
        } catch (err) {
          if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
          console.error("[VulnerabilitiesPage] bulk action error:", err);
          failedCount += 1;
          failureReason =
            err instanceof ActionError
              ? err.message
              : t("securityVulnerabilitiesPage.requestFailed");
        } finally {
          releaseThreatRequests([key]);
        }
      }
      // The failed ones stay selected, unless the list has dropped them meanwhile.
      untickRows([...ticked.values()].flatMap(({ row }) => (doneIds.has(row.id) ? [row] : [])));
      if (sentCount > 0) {
        showToast({
          type: "success",
          message: action === "restore" ? t("securityThreatDetail.restoreQueued")
            : action === "quarantine"
              ? t("securityVulnerabilitiesPage.quarantineSentCount", {
                  count: sentCount,
                })
              : t("securityVulnerabilitiesPage.removalSentCount", {
                  count: sentCount,
                }),
        });
      }
      if (failedCount > 0) {
        // NOT `setError`: the refetch below opens with `setError(undefined)`, so
        // the failure would be gone before it ever painted. (#2472)
        setActionError(
          // A threat of its own menu need not be selected.
          row
            ? t("securityVulnerabilitiesPage.requestFailedFor", {
                name: targets[0]?.threatName ?? "",
                reason: failureReason,
              })
            : t("securityVulnerabilitiesPage.requestsFailed", {
                count: failedCount,
                reason: failureReason,
              }),
        );
      }
      void fetchDataRef.current(requestedPageRef.current);
    } finally {
      releaseThreatRequests(held);
      setSending(false);
    }
  };
  const pageState = selection.pageState(threats);
  const allSelected = pageState === "all";
  const someSelected = pageState === "some";
  // Numbers of another filter, or of no answer at all, are not this list's: an
  // em dash then, never a zero. A list that is empty keeps its real 0s (#2485).
  const filtered = filterState.filter !== null || filterState.search.trim() !== "";
  const retry = () => {
    if (threats.length === 0) setError(null);
    return fetchData(requestedPageRef.current);
  };
  const stat = (value: number | undefined) => (listIsCurrent && value !== undefined ? formatNumber(value) : "—");
  const variant = (value: number | undefined, tone: "danger" | "warning" | "success") =>
    listIsCurrent && value !== undefined ? tone : "default";
  // What a number counts, once that is not every threat.
  const detailOf = (value: number | undefined) =>
    !filtered ? undefined
      : listIsCurrent && value === undefined ? t("securityVulnerabilitiesPage.notCountedForDevice")
        : t("securityVulnerabilitiesPage.matchingFilters");
  // Cell pieces shared by the desktop table and the mobile cards.
  const renderDevice = (threat: Threat, className?: string) => {
    const name = deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName);
    return (
      <div className="flex items-center gap-2">
        <DeviceCell device={{ id: threat.deviceId, name, hostname: threat.deviceName }} showOrg={false} className={className} />
        <DeviceMenuOnDemand
          deviceId={threat.deviceId}
          name={name}
          testId={`threat-device-menu-${threat.id}`}
          nameOrganization={currentOrgId === null}
          // A device that is gone, or was acted on, can take its threats along.
          onRead={(device, _asked, _before, acted) => { if (!device || acted) void fetchDataRef.current(requestedPageRef.current); }}
        />
      </div>
    );
  };
  const renderMenu = (threat: Threat) => {
    // The server refuses to restore a file that Defender holds (#3695). Whether
    // Breeze moved the file itself is only known on the threat's own page.
    const offered = offeredThreatActions(threat.status).filter(
      (action) => action !== "restore" || threat.providerId !== "windows_defender",
    );
    const reason = sending || inFlight.has(threatRequestKey(threat.id)) ? t("threatActionDialog.threatInFlight") : null;
    const item = (action: BreezeThreatAction): ActionMenuItem => ({
      id: action,
      label: threatActionLabel(t, action),
      description: reason ?? undefined,
      disabled: reason !== null || turning,
      tone: action === "remove" ? "destructive" : "default",
      onSelect: () => setQuestion({ action, targets: [{ ...threat, threatName: threat.name }], row: true }),
    });
    return (
      <ActionMenu
        label={t("common:list.row.menuLabel", { name: threat.name })}
        testId={`threat-menu-${threat.id}`}
        triggerClassName={MENU_TRIGGER}
        items={[
          { id: "open", label: t("securityVulnerabilitiesPage.openThreat"), href: threatHref(threat.id, window.location.hash) },
          ...(canAct ? offered.map(item) : []),
        ]}
      />
    );
  };
  const renderName = (threat: Threat) => (
    <a
      href={threatHref(threat.id, window.location.hash)}
      onClick={(event) => claimSamePageHashClick(event)}
      className="font-medium text-primary hover:underline"
      data-testid={`security-threat-link-${threat.id}`}
    >
      {threat.name}
    </a>
  );
  const renderDetected = (threat: Threat) =>
    formatDate(threat.detectedAt, { fallback: "" }) || <MissingValue reason="notReported" />;
  const renderSeverity = (threat: Threat) => (
    <span
      className={cn(
        "inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold",
        severityBadge[threat.severity],
      )}
    >
      {severityLabel(threat.severity, t)}
    </span>
  );
  const renderStatus = (threat: Threat) => (
    <>
      <span
        className={cn(
          "inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold",
          statusBadge[threat.status],
        )}
      >
        {threatStatusLabel(threat.status, t)}
      </span>
      {sent[threat.id] && (
        <span
          className="mt-1 block text-xs text-muted-foreground"
          data-testid={`security-threat-sent-${threat.id}`}
        >
          {sent[threat.id] === "quarantine"
            ? t("securityVulnerabilitiesPage.quarantineSent")
            : sent[threat.id] === "restore"
              ? t("securityVulnerabilitiesPage.restoreSent")
              : t("securityVulnerabilitiesPage.removalSent")}
        </span>
      )}
    </>
  );
  return (
    <div className="space-y-6">
      <SecurityPageHeader
        title={t("securityVulnerabilitiesPage.vulnerabilities")}
        subtitle={t(
          "securityVulnerabilitiesPage.detectedThreatsAcrossAllDevices",
        )}
        loading={loading}
        onRefresh={held || refused ? undefined : () => fetchData(listIsCurrent ? pagination.page : 1)}
      />

      {/* Not after a refusal: numbers there would tell someone who may not see the data that there is none (#2472). */}
      {!refused && (
      <div className="grid gap-4 sm:grid-cols-4">
        <SecurityStatCard
          icon={AlertTriangle}
          label={t("securityVulnerabilitiesPage.total")}
          value={stat(pagination.total)}
          detail={detailOf(pagination.total)}
        />
        <SecurityStatCard
          icon={Shield}
          label={t("securityVulnerabilitiesPage.critical")}
          value={stat(summary?.critical)}
          detail={detailOf(summary?.critical)}
          variant={variant(summary?.critical, "danger")}
        />
        <SecurityStatCard
          icon={ShieldAlert}
          label={t("securityVulnerabilitiesPage.active")}
          value={stat(summary?.active)}
          detail={detailOf(summary?.active)}
          variant={variant(summary?.active, "warning")}
        />
        <SecurityStatCard
          icon={ShieldCheck}
          label={t("securityVulnerabilitiesPage.quarantined")}
          value={stat(summary?.quarantined)}
          detail={detailOf(summary?.quarantined)}
          variant={variant(summary?.quarantined, "success")}
        />
      </div>
      )}

      {actionError && (
        <div
          className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-center"
          data-testid="vulnerabilities-action-error"
          role="alert"
        >
          <p className="text-sm text-destructive">{actionError}</p>
        </div>
      )}

      <div className="flex">
        <ThreatFilterBar state={filterState} supports={supports} deviceName={deviceName} />
      </div>

      <p className="sr-only" aria-live="polite">
        {selection.announcement}
      </p>

      {canAct && selection.selectedCount > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border bg-muted/40 px-4 py-3">
          <span data-testid="threats-selected-count" className="text-sm font-medium">
            {t("securityVulnerabilitiesPage.selectedCount", {
              count: selection.selectedCount,
            })}
          </span>
          {BULK_THREAT_ACTIONS.map((action) => {
            const Icon = ACTION_ICON[action];
            return (
              <button
                key={action}
                type="button"
                data-testid={`threats-bulk-${action}`}
                onClick={() => ask(action)}
                // Not `disabled`: the question returns the focus here.
                aria-disabled={blocked || !listIsCurrent}
                className="flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              >
                <Icon className="h-4 w-4" />
                {threatActionLabel(t, action)}
              </button>
            );
          })}
          <button
            type="button"
            onClick={selection.clear}
            className="text-sm text-muted-foreground hover:text-foreground"
          >
            {t("securityVulnerabilitiesPage.clear")}
          </button>
        </div>
      )}

      <StateRegion label={t("securityVulnerabilitiesPage.vulnerabilities")} className="space-y-6">
      {held ? (
        <UnreadableFilterState onClear={filterState.clearFilters} testId="security-vulnerabilities-held" />
      ) : refused ? (
        <AccessDenied testId="security-vulnerabilities-denied" />
      ) : error && threats.length === 0 ? (
        <LoadErrorState
          error={error}
          onRetry={retry}
          title={t("securityVulnerabilitiesPage.loadFailed")}
          size="sm"
          testId="security-vulnerabilities-error"
        />
      ) : threats.length === 0 && (loading || !listIsCurrent) ? (
        <LoadingState layout="rows" columns={8} testId="security-vulnerabilities-loading" />
      ) : threats.length === 0 ? (
        filtered ? (
          <NoMatchState object={t('common:stateParts.objects.threats')} size="sm" onClearFilters={filterState.clearFilters} testId="security-vulnerabilities-no-match" />
        ) : (
          <EmptyState size="sm" title={t("securityVulnerabilitiesPage.noThreatsFound")} testId="security-vulnerabilities-none" />
        )
      ) : (
        <>
      {error && (
        <ReadFailed
          variant="warning"
          message={t("securityVulnerabilitiesPage.refreshFailed")}
          onRetry={retry}
          retrying={loading}
          testId="security-vulnerabilities-stale"
          retryTestId="security-vulnerabilities-stale-retry"
        />
      )}
      <ResponsiveTable
        table={
          <table className="min-w-full divide-y bg-card">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {canAct && (
                  <th className="px-4 py-3">
                    <input
                      type="checkbox"
                      aria-label={t("securityVulnerabilitiesPage.selectAllThreats")}
                      checked={allSelected}
                      disabled={blocked}
                      ref={(el) => {
                        if (el) el.indeterminate = someSelected;
                      }}
                      onChange={() => selection.togglePage(threats)}
                      className="h-4 w-4 rounded border-border"
                    />
                  </th>
                )}
                <th className="px-4 py-3">
                  {t("securityVulnerabilitiesPage.device")}
                </th>
                <th className="px-4 py-3">
                  {t("securityVulnerabilitiesPage.threat")}
                </th>
                <th className="px-4 py-3">
                  {t("securityVulnerabilitiesPage.category")}
                </th>
                <th className="px-4 py-3">
                  {t("securityVulnerabilitiesPage.severity")}
                </th>
                <th className="px-4 py-3">
                  {t("securityVulnerabilitiesPage.status")}
                </th>
                <th className="px-4 py-3">
                  {t("securityVulnerabilitiesPage.detected")}
                </th>
                <th className="sticky right-0 bg-muted px-4 py-3">
                  <span className="sr-only">{t("common:labels.actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {threats.map((threat) => (
                  <tr key={threat.id} className="transition hover:bg-muted/40">
                    {canAct && (
                      <td className="px-4 py-3">
                        <input
                          type="checkbox"
                          aria-label={t("securityVulnerabilitiesPage.selectThreat", {
                            name: threat.name,
                          })}
                          checked={selection.isSelected(threat.id)}
                          disabled={blocked || selection.selectableReason(threat) !== null}
                          title={selection.selectableReason(threat) ?? undefined}
                          onChange={() => selection.toggleRow(threat)}
                          className="h-4 w-4 rounded border-border"
                        />
                      </td>
                    )}
                    <td className="px-4 py-3 text-sm font-medium">
                      {renderDevice(threat)}
                    </td>
                    <td className="px-4 py-3 text-sm">
                      {renderName(threat)}
                      <ThreatPath path={threat.filePath} testId={`threat-path-${threat.id}`} className="mt-0.5" />
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {threatCategoryLabel(threat.category, t)}
                    </td>
                    <td className="px-4 py-3">{renderSeverity(threat)}</td>
                    <td className="px-4 py-3">{renderStatus(threat)}</td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {renderDetected(threat)}
                    </td>
                    <td className="sticky right-0 bg-card px-4 py-3 text-right">
                      {renderMenu(threat)}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        }
        cards={
            threats.map((threat) => (
              <DataCard
                key={threat.id}
                className={
                  threat.severity === "critical"
                    ? "bg-destructive/5"
                    : undefined
                }
              >
                <div className="flex items-start gap-3">
                  {canAct && (
                    <input
                      type="checkbox"
                      aria-label={t("securityVulnerabilitiesPage.selectThreat", {
                        name: threat.name,
                      })}
                      checked={selection.isSelected(threat.id)}
                      disabled={blocked || selection.selectableReason(threat) !== null}
                      title={selection.selectableReason(threat) ?? undefined}
                      onChange={() => selection.toggleRow(threat)}
                      className="mt-1 h-4 w-4 shrink-0 rounded border-border"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 wrap-break-word text-sm font-semibold">
                        {renderName(threat)}
                        <ThreatPath path={threat.filePath} testId={`threat-path-${threat.id}`} className="mt-0.5 font-normal" />
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        {renderSeverity(threat)}
                        {renderMenu(threat)}
                      </span>
                    </div>
                    {renderDevice(threat, "mt-0.5 [&_span]:text-xs [&_span]:font-normal")}
                  </div>
                </div>
                <div className="mt-3 space-y-2 border-t pt-3">
                  <CardField label={t("securityVulnerabilitiesPage.category")}>
                    <span className="text-sm text-muted-foreground">
                      {threatCategoryLabel(threat.category, t)}
                    </span>
                  </CardField>
                  <CardField label={t("securityVulnerabilitiesPage.status")}>
                    {renderStatus(threat)}
                  </CardField>
                  <CardField label={t("securityVulnerabilitiesPage.detected")}>
                    <span className="text-sm text-muted-foreground">
                      {renderDetected(threat)}
                    </span>
                  </CardField>
                </div>
              </DataCard>
            ))
        }
      />
        </>
      )}
      </StateRegion>

      {(threats.length > 0 || (error && listIsCurrent)) && (
        <ThreatsPager
          page={pagination.page}
          totalPages={pagination.totalPages}
          total={pagination.total}
          onPageChange={(page) => void fetchData(page)}
          testId="security-vulnerabilities-pager"
        />
      )}

      {question && (
        <ThreatActionDialog
          request={question}
          onClose={() => setQuestion(null)}
          onConfirm={() => {
            setQuestion(null);
            void handleBulkAction(
              question.action as BreezeThreatAction,
              question.targets,
              question.row,
            );
          }}
        />
      )}
    </div>
  );
}
