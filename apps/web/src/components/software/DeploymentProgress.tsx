import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  RefreshCcw,
  Wrench,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { formatDateTime as formatDateTimeCentral } from "@/lib/dateTimeFormat";
import ProgressBar from "../shared/ProgressBar";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { fetchWithAuth } from "../../stores/auth";
import { cancelDeployment } from "./cancelDeployment";
import DeploymentOrganization from "./DeploymentOrganization";
import { CancelDeploymentDialog } from "./CancelDeploymentDialog";
import { runAction, handleActionError } from "../../lib/runAction";
import {
  waitsForMaintenanceWindow,
  type SoftwareDeploymentAggregateStatus,
  type SoftwareDeploymentCounts,
} from "./DeploymentList";
import { installErrorText } from "./installRefusal";
import { SOFTWARE_INSTALL_SERVER_TIMEOUT_MS, commandOutputExcerpt, type ListPageSize } from "@breeze/shared";
import {
  isPolicyWindow,
  lacksWindow,
  openDevices,
  policyWindowStatusText,
  windowState,
  type PolicyWindowResultFields,
} from "./deploymentPolicyWindow";
import { RetryDeploymentDialog } from "./deploymentProgress/RetryDeploymentDialog";
import { SetWindowLink, WindowDetails, WithoutWindowNotice, windowStateStyles } from "./deploymentProgress/WindowDetails";
import { retryInWindows } from "./deploymentProgress/retryDeployment";
import { useDeploymentPolling } from "./deploymentProgress/useDeploymentPolling";
import { describeInFlight, type InFlightStage } from "./deploymentInFlight";
import { DeviceCell } from "../shared/list";
import { ListPager, lastPage } from "../shared/list/ListPager";
import {
  EmptyState,
  ErrorState,
  LoadErrorState,
  LoadingState,
  NoMatchState,
  NotFoundState,
  StateRegion,
  loadErrorFromThrown,
  readBody,
  type LoadError,
} from "../shared/states";
import { FilterSelect } from "../shared/FilterSelect";
import RestorePointBadge, { type RestorePointBadgeOutcome } from "../restorePoints/RestorePointBadge";

export const DEPLOYMENT_POLL_INTERVAL_MS = 5000;
/** While devices only wait for their maintenance windows. */
export const WAITING_POLL_INTERVAL_MS = 60_000;
const RESULTS_LIMIT: ListPageSize = 200;
const ALL = "all";
/** The filter for devices that wait for their maintenance window: no status of its own. */
const WAITING = "waiting";

type DeploymentDetail = {
  id: string;
  orgId?: string;
  name: string;
  scheduleType?: string;
  scheduledAt?: string | null;
  dispatchedAt?: string | null;
  createdAt: string;
  status: SoftwareDeploymentAggregateStatus;
  counts: SoftwareDeploymentCounts;
};

type DeploymentResultRow = PolicyWindowResultFields & {
  id: string;
  deploymentId: string;
  deviceId: string;
  status: string;
  startedAt?: string | null;
  completedAt?: string | null;
  exitCode?: number | null;
  output?: string | null;
  errorMessage?: string | null;
  retryCount?: number;
  deviceCommandId?: string | null;
  hostname?: string | null;
  /** #14316: the device's display name, when set. */
  deviceDisplayName?: string | null;
  queuedOffline?: boolean;
  /** #3578: when the server handed the command to the agent (null until then). */
  sentAt?: string | null;
  /** #3578: last in-flight stage the agent reported, and when (newer agents only). */
  agentStage?: string | null;
  agentStageAt?: string | null;
  /** #4759 W08: newest System Restore ledger row for this device's install (null when Breeze never asked). */
  restorePoint?: RestorePointBadgeOutcome | null;
};

export interface DeploymentProgressProps {
  deploymentId: string;
  /** The deployment's organization, when the address names it: every read and action is asked in it. */
  orgId?: string;
  onBack?: () => void;
  /** The signed-in user may deploy (`devices.execute`); without it nothing can be cancelled or retried here. */
  canDeploy?: boolean;
}

const resultStatusStyles: Record<
  string,
  {
    labelKey: string;
    color: string;
  }
> = {
  pending: {
    labelKey: "common:states.pending",
    color: "bg-slate-500/20 text-slate-700 border-slate-500/40",
  },
  running: {
    labelKey: "policies:software.deploymentProgress.running",
    color: "bg-blue-500/20 text-blue-700 border-blue-500/40",
  },
  downloading: {
    labelKey: "policies:software.deploymentProgress.downloading",
    color: "bg-blue-500/20 text-blue-700 border-blue-500/40",
  },
  installing: {
    labelKey: "policies:software.deploymentProgress.installing",
    color: "bg-blue-500/20 text-blue-700 border-blue-500/40",
  },
  completed: {
    labelKey: "policies:software.deploymentProgress.completed",
    color: "bg-emerald-500/20 text-emerald-700 border-emerald-500/40",
  },
  failed: {
    labelKey: "policies:software.deploymentProgress.failed",
    color: "bg-red-500/20 text-red-700 border-red-500/40",
  },
  cancelled: {
    labelKey: "policies:software.deploymentProgress.cancelled",
    color: "bg-slate-500/20 text-slate-700 border-slate-500/40",
  },
};

/** Header caption under the percentage: one label per real aggregate status. */
function headerStatusLabel(d: DeploymentDetail): string {
  const ofWindows = policyWindowStatusText(d);
  if (ofWindows) return ofWindows;
  switch (d.status) {
    case "completed":
      return i18n.t("policies:software.deploymentProgress.deploymentComplete");
    case "completed_with_errors":
      return i18n.t("policies:software.deploymentProgress.completedWithErrors");
    case "failed":
      return i18n.t("policies:software.deploymentProgress.failed");
    case "cancelled":
      return i18n.t("policies:software.deploymentProgress.cancelled");
    case "pending": {
      if (waitsForMaintenanceWindow(d)) {
        return i18n.t("policies:software.deploymentList.waitingForWindow");
      }
      const at = d.scheduledAt ? Date.parse(d.scheduledAt) : NaN;
      if (Number.isFinite(at) && at > Date.now()) {
        return i18n.t("policies:software.deploymentProgress.scheduledFor", {
          time: formatDateTimeCentral(d.scheduledAt),
        });
      }
      return i18n.t("policies:software.deploymentProgress.inProgress");
    }
    default:
      return i18n.t("policies:software.deploymentProgress.inProgress");
  }
}

const queuedOfflineStyle = {
  labelKey: "policies:software.deploymentProgress.queuedOffline",
  color: "bg-amber-500/20 text-amber-700 border-amber-500/40",
};

/**
 * #3578: a pending row the agent is working on reads as its stage, not as a
 * bare "Pending" (see deploymentInFlight.ts for what each stage means).
 */
const inFlightStyles: Record<InFlightStage, { labelKey: string; color: string }> = {
  sent: {
    labelKey: "policies:software.deploymentProgress.sentToAgent",
    color: "bg-blue-500/20 text-blue-700 border-blue-500/40",
  },
  downloading: resultStatusStyles.downloading,
  installing: resultStatusStyles.installing,
  running: resultStatusStyles.running,
};

const SERVER_TIMEOUT_MINUTES = Math.round(SOFTWARE_INSTALL_SERVER_TIMEOUT_MS / 60_000);

const managerUnavailableStyle = {
  labelKey: "policies:software.deploymentProgress.setupNeeded",
  color: "bg-amber-500/20 text-amber-700 border-amber-500/40",
};

/**
 * Prefix the API stamps on a result whose device has no winget / Homebrew
 * (`normalizeInstallError` in services/softwareDeploymentResult.ts). Matched
 * against the NORMALIZED, user-facing string — the raw agent form
 * (`manager_unavailable: …`) never reaches the client.
 *
 * These rows are a device SETUP gap, not a package failure: they will break
 * every package-manager deployment to that device until the manager is
 * installed, so they get an amber "setup needed" treatment and a grouped
 * summary rather than sitting in the failure list looking like scattered
 * per-package problems (#3604).
 */
export const MANAGER_UNAVAILABLE_PREFIX = "Package manager unavailable";

export function isManagerUnavailable(errorMessage?: string | null): boolean {
  return typeof errorMessage === "string" &&
    errorMessage.startsWith(MANAGER_UNAVAILABLE_PREFIX);
}

function formatDateTime(value?: string | null): string {
  if (!value) return "—";
  return formatDateTimeCentral(value);
}

/** Which results are on screen. */
type ResultsView = { status: string; page: number; pageSize: ListPageSize };

const FIRST_VIEW: ResultsView = { status: ALL, page: 1, pageSize: RESULTS_LIMIT };

/** `?orgId=` for a deployment whose organization is known, else nothing: the header's organization is used. */
const inOrg = (orgId: string | undefined) => (orgId ? `?${new URLSearchParams({ orgId })}` : "");

function resultsUrl(deploymentId: string, orgId: string | undefined, { status, page, pageSize }: ResultsView): string {
  const params = new URLSearchParams({ limit: String(pageSize) });
  if (page > 1) params.set("offset", String((page - 1) * pageSize));
  if (status === WAITING) params.set("waiting", "true");
  else if (status !== ALL) params.set("status", status);
  if (orgId) params.set("orgId", orgId);
  return `/software/deployments/${deploymentId}/results?${params}`;
}

/**
 * How many devices are left that were all cancelled too late, so that nothing is
 * left to cancel; 0 when that is not known. It is seen while all of them are on
 * screen, and holds under another filter until one waits again or more are open.
 */
function nextCancelledTooLate(before: number, rows: DeploymentResultRow[], counts: SoftwareDeploymentCounts | undefined): number {
  const left = (counts?.pending ?? 0) + (counts?.inProgress ?? 0);
  const shown = rows.filter((row) => row.status === "pending");
  if (counts?.waiting || shown.some((row) => !row.cancelRequested)) return 0;
  return shown.length === left || left <= before ? left : 0;
}

/** Another deployment starts anew, at its first page and without a filter. */
export default function DeploymentProgress(props: DeploymentProgressProps) {
  return <DeploymentProgressView key={`${props.orgId ?? ""}:${props.deploymentId}`} {...props} />;
}

function DeploymentProgressView({
  deploymentId,
  orgId,
  onBack,
  canDeploy = true,
}: DeploymentProgressProps) {
  const { t } = useTranslation(["policies", "common"]);
  const [deployment, setDeployment] = useState<DeploymentDetail | null>(null);
  const [view, setView] = useState(FIRST_VIEW);
  // What was read last, with the view it answers.
  const [read, setRead] = useState<{ view: ResultsView; rows: DeploymentResultRow[]; total: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  // The numbers of the question are those of the page until the yes, and stay while the request runs.
  const [cancelAsked, setCancelAsked] = useState<{ toStart: number; onTheWay: number }>();
  const [cancelledTooLate, setCancelledTooLate] = useState(0);
  const [retryOpen, setRetryOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  // Every read asks for the view on screen at that moment, and only the newest
  // read may answer: neither the timer nor a late answer moves the page.
  const viewRef = useRef(view);
  viewRef.current = view;
  const newestRead = useRef(0);
  const reading = useRef(false);

  const fetchData = useCallback(async () => {
    const id = ++newestRead.current;
    const asked = viewRef.current;
    reading.current = true;
    try {
      const [detail, results] = await Promise.all([
        fetchWithAuth(`/software/deployments/${deploymentId}${inOrg(orgId)}`).then((res) => readBody<{ data?: DeploymentDetail } | null>(res)),
        fetchWithAuth(resultsUrl(deploymentId, orgId, asked)).then((res) => readBody<{ data?: DeploymentResultRow[]; total?: number } | null>(res)),
      ]);
      if (id !== newestRead.current) return;
      const rows = results?.data;
      // An answer without them must not read as "no devices".
      if (!detail?.data || !Array.isArray(rows)) throw new Error("deployment: malformed response");
      setDeployment(detail.data);
      setRead({ view: asked, rows, total: Number(results?.total ?? rows.length) });
      const { counts } = detail.data;
      setCancelledTooLate((before) => nextCancelledTooLate(before, rows, counts));
      setError(null);
    } catch (err) {
      if (id !== newestRead.current) return;
      const failure = loadErrorFromThrown(err);
      // Refused, or gone: what was read before does not stay.
      if (failure?.kind === "forbidden" || failure?.kind === "notFound") {
        setDeployment(null);
        setRead(null);
      }
      setError(failure);
    } finally {
      if (id === newestRead.current) {
        reading.current = false;
        setLoading(false);
      }
    }
  }, [deploymentId, orgId]);

  useEffect(() => {
    setLoading(true);
    setError(null);
    void fetchData();
    return () => {
      newestRead.current++;
    };
  }, [fetchData, view]);

  const isPolling =
    deployment?.status === "pending" || deployment?.status === "in_progress";

  const windowed = deployment !== null && isPolicyWindow(deployment);
  const open = deployment?.counts ? openDevices(deployment.counts) : { toStart: 0, onTheWay: 0 };
  const onlyWaiting = windowed && open.toStart > 0 && open.onTheWay === 0;

  // Poll while the deployment is still moving; terminal aggregate statuses
  // (completed / completed_with_errors / failed / cancelled) stop it, and
  // unmount ends it.
  const readAgain = useCallback(() => {
    if (reading.current) return false;
    void fetchData();
    return true;
  }, [fetchData]);
  useDeploymentPolling(
    !isPolling ? null : onlyWaiting ? WAITING_POLL_INTERVAL_MS : DEPLOYMENT_POLL_INTERVAL_MS,
    readAgain,
  );

  const cancellable = canDeploy && isPolling
    && !(windowed && (deployment.counts?.total === 0 || cancelledTooLate > 0));
  // A deployment that ended under the open question takes the question with it;
  // a retry must not bring it back.
  useEffect(() => {
    if (!cancellable) setCancelOpen(false);
  }, [cancellable]);

  const mutationUrl = useCallback(
    (action: "retry" | "cancel") =>
      `/software/deployments/${deploymentId}/${action}${inOrg(orgId ?? deployment?.orgId)}`,
    [deploymentId, orgId, deployment?.orgId],
  );

  const handleRetryFailed = useCallback(async () => {
    try {
      setRetrying(true);
      await runAction({
        request: () => fetchWithAuth(mutationUrl("retry"), { method: "POST" }),
        errorFallback: i18n.t(
          "policies:software.deploymentProgress.failedToRetryDeployment",
        ),
        successMessage: i18n.t(
          "policies:software.deploymentProgress.retryStarted",
        ),
      });
      await fetchData();
    } catch (err) {
      handleActionError(
        err,
        i18n.t("policies:software.deploymentProgress.failedToRetryDeployment"),
      );
    } finally {
      setRetrying(false);
    }
  }, [mutationUrl, fetchData]);

  const handleRetryInWindows = useCallback(async (deviceIds: string[]) => {
    try {
      setRetrying(true);
      await retryInWindows(mutationUrl("retry"), deviceIds);
      // What was sent back may be on its way again.
      setCancelledTooLate(0);
      await fetchData();
    } finally {
      setRetrying(false);
      setRetryOpen(false);
    }
  }, [mutationUrl, fetchData]);

  const handleCancel = useCallback(async () => {
    try {
      setCancelling(true);
      await cancelDeployment(mutationUrl("cancel"), deployment?.counts.cancelled ?? 0);
      await fetchData();
    } finally {
      setCancelling(false);
      setCancelOpen(false);
    }
  }, [mutationUrl, fetchData, deployment?.counts.cancelled]);

  if (!deployment) {
    return (
      <div className="space-y-4">
        {onBack && (
          <button
            type="button"
            data-testid="deployment-back"
            onClick={onBack}
            className="inline-flex h-9 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted"
          >
            <ArrowLeft className="h-4 w-4" />
            {i18n.t("common:actions.back")}
          </button>
        )}
        <StateRegion label={t("policies:software.deploymentProgress.overallProgress")}>
          {error?.kind === "notFound" ? (
            <NotFoundState
              object={t("policies:software.deploymentProgress.object")}
              homeHref="/software#deployments"
              testId="deployment-progress-not-found"
            />
          ) : error ? (
            <LoadErrorState
              error={error}
              onRetry={() => {
                setError(null);
                void fetchData();
              }}
              title={t("policies:software.deploymentProgress.failedToLoadDeployment")}
              testId="deployment-progress-error"
            />
          ) : (
            <LoadingState
              layout="rows"
              label={t("policies:software.deploymentProgress.loadingDeployment")}
              testId="deployment-progress-loading"
            />
          )}
        </StateRegion>
      </div>
    );
  }

  const counts = deployment.counts ?? {
    pending: 0,
    inProgress: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    total: 0,
  };
  const finished = counts.completed + counts.failed + counts.cancelled;
  // Grouped so a fleet-wide setup gap reads as ONE problem rather than N
  // scattered package failures (#3604).
  const results = read?.view === view ? read.rows : null;
  // The number of devices of this status; known while another page is read.
  const total = read && read.view.status === view.status ? read.total : null;
  const pastEnd = total !== null && view.page > lastPage(total, view.pageSize);
  const paged = total !== null
    && (total > view.pageSize || view.page > 1 || view.pageSize !== RESULTS_LIMIT);
  const managerUnavailableCount = (results ?? []).filter((r) =>
    isManagerUnavailable(r.errorMessage),
  ).length;
  // With more pages the count covers this one only: say so, also when it is zero.
  const morePages = results !== null && !pastEnd && total !== null && total > results.length;
  const percent =
    counts.total > 0 ? Math.round((finished / counts.total) * 100) : 0;
  const withoutWindow = (results ?? []).filter((row) => row.waiting && lacksWindow(row)).length;
  const progressVariant =
    counts.failed > 0 && counts.completed === 0
      ? ("error" as const)
      : counts.failed > 0
        ? ("warning" as const)
        : deployment.status === "completed"
          ? ("success" as const)
          : ("default" as const);

  return (
    <div className="space-y-6" data-testid="deployment-progress">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          {onBack && (
            <button
              type="button"
              data-testid="deployment-back"
              onClick={onBack}
              aria-label={i18n.t("common:actions.back")}
              className="inline-flex h-9 w-9 items-center justify-center rounded-md border bg-background hover:bg-muted"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
          )}
          <div>
            <h1 className="text-xl font-semibold tracking-tight">
              {deployment.name}
            </h1>
            <p className="text-sm text-muted-foreground">
              {formatDateTime(deployment.createdAt)}
            </p>
            <DeploymentOrganization orgId={deployment.orgId ?? orgId} />
          </div>
        </div>
        {isPolling && (
          <div
            className="flex items-center gap-2 rounded-full border px-3 py-1 text-xs text-muted-foreground"
            data-testid="deployment-auto-refresh"
          >
            <Activity className="h-3.5 w-3.5 text-emerald-500" />
            {onlyWaiting
              ? t("policies:software.deploymentProgress.policyWindow.refreshedEveryMinute")
              : i18n.t("policies:software.deploymentProgress.autoRefreshing")}
          </div>
        )}
      </div>

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-center justify-between mb-4">
          <div>
            <p className="text-sm font-semibold">
              {i18n.t("policies:software.deploymentProgress.overallProgress")}
            </p>
            <p className="text-xs text-muted-foreground">
              {i18n.t("policies:software.deploymentProgress.devicesFinished", {
                finished,
                total: counts.total,
              })}
            </p>
          </div>
          <div className="text-right">
            <p className="text-2xl font-semibold" data-testid="deployment-percent">
              {percent}%
            </p>
            <p className="text-xs text-muted-foreground">
              {headerStatusLabel(deployment)}
            </p>
          </div>
        </div>

        <ProgressBar
          current={finished}
          total={counts.total}
          variant={progressVariant}
          showCount={false}
        />

        <div className="mt-4 grid gap-4 sm:grid-cols-5">
          {windowed && (
            <button
              type="button"
              aria-pressed={view.status === WAITING}
              onClick={() => setView({ ...view, status: view.status === WAITING ? ALL : WAITING, page: 1 })}
              className={cn(
                "rounded-md border bg-muted/30 p-4 text-left hover:border-primary/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
                view.status === WAITING && "border-primary",
              )}
              data-testid="deployment-tile-to-start"
            >
              <span className="block text-xs uppercase text-muted-foreground">
                {t("policies:software.deploymentProgress.policyWindow.toStart")}
              </span>
              <span className="mt-2 block text-lg font-semibold">{open.toStart}</span>
            </button>
          )}
          {windowed && (
            <div className="rounded-md border bg-muted/30 p-4" data-testid="deployment-tile-on-its-way">
              <p className="text-xs uppercase text-muted-foreground">
                {t("policies:software.deploymentProgress.policyWindow.onItsWay")}
              </p>
              <p className="mt-2 text-lg font-semibold">{open.onTheWay}</p>
            </div>
          )}
          <div
            className="rounded-md border bg-muted/30 p-4"
            data-testid="deployment-tile-completed"
          >
            <p className="text-xs uppercase text-muted-foreground">
              {i18n.t("policies:software.deploymentProgress.completed2")}
            </p>
            <p className="mt-2 text-lg font-semibold">{counts.completed}</p>
          </div>
          {!windowed && (
          <div
            className="rounded-md border bg-muted/30 p-4"
            data-testid="deployment-tile-in-progress"
          >
            <p className="text-xs uppercase text-muted-foreground">
              {i18n.t("policies:software.deploymentProgress.inProgress")}
            </p>
            <p className="mt-2 text-lg font-semibold">{counts.inProgress}</p>
          </div>
          )}
          {!windowed && (
          <div
            className="rounded-md border bg-muted/30 p-4"
            data-testid="deployment-tile-pending"
          >
            <p className="text-xs uppercase text-muted-foreground">
              {i18n.t("common:states.pending")}
            </p>
            <p className="mt-2 text-lg font-semibold">{counts.pending}</p>
          </div>
          )}
          <div
            className="rounded-md border bg-muted/30 p-4"
            data-testid="deployment-tile-failed"
          >
            <p className="text-xs uppercase text-muted-foreground">
              {i18n.t("policies:software.deploymentProgress.failed2")}
            </p>
            <p className="mt-2 text-lg font-semibold text-destructive">
              {counts.failed}
            </p>
          </div>
          <div
            className="rounded-md border bg-muted/30 p-4"
            data-testid="deployment-tile-cancelled"
          >
            <p className="text-xs uppercase text-muted-foreground">
              {i18n.t("policies:software.deploymentProgress.cancelled")}
            </p>
            <p className="mt-2 text-lg font-semibold">{counts.cancelled}</p>
          </div>
        </div>

        <div className="mt-4 flex items-center justify-end gap-2">
          {cancellable && (
            <button
              type="button"
              data-testid="deployment-cancel"
              disabled={cancelling || (windowed && retrying)}
              onClick={() => setCancelOpen(true)}
              className="inline-flex h-9 items-center justify-center rounded-md border px-4 text-sm font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
            >
              {i18n.t("common:actions.cancel")}
            </button>
          )}
          {canDeploy && (
          <button
            type="button"
            data-testid="deployment-retry-failed"
            disabled={counts.failed === 0 || retrying || (windowed && cancelling)}
            onClick={() => (windowed ? setRetryOpen(true) : void handleRetryFailed())}
            className="inline-flex h-9 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            <RefreshCcw className="h-4 w-4" />
            {i18n.t("policies:software.deploymentProgress.retryFailed")}
          </button>
          )}
        </div>
      </div>

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">
              {i18n.t("policies:software.deploymentProgress.perDeviceStatus")}
            </h2>
            <p className="text-sm text-muted-foreground">
              {i18n.t(
                "policies:software.deploymentProgress.trackStatusUpdatesAsDevicesReportBack",
              )}
            </p>
          </div>
          <FilterSelect
            value={view.status}
            onChange={(event) => setView({ ...view, status: event.target.value, page: 1 })}
            label={i18n.t("common:labels.status")}
            data-testid="deployment-results-status-filter"
          >
            <option value={ALL}>
              {i18n.t("policies:software.deploymentList.allStatuses")}
            </option>
            {windowed && (
              <option value={WAITING}>{t("policies:software.deploymentProgress.policyWindow.toStart")}</option>
            )}
            {/* What the server stores. "Downloading" and the like come from the agent's
                reports on a device that is stored as pending. */}
            <option value="pending">{t("policies:software.deploymentProgress.notFinished")}</option>
            {["completed", "failed", "cancelled"].map((status) => (
              <option key={status} value={status}>
                {t(/* i18n-dynamic */ resultStatusStyles[status].labelKey)}
              </option>
            ))}
          </FilterSelect>
        </div>

        {(managerUnavailableCount > 0 || (morePages && counts.failed > 0)) && (
          <div
            className={cn(
              "mt-4 flex items-start gap-2 rounded-md border p-3 text-sm",
              managerUnavailableCount > 0
                ? "border-amber-500/40 bg-amber-500/10 text-amber-800"
                : "text-muted-foreground",
            )}
            data-testid="deployment-manager-unavailable-summary"
          >
            <Wrench className="mt-0.5 h-4 w-4 shrink-0" />
            <p>
              {managerUnavailableCount > 0
                ? t("policies:software.deploymentProgress.managerUnavailableSummary", { count: managerUnavailableCount })
                : t("policies:software.deploymentProgress.managerUnavailableNoneOnPage")}
              {managerUnavailableCount > 0 && morePages && (
                <> {t("policies:software.deploymentProgress.countedOnThisPage")}</>
              )}
            </p>
          </div>
        )}

        <WithoutWindowNotice
          count={withoutWindow}
          orgId={deployment.orgId ?? orgId}
          otherPages={morePages && open.toStart > 0 && [ALL, WAITING, "pending"].includes(view.status)}
        >
          {morePages && <> {t("policies:software.deploymentProgress.countedOnThisPage")}</>}
        </WithoutWindowNotice>

        <StateRegion
          label={i18n.t("policies:software.deploymentProgress.perDeviceStatus")}
          className="mt-4"
        >
        {error && results && !loading && (
          <div className="mb-3">
            <ErrorState
              size="sm"
              title={i18n.t("policies:software.deploymentProgress.resultsNotRefreshed")}
              onRetry={() => void fetchData()}
              testId="deployment-results-stale"
            />
          </div>
        )}
        {error && !results ? (
          <ErrorState
            title={i18n.t("policies:software.deploymentProgress.failedToLoadResults")}
            onRetry={() => {
              setError(null);
              void fetchData();
            }}
            testId="deployment-results-error"
          />
        ) : !results || pastEnd ? (
          <LoadingState layout="rows" columns={6} testId="deployment-results-loading" />
        ) : results.length === 0 && view.status !== ALL ? (
          <NoMatchState
            object={t('common:stateParts.objects.devices')}
            onClearFilters={() => setView({ ...view, status: ALL, page: 1 })}
            testId="deployment-results-no-match"
          />
        ) : windowed && counts.total === 0 ? (
          <EmptyState
            title={t("policies:software.deploymentProgress.policyWindow.noDevicesLeft")}
            testId="deployment-no-devices"
          />
        ) : (
        <div className="overflow-x-auto rounded-md border">
          <table className="min-w-full divide-y">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">{i18n.t("common:labels.device")}</th>
                <th className="px-4 py-3">{i18n.t("common:labels.status")}</th>
                <th className="px-4 py-3">
                  {i18n.t("policies:software.deploymentProgress.started")}
                </th>
                <th className="px-4 py-3">
                  {i18n.t("policies:software.deploymentProgress.completed3")}
                </th>
                <th className="px-4 py-3">
                  {i18n.t("policies:software.deploymentProgress.exitCode")}
                </th>
                <th className="px-4 py-3">
                  {i18n.t("policies:software.deploymentProgress.error")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {results.map((result) => {
                const managerUnavailable = isManagerUnavailable(
                  result.errorMessage,
                );
                const inFlight = describeInFlight(result);
                const ofWindow = windowState(result);
                // #10307: the vendor's reason (e.g. ctrld "Invalid provisioning
                // code") is often only in the output, never in the exit code.
                // ANSI-stripped, bounded tail; rendered as a text node only.
                const outputExcerpt =
                  result.status === "failed"
                    ? commandOutputExcerpt(result.output)
                    : null;
                const style = ofWindow
                  ? windowStateStyles[ofWindow]
                  : result.queuedOffline
                  ? queuedOfflineStyle
                  : managerUnavailable
                    ? managerUnavailableStyle
                    : inFlight
                      ? inFlightStyles[inFlight.stage]
                      : resultStatusStyles[result.status];
                return (
                  <tr
                    key={result.id}
                    className="text-sm"
                    data-testid={`deployment-result-row-${result.id}`}
                  >
                    <td className="px-4 py-3 font-medium text-foreground">
                      <DeviceCell
                        device={{ id: result.deviceId, name: result.deviceDisplayName || result.hostname || result.deviceId, hostname: result.hostname }}
                        showOrg={false}
                      />
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={cn(
                          "inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium",
                          style?.color ??
                            "bg-slate-500/20 text-slate-700 border-slate-500/40",
                        )}
                      >
                        {style
                          ? t(/* i18n-dynamic */ style.labelKey)
                          : result.status}
                      </span>
                      {ofWindow && <WindowDetails row={result} state={ofWindow} orgId={deployment.orgId ?? orgId} />}
                      {result.restorePoint && (
                        <div className="mt-1">
                          <RestorePointBadge outcome={result.restorePoint} />
                        </div>
                      )}
                      {inFlight && (
                        <p
                          className="mt-1 text-xs text-muted-foreground"
                          data-testid={`deployment-result-elapsed-${result.id}`}
                        >
                          {inFlight.elapsedMinutes === 0
                            ? t("policies:software.deploymentProgress.stageElapsedJustNow")
                            : t("policies:software.deploymentProgress.stageElapsed", {
                                count: inFlight.elapsedMinutes,
                              })}
                        </p>
                      )}
                      {inFlight?.silent && (
                        <p
                          className="mt-1 flex max-w-xs items-start gap-1 text-xs text-amber-700"
                          data-testid={`deployment-result-silent-${result.id}`}
                        >
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span>
                            {t("policies:software.deploymentProgress.noAgentUpdate", {
                              count: inFlight.elapsedMinutes,
                              timeoutMinutes: SERVER_TIMEOUT_MINUTES,
                            })}
                          </span>
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {formatDateTime(result.startedAt)}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {formatDateTime(result.completedAt)}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {result.exitCode ?? "—"}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {result.errorMessage ? (
                        <span
                          className={cn(
                            "inline-flex items-center gap-1 text-xs",
                            managerUnavailable
                              ? "text-amber-700"
                              : "text-destructive",
                          )}
                          data-testid={
                            managerUnavailable
                              ? `deployment-result-setup-needed-${result.id}`
                              : undefined
                          }
                        >
                          {managerUnavailable ? (
                            <Wrench className="h-3.5 w-3.5" />
                          ) : (
                            <AlertTriangle className="h-3.5 w-3.5" />
                          )}
                          {installErrorText(result.errorMessage)}
                        </span>
                      ) : (
                        !outputExcerpt && "—"
                      )}
                      {result.status === "failed" && lacksWindow(result) && (
                        <p className="mt-1"><SetWindowLink orgId={deployment.orgId ?? orgId} /></p>
                      )}
                      {outputExcerpt && (
                        <div
                          className="mt-1 max-w-md"
                          data-testid={`deployment-result-output-${result.id}`}
                        >
                          <p className="text-xs font-medium text-muted-foreground">
                            {t("policies:software.deploymentProgress.deviceOutputTail")}
                          </p>
                          <pre className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border bg-muted/40 px-2 py-1 font-mono text-xs text-foreground">
                            {outputExcerpt.text}
                          </pre>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        )}
        </StateRegion>
        {paged && (
          <ListPager
            page={view.page}
            pageSize={view.pageSize}
            total={total}
            pageRowCount={results?.length ?? 0}
            busy={false}
            onPageChange={(page) => setView((current) => (current.page === page ? current : { ...current, page }))}
            onPageSizeChange={(pageSize) => setView({ ...view, page: 1, pageSize })}
            testId="deployment-results-pager"
          />
        )}
      </div>

      {cancelOpen && cancellable && (
        <CancelDeploymentDialog
          name={deployment.name}
          pendingCount={counts.pending}
          runningCount={counts.inProgress}
          windows={!windowed ? undefined : cancelling ? cancelAsked : open}
          isLoading={cancelling}
          onClose={() => setCancelOpen(false)}
          onConfirm={() => {
            setCancelAsked(open);
            void handleCancel();
          }}
        />
      )}
      {retryOpen && canDeploy && (
        <RetryDeploymentDialog
          name={deployment.name}
          deploymentId={deploymentId}
          orgId={orgId ?? deployment.orgId}
          isLoading={retrying}
          onClose={() => setRetryOpen(false)}
          onConfirm={(deviceIds) => void handleRetryInWindows(deviceIds)}
        />
      )}
    </div>
  );
}
