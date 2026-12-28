import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useState } from "react";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Minus, TrendingDown, TrendingUp } from "lucide-react";
import { cn } from "@/lib/utils";
import { fetchWithAuth } from "@/stores/auth";
import {
  AccessDenied,
  EmptyState,
  LoadErrorState,
  LoadingState,
  StateRegion,
  readBody,
  useRead,
} from "../shared/states";
import ReadFailed from "../shared/ReadFailed";
import { replaceUrl } from "../../lib/replaceUrl";
import { useHashTab } from "../../lib/useHashState";
import { chartDate } from "./chartDate";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import { trendLabel } from "./securityLabels";
type TrendSummary = {
  current: number;
  previous: number;
  change: number;
  trend: "improving" | "declining" | "stable";
};
type TrendsData = {
  period: string;
  dataPoints: Array<Record<string, string | number>>;
  summary: TrendSummary;
};
const lineColors: Record<string, string> = {
  overall: "#22c55e",
  antivirus: "#3b82f6",
  firewall: "#06b6d4",
  encryption: "#8b5cf6",
  password_policy: "#f59e0b",
  admin_accounts: "#ef4444",
  patch_compliance: "#ec4899",
  vulnerability_management: "#f97316",
};
const lineDotClasses: Record<string, string> = {
  overall: "bg-green-500",
  antivirus: "bg-blue-500",
  firewall: "bg-cyan-500",
  encryption: "bg-violet-500",
  password_policy: "bg-amber-500",
  admin_accounts: "bg-red-500",
  patch_compliance: "bg-pink-500",
  vulnerability_management: "bg-orange-500",
};
const trendIcon = { improving: TrendingUp, declining: TrendingDown, stable: Minus };
const PERIODS = ["7d", "30d", "90d"] as const;
type Period = (typeof PERIODS)[number];
export default function TrendsPage() {
  const { t } = useTranslation("security");
  const [period, setPeriod] = useHashTab<Period>(PERIODS, "30d");
  const [visibleLines, setVisibleLines] = useState<Set<string>>(
    new Set(["overall", "antivirus", "firewall", "encryption"]),
  );
  const lineLabelMap: Record<string, string> = {
    overall: t("securityTrendsPage.overall"),
    antivirus: t("securityTrendsPage.antivirus"),
    firewall: t("securityTrendsPage.firewall"),
    encryption: t("securityTrendsPage.encryption"),
    password_policy: t("securityTrendsPage.passwordPolicy"),
    admin_accounts: t("securityTrendsPage.adminAccounts"),
    patch_compliance: t("securityTrendsPage.patchCompliance"),
    vulnerability_management: t("securityTrendsPage.vulnMgmt"),
  };
  const { data, error, loading, reload } = useRead(
    `/security/trends?period=${period}`,
    async (url, signal) => {
      const json = await readBody<{ data?: TrendsData }>(await fetchWithAuth(url, { signal }));
      if (!json.data) throw new Error(`[TrendsPage] the answer of ${url} holds no data`);
      return json.data;
    },
    { keepOnFailure: (data) => data.dataPoints.length > 0 },
  );
  const toggleLine = (key: string) => {
    setVisibleLines((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        if (next.size > 1) next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };
  // The same read would be refused again, so there is no Retry (#2429).
  if (error?.kind === "forbidden") {
    return (
      <div className="space-y-6">
        <SecurityPageHeader
          title={t("securityTrendsPage.securityTrends")}
          subtitle={t("securityTrendsPage.scoreMovementOverTime")}
        />
        <AccessDenied testId="security-trends-denied" />
      </div>
    );
  }
  return (
    <div className="space-y-6" data-testid="security-trends-page">
      <SecurityPageHeader
        title={t("securityTrendsPage.securityTrends")}
        subtitle={t("securityTrendsPage.scoreMovementOverTime")}
        loading={loading}
        onRefresh={reload}
      />

      <div className="flex gap-2">
        {PERIODS.map((p) => (
          <button
            key={p}
            type="button"
            aria-pressed={period === p}
            onClick={() => {
              setPeriod(p);
              replaceUrl(`${window.location.pathname}${window.location.search}#${p}`);
            }}
            className={cn(
              "rounded-md border px-3 py-1.5 text-sm font-medium",
              period === p
                ? "bg-primary text-primary-foreground"
                : "bg-background hover:bg-muted",
            )}
          >
            {p === "7d"
              ? t("securityTrendsPage.value7Days")
              : p === "30d"
                ? t("securityTrendsPage.value30Days")
                : t("securityTrendsPage.value90Days")}
          </button>
        ))}
      </div>

      <StateRegion label={t("securityTrendsPage.securityTrends")} className="space-y-6">
        {data !== null && error && (
          <ReadFailed
            variant="warning"
            message={t("common:stateParts.error.refreshFailed")}
            onRetry={reload}
            retrying={loading}
            testId="security-trends-stale"
            retryTestId="security-trends-stale-retry"
          />
        )}
        {data === null && error ? (
          <LoadErrorState
            error={error}
            onRetry={reload}
            title={t("securityTrendsPage.unableToLoadTrendsData")}
            testId="security-trends-error"
          />
        ) : data === null ? (
          <LoadingState layout="cards" testId="security-trends-loading" />
        ) : data.dataPoints.length === 0 ? (
          <EmptyState
            title={t("securityTrendsPage.notMeasuredTitle")}
            description={t("securityTrendsPage.notMeasuredDescription")}
            testId="security-trends-not-measured"
          />
        ) : (
          <>
      <div className="grid gap-4 sm:grid-cols-4">
        <SecurityStatCard
          icon={trendIcon[data.summary.trend] ?? Minus}
          testId="security-trends-current-score"
          label={t("securityTrendsPage.currentScore")}
          value={data.summary.current}
          variant={
            data.summary.current >= 80
              ? "success"
              : data.summary.current >= 60
                ? "warning"
                : "danger"
          }
        />
        <SecurityStatCard
          icon={trendIcon[data.summary.trend] ?? Minus}
          label={t("securityTrendsPage.previousScore")}
          value={data.summary.previous}
        />
        <SecurityStatCard
          icon={trendIcon[data.summary.trend] ?? Minus}
          label={t("securityTrendsPage.change")}
          value={`${data.summary.change >= 0 ? "+" : ""}${data.summary.change}`}
          variant={
            data.summary.change > 0
              ? "success"
              : data.summary.change < 0
                ? "danger"
                : "default"
          }
        />
        <SecurityStatCard
          icon={trendIcon[data.summary.trend] ?? Minus}
          label={t("securityTrendsPage.trend")}
          value={trendLabel(data.summary.trend, t)}
          variant={
            data.summary.trend === "improving"
              ? "success"
              : data.summary.trend === "declining"
                ? "danger"
                : "default"
          }
        />
      </div>

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="mb-4 flex flex-wrap gap-2">
          {Object.entries(lineLabelMap).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => toggleLine(key)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition",
                visibleLines.has(key)
                  ? "border-transparent bg-muted text-foreground"
                  : "border-muted text-muted-foreground opacity-50",
              )}
            >
              <span
                className={cn(
                  "h-2.5 w-2.5 rounded-full",
                  lineDotClasses[key] ?? "bg-muted",
                )}
              />
              {label}
            </button>
          ))}
        </div>
        <div className="h-96">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data.dataPoints}>
              <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
              <XAxis
                dataKey="timestamp"
                tickFormatter={chartDate}
                tick={{ fontSize: 10 }}
                className="text-muted-foreground"
              />
              <YAxis
                domain={[0, 100]}
                tick={{ fontSize: 10 }}
                className="text-muted-foreground"
              />
              <Tooltip wrapperClassName="chart-tooltip" labelFormatter={chartDate} />
              <Legend />
              {Object.entries(lineColors).map(([key, color]) =>
                visibleLines.has(key) ? (
                  <Line
                    key={key}
                    type="monotone"
                    dataKey={key}
                    name={lineLabelMap[key]}
                    stroke={color}
                    strokeWidth={key === "overall" ? 2.5 : 1.5}
                    dot={false}
                  />
                ) : null,
              )}
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>
          </>
        )}
      </StateRegion>
    </div>
  );
}
