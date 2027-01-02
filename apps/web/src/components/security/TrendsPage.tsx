import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useMemo, useState } from "react";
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
import { useChartWidth } from "@/hooks/usePrinting";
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
import { FilterSelect } from "../shared/FilterSelect";
import { useOrgStore } from "@/stores/orgStore";
import { replaceUrl } from "../../lib/replaceUrl";
import { parseHashGrammar, writeHashKeys } from "../../lib/hashParams";
import { useHashState } from "../../lib/useHashState";
import { chartDate } from "./chartDate";
import { scoreBand } from "./scoreBand";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import { useScopedSubtitle } from "./useScopedSubtitle";
import { useOrgScope } from "@/hooks/useOrgScope";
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
/** The compared organization's line, beside the parts of the score. */
const COMPARED = "compared";
/** Up to 90 days of readings of every organization: the server gives one query a minute (`requestStatementTimeout.ts`). */
const TRENDS_LIMIT_MS = 60_000;
async function readTrends(url: string, signal: AbortSignal, orgId?: string): Promise<TrendsData> {
  const json = await readBody<{ data?: TrendsData }>(await fetchWithAuth(url, { signal, ...(orgId ? { orgIdOverride: orgId } : {}) }));
  if (!json.data) throw new Error(`[TrendsPage] the answer of ${url} holds no data`);
  return json.data;
}
const PERIODS = ["7d", "30d", "90d"] as const;
type Period = (typeof PERIODS)[number];
export default function TrendsPage() {
  const { t } = useTranslation("security");
  const chartWidth = useChartWidth();
  const [address, setAddress] = useHashState<{ period: Period; compare: string }>({ period: "30d", compare: "" }, (hash) => {
    const { tab, params } = parseHashGrammar(hash, PERIODS);
    return { period: (tab as Period | null) ?? "30d", compare: params.compare?.[0] ?? "" };
  });
  const { period } = address;
  const choose = (next: { period: Period; compare: string }) => {
    setAddress(next);
    const hash = writeHashKeys(`#${next.period}`, { compare: next.compare ? [next.compare] : null }, PERIODS);
    replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
  };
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
  const subtitle = useScopedSubtitle(t("securityTrendsPage.scoreMovementOverTime"), t);
  const scope = useOrgScope();
  const url = `/security/trends?period=${period}`;
  // Another choice in the header is another trend.
  const { data, error, loading, reload } = useRead(
    `${scope.orgId ?? ""}|${url}`,
    (_key, signal) => readTrends(url, signal),
    { keepOnFailure: (data) => data.dataPoints.length > 0, timeoutMs: TRENDS_LIMIT_MS },
  );
  // With all organizations in view, one of them can be drawn beside their common line.
  const organizations = useOrgStore((s) => s.organizations);
  const comparable = scope.scope === "all" && organizations.length > 1;
  const compared = comparable ? organizations.find((org) => org.id === address.compare) ?? null : null;
  const comparison = useRead(
    compared ? `${compared.id}|${url}` : null,
    (_key, signal) => readTrends(url, signal, compared!.id),
    { timeoutMs: TRENDS_LIMIT_MS },
  );
  const comparedPoints = compared ? comparison.data?.dataPoints : undefined;
  const points = useMemo(() => {
    const days = new Map((data?.dataPoints ?? []).map((point) => [String(point.timestamp), point]));
    for (const { timestamp, overall } of comparedPoints ?? []) {
      if (overall !== undefined) days.set(String(timestamp), { ...(days.get(String(timestamp)) ?? { timestamp }), [COMPARED]: overall });
    }
    return [...days.values()].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
  }, [data, comparedPoints]);
  const refresh = () => {
    reload();
    if (compared) comparison.reload();
  };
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
          subtitle={subtitle}
        />
        <AccessDenied testId="security-trends-denied" />
      </div>
    );
  }
  return (
    <div className="space-y-6" data-testid="security-trends-page">
      <SecurityPageHeader
        title={t("securityTrendsPage.securityTrends")}
        subtitle={subtitle}
        loading={loading || (compared !== null && comparison.loading)}
        onRefresh={refresh}
      />

      <div className="flex gap-2">
        {PERIODS.map((p) => (
          <button
            key={p}
            type="button"
            aria-pressed={period === p}
            onClick={() => choose({ ...address, period: p })}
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
          variant={scoreBand(data.summary.current).variant}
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
              data-print={visibleLines.has(key) ? "keep" : undefined}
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
        {comparable && (
          <div className="mb-4 space-y-2">
            <span aria-hidden="true" className="mr-2 text-sm text-muted-foreground">{t("securityTrendsPage.compare.label")}</span>
            <FilterSelect
              label={t("securityTrendsPage.compare.label")}
              value={compared?.id ?? ""}
              onChange={(event) => choose({ period, compare: event.target.value })}
              className="max-w-full"
              data-testid="security-trends-compare"
            >
              <option value="">{t("securityTrendsPage.compare.nobody")}</option>
              {organizations.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
            </FilterSelect>
            {compared && comparison.error && (
              <ReadFailed
                variant="warning"
                message={t("securityTrendsPage.compare.failed", { name: compared.name })}
                onRetry={comparison.reload}
                retrying={comparison.loading}
                testId="security-trends-compare-error"
                retryTestId="security-trends-compare-retry"
              />
            )}
            {compared && comparedPoints?.length === 0 && (
              <p className="text-sm text-muted-foreground" data-testid="security-trends-compare-none">
                {t("securityTrendsPage.compare.noPoints", { name: compared.name })}
              </p>
            )}
          </div>
        )}
        <div className="h-96">
          <ResponsiveContainer width={chartWidth} height="100%">
            <LineChart data={points}>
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
                    isAnimationActive={false}
                    dataKey={key}
                    name={lineLabelMap[key]}
                    stroke={color}
                    strokeWidth={key === "overall" ? 2.5 : 1.5}
                    dot={false}
                  />
                ) : null,
              )}
              {compared && comparedPoints && (
                <Line
                  type="monotone"
                  isAnimationActive={false}
                  dataKey={COMPARED}
                  name={t("securityTrendsPage.compare.line", { name: compared.name })}
                  stroke="#64748b"
                  strokeWidth={2.5}
                  strokeDasharray="6 4"
                  dot={false}
                  connectNulls
                />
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
