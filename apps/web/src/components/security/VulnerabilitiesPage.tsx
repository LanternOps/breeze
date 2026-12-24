import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHashState } from "@/lib/useHashState";
import { encodeThreatsHash, parseThreatsHash, type ThreatsHashState } from "./threatsHash";
import { threatHref } from "./scansHash";
import {
  AlertTriangle,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import {
  cn,
  formatNumber,
  formatSafeDate,
} from "@/lib/utils";
import { fetchWithAuth } from "@/stores/auth";
import { FilterSelect } from "../shared/FilterSelect";
import AccessDenied from "../shared/AccessDenied";
import { EmptyState } from "../shared/EmptyState";
import ReadFailed from "../shared/ReadFailed";
import { LoadErrorState, LoadingState, NoMatchState, StateRegion, loadErrorFromThrown, readBody, type LoadError } from "../shared/states";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import {
  ResponsiveTable,
  DataCard,
  CardField,
} from "../shared/ResponsiveTable";
import { replaceUrl } from '../../lib/replaceUrl';
import { DeviceCell } from '../shared/list';
import { useListSelection } from '../shared/list/useListSelection';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { ActionError, runAction } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { useOrgStore } from '../../stores/orgStore';
import { ThreatActionDialog, threatActionLabel, type ThreatActionRequest, type ThreatTarget } from './ThreatActionDialog';
import { claimThreatRequests, releaseThreatRequests, threatRequestKey, useThreatRequests } from './threatRequests';
import { claimSamePageHashClick } from "@/lib/samePageHashClick";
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
};
type Pagination = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
};
type ThreatAction = "quarantine" | "remove";
/** The device has carried the request out once the status says so. */
const isSettled = (action: ThreatAction, status: string): boolean =>
  status === "removed" || (action === "quarantine" && status === "quarantined");
const severityBadge: Record<string, string> = {
  critical: "bg-red-500/15 text-red-700 border-red-500/30",
  high: "bg-orange-500/15 text-orange-700 border-orange-500/30",
  medium: "bg-yellow-500/15 text-yellow-800 border-yellow-500/30",
  low: "bg-blue-500/15 text-blue-700 border-blue-500/30",
};
const statusBadge: Record<string, string> = {
  active: "bg-red-500/15 text-red-700 border-red-500/30",
  quarantined: "bg-amber-500/15 text-amber-800 border-amber-500/30",
  removed: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30",
};
const threatId = (threat: Threat) => threat.id;
export default function VulnerabilitiesPage() {
  const { t } = useTranslation("security");
  const [threats, setThreats] = useState<Threat[]>([]);
  const [pagination, setPagination] = useState<Pagination>({
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
  });
  const [summary, setSummary] = useState({
    total: 0,
    active: 0,
    quarantined: 0,
    critical: 0,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  // Separate from `error`: a refetch clears the load error, not the action error.
  const [actionError, setActionError] = useState<string>();
  // Every filter is in the address (`#status=active&severity=critical`), for the
  // dashboard's links and for Back from a threat. Adopted post-mount to avoid an
  // SSR hydration mismatch (#2421).
  const [search, setSearch] = useHashState<string>("", (h) => parseThreatsHash(h).search);
  const [debouncedSearch, setDebouncedSearch] = useHashState<string>("", (h) => parseThreatsHash(h).search);
  const [severity, setSeverity] = useHashState<string>("", (h) => parseThreatsHash(h).severity);
  const [status, setStatus] = useHashState<string>("", (h) => parseThreatsHash(h).status);
  const [category, setCategory] = useHashState<string>("", (h) => parseThreatsHash(h).category);
  const filters: ThreatsHashState = { status, severity, category, search: debouncedSearch };
  const writeFilters = (change: Partial<ThreatsHashState>) => {
    replaceUrl(encodeThreatsHash({ ...filters, ...change }) || window.location.pathname + window.location.search);
  };
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  // Which list is asked for, and which one is on screen.
  const listKey = JSON.stringify([currentOrgId, debouncedSearch, severity, status, category]);
  const [shownListKey, setShownListKey] = useState<string | null>(null);
  const shownRef = useRef({ listKey: "", page: 1 });
  const listIsCurrent = shownListKey === listKey && search === debouncedSearch;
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
      row.status === "active" ||
      { reason: t("threatActionDialog.onlyActive") },
    [t],
  );
  const selection = useListSelection<Threat>({
    getRowId: threatId,
    isSelectable,
    resetKey: shownListKey ?? "",
    presentIds,
  });
  const ticked = selection.tickedRows();
  const { untickRows } = selection;
  const [question, setQuestion] = useState<ThreatActionRequest | null>(null);
  const [sending, setSending] = useState(false);
  const inFlight = useThreatRequests();
  // A request from anywhere on the page blocks a second one for the same threat.
  const acting =
    sending || [...ticked.keys()].some((id) => inFlight.has(threatRequestKey(id)));
  // Requests sent from this page that the device has not confirmed, by threat id.
  // It may also have refused or failed one: the list does not say. The server's answer has no such state, so a reload loses it.
  const [sent, setSent] = useState<Record<string, ThreatAction>>({});
  const abortRef = useRef<AbortController | null>(null);
  const requestedPageRef = useRef(1);
  const failedRef = useRef<string | null>(null);
  useEffect(() => {
    if (search === debouncedSearch) return;
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      writeFilters({ search });
    }, 300);
    return () => clearTimeout(timer);
  });
  const fetchData = useCallback(
    async (page = 1) => {
      setLoading(true);
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      requestedPageRef.current = page;
      // What failed before was another list or page.
      const asked = `${listKey}|${page}`;
      if (failedRef.current !== asked) setError(null);
      try {
        const params = new URLSearchParams({ page: String(page), limit: "50" });
        if (debouncedSearch) params.set("search", debouncedSearch);
        if (severity) params.set("severity", severity);
        if (status) params.set("status", status);
        if (category) params.set("category", category);
        const res = await fetchWithAuth(`/security/threats?${params}`, {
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
        untickRows(rows.filter((row) => row.status !== "active"));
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
        if (json.summary) setSummary(json.summary);
      } catch (err) {
        if (controller.signal.aborted) return;
        console.error("[VulnerabilitiesPage] fetch error:", err);
        const failure = loadErrorFromThrown(err);
        // Null: the session ended, and the auth redirect takes over.
        if (failure === null) return;
        setError(failure);
        failedRef.current = asked;
        // The pager still leads back from a page that could not be read.
        if (shownRef.current.listKey === listKey) setPagination((known) => ({ ...known, page }));
        // Rows may stay after a failed refresh, but only of this list and page.
        if (shownRef.current.listKey !== listKey || shownRef.current.page !== page) setThreats([]);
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
  const ask = (action: ThreatAction) => {
    if (acting || !listIsCurrent || ticked.size === 0) return;
    setQuestion({
      action,
      targets: [...ticked.values()].map(({ row }) => ({ ...row, threatName: row.name })),
    });
  };
  // Sends exactly what the question named, whatever the list shows by now.
  const handleBulkAction = async (action: ThreatAction, targets: ThreatTarget[]) => {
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
          message:
            action === "quarantine"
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
          t("securityVulnerabilitiesPage.requestsFailed", {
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
  const { active, quarantined, critical } = summary;
  // Numbers of another filter, or of no answer at all, are not this list's: an
  // em dash then, never a zero. A list that is empty keeps its real 0s (#2485).
  const hasData = shownListKey === listKey || (shownListKey !== null && !error);
  const filtered = Boolean(search || severity || status || category);
  const clearFilters = () => {
    setSearch("");
    setDebouncedSearch("");
    setSeverity("");
    setStatus("");
    setCategory("");
    writeFilters({ status: "", severity: "", category: "", search: "" });
  };
  const retry = () => {
    if (threats.length === 0) setError(null);
    return fetchData(requestedPageRef.current);
  };
  const stat = (value: number) => (hasData ? formatNumber(value) : "—");
  // Cell pieces shared by the desktop table and the mobile cards.
  const renderName = (threat: Threat) => (
    <a
      href={threatHref(threat.id, filters)}
      onClick={(event) => claimSamePageHashClick(event)}
      className="font-medium text-primary hover:underline"
      data-testid={`security-threat-link-${threat.id}`}
    >
      {threat.name}
    </a>
  );
  const renderSeverity = (t: Threat) => (
    <span
      className={cn(
        "inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold capitalize",
        severityBadge[t.severity],
      )}
    >
      {t.severity}
    </span>
  );
  const renderStatus = (threat: Threat) => (
    <>
      <span
        className={cn(
          "inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold capitalize",
          statusBadge[threat.status],
        )}
      >
        {threat.status}
      </span>
      {sent[threat.id] && (
        <span
          className="mt-1 block text-xs text-muted-foreground"
          data-testid={`security-threat-sent-${threat.id}`}
        >
          {sent[threat.id] === "quarantine"
            ? t("securityVulnerabilitiesPage.quarantineSent")
            : t("securityVulnerabilitiesPage.removalSent")}
        </span>
      )}
    </>
  );
  // A 403 is terminal for this user — a retry hits the same permission gate. Stop
  // before the summary tiles: falling through would paint the zeroed `summary`
  // default and tell someone who may not see the data that 0 threats are
  // active. Fabricated zeros are worse than an error. (#2472)
  if (error?.kind === "forbidden") {
    return (
      <div className="space-y-6">
        <SecurityPageHeader
          title={t("securityVulnerabilitiesPage.vulnerabilities")}
          subtitle={t(
            "securityVulnerabilitiesPage.detectedThreatsAcrossAllDevices",
          )}
        />
        <AccessDenied testId="security-vulnerabilities-denied" />
      </div>
    );
  }
  return (
    <div className="space-y-6">
      <SecurityPageHeader
        title={t("securityVulnerabilitiesPage.vulnerabilities")}
        subtitle={t(
          "securityVulnerabilitiesPage.detectedThreatsAcrossAllDevices",
        )}
        loading={loading}
        onRefresh={() => fetchData(pagination.page)}
      />

      <div className="grid gap-4 sm:grid-cols-4">
        <SecurityStatCard
          icon={AlertTriangle}
          label={t("securityVulnerabilitiesPage.total")}
          value={stat(pagination.total)}
        />
        <SecurityStatCard
          icon={Shield}
          label={t("securityVulnerabilitiesPage.critical")}
          value={stat(critical)}
          variant={hasData ? "danger" : "default"}
        />
        <SecurityStatCard
          icon={ShieldAlert}
          label={t("securityVulnerabilitiesPage.active")}
          value={stat(active)}
          variant={hasData ? "warning" : "default"}
        />
        <SecurityStatCard
          icon={ShieldCheck}
          label={t("securityVulnerabilitiesPage.quarantined")}
          value={stat(quarantined)}
          variant={hasData ? "success" : "default"}
        />
      </div>

      {actionError && (
        <div
          className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-center"
          data-testid="vulnerabilities-action-error"
          role="alert"
        >
          <p className="text-sm text-destructive">{actionError}</p>
        </div>
      )}

      <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
        <div className="relative w-full lg:w-64">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            placeholder={t("securityVulnerabilitiesPage.searchThreats")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <FilterSelect
            label={t("securityVulnerabilitiesPage.severityFilterLabel")}
            value={severity}
            onChange={(e) => {
              const value = e.target.value;
              setSeverity(value);
              writeFilters({ severity: value });
            }}
            className="h-10"
          >
            <option value="">
              {t("securityVulnerabilitiesPage.allSeverities")}
            </option>
            <option value="critical">
              {t("securityVulnerabilitiesPage.critical")}
            </option>
            <option value="high">
              {t("securityVulnerabilitiesPage.high")}
            </option>
            <option value="medium">
              {t("securityVulnerabilitiesPage.medium")}
            </option>
            <option value="low">{t("securityVulnerabilitiesPage.low")}</option>
          </FilterSelect>
          <FilterSelect
            label={t("securityVulnerabilitiesPage.statusFilterLabel")}
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              writeFilters({ status: e.target.value });
            }}
            className="h-10"
          >
            <option value="">
              {t("securityVulnerabilitiesPage.allStatuses")}
            </option>
            <option value="active">
              {t("securityVulnerabilitiesPage.active")}
            </option>
            <option value="quarantined">
              {t("securityVulnerabilitiesPage.quarantined")}
            </option>
            <option value="removed">
              {t("securityVulnerabilitiesPage.removed")}
            </option>
          </FilterSelect>
          <FilterSelect
            label={t("securityVulnerabilitiesPage.categoryFilterLabel")}
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              writeFilters({ category: e.target.value });
            }}
            className="h-10"
          >
            <option value="">
              {t("securityVulnerabilitiesPage.allCategories")}
            </option>
            <option value="trojan">
              {t("securityVulnerabilitiesPage.trojan")}
            </option>
            <option value="ransomware">
              {t("securityVulnerabilitiesPage.ransomware")}
            </option>
            <option value="malware">
              {t("securityVulnerabilitiesPage.malware")}
            </option>
            <option value="spyware">
              {t("securityVulnerabilitiesPage.spyware")}
            </option>
            <option value="pup">{t("securityVulnerabilitiesPage.pup")}</option>
          </FilterSelect>
        </div>
      </div>

      <p className="sr-only" aria-live="polite">
        {selection.announcement}
      </p>

      {selection.selectedCount > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border bg-muted/40 px-4 py-3">
          <span data-testid="threats-selected-count" className="text-sm font-medium">
            {t("securityVulnerabilitiesPage.selectedCount", {
              count: selection.selectedCount,
            })}
          </span>
          <button
            type="button"
            onClick={() => ask("quarantine")}
            // Not `disabled`: the question returns the focus here.
            aria-disabled={acting || !listIsCurrent}
            className="flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            <ShieldAlert className="h-4 w-4" />
            {threatActionLabel(t, "quarantine")}
          </button>
          <button
            type="button"
            onClick={() => ask("remove")}
            // Not `disabled`: the question returns the focus here.
            aria-disabled={acting || !listIsCurrent}
            className="flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            <ShieldCheck className="h-4 w-4" />
            {threatActionLabel(t, "remove")}
          </button>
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
      {error && threats.length === 0 ? (
        <LoadErrorState
          error={error}
          onRetry={retry}
          title={t("securityVulnerabilitiesPage.loadFailed")}
          size="sm"
          testId="security-vulnerabilities-error"
        />
      ) : threats.length === 0 && (loading || shownListKey === null) ? (
        <LoadingState layout="rows" columns={7} testId="security-vulnerabilities-loading" />
      ) : threats.length === 0 ? (
        filtered ? (
          <NoMatchState size="sm" onClearFilters={clearFilters} testId="security-vulnerabilities-no-match" />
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
                <th className="px-4 py-3">
                  <input
                    type="checkbox"
                    aria-label={t("securityVulnerabilitiesPage.selectAllThreats")}
                    checked={allSelected}
                    disabled={acting}
                    ref={(el) => {
                      if (el) el.indeterminate = someSelected;
                    }}
                    onChange={() => selection.togglePage(threats)}
                    className="h-4 w-4 rounded border-border"
                  />
                </th>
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
              </tr>
            </thead>
            <tbody className="divide-y">
              {threats.map((threat) => (
                  <tr key={threat.id} className="transition hover:bg-muted/40">
                    <td className="px-4 py-3">
                      <input
                        type="checkbox"
                        aria-label={t("securityVulnerabilitiesPage.selectThreat", {
                          name: threat.name,
                        })}
                        checked={selection.isSelected(threat.id)}
                        disabled={acting || selection.selectableReason(threat) !== null}
                        title={selection.selectableReason(threat) ?? undefined}
                        onChange={() => selection.toggleRow(threat)}
                        className="h-4 w-4 rounded border-border"
                      />
                    </td>
                    <td className="px-4 py-3 text-sm font-medium">
                      <DeviceCell device={{ id: threat.deviceId, name: deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName), hostname: threat.deviceName }} showOrg={false} />
                    </td>
                    <td className="px-4 py-3 text-sm">{renderName(threat)}</td>
                    <td className="px-4 py-3 text-sm capitalize text-muted-foreground">
                      {threat.category}
                    </td>
                    <td className="px-4 py-3">{renderSeverity(threat)}</td>
                    <td className="px-4 py-3">{renderStatus(threat)}</td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {formatSafeDate(threat.detectedAt)}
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
                  <input
                    type="checkbox"
                    aria-label={t("securityVulnerabilitiesPage.selectThreat", {
                      name: threat.name,
                    })}
                    checked={selection.isSelected(threat.id)}
                    disabled={acting || selection.selectableReason(threat) !== null}
                    title={selection.selectableReason(threat) ?? undefined}
                    onChange={() => selection.toggleRow(threat)}
                    className="mt-1 h-4 w-4 shrink-0 rounded border-border"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 wrap-break-word text-sm font-semibold">
                        {renderName(threat)}
                      </span>
                      {renderSeverity(threat)}
                    </div>
                    <DeviceCell
                      device={{ id: threat.deviceId, name: deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName), hostname: threat.deviceName }}
                      showOrg={false}
                      className="mt-0.5 [&_span]:text-xs [&_span]:font-normal"
                    />
                  </div>
                </div>
                <div className="mt-3 space-y-2 border-t pt-3">
                  <CardField label={t("securityVulnerabilitiesPage.category")}>
                    <span className="text-sm capitalize text-muted-foreground">
                      {threat.category}
                    </span>
                  </CardField>
                  <CardField label={t("securityVulnerabilitiesPage.status")}>
                    {renderStatus(threat)}
                  </CardField>
                  <CardField label={t("securityVulnerabilitiesPage.detected")}>
                    <span className="text-sm text-muted-foreground">
                      {formatSafeDate(threat.detectedAt)}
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

      {pagination.totalPages > 1 && (threats.length > 0 || (error && shownListKey === listKey)) && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            {t("securityVulnerabilitiesPage.pageOfTotal", {
              page: pagination.page,
              totalPages: pagination.totalPages,
              total: pagination.total,
            })}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={pagination.page <= 1}
              onClick={() => fetchData(pagination.page - 1)}
              className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
            >
              {t("securityVulnerabilitiesPage.previous")}
            </button>
            <button
              type="button"
              disabled={pagination.page >= pagination.totalPages}
              onClick={() => fetchData(pagination.page + 1)}
              className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
            >
              {t("securityVulnerabilitiesPage.next")}
            </button>
          </div>
        </div>
      )}

      {question && (
        <ThreatActionDialog
          request={question}
          onClose={() => setQuestion(null)}
          onConfirm={() => {
            setQuestion(null);
            void handleBulkAction(
              question.action as ThreatAction,
              question.targets,
            );
          }}
        />
      )}
    </div>
  );
}
