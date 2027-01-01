import { useCallback, useEffect, useState } from "react";
import {
  Timer,
  Zap,
  AlertTriangle,
  Activity,
  RefreshCw,
  Loader2,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import {
  AreaChart,
  Area,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from "recharts";
import { HistoryTable, type HistoryColumn } from "@/components/shared/history/HistoryTable";
import { MissingValue } from "@/components/shared/states/MissingValue";
import { formatDate, formatDateTime } from "@/lib/dateTimeFormat";
import { fetchWithAuth } from "../../stores/auth";
import { usePermissions } from "../../lib/permissions";
import { formatNumber } from "@/lib/i18n/format";
import { formatBytes, friendlyFetchError } from "../../lib/utils";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";

type StartupItem = {
  itemId: string;
  name: string;
  type: string;
  path: string;
  enabled: boolean;
  cpuTimeMs: number | null;
  diskIoBytes: number | null;
  impactScore: number | null;
};

type BootRecord = {
  id: string;
  bootTimestamp: string;
  biosSeconds: number | null;
  osLoaderSeconds: number | null;
  desktopReadySeconds: number | null;
  totalBootSeconds: number | null;
  startupItemCount: number;
  startupItems: StartupItem[];
};

type BootSummary = {
  totalBoots: number;
  avgBootTimeSeconds: number;
  fastestBootSeconds: number | null;
  slowestBootSeconds: number | null;
};

type SortField = "name" | "impactScore" | "cpuTimeMs" | "diskIoBytes";
type SortDir = "asc" | "desc";

type DeviceBootPerformanceTabProps = {
  deviceId: string;
  timezone?: string;
};

function formatBootTime(seconds: number | null): string {
  if (seconds === null || seconds === undefined) return "—";
  if (seconds < 60)
    return `${formatNumber(seconds, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}m ${secs}s`;
}

function formatTimestampShort(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDate(date, { month: "short", day: "numeric" });
}

function formatTimestampFull(value: string, timezone?: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDateTime(date, timezone ? { timeZone: timezone } : undefined);
}

function getImpactBadgeClass(score: number | null): string {
  if (score === null) return "bg-muted text-muted-foreground";
  if (score > 60) return "bg-red-500/20 text-red-700 border-red-500/30";
  if (score >= 20)
    return "bg-yellow-500/20 text-yellow-800 border-yellow-500/40";
  return "bg-emerald-500/20 text-emerald-700 border-emerald-500/40";
}

function formatStartupType(type: string, t: TFunction): string {
  if (type === "launchd") return "launchd";
  if (type === "systemd") return "systemd";
  return t(/* i18n-dynamic */ `recordWords.startup.${type}`, { defaultValue: type });
}

export default function DeviceBootPerformanceTab({
  deviceId,
  timezone,
}: DeviceBootPerformanceTabProps) {
  const { t } = useTranslation("devices");
  // Collect now sends a live command to the device (devices.execute on the
  // API); the stored boot history needs only read.
  const { can } = usePermissions();
  const canCollect = can("devices", "execute");
  const [boots, setBoots] = useState<BootRecord[]>([]);
  const [summary, setSummary] = useState<BootSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [collecting, setCollecting] = useState(false);
  const [notice, setNotice] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);
  const [sortField, setSortField] = useState<SortField>("impactScore");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [expandedBootId, setExpandedBootId] = useState<string | null>(null);

  const fetchData = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetchWithAuth(
        `/devices/${deviceId}/boot-metrics?limit=30`,
      );
      if (!response.ok)
        throw new Error(`${response.status} ${response.statusText}`);
      const json = await response.json();
      setBoots(json.boots ?? []);
      setSummary(json.summary ?? null);
    } catch (err) {
      setError(friendlyFetchError(err));
    } finally {
      setLoading(false);
    }
  }, [deviceId]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const collectNow = async () => {
    setCollecting(true);
    setNotice(null);
    try {
      const response = await fetchWithAuth(
        `/devices/${deviceId}/collect-boot-metrics`,
        {
          method: "POST",
        },
      );
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(
          body.error ?? `${response.status} ${response.statusText}`,
        );
      }
      setNotice({
        type: "success",
        message: t(
          "deviceBootPerformanceTab.bootMetricsCollectionTriggeredDataWill",
        ),
      });
      await fetchData();
    } catch (err) {
      setNotice({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : t("deviceBootPerformanceTab.failedToTriggerCollection"),
      });
    } finally {
      setCollecting(false);
    }
  };

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortDir("desc");
    }
  };

  const sortedStartupItems = (() => {
    const items = boots[0]?.startupItems ?? [];
    return [...items].sort((a, b) => {
      const dir = sortDir === "asc" ? 1 : -1;
      if (sortField === "name") return dir * a.name.localeCompare(b.name);
      const aVal = a[sortField] ?? -1;
      const bVal = b[sortField] ?? -1;
      return dir * (aVal - bVal);
    });
  })();

  const missing = <MissingValue reason="notReported" />;
  const startupColumns: HistoryColumn<StartupItem>[] = [
    {
      id: "name",
      label: t("deviceBootPerformanceTab.name"),
      sortKey: "name",
      card: "title",
      cell: (item) => (
        <>
          <p className="font-medium">{item.name}</p>
          {item.path && (
            <p
              className="mt-0.5 text-xs text-muted-foreground truncate max-w-xs"
              title={item.path}
            >
              {item.path}
            </p>
          )}
        </>
      ),
    },
    {
      id: "type",
      label: t("deviceBootPerformanceTab.type"),
      cell: (item) => (
        <span className="text-muted-foreground">
          {formatStartupType(item.type, t)}
        </span>
      ),
    },
    {
      id: "status",
      label: t("deviceBootPerformanceTab.status"),
      cell: (item) => (
        <span
          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-semibold ${
            item.enabled
              ? "bg-emerald-500/20 text-emerald-700 border-emerald-500/40"
              : "bg-muted text-muted-foreground border-muted"
          }`}
        >
          {item.enabled
            ? t("deviceBootPerformanceTab.enabled")
            : t("deviceBootPerformanceTab.disabled")}
        </span>
      ),
    },
    {
      id: "cpuTime",
      label: t("deviceBootPerformanceTab.cpuTime"),
      sortKey: "cpuTimeMs",
      cell: (item) => (
        <span className="text-muted-foreground">
          {item.cpuTimeMs !== null ? `${item.cpuTimeMs}ms` : missing}
        </span>
      ),
    },
    {
      id: "diskIO",
      label: t("deviceBootPerformanceTab.diskIO"),
      sortKey: "diskIoBytes",
      cell: (item) => (
        <span className="text-muted-foreground">
          {item.diskIoBytes !== null ? formatBytes(item.diskIoBytes) : missing}
        </span>
      ),
    },
    {
      id: "impact",
      label: t("deviceBootPerformanceTab.impact"),
      sortKey: "impactScore",
      cell: (item) => (
        <span
          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-semibold ${getImpactBadgeClass(item.impactScore)}`}
        >
          {item.impactScore ?? missing}
        </span>
      ),
    },
  ];
  const phaseCell = (seconds: number | null) => (
    <span className="text-muted-foreground">
      {seconds == null ? missing : formatBootTime(seconds)}
    </span>
  );
  const bootTitle = (boot: BootRecord) => {
    const at = formatTimestampFull(boot.bootTimestamp, timezone);
    if (!boot.startupItems?.length) return at;
    const Chevron = expandedBootId === boot.id ? ChevronUp : ChevronDown;
    return (
      // The click is the one of the whole row; the button is for the keyboard.
      <button
        type="button"
        aria-expanded={expandedBootId === boot.id}
        className="inline-flex items-center gap-2 text-left max-sm:min-h-11"
      >
        <Chevron className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        {at}
      </button>
    );
  };
  const bootColumns: HistoryColumn<BootRecord>[] = [
    {
      id: "timestamp",
      label: t("deviceBootPerformanceTab.timestamp"),
      card: "title",
      cell: bootTitle,
    },
    {
      id: "totalTime",
      label: t("deviceBootPerformanceTab.totalTime"),
      cell: (boot) => (
        <span className="font-medium">
          {boot.totalBootSeconds == null
            ? missing
            : formatBootTime(boot.totalBootSeconds)}
        </span>
      ),
    },
    { id: "bios", label: "BIOS", cell: (boot) => phaseCell(boot.biosSeconds) },
    {
      id: "osLoader",
      label: t("deviceBootPerformanceTab.osLoader"),
      cell: (boot) => phaseCell(boot.osLoaderSeconds),
    },
    {
      id: "desktopReady",
      label: t("deviceBootPerformanceTab.desktopReady"),
      cell: (boot) => phaseCell(boot.desktopReadySeconds),
    },
    {
      id: "startupItems",
      label: t("deviceBootPerformanceTab.startupItems"),
      cell: (boot) => (
        <span className="text-muted-foreground">{boot.startupItemCount}</span>
      ),
    },
  ];

  const hasPhaseData = boots.some(
    (b) =>
      b.biosSeconds !== null ||
      b.osLoaderSeconds !== null ||
      b.desktopReadySeconds !== null,
  );

  // Chart data: reverse so oldest is on the left
  const chartData = [...boots].reverse();

  // Loading state
  if (loading) {
    return (
      <div className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-3 text-sm text-muted-foreground">
            {t("deviceBootPerformanceTab.loadingBootPerformanceData")}
          </p>
        </div>
      </div>
    );
  }

  // Error state
  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchData}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t("deviceBootPerformanceTab.retry")}{" "}
        </button>
      </div>
    );
  }

  // Empty state
  if (boots.length === 0) {
    return (
      <div className="space-y-4">
        <div data-testid="boot-performance-empty" className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs">
          <div className="text-center">
            <Timer className="mx-auto h-10 w-10 text-muted-foreground" />
            <h3 className="mt-3 text-lg font-semibold">
              {t("deviceBootPerformanceTab.noBootPerformanceData")}
            </h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {t("deviceBootPerformanceTab.bootMetricsWillAppearAfterThe")}{" "}
            </p>
            {canCollect && (
              <button
                type="button"
                data-testid="boot-performance-collect"
                onClick={collectNow}
                disabled={collecting}
                className="mt-4 inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
              >
                {collecting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Zap className="h-4 w-4" />
                )}
                {t("deviceBootPerformanceTab.collectNow")}{" "}
              </button>
            )}
          </div>
        </div>
        {notice && (
          <div
            className={`rounded-md border p-3 text-sm ${notice.type === "success" ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700" : "border-destructive/40 bg-destructive/10 text-destructive"}`}
          >
            {notice.message}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header bar */}
      <div className="rounded-lg border bg-card p-6 shadow-xs max-md:p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-lg font-semibold">
              {t("deviceBootPerformanceTab.bootPerformance")}
            </h3>
            <p className="text-sm text-muted-foreground">
              {t("deviceBootPerformanceTab.bootTimeTrendsPhaseBreakdownAnd")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="boot-performance-refresh"
              onClick={fetchData}
              disabled={loading}
              className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-60"
            >
              {loading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              {t("deviceBootPerformanceTab.refresh")}{" "}
            </button>
            {canCollect && (
              <button
                type="button"
                data-testid="boot-performance-collect"
                onClick={collectNow}
                disabled={collecting}
                className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-60"
              >
                {collecting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Zap className="h-4 w-4" />
                )}
                {t("deviceBootPerformanceTab.collectNow")}{" "}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Notice banner */}
      {notice && (
        <div
          className={`rounded-md border p-3 text-sm ${notice.type === "success" ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700" : "border-destructive/40 bg-destructive/10 text-destructive"}`}
        >
          {notice.message}
        </div>
      )}

      {/* Summary cards */}
      {summary && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border bg-card p-4 shadow-xs">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Timer className="h-4 w-4" />
              {t("deviceBootPerformanceTab.avgBootTime")}{" "}
            </div>
            <p className="mt-2 text-2xl font-bold">
              {formatBootTime(summary.avgBootTimeSeconds)}
            </p>
          </div>
          <div className="rounded-lg border bg-card p-4 shadow-xs">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Zap className="h-4 w-4" />
              {t("deviceBootPerformanceTab.fastestBoot")}{" "}
            </div>
            <p className="mt-2 text-2xl font-bold">
              {formatBootTime(summary.fastestBootSeconds)}
            </p>
          </div>
          <div className="rounded-lg border bg-card p-4 shadow-xs">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <AlertTriangle className="h-4 w-4" />
              {t("deviceBootPerformanceTab.slowestBoot")}{" "}
            </div>
            <p className="mt-2 text-2xl font-bold">
              {formatBootTime(summary.slowestBootSeconds)}
            </p>
          </div>
          <div className="rounded-lg border bg-card p-4 shadow-xs">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Activity className="h-4 w-4" />
              {t("deviceBootPerformanceTab.bootsTracked")}{" "}
            </div>
            <p className="mt-2 text-2xl font-bold">{summary.totalBoots}</p>
          </div>
        </div>
      )}

      {/* Boot time trend chart */}
      <div className="rounded-lg border bg-card p-6 shadow-xs max-md:p-4">
        <h3 className="mb-4 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          {t("deviceBootPerformanceTab.bootTimeTrend")}
        </h3>
        <div className="h-72">
          <ResponsiveContainer width="100%" height="100%">
            {hasPhaseData ? (
              <AreaChart data={chartData}>
                <defs>
                  <linearGradient id="biosGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#f59e0b" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#f59e0b" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="osLoaderGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#3b82f6" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="desktopGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#22c55e" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#22c55e" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
                <XAxis
                  dataKey="bootTimestamp"
                  tickFormatter={formatTimestampShort}
                  tick={{ fontSize: 12 }}
                  className="text-muted-foreground"
                  interval="preserveStartEnd"
                />
                <YAxis
                  tick={{ fontSize: 12 }}
                  tickFormatter={(v) => `${v}s`}
                  className="text-muted-foreground"
                  width={50}
                />
                <Tooltip
                  wrapperClassName="chart-tooltip"
                  labelFormatter={(value) =>
                    formatTimestampFull(String(value), timezone)
                  }
                  formatter={(value, name) => [
                    formatBootTime(typeof value === "number" ? value : Number(value)),
                    name,
                  ]}
                />
                <Legend />
                <Area
                  type="monotone"
                  dataKey="biosSeconds"
                  stackId="phases"
                  stroke="#f59e0b"
                  fill="url(#biosGrad)"
                  name="BIOS"
                />
                <Area
                  type="monotone"
                  dataKey="osLoaderSeconds"
                  stackId="phases"
                  stroke="#3b82f6"
                  fill="url(#osLoaderGrad)"
                  name={t("deviceBootPerformanceTab.osLoader")}
                />
                <Area
                  type="monotone"
                  dataKey="desktopReadySeconds"
                  stackId="phases"
                  stroke="#22c55e"
                  fill="url(#desktopGrad)"
                  name={t("deviceBootPerformanceTab.desktopReady")}
                />
                <Line
                  type="monotone"
                  dataKey="totalBootSeconds"
                  stroke="#a855f7"
                  strokeWidth={2}
                  strokeDasharray="5 5"
                  dot={false}
                  name={t("deviceBootPerformanceTab.totalTime")}
                />
              </AreaChart>
            ) : (
              <LineChart data={chartData}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
                <XAxis
                  dataKey="bootTimestamp"
                  tickFormatter={formatTimestampShort}
                  tick={{ fontSize: 12 }}
                  className="text-muted-foreground"
                  interval="preserveStartEnd"
                />
                <YAxis
                  tick={{ fontSize: 12 }}
                  tickFormatter={(v) => `${v}s`}
                  className="text-muted-foreground"
                  width={50}
                />
                <Tooltip
                  wrapperClassName="chart-tooltip"
                  labelFormatter={(value) =>
                    formatTimestampFull(String(value), timezone)
                  }
                  formatter={(value) => [
                    formatBootTime(typeof value === "number" ? value : Number(value)),
                    t("recordWords.totalBootTime"),
                  ]}
                />
                <Legend />
                <Line
                  type="monotone"
                  dataKey="totalBootSeconds"
                  stroke="#a855f7"
                  strokeWidth={2}
                  dot={{ r: 3 }}
                  name={t("recordWords.totalBootTime")}
                />
              </LineChart>
            )}
          </ResponsiveContainer>
        </div>
      </div>

      {/* Startup items table (most recent boot) */}
      {boots[0]?.startupItems?.length > 0 && (
        <div className="rounded-lg border bg-card p-6 shadow-xs max-md:p-4">
          <h3 className="mb-4 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
            {t("deviceBootPerformanceTab.startupItemsLatestBoot")}{" "}
          </h3>
          <HistoryTable
            label={t("deviceBootPerformanceTab.startupItemsLatestBoot")}
            columns={startupColumns}
            rows={sortedStartupItems}
            getRowId={(item) => item.itemId}
            total={sortedStartupItems.length}
            sort={{ key: sortField, dir: sortDir }}
            onSort={(key) => handleSort(key as SortField)}
            onSortChange={(sort) => {
              setSortField((sort?.key ?? "impactScore") as SortField);
              setSortDir(sort?.dir ?? "desc");
            }}
            scrollBox="low"
            // Another list stands below this one: on a phone it keeps its box too.
            className="max-sm:max-h-96 max-sm:overflow-y-auto"
            testId="startup-items"
          />
        </div>
      )}

      {/* Boot history table */}
      <div className="rounded-lg border bg-card p-6 shadow-xs max-md:p-4">
        <h3 className="mb-4 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          {t("deviceBootPerformanceTab.bootHistory")}
        </h3>
        <HistoryTable
          label={t("deviceBootPerformanceTab.bootHistory")}
          columns={bootColumns}
          rows={boots}
          getRowId={(boot) => boot.id}
          total={boots.length}
          onRowClick={(id) => setExpandedBootId(expandedBootId === id ? null : id)}
          renderDetail={(boot) =>
            expandedBootId === boot.id && boot.startupItems?.length > 0 ? (
              <TopStartupItems items={boot.startupItems} />
            ) : null
          }
          testId="boot-history"
        />
      </div>
    </div>
  );
}

/** What an opened boot shows: the items that took the most of it. */
function TopStartupItems({ items }: { items: StartupItem[] }) {
  const { t } = useTranslation("devices");
  const topItems = [...items]
    .sort((a, b) => (b.impactScore ?? 0) - (a.impactScore ?? 0))
    .slice(0, 10);

  return (
    <div className="py-1.5 wrap-anywhere">
      <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {t("deviceBootPerformanceTab.top")} {topItems.length}{" "}
        {t("deviceBootPerformanceTab.startupItemsByImpact")}{" "}
      </p>
      <div className="grid gap-1">
        {topItems.map((item) => (
          <div
            key={item.itemId}
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-md bg-background px-3 py-1.5 text-xs"
          >
            <div className="flex items-center gap-3">
              <span className="font-medium">{item.name}</span>
              <span className="text-muted-foreground">
                {formatStartupType(item.type, t)}
              </span>
            </div>
            <div className="flex items-center gap-4 text-muted-foreground">
              {item.cpuTimeMs !== null && (
                <span>
                  {item.cpuTimeMs}
                  {t("deviceBootPerformanceTab.msCpu")}
                </span>
              )}
              {item.diskIoBytes !== null && (
                <span>{formatBytes(item.diskIoBytes)}</span>
              )}
              <span
                className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-xs font-semibold ${getImpactBadgeClass(item.impactScore)}`}
              >
                {item.impactScore ?? <MissingValue reason="notReported" />}
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
