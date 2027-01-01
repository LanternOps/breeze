import { LoadErrorState } from "../shared/states/LoadErrorState";
import { loadErrorFromThrown, type LoadError } from "../shared/states/loadError";
import { readBody } from "../shared/states/useRead";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileText,
  Filter,
  HardDrive,
  Monitor,
  Package,
  Plug,
  Shield,
  Terminal,
  User,
  Wifi,
  XCircle,
  Wrench,
  Activity,
  Bot,
} from "lucide-react";
import { formatDateTime as formatUserDateTime } from "@/lib/dateTimeFormat";
import { formatTimeAgo } from "@/lib/formatTime";
import { useActivityTitle } from "./activityTitle";
import { SearchBox } from "../shared/filter/SearchBox";
import { pageToHash } from "@/lib/useHashParam";
import { tabPageWanted, useTabFilters } from "./useTabFilters";
import {
  AuditCorrectionMark,
  AuditCorrectsNote,
  useAuditCorrectionText,
  type AuditCorrectionFields,
} from "../audit/AuditCorrectionMark";
import { formatNumber } from "@/lib/i18n/format";
import { fetchWithAuth } from "../../stores/auth";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";

type ActivityEntry = AuditCorrectionFields & {
  id: string;
  timestamp: string;
  action: string;
  message: string;
  category: string;
  result: string;
  actor: {
    type: string;
    name: string;
    email: string | null;
  };
  resource: {
    type: string;
    id: string | null;
    name: string | null;
  };
  initiatedBy: string | null;
  details: Record<string, unknown> | null;
  errorMessage: string | null;
  ipAddress: string | null;
};

type DeviceEventLogViewerProps = {
  deviceId: string;
  timezone?: string;
};

const categoryConfig: Record<
  string,
  { icon: typeof Monitor; color: string }
> = {
  device: {
    icon: Monitor,
    color: "border-blue-500/30 bg-blue-500/10 text-blue-600",
  },
  agent: {
    icon: Wifi,
    color: "border-teal-500/30 bg-teal-500/10 text-teal-600",
  },
  script: {
    icon: Terminal,
    color: "border-violet-500/30 bg-violet-500/10 text-violet-600",
  },
  patch: {
    icon: Package,
    color: "border-amber-500/30 bg-amber-500/10 text-amber-600",
  },
  alert: {
    icon: AlertTriangle,
    color: "border-red-500/30 bg-red-500/10 text-red-600",
  },
  policy: {
    icon: Shield,
    color: "border-indigo-500/30 bg-indigo-500/10 text-indigo-600",
  },
  deployment: {
    icon: Package,
    color: "border-cyan-500/30 bg-cyan-500/10 text-cyan-600",
  },
  software: {
    icon: Package,
    color: "border-emerald-500/30 bg-emerald-500/10 text-emerald-600",
  },
  backup: {
    icon: HardDrive,
    color: "border-slate-500/30 bg-slate-500/10 text-slate-600",
  },
  discovery: {
    icon: Wifi,
    color: "border-sky-500/30 bg-sky-500/10 text-sky-600",
  },
  automation: {
    icon: Activity,
    color: "border-fuchsia-500/30 bg-fuchsia-500/10 text-fuchsia-600",
  },
  maintenance: {
    icon: Wrench,
    color: "border-orange-500/30 bg-orange-500/10 text-orange-600",
  },
  monitoring: {
    icon: Activity,
    color: "border-lime-500/30 bg-lime-500/10 text-lime-600",
  },
  ai: {
    icon: Bot,
    color: "border-purple-500/30 bg-purple-500/10 text-purple-600",
  },
  system: {
    icon: Monitor,
    color: "border-gray-500/30 bg-gray-500/10 text-gray-600",
  },
};

const resultConfig: Record<string, { dot: string; badge: string }> = {
  success: {
    dot: "bg-green-500",
    badge: "border-green-500/30 bg-green-500/10 text-green-600",
  },
  failure: {
    dot: "bg-red-500",
    badge: "border-red-500/30 bg-red-500/10 text-red-600",
  },
  denied: {
    dot: "bg-yellow-500",
    badge: "border-yellow-500/30 bg-yellow-500/10 text-yellow-600",
  },
  dispatched: {
    dot: "bg-blue-500",
    badge: "border-blue-500/30 bg-blue-500/10 text-blue-600",
  },
};

// A result outside the known enum (e.g. a value added server-side before the
// web client catches up) must never silently render as "Success" — that's
// the #4223 bug class. Render the raw value with neutral styling instead.
const unknownResultConfig = {
  dot: "bg-gray-400",
  badge: "border-gray-400/30 bg-gray-400/10 text-gray-600",
};

// A correcting entry carries the result `failure`, which is about the entry it
// corrects. It has no result badge, no failure colours and no word "Failed".
const correctingResultConfig = { dot: "bg-warning-strong", badge: "" };

const initiatedByConfig: Record<
  string,
  { icon: typeof User; color: string }
> = {
  manual: {
    icon: User,
    color: "border-gray-400/30 bg-gray-400/10 text-gray-500",
  },
  ai: {
    icon: Bot,
    color: "border-purple-500/30 bg-purple-500/10 text-purple-600",
  },
  automation: {
    icon: Activity,
    color: "border-fuchsia-500/30 bg-fuchsia-500/10 text-fuchsia-600",
  },
  policy: {
    icon: Shield,
    color: "border-indigo-500/30 bg-indigo-500/10 text-indigo-600",
  },
  schedule: {
    icon: Clock,
    color: "border-orange-500/30 bg-orange-500/10 text-orange-600",
  },
  agent: {
    icon: Wifi,
    color: "border-teal-500/30 bg-teal-500/10 text-teal-600",
  },
  integration: {
    icon: Plug,
    color: "border-cyan-500/30 bg-cyan-500/10 text-cyan-600",
  },
};

const INITIATED_BY_OPTIONS = ["", "manual", "ai", "automation", "policy", "schedule", "agent", "integration"];

const RESULT_OPTIONS = ["", "success", "failure"];
/** The most characters the server searches by. */
const MAX_SEARCH = 200;

function formatDateTime(value?: string | null, timezone?: string) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatUserDateTime(date, {
    ...(timezone ? { timeZone: timezone } : {}),
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** Within a week; an older entry shows its date alone. */
function recentTime(value: string): string {
  const age = Date.now() - new Date(value).getTime();
  return age < 7 * 24 * 60 * 60 * 1000 ? formatTimeAgo(value) : "";
}

const CATEGORY_OPTIONS = [
  { value: "", word: "all" },
  { value: "device", word: "device" },
  { value: "agent", word: "agent" },
  { value: "script", word: "script" },
  { value: "patch", word: "patch" },
  { value: "alert", word: "alert" },
  { value: "config_policy", word: "policy" },
  { value: "deployment", word: "deployment" },
  { value: "software", word: "software" },
  { value: "backup", word: "backup" },
  { value: "discovery", word: "discovery" },
  { value: "automation", word: "automation" },
  { value: "maintenance", word: "maintenance" },
  { value: "monitor", word: "monitoring" },
  { value: "ai", word: "ai" },
];

export default function DeviceEventLogViewer({
  deviceId,
  timezone,
}: DeviceEventLogViewerProps) {
  const { t } = useTranslation("devices");
  const activityTitle = useActivityTitle();
  const correctionText = useAuditCorrectionText();
  const [activities, setActivities] = useState<ActivityEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [siteTimezone, setSiteTimezone] = useState<string | undefined>(
    timezone,
  );
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [filters, setFilters] = useTabFilters("activities", {
    actSearch: "", actCategory: "", actSource: "", actResult: "", actPage: "",
  });
  // Another filter starts at the first page.
  const setFilter = (change: Partial<typeof filters>) => setFilters({ ...change, actPage: "" });
  const setPage = (next: number) => setFilters({ actPage: pageToHash(next) });
  const search = filters.actSearch.slice(0, MAX_SEARCH);
  const categoryFilter = CATEGORY_OPTIONS.some((o) => o.value === filters.actCategory) ? filters.actCategory : "";
  const initiatedByFilter = INITIATED_BY_OPTIONS.includes(filters.actSource) ? filters.actSource : "";
  const resultFilter = RESULT_OPTIONS.includes(filters.actResult) ? filters.actResult : "";
  const page = tabPageWanted(filters.actPage);
  const [pagination, setPagination] = useState({
    page: 1,
    limit: 50,
    total: 0,
    // Stop-gap for #4834: past FEED_TOTAL_CAP (10,000) matching rows the API
    // stops counting and reports a lower bound instead of an exact total.
    // This view always sends withTotal=true, so the field is always present
    // on a real response.
    totalIsLowerBound: false,
  });

  const effectiveTimezone =
    timezone ??
    siteTimezone ??
    Intl.DateTimeFormat().resolvedOptions().timeZone;

  // Only the newest read may draw: the first one leaves before the address is read.
  const newestRead = useRef(0);
  const fetchActivities = useCallback(async () => {
    const read = ++newestRead.current;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      params.set("page", String(page));
      params.set("limit", "50");
      // This view renders a total count and page-number pagination, so it needs
      // the count(*). The lightweight overview feed omits it (issue #1726).
      params.set("withTotal", "true");
      if (search) params.set("search", search);
      if (categoryFilter) params.set("category", categoryFilter);
      if (initiatedByFilter) params.set("initiatedBy", initiatedByFilter);
      if (resultFilter) params.set("result", resultFilter);

      const response = await fetchWithAuth(
        `/devices/${deviceId}/events?${params}`,
      );
      const json = await readBody<{
        data?: ActivityEntry[];
        pagination?: typeof pagination;
        timezone?: string;
        siteTimezone?: string;
      }>(response);
      if (read !== newestRead.current) return;
      setActivities(json?.data ?? []);
      if (json?.pagination) setPagination(json.pagination);
      if (json?.timezone || json?.siteTimezone) {
        setSiteTimezone(json.timezone ?? json.siteTimezone);
      }
    } catch (err) {
      if (read === newestRead.current) setError(loadErrorFromThrown(err));
    } finally {
      if (read === newestRead.current) setLoading(false);
    }
  }, [
    deviceId,
    search,
    categoryFilter,
    initiatedByFilter,
    resultFilter,
    page,
  ]);

  useEffect(() => {
    fetchActivities();
  }, [fetchActivities]);

  const totalPages = Math.max(
    1,
    Math.ceil(pagination.total / pagination.limit),
  );

  // #4834: past FEED_TOTAL_CAP the API clamps `total` and sets
  // totalIsLowerBound, so render "10,000+" instead of a number that looks
  // precise but isn't.
  const formattedTotal = pagination.totalIsLowerBound
    ? t("deviceEventLogViewer.totalAtLeast", {
        count: formatNumber(pagination.total),
      })
    : formatNumber(pagination.total);

  // A page is short (fewer than `limit` rows) only when it is genuinely the
  // last one — the API always fills a page to `limit` until the underlying
  // result set runs out (mergeFeedPage slices a top-N union). That holds
  // whether or not a total was even requested, so it's a more reliable "is
  // there more" signal than comparing `page` to `totalPages`, which is
  // derived from a total that's clamped past FEED_TOTAL_CAP (#4834) — a
  // page<totalPages check would misfire exactly when the true count lands on
  // a page-size boundary above the cap (e.g. true total 10,050 with a 50-row
  // page: the last full page still reports totalIsLowerBound, so Next must
  // stay enabled there and only disable once the following, empty page comes
  // back).
  const canGoNext = activities.length === pagination.limit;

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <div className="flex flex-col gap-3">
          {/* Title */}
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-lg font-semibold">
              {t("deviceEventLogViewer.activities")}
            </h3>
            {!loading && !error && (
              <span
                className="ml-1 text-sm text-muted-foreground"
                data-testid="event-log-total"
              >
                ({formattedTotal}{" "}
                {t("deviceEventLogViewer.total")}{" "}
              </span>
            )}
          </div>

          {/* Filters */}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            {/* Search */}
            <SearchBox
              value={search}
              onChange={(next) => setFilter({ actSearch: next })}
              scope={t("deviceEventLogViewer.searchActivities")}
              maxLength={MAX_SEARCH}
              framed
              className="h-8 max-w-sm sm:w-auto sm:flex-1"
              testId="device-activities-search"
            />

            {/* Category filter */}
            <div className="flex items-center gap-1">
              <Filter className="h-3 w-3 text-muted-foreground" />
              <select
                aria-label={t("deviceLogsTab.category")}
                value={categoryFilter}
                onChange={(e) => setFilter({ actCategory: e.target.value })}
                className="h-8 rounded-md border bg-background px-2 text-sm text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
              >
                {CATEGORY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {t(/* i18n-dynamic */ `recordWords.category.${opt.word}`)}
                  </option>
                ))}
              </select>
            </div>

            {/* Initiated by filter */}
            <select
              aria-label={t("deviceLogsTab.source")}
              value={initiatedByFilter}
              onChange={(e) => setFilter({ actSource: e.target.value })}
              className="h-8 rounded-md border bg-background px-2 text-sm text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
            >
              {INITIATED_BY_OPTIONS.map((source) => (
                <option key={source} value={source}>
                  {t(/* i18n-dynamic */ `recordWords.source.${source || "all"}`)}
                </option>
              ))}
            </select>

            {/* Result filter */}
            <div className="flex items-center rounded-md border bg-background">
              {[
                { value: "", label: t("deviceEventLogViewer.all") },
                { value: "success", label: t("deviceEventLogViewer.success") },
                { value: "failure", label: t("deviceEventLogViewer.failed") },
              ].map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setFilter({ actResult: opt.value })}
                  className={`px-2.5 py-1 text-xs font-medium transition first:rounded-l-md last:rounded-r-md ${
                    resultFilter === opt.value
                      ? "bg-primary/10 text-primary"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* The filters stay above it, so that one the server refuses can be taken back. */}
      {error ? (
        <LoadErrorState
          error={error}
          onRetry={() => void fetchActivities()}
          title={t("deviceEventLogViewer.failedToFetchActivities")}
          testId="device-activities-error"
        />
      ) : (
      <div className="rounded-lg border bg-card shadow-xs">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <div className="text-center">
              <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
              <p className="mt-3 text-sm text-muted-foreground">
                {t("deviceEventLogViewer.loadingActivities")}
              </p>
            </div>
          </div>
        ) : activities.length === 0 ? (
          <div className="py-12 text-center">
            <FileText className="mx-auto h-8 w-8 text-muted-foreground/40" />
            <p className="mt-2 text-sm text-muted-foreground">
              {t("deviceEventLogViewer.noActivitiesMatchTheCurrentFilters")}
            </p>
          </div>
        ) : (
          <div className="divide-y">
            {activities.map((activity) => {
              const isExpanded = expandedId === activity.id;
              const relTime = recentTime(activity.timestamp);
              const { correction, corrects } = activity;
              const rc = corrects
                ? correctingResultConfig
                : (resultConfig[activity.result] ?? unknownResultConfig);
              // A result this page does not know is shown as sent, never as "Success" (#4223).
              const resultLabel = corrects
                ? correctionText.label(corrects.outcome)
                : t(/* i18n-dynamic */ `recordWords.result.${activity.result}`, { defaultValue: activity.result });
              const cc =
                categoryConfig[activity.category] ?? categoryConfig.system;
              const categoryLabel = t(/* i18n-dynamic */ `recordWords.category.${categoryConfig[activity.category] ? activity.category : "system"}`);
              const CatIcon = cc.icon;

              return (
                <div key={activity.id} data-testid="event-log-row" className="group">
                  {/* The click of the row's button is taken here, so that the space around the mark opens the row as well. Its focus ring is drawn here too, around the whole row. */}
                  <div
                    onClick={() =>
                      setExpandedId(isExpanded ? null : activity.id)
                    }
                    className={`cursor-pointer py-3 transition hover:bg-muted/50 group-first:rounded-t-lg ${isExpanded ? "" : "group-last:rounded-b-lg"} has-[>button:focus-visible]:outline-2 has-[>button:focus-visible]:-outline-offset-2 has-[>button:focus-visible]:outline-ring`}
                  >
                    <button
                      type="button"
                      className="flex w-full items-start gap-3 px-4 text-left focus-visible:outline-hidden"
                    >
                      {/* Result dot */}
                      <div className="mt-1.5">
                        <span
                          data-testid="event-log-result-dot"
                          className={`inline-block h-2 w-2 rounded-full ${rc.dot}`}
                        />
                      </div>

                      {/* Content */}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-medium leading-snug">
                              {activityTitle(activity)}
                            </p>
                            {corrects && <AuditCorrectsNote corrects={corrects} className="mt-0.5" />}
                            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                              <span className="flex items-center gap-1">
                                <Clock className="h-3 w-3" />
                                {formatDateTime(
                                  activity.timestamp,
                                  effectiveTimezone,
                                ) ?? t("recordWords.unknown")}
                                {relTime && (
                                  <span className="text-muted-foreground/60">
                                    ({relTime})
                                  </span>
                                )}
                              </span>

                              <span className="flex items-center gap-1">
                                <User className="h-3 w-3" />
                                {activity.actor.name}
                              </span>

                              {!corrects &&
                                activity.result === "failure" &&
                                activity.errorMessage && (
                                  <span className="flex items-center gap-1 text-red-600">
                                    <XCircle className="h-3 w-3" />
                                    {activity.errorMessage.length > 60
                                      ? `${activity.errorMessage.slice(0, 60)}...`
                                      : activity.errorMessage}
                                  </span>
                                )}
                            </div>
                          </div>

                          {/* Badges */}
                          <div className="flex shrink-0 items-center gap-2">
                            {/* Initiated by badge */}
                            {activity.initiatedBy &&
                              initiatedByConfig[activity.initiatedBy] &&
                              (() => {
                                const ib =
                                  initiatedByConfig[activity.initiatedBy!];
                                const IbIcon = ib.icon;
                                return (
                                  <span
                                    data-testid={`event-initiated-by-${activity.initiatedBy}`}
                                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${ib.color}`}
                                  >
                                    <IbIcon className="h-2.5 w-2.5" />
                                    {t(/* i18n-dynamic */ `recordWords.source.${activity.initiatedBy}`)}
                                  </span>
                                );
                              })()}

                            {/* Category badge */}
                            <span
                              data-testid={`event-category-${activity.category}`}
                              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${cc.color}`}
                            >
                              <CatIcon className="h-2.5 w-2.5" />
                              {categoryLabel}
                            </span>

                            {/* Result badge */}
                            {!corrects && activity.result !== "success" && (
                              <span
                                data-testid={`event-log-result-badge-${activity.id}`}
                                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${rc.badge}`}
                              >
                                {resultLabel}
                              </span>
                            )}

                            <ChevronDown
                              className={`h-4 w-4 text-muted-foreground transition-transform ${isExpanded ? "rotate-180" : ""}`}
                            />
                          </div>
                        </div>
                      </div>
                    </button>
                    {/* The mark is a button of its own, so it stands under the row's button, not in it. */}
                    {correction && (
                      <div className="flex gap-3 px-4">
                        <span className="w-2 shrink-0" aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <AuditCorrectionMark
                            outcome={correction.outcome}
                            sentence={correctionText.sentence(correction)}
                            className="mt-1 max-w-full whitespace-normal"
                          />
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Expanded details */}
                  {isExpanded && (
                    <div className="border-t bg-muted/30 px-4 py-3">
                      <div className="ml-5 space-y-3">
                        <div className="grid grid-cols-2 gap-x-8 gap-y-2 text-xs sm:grid-cols-3 lg:grid-cols-4">
                          <div>
                            <span className="font-medium text-muted-foreground">
                              {t("deviceEventLogViewer.action")}
                            </span>
                            <p className="mt-0.5 font-mono chart-legend-xs">
                              {activity.action}
                            </p>
                          </div>
                          <div>
                            <span className="font-medium text-muted-foreground">
                              {t("deviceEventLogViewer.result")}
                            </span>
                            <p data-testid="event-log-detail-result" className="mt-0.5 flex items-center gap-1.5">
                              <span
                                className={`inline-block h-1.5 w-1.5 rounded-full ${rc.dot}`}
                              />
                              <span>{resultLabel}</span>
                            </p>
                          </div>
                          <div>
                            <span className="font-medium text-muted-foreground">
                              {t("deviceEventLogViewer.actor")}
                            </span>
                            <p className="mt-0.5">
                              {activity.actor.name}
                              <span className="ml-1 text-muted-foreground">
                                ({t(/* i18n-dynamic */ `recordWords.actorType.${activity.actor.type}`, { defaultValue: activity.actor.type })})
                              </span>
                            </p>
                          </div>
                          {activity.actor.email && (
                            <div>
                              <span className="font-medium text-muted-foreground">
                                {t("deviceEventLogViewer.email")}
                              </span>
                              <p className="mt-0.5">{activity.actor.email}</p>
                            </div>
                          )}
                          <div>
                            <span className="font-medium text-muted-foreground">
                              {t("deviceEventLogViewer.timestamp")}
                            </span>
                            <p className="mt-0.5">
                              {formatDateTime(
                                activity.timestamp,
                                effectiveTimezone,
                              )}
                            </p>
                          </div>
                          {activity.resource.type && (
                            <div>
                              <span className="font-medium text-muted-foreground">
                                {t("deviceEventLogViewer.resourceType")}
                              </span>
                              <p className="mt-0.5">{activity.resource.type}</p>
                            </div>
                          )}
                          {activity.resource.name && (
                            <div>
                              <span className="font-medium text-muted-foreground">
                                {t("deviceEventLogViewer.resource")}
                              </span>
                              <p className="mt-0.5">{activity.resource.name}</p>
                            </div>
                          )}
                          {activity.ipAddress && (
                            <div>
                              <span className="font-medium text-muted-foreground">
                                {t("deviceEventLogViewer.ipAddress")}
                              </span>
                              <p className="mt-0.5 font-mono chart-legend-xs">
                                {activity.ipAddress}
                              </p>
                            </div>
                          )}
                          <div>
                            <span className="font-medium text-muted-foreground">
                              {t("deviceEventLogViewer.id")}
                            </span>
                            <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                              {activity.id}
                            </p>
                          </div>
                        </div>

                        {corrects && activity.errorMessage && (
                          <p
                            data-testid="event-log-correction-sentence"
                            className="wrap-break-word rounded-md border border-warning/30 bg-background p-2 text-xs text-muted-foreground"
                          >
                            {activity.errorMessage}
                          </p>
                        )}

                        {!corrects && activity.errorMessage && (
                          <div>
                            <span className="text-xs font-medium text-red-600">
                              {t("deviceEventLogViewer.error")}
                            </span>
                            <p className="mt-1 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-700 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-400">
                              {activity.errorMessage}
                            </p>
                          </div>
                        )}

                        {activity.details &&
                          Object.keys(activity.details).length > 0 && (
                            <div>
                              <span className="text-xs font-medium text-muted-foreground">
                                {t("deviceEventLogViewer.details")}
                              </span>
                              <pre className="mt-1 max-h-48 overflow-auto rounded-md border bg-background p-3 chart-legend-xs leading-relaxed font-mono">
                                {JSON.stringify(activity.details, null, 2)}
                              </pre>
                            </div>
                          )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Pagination */}
        {!loading && (pagination.total > pagination.limit || page > 1) && (
          <div className="flex items-center justify-between border-t px-4 py-3">
            <p
              className="text-xs text-muted-foreground"
              data-testid="event-log-pagination-status"
            >
              {/* Past FEED_TOTAL_CAP (#4834) the true total is unknown, so
                  paging can overshoot the real end by one page — that page
                  comes back empty. Compute the range from the rows actually
                  returned rather than from `limit`, or the trailing page
                  renders an inverted "10051–10050" range. */}
              {activities.length === 0 ? (
                t("deviceEventLogViewer.noMoreActivity")
              ) : (
                <>
                  {t("deviceEventLogViewer.showing")}{" "}
                  {(page - 1) * pagination.limit + 1}
                  {t("deviceEventLogViewer.text")}
                  {(page - 1) * pagination.limit + activities.length}{" "}
                  {t("deviceEventLogViewer.of")} {formattedTotal}
                </>
              )}
            </p>
            <div className="flex items-center gap-1">
              <button
                type="button"
                // An address can name a page past the end; a total that is only a lower bound does not tell the end.
                onClick={() => setPage(pagination.totalIsLowerBound ? page - 1 : Math.min(page - 1, totalPages))}
                disabled={page <= 1}
                aria-label={t("common:actions.previousPage")}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md border text-muted-foreground transition hover:bg-muted disabled:opacity-40"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="px-2 text-xs text-muted-foreground">
                {page} / {Math.max(totalPages, page)}
              </span>
              <button
                type="button"
                data-testid="event-log-next-page"
                onClick={() => setPage(page + 1)}
                disabled={!canGoNext}
                aria-label={t("common:actions.nextPage")}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md border text-muted-foreground transition hover:bg-muted disabled:opacity-40"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}
      </div>
      )}
    </div>
  );
}
