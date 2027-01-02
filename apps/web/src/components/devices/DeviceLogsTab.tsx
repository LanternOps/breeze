import { LoadErrorState } from "../shared/states/LoadErrorState";
import { loadErrorFromThrown, type LoadError } from "../shared/states/loadError";
import { readBody } from "../shared/states/useRead";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Filter,
  Info,
  ScrollText,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import { formatDateTime as formatUserDateTime } from "@/lib/dateTimeFormat";
import { browserTimezone } from "@/lib/defaultTimezone";
import { fetchWithAuth } from "../../stores/auth";
import { EVENTLOG_TAB_HASH, MAX_EVENT_LOG_LINK_SOURCES, type EventLogFilter } from "@/lib/deviceEventLogLink";
import { seedRouterHistoryState } from "@/lib/replaceUrl";
import { pageToHash } from "@/lib/useHashParam";
import { SearchBox } from "../shared/filter/SearchBox";
import { tabPageWanted, useTabFilters } from "./useTabFilters";
import { useTranslation } from "react-i18next";
import { canonicalizeTimezone, wallClockIn } from "@breeze/shared";
import "../../lib/i18n";

type LogLevel = "info" | "warning" | "error" | "critical";
type LogCategory = "security" | "hardware" | "application" | "system";

type DeviceLog = {
  id: string;
  deviceId: string;
  timestamp: string;
  level: LogLevel;
  category: LogCategory;
  source: string;
  eventId: string | null;
  message: string;
  details: Record<string, unknown> | null;
  createdAt: string;
};

type OSType = "windows" | "macos" | "linux";

type DeviceLogsTabProps = {
  deviceId: string;
  timezone?: string;
  osType?: OSType;
  /**
   * Filter carried by a `#eventlog[/<source>]&from=&to=` link (e.g. from the
   * Reliability panel; several sources ride a `source=` key). It stands for
   * the source(s) and the window until one of the filters is edited; the ISO
   * instants are sent to the API verbatim.
   */
  linkedFilter?: EventLogFilter;
};

const levelConfig: Record<
  LogLevel,
  { icon: typeof Info; badge: string }
> = {
  critical: {
    icon: ShieldAlert,
    badge: "bg-red-600/20 text-red-800 border-red-600/40",
  },
  error: {
    icon: XCircle,
    badge: "bg-red-500/20 text-red-700 border-red-500/40",
  },
  warning: {
    icon: AlertTriangle,
    badge: "bg-yellow-500/20 text-yellow-700 border-yellow-500/40",
  },
  info: {
    icon: Info,
    badge: "bg-blue-500/20 text-blue-700 border-blue-500/40",
  },
};

const categoryConfig: Record<LogCategory, { color: string }> = {
  security: {
    color: "bg-purple-500/20 text-purple-700 border-purple-500/40",
  },
  hardware: {
    color: "bg-orange-500/20 text-orange-700 border-orange-500/40",
  },
  application: {
    color: "bg-cyan-500/20 text-cyan-700 border-cyan-500/40",
  },
  system: {
    color: "bg-gray-500/20 text-gray-700 border-gray-500/40",
  },
};

function formatDateTime(value: string, timezone?: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatUserDateTime(
    date,
    timezone ? { timeZone: timezone } : undefined,
  );
}

const osSourcePresets: Record<OSType, ({ value: string } & ({ word: string } | { name: string }))[]> = {
  windows: [
    { word: "security", value: "Microsoft-Windows-Security-Auditing" },
    { word: "system", value: "Microsoft-Windows-Kernel-Power" },
    { word: "application", value: "Application Error" },
    { word: "disk", value: "disk" },
    { name: "NTFS", value: "Ntfs" },
  ],
  macos: [
    { word: "unifiedLog", value: "com.apple" },
    { word: "security", value: "com.apple.opendirectoryd" },
    { name: "IOKit", value: "com.apple.iokit" },
    { word: "crashReports", value: "crash:" },
    { word: "power", value: "pmset" },
  ],
  linux: [
    { name: "sshd", value: "sshd" },
    { word: "kernel", value: "kernel" },
    { name: "systemd", value: "systemd" },
    { name: "PAM", value: "pam" },
    { name: "journald", value: "systemd-journald" },
  ],
};

const PAGE_SIZE = 50;
const LEVELS = Object.keys(levelConfig) as LogLevel[];
const CATEGORIES = Object.keys(categoryConfig) as LogCategory[];

/** What the clock of a zone shows at a moment, as the UTC moment with the same digits. */
function wallTime(at: number, timeZone: string): number {
  const { y, m, d, hh, mm } = wallClockIn(new Date(at), timeZone);
  // Not `Date.UTC`, which takes the years 0 to 99 for 1900 to 1999 while one is typed.
  const wall = new Date(0);
  wall.setUTCFullYear(y, m - 1, d);
  return wall.setUTCHours(hh, mm);
}

/** The `YYYY-MM-DDTHH:mm` a datetime-local input shows for a moment: the clock of the zone the rows are written in. */
function isoToZoneInput(iso: string, timeZone: string): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const wall = new Date(wallTime(at, timeZone));
  return `${String(wall.getUTCFullYear()).padStart(4, "0")}-${wall.toISOString().slice(-19, -8)}`;
}

/** Keeps the year at four digits while it is typed. */
const LAST_INPUT_MOMENT = "9999-12-31T23:59";

const DAY_MS = 86_400_000;

/**
 * The moment a datetime-local input names on the clock of a zone; empty while
 * it names none. As `new Date(value)` does for the browser's zone: of an hour
 * that comes twice the first one, and an hour that is skipped counts on from before it.
 */
function zoneInputToIso(value: string, timeZone: string): string {
  const wall = Date.parse(`${value}Z`);
  if (Number.isNaN(wall)) return "";
  // With the clock as it stands a day before or a day after: they differ only around a clock change.
  const withClockOf = (at: number) => wall - (wallTime(at, timeZone) - at);
  const before = withClockOf(wall - DAY_MS);
  const after = withClockOf(wall + DAY_MS);
  const moment = [before, after].find((at) => wallTime(at, timeZone) === wall) ?? before;
  return new Date(moment).toISOString();
}

const ZONE_NOTE_ID = "device-logs-time-zone-note";

const instantOrNone = (value: string) => (Number.isNaN(Date.parse(value)) ? "" : value);

const linkedKey = (f: EventLogFilter) =>
  `${(f.sources ?? []).join("\u0001")}\u0000${f.from}\u0000${f.to}`;

/** Parts several sources in one value of the address; no name of a source holds a line break. */
const SOURCE_BREAK = "\n";

export default function DeviceLogsTab({
  deviceId,
  timezone,
  osType,
  linkedFilter,
}: DeviceLogsTabProps) {
  const { t } = useTranslation("devices");
  const [logs, setLogs] = useState<DeviceLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [total, setTotal] = useState(0);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [filters, setFilters] = useTabFilters("eventlog", {
    logLevel: "", logCategory: "", logSource: "", logFrom: "", logTo: "", logPage: "",
  });
  // The link whose filter was edited: it holds until the record has read the address again.
  const [leftLink, setLeftLink] = useState("");
  useEffect(() => {
    if (!linkedFilter) setLeftLink("");
  }, [linkedFilter]);
  const link = linkedFilter && linkedKey(linkedFilter) !== leftLink ? linkedFilter : undefined;

  const levelFilter = LEVELS.find((value) => value === filters.logLevel) ?? "";
  const categoryFilter = CATEGORIES.find((value) => value === filters.logCategory) ?? "";
  // A link names every source of its rows (#10053), sent as repeated `source` params.
  const sourceKey = link
    ? (link.sources ?? []).join(SOURCE_BREAK)
    : filters.logSource.split(SOURCE_BREAK).filter(Boolean).slice(0, MAX_EVENT_LOG_LINK_SOURCES).join(SOURCE_BREAK);
  const sources = sourceKey ? sourceKey.split(SOURCE_BREAK) : [];
  // Moments, sent as they stand, so that everybody who opens the address sees the same rows.
  const from = link ? link.from : instantOrNone(filters.logFrom);
  const to = link ? link.to : instantOrNone(filters.logTo);
  const page = tabPageWanted(filters.logPage);

  /** An edit takes over what the link asked for; Back returns to the link. */
  const edit = (change: Partial<typeof filters>) => {
    setExpandedId(null);
    if (!link) return setFilters({ ...change, logPage: "" });
    setLeftLink(linkedKey(link));
    window.location.hash = EVENTLOG_TAB_HASH;
    seedRouterHistoryState();
    setFilters({
      logLevel: levelFilter, logCategory: categoryFilter,
      logSource: sourceKey, logFrom: from, logTo: to, ...change, logPage: "",
    });
  };
  const setPage = (next: number) => setFilters({ logPage: pageToHash(next) });

  // A name the browser cannot read counts as no zone, as in the formatter of the rows.
  const ownTimezone = browserTimezone();
  const effectiveTimezone = canonicalizeTimezone(timezone) ?? ownTimezone;
  const otherZone = effectiveTimezone !== ownTimezone;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  // Only the newest read may draw: the first one leaves before the address is read.
  const newestRead = useRef(0);
  const fetchLogs = useCallback(async () => {
    const read = ++newestRead.current;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      params.set("page", String(page));
      params.set("limit", String(PAGE_SIZE));
      if (levelFilter) params.set("level", levelFilter);
      if (categoryFilter) params.set("category", categoryFilter);
      if (sourceKey) for (const source of sourceKey.split(SOURCE_BREAK)) params.append("source", source);
      if (from) params.set("startDate", from);
      if (to) params.set("endDate", to);

      const response = await fetchWithAuth(
        `/devices/${deviceId}/eventlogs?${params}`,
      );
      const json = await readBody<{ data?: DeviceLog[]; pagination?: { total?: number } }>(response);
      if (read !== newestRead.current) return;
      setLogs(json.data ?? []);
      setTotal(json.pagination?.total ?? 0);
    } catch (err) {
      if (read === newestRead.current) setError(loadErrorFromThrown(err));
    } finally {
      if (read === newestRead.current) setLoading(false);
    }
  }, [deviceId, page, levelFilter, categoryFilter, sourceKey, from, to]);

  useEffect(() => {
    fetchLogs();
  }, [fetchLogs]);

  const clearFilters = () =>
    edit({ logLevel: "", logCategory: "", logSource: "", logFrom: "", logTo: "" });

  const hasFilters = levelFilter || categoryFilter || sourceKey || from || to;

  const sourceHint =
    osType === "windows"
      ? t("deviceLogsTab.eGMicrosoftWindowsSecurityAuditing")
      : osType === "macos"
        ? t("deviceLogsTab.eGComAppleOpendirectoryd")
        : osType === "linux"
          ? t("deviceLogsTab.eGSshd")
          : t("deviceLogsTab.eGSourceName");

  return (
    <div className="space-y-4">
      {link && (
        <div
          data-testid="device-logs-linked-filter"
          className="flex items-center justify-between gap-3 rounded-lg border border-primary/30 bg-primary/5 px-4 py-2 text-sm"
        >
          <span>
            {sources.length > 0
              ? t("deviceLogsTab.linkedWindowWithSource", {
                  from: formatDateTime(link.from, effectiveTimezone),
                  to: formatDateTime(link.to, effectiveTimezone),
                  source: sources.join(", "),
                })
              : t("deviceLogsTab.linkedWindow", {
                  from: formatDateTime(link.from, effectiveTimezone),
                  to: formatDateTime(link.to, effectiveTimezone),
                })}
          </span>
          <button
            type="button"
            data-testid="device-logs-linked-filter-clear"
            onClick={clearFilters}
            className="text-xs text-muted-foreground underline hover:text-foreground"
          >
            {t("deviceLogsTab.clearLinkedFilter")}
          </button>
        </div>
      )}
      {/* Filters */}
      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <div className="flex items-center gap-2 mb-3">
          <Filter className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm font-medium">
            {t("deviceLogsTab.filters")}
          </span>
          {hasFilters && (
            <button
              type="button"
              data-testid="device-logs-clear-filters"
              onClick={clearFilters}
              className="ml-auto text-xs text-muted-foreground hover:text-foreground"
            >
              {t("deviceLogsTab.clearAll")}{" "}
            </button>
          )}
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5">
          <div>
            <label htmlFor="device-logs-level" className="mb-1 block text-xs text-muted-foreground">
              {t("deviceLogsTab.level")}
            </label>
            <select
              id="device-logs-level"
              data-testid="device-logs-level-select"
              value={levelFilter}
              onChange={(e) => edit({ logLevel: e.target.value })}
              className="w-full rounded-md border bg-background px-3 py-1.5 text-sm"
            >
              <option value="">{t("deviceLogsTab.allLevels")}</option>
              {LEVELS.map((l) => (
                <option key={l} value={l}>
                  {t(/* i18n-dynamic */ `recordWords.severity.${l}`)}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="device-logs-category" className="mb-1 block text-xs text-muted-foreground">
              {t("deviceLogsTab.category")}
            </label>
            <select
              id="device-logs-category"
              data-testid="device-logs-category-select"
              value={categoryFilter}
              onChange={(e) => edit({ logCategory: e.target.value })}
              className="w-full rounded-md border bg-background px-3 py-1.5 text-sm"
            >
              <option value="">{t("deviceLogsTab.allCategories")}</option>
              {CATEGORIES.map((c) => {
                const hint = osType && osSourcePresets[osType] ? t(/* i18n-dynamic */ `recordWords.logHint.${osType}.${c}`) : undefined;
                return (
                  <option key={c} value={c}>
                    {t(/* i18n-dynamic */ `recordWords.logCategory.${c}`)}
                    {hint ? ` — ${hint}` : ""}
                  </option>
                );
              })}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">
              {t("deviceLogsTab.source")}
            </label>
            <SearchBox
              value={sources.join(", ")}
              onChange={(next) => edit({ logSource: next })}
              scope={`${t("deviceLogsTab.source")} (${sourceHint})`}
              framed
              className="h-auto py-1.5 sm:w-full"
              testId="device-logs-source-input"
            />
            {osType && osSourcePresets[osType] && (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {osSourcePresets[osType].map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    onClick={() => edit({ logSource: preset.value })}
                    className={`rounded-full border px-2 py-0.5 text-xs transition ${
                      sourceKey === preset.value
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-muted text-muted-foreground hover:border-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {"name" in preset ? preset.name : t(/* i18n-dynamic */ `recordWords.logSource.${preset.word}`)}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div>
            <label htmlFor="device-logs-start-date" className="mb-1 block text-xs text-muted-foreground">
              {t("deviceLogsTab.startDate")}
            </label>
            <input
              id="device-logs-start-date"
              data-testid="device-logs-start-date"
              type="datetime-local"
              value={isoToZoneInput(from, effectiveTimezone)}
              max={LAST_INPUT_MOMENT}
              onChange={(e) => edit({ logFrom: zoneInputToIso(e.target.value, effectiveTimezone) })}
              aria-describedby={otherZone ? ZONE_NOTE_ID : undefined}
              className="w-full rounded-md border bg-background px-3 py-1.5 text-sm"
            />
          </div>
          <div>
            <label htmlFor="device-logs-end-date" className="mb-1 block text-xs text-muted-foreground">
              {t("deviceLogsTab.endDate")}
            </label>
            <input
              id="device-logs-end-date"
              data-testid="device-logs-end-date"
              type="datetime-local"
              value={isoToZoneInput(to, effectiveTimezone)}
              max={LAST_INPUT_MOMENT}
              onChange={(e) => edit({ logTo: zoneInputToIso(e.target.value, effectiveTimezone) })}
              aria-describedby={otherZone ? ZONE_NOTE_ID : undefined}
              className="w-full rounded-md border bg-background px-3 py-1.5 text-sm"
            />
          </div>
        </div>
        {otherZone && (
          <p id={ZONE_NOTE_ID} data-testid="device-logs-time-zone" className="mt-3 text-xs text-muted-foreground">
            {t("deviceLogsTab.timeZoneOfDevice", { zone: effectiveTimezone })}
          </p>
        )}
      </div>

      {/* Results header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <ScrollText className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-lg font-semibold">
            {t("deviceLogsTab.deviceLogs")}
          </h3>
          <span
            data-testid="device-logs-count"
            className="text-sm text-muted-foreground"
          >
            {error ? "" : loading
              ? "..."
              : `${total} log${total !== 1 ? t("deviceLogsTab.s") : ""}`}
          </span>
        </div>
        {!error && (totalPages > 1 || (page > 1 && !loading)) && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1}
              aria-label={t("common:actions.previousPage")}
              onClick={() => setPage(Math.min(page - 1, totalPages))}
              className="rounded-md border p-1.5 text-muted-foreground hover:text-foreground disabled:opacity-40"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm text-muted-foreground">
              {page} / {Math.max(totalPages, page)}
            </span>
            <button
              type="button"
              disabled={page >= totalPages}
              aria-label={t("common:actions.nextPage")}
              onClick={() => setPage(page + 1)}
              className="rounded-md border p-1.5 text-muted-foreground hover:text-foreground disabled:opacity-40"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      {/* Log entries. The filters stay above an error, so that one the server refuses can be taken back. */}
      {error ? (
        <LoadErrorState
          error={error}
          onRetry={() => void fetchLogs()}
          title={t("deviceLogsTab.failedToFetchDeviceLogs")}
          testId="device-logs-error"
        />
      ) : loading ? (
        <div className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs">
          <div className="text-center">
            <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
            <p className="mt-3 text-sm text-muted-foreground">
              {t("deviceLogsTab.loadingDeviceLogs")}
            </p>
          </div>
        </div>
      ) : logs.length === 0 ? (
        <div className="rounded-lg border bg-card py-12 text-center shadow-xs">
          <ScrollText className="mx-auto h-8 w-8 text-muted-foreground" />
          <p className="mt-3 text-sm text-muted-foreground">
            {hasFilters
              ? t("deviceLogsTab.noLogsMatchTheSelectedFilters")
              : t("deviceLogsTab.noDeviceLogsRecordedYet")}
          </p>
        </div>
      ) : (
        <div className="rounded-lg border bg-card shadow-xs divide-y">
          {logs.map((log) => {
            const lc = levelConfig[log.level] ?? levelConfig.info;
            const cc = categoryConfig[log.category] ?? categoryConfig.system;
            const Icon = lc.icon;
            const isExpanded = expandedId === log.id;

            return (
              <button
                key={log.id}
                type="button"
                aria-expanded={isExpanded}
                data-testid={`device-log-entry-${log.id}`}
                onClick={() => setExpandedId(isExpanded ? null : log.id)}
                className="w-full text-left px-4 py-3 hover:bg-muted/50 transition"
              >
                <div className="flex items-start justify-between gap-3 max-sm:flex-col max-sm:gap-2">
                  <div className="flex items-start gap-3 min-w-0 max-sm:w-full">
                    <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <p
                        className={`text-sm font-medium ${isExpanded ? "whitespace-pre-wrap break-words [overflow-wrap:anywhere]" : "truncate"}`}
                      >
                        {log.message}
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {log.source}
                        {log.eventId ? ` (${log.eventId})` : ""}
                        {" \u2022 "}
                        {formatDateTime(log.timestamp, effectiveTimezone)}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 max-sm:w-full max-sm:flex-wrap max-sm:pl-7">
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${cc.color}`}
                    >
                      {t(/* i18n-dynamic */ `recordWords.logCategory.${categoryConfig[log.category] ? log.category : "system"}`)}
                    </span>
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${lc.badge}`}
                    >
                      {t(/* i18n-dynamic */ `recordWords.severity.${levelConfig[log.level] ? log.level : "info"}`)}
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className={`h-4 w-4 text-muted-foreground transition-transform max-sm:ml-auto ${isExpanded ? "rotate-180" : ""}`}
                    />
                  </div>
                </div>
                {isExpanded && log.details && (
                  <div className="mt-3 ml-7 rounded-md bg-muted/60 p-3">
                    <pre className="text-xs text-muted-foreground whitespace-pre-wrap break-all">
                      {JSON.stringify(log.details, null, 2)}
                    </pre>
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
