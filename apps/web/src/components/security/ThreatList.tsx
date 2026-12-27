import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Filter,
  Loader2,
  Search,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { rowsIn } from "./readListBody";
import { fetchWithAuth } from "@/stores/auth";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { runAction, ActionError } from "@/lib/runAction";
import { showToast } from "../shared/Toast";
import AccessDenied from "../shared/AccessDenied";
import { EmptyState } from "../shared/EmptyState";
import { NoMatchState, ReadRegion, readBody, useRead } from "../shared/states";
import ThreatsPager from "./ThreatsPager";
import { severityLabel, threatCategoryLabel, threatStatusLabel } from "./securityLabels";
import { useListPaging } from "./useListPaging";
import {
  ResponsiveTable,
  DataCard,
  CardField,
} from "../shared/ResponsiveTable";
import { DeviceCell } from "../shared/list";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { ThreatActionDialog, type ThreatActionRequest } from "./ThreatActionDialog";
import { claimThreatRequests, releaseThreatRequests, threatRequestKey, useThreatRequests } from "./threatRequests";
import { SEVERITY_CHIP } from "../shared/chipTones";

type ThreatSeverity = "low" | "medium" | "high" | "critical";
type ThreatStatus = "active" | "quarantined" | "removed" | "restored";
type Threat = {
  id: string;
  deviceId: string;
  orgId?: string;
  deviceName: string;
  deviceDisplayName?: string | null;
  name: string;
  category: string;
  severity: ThreatSeverity;
  status: ThreatStatus;
  detectedAt: string;
  filePath: string;
};
const severityBadge: Record<ThreatSeverity, string> = {
  low: SEVERITY_CHIP.low,
  medium: SEVERITY_CHIP.medium,
  high: SEVERITY_CHIP.high,
  critical: SEVERITY_CHIP.critical,
};
const statusBadge: Record<ThreatStatus, string> = {
  active: "bg-destructive/15 text-destructive-ink border-destructive/30",
  quarantined: "bg-warning/15 text-warning-ink border-warning/40",
  removed: "bg-success/15 text-success-ink border-success/40",
  restored: "bg-muted text-muted-foreground border-border",
};
function formatDetectedAt(value: string, timezone?: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDateTime(date, { timeZone: timezone });
}
export type ThreatFilters = {
  query: string;
  severity: string;
  status: string;
  device: string;
  startDate: string;
  endDate: string;
};
export const ALL_THREATS: ThreatFilters = {
  query: "", severity: "all", status: "all", device: "all", startDate: "", endDate: "",
};
/** A date the browser cannot read goes as typed: the server refuses it, and the list says so. */
const isoOr = (date: Date, typed: string) => (Number.isNaN(date.getTime()) ? typed : date.toISOString());
const PAGE_SIZE = 100;
type Pagination = { page: number; limit: number; total: number; totalPages: number };
type ThreatsAnswer = { threats: Threat[]; total: number; totalPages: number };
/** The list the server is asked for, without its page. */
function threatsUrl(filters: ThreatFilters, deviceNames: readonly string[]): string {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  // The search of the whole list also looks at the device's names. The list of
  // one device does not: text that is in its name matches every one of its threats.
  const search = filters.query.trim();
  const namesDevice = deviceNames.some((name) => name.toLowerCase().includes(search.toLowerCase()));
  if (search && !namesDevice) params.set("search", search);
  if (filters.severity !== "all") params.set("severity", filters.severity);
  if (filters.status !== "all") params.set("status", filters.status);
  if (filters.startDate) params.set("startDate", isoOr(new Date(filters.startDate), filters.startDate));
  if (filters.endDate) {
    const end = new Date(filters.endDate);
    end.setHours(23, 59, 59, 999);
    params.set("endDate", isoOr(end, filters.endDate));
  }
  const path = filters.device === "all" ? "" : `/${encodeURIComponent(filters.device)}`;
  return `/security/threats${path}?${params.toString()}`;
}
const NO_THREATS: Threat[] = [];
type SeenDevice = { label: string; names: string[] };
interface ThreatListProps {
  timezone?: string;
  /** The filters, when the page keeps them past this list (it is gone while a threat is open). */
  filters?: ThreatFilters;
  onFiltersChange?: (filters: ThreatFilters) => void;
  /** The page, when the address keeps it. */
  page?: number;
  onPageChange?: (page: number) => void;
  /**
   * Selects a threat for the detail view (#MSA-3 — `ThreatDetail` shipped in
   * #6573 but was never mounted, so a quarantined threat had no UI path to
   * restore). The whole row is a mouse target; keyboard and screen-reader
   * users get a real <button> on the threat name, so the row keeps its
   * table-row role and the select checkbox keeps Space.
   */
  onSelectThreat?: (threatId: string) => void;
}
export default function ThreatList({
  timezone,
  onSelectThreat,
  filters: keptFilters,
  onFiltersChange,
  page: keptPage,
  onPageChange,
}: ThreatListProps) {
  const { t } = useTranslation("security");
  const [ownFilters, setOwnFilters] = useState(ALL_THREATS);
  const filters = keptFilters ?? ownFilters;
  const [ownPage, setOwnPage] = useState(1);
  const page = keptPage ?? ownPage;
  const goToPage = onPageChange ?? setOwnPage;
  const setFilters = (next: ThreatFilters) => {
    (onFiltersChange ?? setOwnFilters)(next);
    if (page !== 1) goToPage(1);
  };
  const setFilter = (change: Partial<ThreatFilters>) => setFilters({ ...filters, ...change });
  const filtered = Object.entries(ALL_THREATS).some(
    ([key, value]) => filters[key as keyof ThreatFilters].trim() !== value,
  );
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [sending, setSending] = useState(false);
  const [question, setQuestion] = useState<ThreatActionRequest | null>(null);
  const inFlight = useThreatRequests();
  // The detail panel beside this list can have a request out for the same threat.
  const acting = sending || [...selectedIds].some((id) => inFlight.has(threatRequestKey(id)));
  // The devices of every page seen, so that the chosen one stays among them.
  const [seenDevices, setSeenDevices] = useState<ReadonlyMap<string, SeenDevice>>(new Map());
  const listKey = threatsUrl(filters, seenDevices.get(filters.device)?.names ?? []);
  const answer = useRead<ThreatsAnswer>(page === 1 ? listKey : `${listKey}&page=${page}`, async (url, signal) => {
    const { data, pagination } = await readBody<{ data?: Threat[]; pagination?: Pagination }>(
      await fetchWithAuth(url, { signal }),
    );
    const rows = rowsIn(data);
    return { threats: rows, total: pagination?.total ?? rows.length, totalPages: pagination?.totalPages ?? 1 };
  }, { keepOnFailure: (data) => data.threats.length > 0 });
  const { read, totalPages, known } = useListPaging(answer, {
    listKey,
    page,
    goToPage,
    rowsOf: (data: ThreatsAnswer) => data.threats.length,
    pagesOf: (data: ThreatsAnswer) => data.totalPages,
  });
  const threats = read.data?.threats ?? NO_THREATS;
  // Another answer: the ticks were made on other rows.
  useEffect(() => { setSelectedIds(new Set()); }, [threats]);
  // A batch can outlast a change of the filters: the read after it takes the
  // ones on screen at that moment.
  const reloadRef = useRef(read.reload);
  reloadRef.current = read.reload;
  useEffect(() => {
    if (threats.length === 0) return;
    setSeenDevices((seen) => new Map([
      ...seen,
      ...threats.map((threat): [string, SeenDevice] => [
        threat.deviceId,
        {
          label: deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName),
          names: [threat.deviceDisplayName, threat.deviceName].filter((name): name is string => !!name),
        },
      ]),
    ]));
  }, [threats]);
  const deviceOptions = useMemo(
    () =>
      Array.from(seenDevices, ([id, { label }]) => ({ id, label }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [seenDevices],
  );
  // Only an active threat still has its file where it was found.
  const selectable = threats.filter((threat) => threat.status === "active");
  const handleSelectAll = (checked: boolean) => {
    if (checked) {
      setSelectedIds(new Set(selectable.map((threat) => threat.id)));
    } else {
      setSelectedIds(new Set());
    }
  };
  const handleSelectOne = (id: string, checked: boolean) => {
    const next = new Set(selectedIds);
    if (checked) next.add(id);
    else next.delete(id);
    setSelectedIds(next);
  };
  const ask = (action: "quarantine" | "remove") => {
    const targets = threats.filter((threat) => selectedIds.has(threat.id));
    if (acting || targets.length === 0) return;
    setQuestion({ action, targets: targets.map((threat) => ({ ...threat, threatName: threat.name })) });
  };
  // Sequential runAction per id (rather than Promise.all + one throw) so each
  // failure surfaces its own toast instead of one call silently masking the
  // rest, and a single aggregate success toast fires once at the end instead
  // of N toasts for an N-device bulk action.
  const handleBulkAction = async (action: "quarantine" | "remove", ids: string[]) => {
    setSending(true);
    let succeeded = 0;
    const held = claimThreatRequests(ids.map(threatRequestKey));
    try {
      for (const id of ids) {
        const key = threatRequestKey(id);
        if (!held.has(key)) {
          showToast({ message: t("threatActionDialog.threatInFlight"), type: "error" });
          continue;
        }
        try {
          await runAction({
            request: () =>
              fetchWithAuth(`/security/threats/${id}/${action}`, { method: "POST" }),
            errorFallback: t("securityThreatList.actionFailed"),
          });
          succeeded += 1;
        } catch (err) {
          if (err instanceof ActionError && err.status === 401) return; // let the auth redirect handle it
          // Non-401 ActionErrors were already toasted by runAction; keep going
          // so one failing device doesn't block the rest of the batch.
        } finally {
          releaseThreatRequests([key]);
        }
      }
      if (succeeded > 0) {
        showToast({
          message: t("securityThreatList.actionQueuedCount", { count: succeeded }),
          type: "success",
        });
      }
      // The rows can stay when this read fails, and their ticks were for the batch that is done.
      setSelectedIds(new Set());
      reloadRef.current();
    } finally {
      releaseThreatRequests(held);
      setSending(false);
    }
  };
  // A 403 is terminal for this user — a retry hits the same permission gate. Stop
  // before the filter bar and table: falling through would paint an empty
  // threats list and tell someone who may not see the data that there are no
  // threats. Fabricated emptiness is worse than an error. (#2472)
  if (read.error?.kind === "forbidden") {
    return (
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <AccessDenied testId="security-threat-list-denied" />
      </div>
    );
  }
  const allSelected =
    selectable.length > 0 && selectable.every((threat) => selectedIds.has(threat.id));
  const someSelected = threats.some((threat) => selectedIds.has(threat.id));
  // Row pieces shared by the desktop table and the mobile cards.
  const renderSelectCheckbox = (threat: Threat) => (
    <input
      type="checkbox"
      data-testid={`threat-row-select-${threat.id}`}
      checked={selectedIds.has(threat.id)}
      disabled={threat.status !== "active"}
      title={threat.status !== "active" ? t("threatActionDialog.onlyActive") : undefined}
      onChange={(event) => handleSelectOne(threat.id, event.target.checked)}
      onClick={(event) => event.stopPropagation()}
      className="h-4 w-4 rounded border-border"
    />
  );
  const handleRowActivate = (threat: Threat) => {
    onSelectThreat?.(threat.id);
  };
  const rowInteractionProps = (threat: Threat) =>
    onSelectThreat
      ? {
          "data-testid": `threat-row-${threat.id}`,
          onClick: () => handleRowActivate(threat),
        }
      : {};
  const renderDevice = (threat: Threat) => (
    <DeviceCell device={{ id: threat.deviceId, name: deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName), hostname: threat.deviceName }} showOrg={false} />
  );
  const renderThreatName = (threat: Threat) =>
    onSelectThreat ? (
      <button
        type="button"
        data-testid={`threat-open-${threat.id}`}
        onClick={(event) => {
          event.stopPropagation();
          handleRowActivate(threat);
        }}
        className="text-left font-medium text-primary hover:underline focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
      >
        {threat.name}
      </button>
    ) : (
      threat.name
    );
  const renderSeverityBadge = (threat: Threat) => (
    <span
      className={cn(
        "inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold",
        severityBadge[threat.severity],
      )}
    >
      {severityLabel(threat.severity, t)}
    </span>
  );
  const renderStatusBadge = (threat: Threat) => (
    <span
      className={cn(
        "inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold",
        statusBadge[threat.status],
      )}
    >
      {threatStatusLabel(threat.status, t)}
    </span>
  );
  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h2 className="text-lg font-semibold">
            {t("securityThreatList.threats")}
          </h2>
          {known && !read.error && (
          <p className="text-sm text-muted-foreground">
            {t("securityThreatList.threatsMatchYourFilters", {
              count: known.total,
            })}
          </p>
          )}
        </div>
        <div className="flex flex-1 flex-col gap-2 lg:flex-row lg:items-center lg:justify-end">
          <div className="relative w-full lg:w-64">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              placeholder={t("securityThreatList.searchByThreatName")}
              value={filters.query}
              onChange={(event) => setFilter({ query: event.target.value })}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <select
              value={filters.severity}
              onChange={(event) => setFilter({ severity: event.target.value })}
              className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="all">
                {t("securityThreatList.allSeverities")}
              </option>
              <option value="low">{t("securityThreatList.low")}</option>
              <option value="medium">{t("securityThreatList.medium")}</option>
              <option value="high">{t("securityThreatList.high")}</option>
              <option value="critical">
                {t("securityThreatList.critical")}
              </option>
            </select>
            <select
              value={filters.status}
              onChange={(event) => setFilter({ status: event.target.value })}
              className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="all">{t("securityThreatList.allStatuses")}</option>
              <option value="active">{t("securityThreatList.active")}</option>
              <option value="quarantined">
                {t("securityThreatList.quarantined")}
              </option>
              <option value="removed">{t("securityThreatList.removed")}</option>
              <option value="restored">{threatStatusLabel("restored", t)}</option>
            </select>
            <select
              value={filters.device}
              onChange={(event) => setFilter({ device: event.target.value })}
              className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="all">{t("securityThreatList.allDevices")}</option>
              {deviceOptions.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.label}
                </option>
              ))}
            </select>
            <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
              <Filter className="h-4 w-4 text-muted-foreground" />
              <input
                type="date"
                value={filters.startDate}
                onChange={(event) => setFilter({ startDate: event.target.value })}
                className="bg-transparent text-sm focus:outline-hidden"
              />
              <span aria-hidden="true" className="text-muted-foreground">–</span>
              <input
                type="date"
                value={filters.endDate}
                onChange={(event) => setFilter({ endDate: event.target.value })}
                className="bg-transparent text-sm focus:outline-hidden"
              />
            </div>
            <button
              type="button"
              onClick={read.reload}
              className="h-10 rounded-md border bg-background px-3 text-sm hover:bg-muted"
            >
              {t("securityThreatList.refresh")}
            </button>
          </div>
        </div>
      </div>

      {selectedIds.size > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-3 rounded-md border bg-muted/40 px-4 py-3">
          <span className="text-sm font-medium">
            {t("securityThreatList.selectedCount", { count: selectedIds.size })}
          </span>
          <button
            type="button"
            data-testid="threat-bulk-quarantine"
            onClick={() => ask("quarantine")}
            // Not `disabled`: the question returns the focus here.
            aria-disabled={acting}
            className="flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {acting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ShieldAlert className="h-4 w-4" />
            )}
            {t("securityThreatList.quarantineSelected")}
          </button>
          <button
            type="button"
            data-testid="threat-bulk-remove"
            onClick={() => ask("remove")}
            // Not `disabled`: the question returns the focus here.
            aria-disabled={acting}
            className="flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            <ShieldCheck className="h-4 w-4" />
            {t("securityThreatList.removeSelected")}
          </button>
          <button
            type="button"
            onClick={() => setSelectedIds(new Set())}
            className="text-sm text-muted-foreground hover:text-foreground"
          >
            {t("securityThreatList.clearSelection")}
          </button>
        </div>
      )}

      <div className="mt-6">
      <ReadRegion
        read={read}
        label={t("securityThreatList.threats")}
        errorTitle={t("securityVulnerabilitiesPage.loadFailed")}
        layout="rows"
        size="sm"
        testId="security-threat-list"
      >
        {() => threats.length === 0 ? (
          filtered ? (
            <NoMatchState size="sm" variant="plain" onClearFilters={() => setFilters(ALL_THREATS)} testId="security-threat-list-no-match" />
          ) : (
            <EmptyState size="sm" variant="plain" title={t("securityThreatList.noThreatsFound")} testId="security-threat-list-none" />
          )
        ) : (
      <ResponsiveTable
        table={
          <table className="min-w-full divide-y">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    ref={(element) => {
                      if (element)
                        element.indeterminate = someSelected && !allSelected;
                    }}
                    onChange={(event) => handleSelectAll(event.target.checked)}
                    className="h-4 w-4 rounded border-border"
                  />
                </th>
                <th className="px-4 py-3">{t("securityThreatList.device")}</th>
                <th className="px-4 py-3">{t("securityThreatList.threat")}</th>
                <th className="px-4 py-3">{t("securityThreatList.type")}</th>
                <th className="px-4 py-3">
                  {t("securityThreatList.severity")}
                </th>
                <th className="px-4 py-3">{t("securityThreatList.status")}</th>
                <th className="px-4 py-3">
                  {t("securityThreatList.detected")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {threats.map((threat) => (
                  <tr
                    key={threat.id}
                    className={cn(
                      "text-sm",
                      onSelectThreat && "cursor-pointer hover:bg-muted/40",
                    )}
                    {...rowInteractionProps(threat)}
                  >
                    <td className="px-4 py-3">
                      {renderSelectCheckbox(threat)}
                    </td>
                    <td className="px-4 py-3 font-medium">
                      {renderDevice(threat)}
                    </td>
                    <td className="px-4 py-3">{renderThreatName(threat)}</td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {threatCategoryLabel(threat.category, t)}
                    </td>
                    <td className="px-4 py-3">{renderSeverityBadge(threat)}</td>
                    <td className="px-4 py-3">{renderStatusBadge(threat)}</td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {formatDetectedAt(threat.detectedAt, timezone)}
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
                onClick={onSelectThreat ? () => handleRowActivate(threat) : undefined}
              >
                <div className="flex items-start gap-3">
                  <div className="mt-0.5 shrink-0">
                    {renderSelectCheckbox(threat)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate font-semibold">
                          {renderThreatName(threat)}
                        </div>
                        <div className="truncate text-xs text-muted-foreground">
                          {threatCategoryLabel(threat.category, t)}
                        </div>
                      </div>
                      <div className="shrink-0">
                        {renderSeverityBadge(threat)}
                      </div>
                    </div>
                  </div>
                </div>
                <div className="mt-3 space-y-2 border-t pt-3">
                  <CardField label={t("securityThreatList.device")}>
                    {renderDevice(threat)}
                  </CardField>
                  <CardField label={t("securityThreatList.status")}>
                    {renderStatusBadge(threat)}
                  </CardField>
                  <CardField label={t("securityThreatList.detected")}>
                    <span className="text-xs text-muted-foreground">
                      {formatDetectedAt(threat.detectedAt, timezone)}
                    </span>
                  </CardField>
                </div>
              </DataCard>
            ))
        }
      />
        )}
      </ReadRegion>
      </div>
      {known && (
        <div className="mt-4">
          <ThreatsPager
            page={page}
            totalPages={totalPages}
            total={known.total}
            onPageChange={goToPage}
            testId="security-threat-list-pager"
          />
        </div>
      )}
      {question && (
        <ThreatActionDialog
          request={question}
          onClose={() => setQuestion(null)}
          onConfirm={() => {
            setQuestion(null);
            void handleBulkAction(
              question.action as "quarantine" | "remove",
              question.targets.map((target) => target.id),
            );
          }}
        />
      )}
    </div>
  );
}
