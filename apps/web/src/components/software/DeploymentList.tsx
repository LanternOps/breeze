import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import {
  AlertTriangle,
  CheckCircle,
  PlayCircle,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { cn, widthPercentClass } from "@/lib/utils";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";
import { formatDate } from "@/lib/dateTimeFormat";
import { replaceUrl } from "../../lib/replaceUrl";
import { useHashState } from "../../lib/useHashState";
import { fetchWithAuth } from "../../stores/auth";
import { ENTITY_LINK_CLASS } from "../shared/EntityLink";
import { EmptyState, LoadErrorState, LoadingState, NoMatchState, OrgRequiredState, StateRegion, readBody, useRead } from "../shared/states";
import { STATE_BUTTON } from "../shared/states/stateButton";
import { OrgLoadFailedState } from "../shared/OrgLoadFailedState";
import { PageHeader } from "../shared/PageHeader";
import ReadFailed from "../shared/ReadFailed";
import { useOrgStore } from "../../stores/orgStore";
import {
  listFleetRequests,
  type FleetRequestRow,
} from "../../lib/api/softwareDeploymentRequests";
import { useFleetDeploymentMode } from "./fleetDeployment/useFleetDeploymentMode";
import { useKnownTotal } from "../shared/list/useKnownTotal";
import { cancelDeployment } from "./cancelDeployment";
import { useDeploymentsScope } from "./useDeploymentsScope";
import { CancelDeploymentDialog } from "./CancelDeploymentDialog";
import DeploymentOrganization from "./DeploymentOrganization";
import {
  FIRST_DEPLOYMENT_LIST_VIEW,
  deploymentHash,
  deploymentListHash,
  deploymentListQuery,
  fleetRequestHash,
  type DeploymentListView,
} from "./deploymentLinks";
import { POLICY_WINDOW, isPolicyWindow, openDevices, parseListView, policyWindowStatusText } from "./deploymentPolicyWindow";

/** Aggregate deployment status computed by the API over deployment_results. */
export type SoftwareDeploymentAggregateStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "completed_with_errors"
  | "failed"
  | "cancelled";

/** Per-status device counts returned by GET /software/deployments. */
export type SoftwareDeploymentCounts = {
  pending: number;
  /** How many of `pending` wait for their maintenance window; only a deployment in those windows has it. */
  waiting?: number;
  inProgress: number;
  completed: number;
  failed: number;
  cancelled: number;
  total: number;
};

type DeploymentRow = {
  id: string;
  orgId?: string;
  name: string;
  deploymentType?: string;
  scheduleType: string;
  scheduledAt?: string | null;
  /** When its installs were sent to the devices; null until then. */
  dispatchedAt?: string | null;
  createdAt: string;
  status: SoftwareDeploymentAggregateStatus;
  counts: SoftwareDeploymentCounts;
  /** Set when this deployment was created by policy remediation rather than a
   *  human operator (software_policy_id on software_deployments, #5505).
   *  Null/undefined for an ordinary manual deployment. */
  softwarePolicyId?: string | null;
  /** Set when the deployment is one organization's part of a fleet request (#13183). */
  requestId?: string | null;
};

export const statusConfig: Record<
  SoftwareDeploymentAggregateStatus,
  {
    labelKey: string;
    color: string;
    icon: typeof PlayCircle;
  }
> = {
  pending: {
    labelKey: "common:states.pending",
    color: "bg-yellow-500/20 text-yellow-700 border-yellow-500/40",
    icon: PlayCircle,
  },
  in_progress: {
    labelKey: "policies:software.deploymentList.inProgress",
    color: "bg-blue-500/20 text-blue-700 border-blue-500/40",
    icon: PlayCircle,
  },
  completed: {
    labelKey: "policies:software.deploymentList.completed",
    color: "bg-emerald-500/20 text-emerald-700 border-emerald-500/40",
    icon: CheckCircle,
  },
  completed_with_errors: {
    labelKey: "policies:software.deploymentList.completedWithErrors",
    color: "bg-amber-500/20 text-amber-700 border-amber-500/40",
    icon: AlertTriangle,
  },
  failed: {
    labelKey: "policies:software.deploymentList.failed",
    color: "bg-red-500/20 text-red-700 border-red-500/40",
    icon: AlertTriangle,
  },
  cancelled: {
    labelKey: "policies:software.deploymentList.canceled",
    color: "bg-slate-500/20 text-slate-700 border-slate-500/40",
    icon: XCircle,
  },
};

/** Nothing was sent yet because its maintenance window has not opened. The list and the deployment's page both say so. */
export function waitsForMaintenanceWindow(deployment: {
  status: SoftwareDeploymentAggregateStatus;
  scheduleType?: string;
  dispatchedAt?: string | null;
}): boolean {
  return deployment.status === "pending" && deployment.scheduleType === "maintenance" && !deployment.dispatchedAt;
}

const scheduleTypeLabelKeys: Record<string, string> = {
  immediate: "policies:software.deploymentList.immediate",
  scheduled: "policies:software.deploymentList.scheduled",
  maintenance: "policies:software.deploymentList.maintenance",
  policy_window: "policies:software.deploymentList.policyWindow.type",
};

/** Share of devices in a terminal state — the honest "how far along" number. */
export function deploymentProgressPercent(
  counts: SoftwareDeploymentCounts,
): number {
  if (!counts || counts.total <= 0) return 0;
  const terminal = counts.completed + counts.failed + counts.cancelled;
  return Math.round((terminal / counts.total) * 100);
}

const PAGE_SIZE = 20;

/** A name in the list: a link with an address of its own. A plain click opens the record in this page, any other is the browser's. */
function NameLink({ hash, name, onOpen }: { hash: string; name: string; onOpen?: () => void }) {
  const click = (event: MouseEvent<HTMLAnchorElement>) => {
    // The row opens the same record.
    event.stopPropagation();
    if (!onOpen || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpen();
  };
  return (
    <a href={`/software${hash}`} onClick={click} className={cn(ENTITY_LINK_CLASS, "font-medium text-foreground")}>
      <span className="min-w-0 truncate">{name}</span>
    </a>
  );
}

/** One page of the list on screen: the rows of the view, and how many there are of this filter in all. */
type ListAnswer = {
  deployments: DeploymentRow[];
  fleet: FleetRequestRow[];
  total: number;
};

export interface DeploymentListProps {
  onSelectDeployment?: (id: string, orgId?: string) => void;
  /** Open one fleet request (#13183). Without it the chip and rows link to /software#fleet-request=<id>. */
  onSelectFleetRequest?: (requestId: string) => void;
  /** The signed-in user may deploy (`devices.execute`); without it nothing can be cancelled here. */
  canDeploy?: boolean;
  refreshToken?: number;
  /** A deployment was cancelled here. The page then changes `refreshToken`, for this list and for what else counts deployments. */
  onChanged?: () => void;
}

export default function DeploymentList({
  onSelectDeployment,
  onSelectFleetRequest,
  canDeploy = true,
  refreshToken,
  onChanged,
}: DeploymentListProps) {
  const { t } = useTranslation(["policies", "common"]);
  // The filters and the page live in the address. The list is only drawn in the
  // browser, so its first read already asks for what the address says.
  const [filters, setView] = useHashState<DeploymentListView>(
    parseListView(typeof window === "undefined" ? "" : window.location.hash),
    parseListView,
  );
  const { page } = filters;
  const changeView = useCallback((change: Partial<DeploymentListView>) => {
    const next = { ...parseListView(window.location.hash), ...change };
    replaceUrl(window.location.pathname + window.location.search + deploymentListHash(next));
    setView(next);
  }, [setView]);
  const setPage = useCallback((next: number) => changeView({ page: next }), [changeView]);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  // Fleet view (#13183): a full-access partner on "All organizations" sees fleet
  // requests, one row each, instead of one organization's deployments.
  const { active: fleetView, pending: fleetPending } = useFleetDeploymentMode();
  // Outside the fleet view the list is of one organization: without one, or before
  // the organizations are known, it is not asked for.
  const scope = useDeploymentsScope();
  const withoutOrg = !fleetView && scope.status !== "ready";
  // The organization of the list: the one in the header, or the only one there is.
  const listOrgId = useOrgStore((s) => s.currentOrgId ?? (s.organizations.length === 1 ? s.organizations[0]!.id : null));

  // The server filters, so a filter covers every deployment. Another filter is
  // another list: it starts at its first page.
  const changeFilter = (change: Partial<Omit<DeploymentListView, "page">>) => changeView({ ...change, page: 1 });
  // The fleet view has no filter on the kind of schedule.
  const query = deploymentListQuery(fleetView ? { ...filters, type: "all" } : filters);
  const filtered = Object.keys(query).length > 0;
  const params = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE), ...query });
  // The key names the view and the whole question: rows and number of another
  // filter, page or view are never shown as the answer to this one.
  // The question that a server refused because it does not know the filter for policy windows.
  const refusedType = useRef<string | null>(null);
  const list = useRead<ListAnswer>(withoutOrg ? null : `${fleetView ? "fleet" : "deployments"}|${scope.key}?${params}`, async () => {
    if (fleetView) {
      const answer = await listFleetRequests(page, PAGE_SIZE, query);
      return { fleet: answer.data, deployments: [], total: answer.pagination.total };
    }
    const asked = params.toString();
    const response = await fetchWithAuth(`/software/deployments?${asked}`);
    if (response.status === 400 && query.scheduleType === POLICY_WINDOW) refusedType.current = asked;
    else if (refusedType.current === asked) refusedType.current = null;
    const body = await readBody<{ data?: unknown; pagination?: { total?: unknown } }>(response);
    if (!Array.isArray(body?.data)) throw new Error("deployments: malformed response");
    return { fleet: [], deployments: body.data, total: Number(body.pagination?.total ?? 0) };
  }, { keepOnFailure: (data) => data.fleet.length + data.deployments.length > 0 });
  const { reload } = list;
  const rowCount = list.data ? (fleetView ? list.data.fleet : list.data.deployments).length : 0;
  const total = list.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  // The pager stays while a page is read and after that failed: with the last total of this filter.
  const pagerTotal = useKnownTotal(`${fleetView}:${scope.key}:${JSON.stringify(query)}`, list.data?.total ?? null);
  const pagerPages = Math.ceil((pagerTotal ?? 0) / PAGE_SIZE);
  // The list became shorter than the page on screen: that is no empty list.
  const pastEnd = list.data !== null && page > totalPages;
  useEffect(() => {
    if (pastEnd) setPage(totalPages);
  }, [pastEnd, totalPages, setPage]);

  const turning = (list.data === null && !list.error) || pastEnd;
  // Not `disabled`: the pressed button would lose the focus.
  const pagerButton = (off: boolean, next: number) => ({
    "aria-disabled": off || turning,
    onClick: () => { if (!off && !turning) setPage(next); },
  });

  const seenToken = useRef(refreshToken);
  useEffect(() => {
    if (seenToken.current === refreshToken) return;
    seenToken.current = refreshToken;
    reload();
  }, [refreshToken, reload]);

  // The deployment whose cancellation is being asked about.
  const [cancelItem, setCancelItem] = useState<DeploymentRow | null>(null);
  const handleCancel = useCallback(
    async (item: DeploymentRow) => {
      const url = item.orgId
        ? `/software/deployments/${item.id}/cancel?orgId=${item.orgId}`
        : `/software/deployments/${item.id}/cancel`;
      try {
        setCancellingId(item.id);
        await cancelDeployment(url, item.counts?.cancelled ?? 0);
        if (onChanged) onChanged();
        else reload();
      } finally {
        setCancellingId(null);
        setCancelItem(null);
      }
    },
    [reload, onChanged],
  );

  return (
    <div className="space-y-6" data-testid="deployment-list">
      <div className="space-y-1">
        <PageHeader
          title={i18n.t("policies:software.deploymentList.deployments")}
          description={i18n.t(
            "policies:software.deploymentList.monitorProgressAndManageDeploymentWorkflows",
          )}
        />
        {!fleetView && <DeploymentOrganization orgId={listOrgId} />}
      </div>

      {withoutOrg && scope.status === "failed" ? (
        <OrgLoadFailedState />
      ) : withoutOrg && scope.status === "needsOrg" && !fleetPending ? (
        <OrgRequiredState
          testId="deployment-list-needs-org"
        />
      ) : (
      <>
      <div className="flex flex-col gap-3 rounded-lg border bg-card p-4 shadow-xs lg:flex-row lg:items-end">
        <div className="flex-1">
          <label className="text-xs font-semibold uppercase text-muted-foreground">
            {i18n.t("common:labels.status")}
          </label>
          <select
            value={filters.status}
            onChange={(event) => changeFilter({ status: event.target.value })}
            data-testid="deployment-status-filter"
            className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            <option value="all">
              {i18n.t("policies:software.deploymentList.allStatuses")}
            </option>
            <option value="pending">{i18n.t("common:states.pending")}</option>
            <option value="in_progress">
              {i18n.t("policies:software.deploymentList.inProgress")}
            </option>
            <option value="completed">
              {i18n.t("policies:software.deploymentList.completed2")}
            </option>
            <option value="completed_with_errors">
              {i18n.t("policies:software.deploymentList.completedWithErrors")}
            </option>
            <option value="failed">
              {i18n.t("policies:software.deploymentList.failed2")}
            </option>
            <option value="cancelled">
              {i18n.t("policies:software.deploymentList.canceled2")}
            </option>
          </select>
        </div>
        {!fleetView && (
          <div className="flex-1">
            <label className="text-xs font-semibold uppercase text-muted-foreground">
              {i18n.t("common:labels.type")}
            </label>
            <select
              value={filters.type}
              onChange={(event) => changeFilter({ type: event.target.value })}
              data-testid="deployment-type-filter"
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="all">
                {i18n.t("policies:software.deploymentList.allTypes")}
              </option>
              <option value="immediate">
                {i18n.t("policies:software.deploymentList.immediate")}
              </option>
              <option value="scheduled">
                {i18n.t("policies:software.deploymentList.scheduled")}
              </option>
              <option value="maintenance">
                {i18n.t("policies:software.deploymentList.maintenance")}
              </option>
              <option value="policy_window">
                {i18n.t("policies:software.deploymentList.policyWindow.type")}
              </option>
            </select>
          </div>
        )}
        <div className="flex-1">
          <label className="text-xs font-semibold uppercase text-muted-foreground">
            {i18n.t("policies:software.deploymentList.from")}
          </label>
          <input
            type="date"
            value={filters.from}
            max="9999-12-31"
            onChange={(event) => changeFilter({ from: event.target.value })}
            className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        <div className="flex-1">
          <label className="text-xs font-semibold uppercase text-muted-foreground">
            {i18n.t("policies:software.deploymentList.to")}
          </label>
          <input
            type="date"
            value={filters.to}
            max="9999-12-31"
            onChange={(event) => changeFilter({ to: event.target.value })}
            className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
      </div>

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold">
              {i18n.t("policies:software.deploymentList.deploymentList")}
            </h2>
            <p className="text-sm text-muted-foreground" data-testid="deployment-list-count">
              {/* The server's total; no number while it is not known. */}
              {list.data && !pastEnd ? formatNumber(total) : "—"}{" "}
              {fleetView
                ? i18n.t("policies:software.fleetDeployment.list.requestsFound")
                : i18n.t("policies:software.deploymentList.deploymentsFound")}
            </p>
          </div>
        </div>

        <StateRegion
          label={i18n.t("policies:software.deploymentList.deploymentList")}
          className="mt-5"
        >
        {list.error && list.data && (
          <div className="mb-3">
            <ReadFailed
              variant="warning"
              message={t("common:stateParts.error.refreshFailed")}
              onRetry={list.reload}
              testId="deployment-list-stale"
              retryTestId="deployment-list-stale-retry"
            />
          </div>
        )}
        {list.error && !list.data ? (
          <>
            <LoadErrorState
              error={list.error}
              title={i18n.t("policies:software.deploymentList.failedToLoadDeployments")}
              onRetry={list.reload}
              testId="deployment-list-error"
            />
            {/* The filter is in the address: without this a reload would be refused again. */}
            {!fleetView && refusedType.current === params.toString() && (
              <button
                type="button"
                className={cn(STATE_BUTTON, "mt-3")}
                onClick={() => changeFilter({ type: "all" })}
                data-testid="deployment-list-clear-type"
              >
                {t("common:stateParts.noMatch.clearFilters")}
              </button>
            )}
          </>
        ) : !list.data || pastEnd ? (
          <LoadingState
            layout="rows"
            columns={fleetView ? 5 : 6}
            label={i18n.t("policies:software.deploymentList.loadingDeployments")}
            testId="deployment-list-loading"
          />
        ) : rowCount === 0 ? (
          filtered ? (
            <NoMatchState
              object={t('common:stateParts.objects.deployments')}
              onClearFilters={() => changeView(FIRST_DEPLOYMENT_LIST_VIEW)}
              testId="deployment-list-no-match"
            />
          ) : (
            <EmptyState
              title={
                fleetView
                  ? i18n.t("policies:software.fleetDeployment.list.noRequests")
                  : i18n.t("policies:software.deploymentList.noDeploymentsYet")
              }
              testId="deployment-list-empty"
            />
          )
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">{i18n.t("common:labels.name")}</th>
                  {fleetView ? (
                    <>
                      <th className="px-4 py-3">
                        {i18n.t("policies:software.fleetDeployment.list.organizations")}
                      </th>
                      <th className="px-4 py-3">
                        {i18n.t("policies:software.fleetDeployment.list.devices")}
                      </th>
                    </>
                  ) : (
                    <th className="px-4 py-3">{i18n.t("common:labels.type")}</th>
                  )}
                  <th className="px-4 py-3">
                    {i18n.t("common:labels.status")}
                  </th>
                  {!fleetView && (
                    <th className="px-4 py-3">
                      {i18n.t("policies:software.deploymentList.progress")}
                    </th>
                  )}
                  <th className="px-4 py-3">
                    {i18n.t("common:labels.createdAt")}
                  </th>
                  {!fleetView && (
                    <th className="px-4 py-3 text-right">
                      {i18n.t("common:labels.actions")}
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y">
                {fleetView ? (
                  list.data.fleet.map((item) => {
                      const status =
                        statusConfig[item.status] ?? statusConfig.pending;
                      const StatusIcon = status.icon;
                      return (
                        <tr
                          key={item.requestId}
                          data-testid={`fleet-request-row-${item.requestId}`}
                          onClick={() => onSelectFleetRequest?.(item.requestId)}
                          className={cn(
                            "text-sm",
                            onSelectFleetRequest && "cursor-pointer hover:bg-muted/40",
                          )}
                        >
                          <td className="px-4 py-3">
                            <NameLink
                              hash={fleetRequestHash(item.requestId)}
                              name={item.name}
                              onOpen={onSelectFleetRequest && (() => onSelectFleetRequest(item.requestId))}
                            />
                          </td>
                          <td className="px-4 py-3 text-muted-foreground">
                            {item.organizationCount}
                          </td>
                          <td className="px-4 py-3 text-muted-foreground">
                            {item.deviceCount}
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium",
                                status.color,
                              )}
                            >
                              <StatusIcon className="h-3.5 w-3.5" />
                              {t(/* i18n-dynamic */ status.labelKey)}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-muted-foreground">
                            {formatDate(item.createdAt)}
                          </td>
                        </tr>
                      );
                    })
                ) : (
                  list.data.deployments.map((item) => {
                    const status =
                      statusConfig[item.status] ?? statusConfig.pending;
                    const StatusIcon = status.icon;
                    const progress = deploymentProgressPercent(item.counts);
                    const cancellable =
                      canDeploy && (item.status === "pending" || item.status === "in_progress")
                      && !(isPolicyWindow(item) && item.counts.total === 0);
                    return (
                      <tr
                        key={item.id}
                        data-testid={`deployment-row-${item.id}`}
                        onClick={() => onSelectDeployment?.(item.id, item.orgId)}
                        className={cn(
                          "text-sm",
                          onSelectDeployment && "cursor-pointer hover:bg-muted/40",
                        )}
                      >
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            <NameLink
                              hash={deploymentHash({ deploymentId: item.id, orgId: item.orgId })}
                              name={item.name}
                              onOpen={onSelectDeployment && (() => onSelectDeployment(item.id, item.orgId))}
                            />
                            {item.requestId && (
                              <a
                                href={`/software#fleet-request=${encodeURIComponent(item.requestId)}`}
                                data-testid="deployment-fleet-chip"
                                title={i18n.t("policies:software.fleetDeployment.list.chipTooltip")}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  if (!onSelectFleetRequest || !item.requestId) return;
                                  event.preventDefault();
                                  onSelectFleetRequest(item.requestId);
                                }}
                                className="inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium text-muted-foreground underline-offset-4 hover:underline"
                              >
                                {i18n.t("policies:software.fleetDeployment.list.chip")}
                              </a>
                            )}
                            {item.softwarePolicyId && (
                              <span
                                className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                                title={i18n.t(
                                  "policies:software.deploymentList.policyOwnedTooltip",
                                )}
                                data-testid={`deployment-policy-owned-${item.id}`}
                              >
                                <ShieldCheck className="h-3 w-3" />
                                {i18n.t(
                                  "policies:software.deploymentList.policyOwned",
                                )}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <span className="inline-block rounded-full border px-2 py-1 text-xs font-medium text-muted-foreground">
                            {scheduleTypeLabelKeys[item.scheduleType]
                              ? t(
                                  /* i18n-dynamic */ scheduleTypeLabelKeys[
                                    item.scheduleType
                                  ],
                                )
                              : item.scheduleType}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={cn(
                              "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium",
                              status.color,
                            )}
                          >
                            <StatusIcon className="h-3.5 w-3.5" />
                            {waitsForMaintenanceWindow(item)
                              ? i18n.t("policies:software.deploymentList.waitingForWindow")
                              : policyWindowStatusText(item) ?? t(/* i18n-dynamic */ status.labelKey)}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          {item.status === "in_progress" ? (
                            <div
                              className="flex items-center gap-2"
                              data-testid={`deployment-progress-${item.id}`}
                            >
                              <div className="h-2 w-24 rounded-full bg-muted">
                                <div
                                  className={cn(
                                    "h-2 rounded-full bg-primary",
                                    widthPercentClass(progress),
                                  )}
                                />
                              </div>
                              <span className="text-xs text-muted-foreground">
                                {progress}%
                              </span>
                            </div>
                          ) : item.status === "completed" ? (
                            <span
                              className="text-xs text-muted-foreground"
                              data-testid={`deployment-progress-done-${item.id}`}
                            >
                              100%
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              —
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">
                          {formatDate(item.createdAt)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {cancellable ? (
                            <button
                              type="button"
                              data-testid={`deployment-cancel-${item.id}`}
                              disabled={cancellingId === item.id || list.loading}
                              onClick={(event) => {
                                event.stopPropagation();
                                setCancelItem(item);
                              }}
                              className="inline-flex h-8 items-center justify-center rounded-md border px-3 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                            >
                              {i18n.t("common:actions.cancel")}
                            </button>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              —
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
        </StateRegion>

        {pagerPages > 1 && (
          <div className="mt-4 flex items-center justify-between text-sm">
            <span className="text-muted-foreground">
              {i18n.t("policies:software.deploymentList.pageOf", {
                page,
                pages: pagerPages,
              })}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                data-testid="deployment-page-prev"
                {...pagerButton(page <= 1, page - 1)}
                className="inline-flex h-8 items-center justify-center rounded-md border px-3 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                {i18n.t("common:actions.back")}
              </button>
              <button
                type="button"
                data-testid="deployment-page-next"
                {...pagerButton(page >= pagerPages, page + 1)}
                className="inline-flex h-8 items-center justify-center rounded-md border px-3 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                {i18n.t("common:actions.next")}
              </button>
            </div>
          </div>
        )}
      </div>
      </>
      )}

      {cancelItem && (
        <CancelDeploymentDialog
          name={cancelItem.name}
          pendingCount={cancelItem.counts.pending}
          runningCount={cancelItem.counts.inProgress}
          windows={isPolicyWindow(cancelItem) ? openDevices(cancelItem.counts) : undefined}
          isLoading={cancellingId === cancelItem.id}
          onClose={() => setCancelItem(null)}
          onConfirm={() => void handleCancel(cancelItem)}
        />
      )}
    </div>
  );
}
