import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Loader2,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { rowsIn } from "./readListBody";
import { fetchWithAuth } from "@/stores/auth";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { runAction, ActionError } from "@/lib/runAction";
import { showToast } from "../shared/Toast";
import { EmptyState } from "../shared/EmptyState";
import { NoMatchState, ReadRegion, StateRegion, readBody, useRead } from "../shared/states";
import { UnreadableFilterState } from "../shared/filter/UnreadableFilterState";
import type { FilterBarState } from "../shared/filter/types";
import ThreatFilterBar from "./ThreatFilterBar";
import { THREATS_TAB_LINK } from "./scansHash";
import { useThreatFilter } from "./useThreatFilter";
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
const PAGE_SIZE = 100;
type Pagination = { page: number; limit: number; total: number; totalPages: number };
type ThreatsAnswer = { threats: Threat[]; total: number; totalPages: number };
const NO_THREATS: Threat[] = [];
interface ThreatListProps {
  timezone?: string;
  /** The page, when the address keeps it. */
  page?: number;
  /** `replace`: the page goes with a change of the filter, and is no step of its own. */
  onPageChange?: (page: number, options?: { replace?: boolean }) => void;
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
  page: keptPage,
  onPageChange,
}: ThreatListProps) {
  const { t } = useTranslation("security");
  const [ownPage, setOwnPage] = useState(1);
  const page = keptPage ?? ownPage;
  const goToPage: NonNullable<ThreatListProps["onPageChange"]> = onPageChange ?? setOwnPage;
  // The filter and the search are in the address, where they outlive this list: it is gone while a threat is open.
  const { state, supports, path: listPath, deviceName, rememberDevices } = useThreatFilter(THREATS_TAB_LINK, PAGE_SIZE);
  const { held, setFilter, setSearch, clearFilters } = state;
  const toFirstPage = useRef(() => {});
  toFirstPage.current = () => { if (page !== 1) goToPage(1, { replace: true }); };
  // Another filter starts at page 1. The page goes first, so that the rows are asked for once.
  const bar = useMemo<FilterBarState>(() => ({
    ...state,
    setFilter: (...change) => { toFirstPage.current(); setFilter(...change); },
    setSearch: (next) => { toFirstPage.current(); setSearch(next); },
    clearFilters: () => { toFirstPage.current(); clearFilters(); },
  }), [state, setFilter, setSearch, clearFilters]);
  const filtered = state.filter !== null || state.search.trim() !== "";
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [sending, setSending] = useState(false);
  const [question, setQuestion] = useState<ThreatActionRequest | null>(null);
  const inFlight = useThreatRequests();
  // The detail panel beside this list can have a request out for the same threat.
  const acting = sending || [...selectedIds].some((id) => inFlight.has(threatRequestKey(id)));
  const answer = useRead<ThreatsAnswer>(listPath === null || page === 1 ? listPath : `${listPath}&page=${page}`, async (url, signal) => {
    const { data, pagination } = await readBody<{ data?: Threat[]; pagination?: Pagination }>(
      await fetchWithAuth(url, { signal }),
    );
    const rows = rowsIn(data);
    return { threats: rows, total: pagination?.total ?? rows.length, totalPages: pagination?.totalPages ?? 1 };
  }, { keepOnFailure: (data) => data.threats.length > 0 });
  const { read, totalPages, known } = useListPaging(answer, {
    listKey: listPath ?? "",
    page,
    goToPage,
    rowsOf: (data: ThreatsAnswer) => data.threats.length,
    pagesOf: (data: ThreatsAnswer) => data.totalPages,
  });
  const threats = read.data?.threats ?? NO_THREATS;
  // Another answer: the ticks, and the question about them, were for other rows.
  useEffect(() => {
    setSelectedIds(new Set());
    setQuestion(null);
  }, [threats]);
  // A batch can outlast a change of the filters: the read after it takes the
  // ones on screen at that moment.
  const reloadRef = useRef(read.reload);
  reloadRef.current = read.reload;
  useEffect(() => rememberDevices(threats), [threats, rememberDevices]);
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
        {!held && read.error?.kind !== "forbidden" && (
        <button
          type="button"
          onClick={read.reload}
          className="h-10 self-start rounded-md border bg-background px-3 text-sm hover:bg-muted"
        >
          {t("securityThreatList.refresh")}
        </button>
        )}
      </div>
      <div className="mt-4 flex">
        <ThreatFilterBar state={bar} supports={supports} deviceName={deviceName} />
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

      <StateRegion label={t("securityThreatList.threats")} className="mt-6">
      {held ? (
        <UnreadableFilterState onClear={bar.clearFilters} testId="security-threat-list-held" />
      ) : (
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
            <NoMatchState object={t('common:stateParts.objects.threats')} size="sm" variant="plain" onClearFilters={bar.clearFilters} testId="security-threat-list-no-match" />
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
      )}
      </StateRegion>
      {/* It leads back from a page that could not be read, but not from a refusal. */}
      {known && read.error?.kind !== "forbidden" && (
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
