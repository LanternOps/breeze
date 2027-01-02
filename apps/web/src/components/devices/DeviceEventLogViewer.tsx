import { LoadErrorState } from "../shared/states/LoadErrorState";
import { LoadingState } from "../shared/states/LoadingState";
import { StateRegion } from "../shared/states/StateRegion";
import { readBody, useRead } from "../shared/states/useRead";
import ReadFailed from "../shared/ReadFailed";
import { useRef, useState } from "react";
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
import { useActivitySearchCodes } from "./activitySearchCodes";
import { SearchBox } from "../shared/filter/SearchBox";
import { pageToHash } from "@/lib/useHashParam";
import { tabPageWanted, useTabFilters } from "./useTabFilters";
import {
  AuditCorrectionMark,
  AuditCorrectsNote,
  useAuditCorrectionText,
  type AuditCorrectionFields,
} from "../audit/AuditCorrectionMark";
import { CHIP_TONE } from "../shared/chipTones";
import { PAGER_BUTTON_OFF, pagerButton } from "../shared/pagerButton";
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

type ActivityPage = {
  activities: ActivityEntry[];
  pagination: {
    limit: number;
    total: number;
    // Stop-gap for #4834: past FEED_TOTAL_CAP (10,000) matching rows the API
    // stops counting and reports a lower bound instead of an exact total.
    // This view always sends withTotal=true, so the field is always present
    // on a real response.
    totalIsLowerBound: boolean;
  };
  /** The time zone of the device's site. */
  timezone: string | undefined;
};

const NOTHING_READ: ActivityPage = {
  activities: [],
  pagination: { limit: 50, total: 0, totalIsLowerBound: false },
  timezone: undefined,
};

async function readActivities(url: string, signal: AbortSignal): Promise<ActivityPage> {
  const json = await readBody<{
    data?: ActivityEntry[];
    pagination?: ActivityPage["pagination"];
    timezone?: string;
    siteTimezone?: string;
  } | null>(await fetchWithAuth(url, { signal }));
  return {
    activities: json?.data ?? [],
    pagination: json?.pagination ?? NOTHING_READ.pagination,
    timezone: json?.timezone ?? json?.siteTimezone,
  };
}

type DeviceEventLogViewerProps = {
  deviceId: string;
  timezone?: string;
};

// A category and a source are no state, so their chips are neutral (DESIGN.md) and told apart by icon and word.
const categoryIcon: Record<string, typeof Monitor> = {
  device: Monitor,
  agent: Wifi,
  script: Terminal,
  patch: Package,
  alert: AlertTriangle,
  policy: Shield,
  deployment: Package,
  software: Package,
  backup: HardDrive,
  discovery: Wifi,
  automation: Activity,
  maintenance: Wrench,
  monitoring: Activity,
  ai: Bot,
  system: Monitor,
};

const resultConfig: Record<string, { dot: string; badge: string }> = {
  success: {
    dot: "bg-success",
    badge: CHIP_TONE.success,
  },
  failure: {
    dot: "bg-destructive",
    badge: CHIP_TONE.danger,
  },
  denied: {
    dot: "bg-warning",
    badge: CHIP_TONE.warning,
  },
  dispatched: {
    dot: "bg-primary",
    badge: CHIP_TONE.info,
  },
};

// A result outside the known enum (e.g. a value added server-side before the
// web client catches up) must never silently render as "Success" — that's
// the #4223 bug class. Render the raw value with neutral styling instead.
const unknownResultConfig = {
  dot: "bg-muted-foreground",
  badge: CHIP_TONE.neutral,
};

// A correcting entry carries the result `failure`, which is about the entry it
// corrects. It has no result badge, no failure colours and no word "Failed".
const correctingResultConfig = { dot: "bg-warning-strong", badge: "" };

const initiatedByIcon: Record<string, typeof User> = {
  manual: User,
  ai: Bot,
  automation: Activity,
  policy: Shield,
  schedule: Clock,
  agent: Wifi,
  integration: Plug,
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
  { value: "policy", word: "policy" },
  { value: "deployment", word: "deployment" },
  { value: "software", word: "software" },
  { value: "backup", word: "backup" },
  { value: "discovery", word: "discovery" },
  { value: "automation", word: "automation" },
  { value: "maintenance", word: "maintenance" },
  { value: "monitoring", word: "monitoring" },
  { value: "ai", word: "ai" },
];

export default function DeviceEventLogViewer({
  deviceId,
  timezone,
}: DeviceEventLogViewerProps) {
  const { t } = useTranslation("devices");
  const activityTitle = useActivityTitle();
  const correctionText = useAuditCorrectionText();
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

  // The server knows the English names of the actions; the page says which ones it shows under the words.
  const searchActions = useActivitySearchCodes(search);

  const params = new URLSearchParams();
  params.set("limit", "50");
  // This view renders a total count and page-number pagination, so it needs
  // the count(*). The lightweight overview feed omits it (issue #1726).
  params.set("withTotal", "true");
  if (search) params.set("search", search);
  if (searchActions.length > 0) params.set("searchActions", searchActions.join(","));
  if (categoryFilter) params.set("category", categoryFilter);
  if (initiatedByFilter) params.set("initiatedBy", initiatedByFilter);
  if (resultFilter) params.set("result", resultFilter);
  const list = `${deviceId}?${params}`;
  const url = `/devices/${deviceId}/events?page=${page}&${params}`;
  const read = useRead(url, readActivities);
  // While another page of the same list is read the pager stays: the pressed button keeps the focus.
  const lastRead = useRef<{ list: string; page: number; data: ActivityPage } | null>(null);
  if (read.data) lastRead.current = { list, page, data: read.data };
  const sameList = lastRead.current?.list === list ? lastRead.current : null;
  const pagination = sameList?.data.pagination ?? NOTHING_READ.pagination;
  // A page that cannot be read leaves the rows of the last one, also while it is read
  // once more. A refusal leaves nothing.
  const failedUrl = useRef<string | null>(null);
  if (read.data) failedUrl.current = null;
  else if (read.error) failedUrl.current = read.error.retryable ? url : null;
  const kept = failedUrl.current === url ? sameList : null;
  const shown = read.data ?? kept?.data ?? null;
  const { activities, timezone: siteTimezone } = shown ?? NOTHING_READ;
  const shownPage = kept?.page ?? page;
  // The address names the page that failed already: to go there is to read it again.
  const goTo = (next: number) => (next === page ? read.reload() : setPage(next));

  const effectiveTimezone =
    timezone ??
    siteTimezone ??
    Intl.DateTimeFormat().resolvedOptions().timeZone;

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
            {shown && (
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
                      ? "bg-primary/15 text-primary-ink"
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
      <div className="rounded-lg border bg-card shadow-xs" data-testid="device-activities-list">
        <StateRegion label={t("deviceEventLogViewer.activities")}>
        {kept && (
          <div className="border-b p-4">
            <ReadFailed
              variant="warning"
              message={t("common:stateParts.error.pageNotRead", { page, shown: kept.page })}
              onRetry={read.reload}
              retrying={read.loading}
              testId="device-activities-page-error"
              retryTestId="device-activities-page-retry"
            />
          </div>
        )}
        {read.error && !kept ? (
          <div className="p-4">
            <LoadErrorState
              error={read.error}
              onRetry={read.reload}
              title={t("deviceEventLogViewer.failedToFetchActivities")}
              testId="device-activities-error"
            />
          </div>
        ) : !shown ? (
          <LoadingState
            layout="rows"
            label={t("deviceEventLogViewer.loadingActivities")}
            testId="device-activities-loading"
          />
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
              const category = categoryIcon[activity.category] ? activity.category : "system";
              const categoryLabel = t(/* i18n-dynamic */ `recordWords.category.${category}`);
              const CatIcon = categoryIcon[category];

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
                        <div className="flex items-start justify-between gap-2 max-sm:flex-col">
                          <div className="min-w-0 flex-1 max-sm:w-full">
                            <p className="[overflow-wrap:anywhere] text-sm font-medium leading-snug">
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
                                  <span>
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
                                  <span className="flex min-w-0 items-center gap-1 [overflow-wrap:anywhere] text-destructive-ink">
                                    <XCircle className="h-3 w-3" />
                                    {activity.errorMessage.length > 60
                                      ? `${activity.errorMessage.slice(0, 60)}...`
                                      : activity.errorMessage}
                                  </span>
                                )}
                            </div>
                          </div>

                          {/* Badges: below the title on a phone */}
                          <div className="flex shrink-0 items-center gap-2 max-sm:w-full max-sm:flex-wrap">
                            {/* Initiated by badge */}
                            {activity.initiatedBy &&
                              initiatedByIcon[activity.initiatedBy] &&
                              (() => {
                                const IbIcon =
                                  initiatedByIcon[activity.initiatedBy!];
                                return (
                                  <span
                                    data-testid={`event-initiated-by-${activity.initiatedBy}`}
                                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${CHIP_TONE.neutral}`}
                                  >
                                    <IbIcon className="h-2.5 w-2.5" />
                                    {t(/* i18n-dynamic */ `recordWords.source.${activity.initiatedBy}`)}
                                  </span>
                                );
                              })()}

                            {/* Category badge */}
                            <span
                              data-testid={`event-category-${activity.category}`}
                              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${CHIP_TONE.neutral}`}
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
                              className={`h-4 w-4 text-muted-foreground transition-transform max-sm:ml-auto ${isExpanded ? "rotate-180" : ""}`}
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
                            <span className="text-xs font-medium text-destructive-ink">
                              {t("deviceEventLogViewer.error")}
                            </span>
                            <p className="mt-1 rounded-md border border-destructive/30 bg-destructive/15 p-2 text-xs text-destructive-ink">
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
        </StateRegion>

        {/* Pagination */}
        {(shown || (read.loading && sameList)) && (pagination.total > pagination.limit || page > 1) && (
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
              {!shown ? null : activities.length === 0 ? (
                t("deviceEventLogViewer.noMoreActivity")
              ) : (
                <>
                  {t("deviceEventLogViewer.showing")}{" "}
                  {(shownPage - 1) * pagination.limit + 1}
                  {t("deviceEventLogViewer.text")}
                  {(shownPage - 1) * pagination.limit + activities.length}{" "}
                  {t("deviceEventLogViewer.of")} {formattedTotal}
                </>
              )}
            </p>
            <div className="flex items-center gap-1">
              <button
                type="button"
                // An address can name a page past the end; a total that is only a lower bound does not tell the end.
                {...pagerButton(read.loading || shownPage <= 1, () => goTo(pagination.totalIsLowerBound ? shownPage - 1 : Math.min(shownPage - 1, totalPages)))}
                aria-label={t("common:actions.previousPage")}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-md border text-muted-foreground transition hover:bg-muted ${PAGER_BUTTON_OFF}`}
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="px-2 text-xs text-muted-foreground">
                {shownPage} / {Math.max(totalPages, shownPage)}
              </span>
              <button
                type="button"
                data-testid="event-log-next-page"
                {...pagerButton(read.loading || !canGoNext, () => goTo(shownPage + 1))}
                aria-label={t("common:actions.nextPage")}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-md border text-muted-foreground transition hover:bg-muted ${PAGER_BUTTON_OFF}`}
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
