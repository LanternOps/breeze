import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { ShieldCheck, Target, Users } from "lucide-react";
import { cn, formatNumber, widthPercentClass } from "@/lib/utils";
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
import { MissingValue } from "../shared/states/MissingValue";
import { scoreStatusLabel, securityFactorLabel } from "./securityLabels";
import ReadFailed from "../shared/ReadFailed";
import { ENTITY_LINK_CLASS } from "../shared/EntityLink";
import { claimSamePageHashClick } from "../../lib/samePageHashClick";
import { POSTURE_DEVICES_MAX, securityPartPage } from "./securityPosture";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import { useScopedSubtitle } from "./useScopedSubtitle";
import { useOrgStore } from "@/stores/orgStore";
type ScoreComponent = {
  category: string;
  label: string;
  /** Null when no device sent a reading of this part. */
  score: number | null;
  weight: number;
  status: string;
  affectedDevices: number;
  /** Devices whose readings do not decide this part; none of them is affected. */
  noDataDevices?: number;
  totalDevices: number;
};
type ScoreBreakdown = {
  /** Null, with the grade, when no device was measured. */
  overallScore: number | null;
  grade: string | null;
  devicesAudited: number;
  components: ScoreComponent[];
};
const statusBadge: Record<string, string> = {
  good: "bg-success/15 text-success-ink border-success/30",
  warning: "bg-warning/15 text-warning-ink border-warning/30",
  critical: "bg-destructive/15 text-destructive-ink border-destructive/30",
  no_data: "bg-muted text-muted-foreground border-border",
};
/** The bar has the colour of the badge beside it: both show the part's state. */
const statusBar: Record<string, string> = { good: "bg-emerald-500", warning: "bg-amber-500", critical: "bg-red-500" };
export default function ScoreDetailPage() {
  const { t } = useTranslation("security");
  const subtitle = useScopedSubtitle(t("securityScoreDetailPage.scoreBreakdownByCategory"), t);
  // Another choice in the header is another score.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const { data, error, loading, reload } = useRead(
    `${currentOrgId ?? ""}|score`,
    async (_key, signal) => {
      const url = "/security/score-breakdown";
      const json = await readBody<{ data?: ScoreBreakdown }>(await fetchWithAuth(url, { signal }));
      if (!json.data) throw new Error(`[ScoreDetailPage] the answer of ${url} holds no data`);
      return json.data;
    },
    { keepOnFailure: (data) => data.devicesAudited > 0 },
  );
  // The same read would be refused again, so there is no Retry (#2429).
  if (error?.kind === "forbidden") {
    return (
      <div className="space-y-6">
        <SecurityPageHeader
          title={t("securityScoreDetailPage.securityScore")}
          subtitle={subtitle}
        />
        <AccessDenied testId="security-score-detail-denied" />
      </div>
    );
  }
  return (
    <div className="space-y-6" data-testid="security-score-page">
      <SecurityPageHeader
        title={t("securityScoreDetailPage.securityScore")}
        subtitle={subtitle}
        loading={loading}
        onRefresh={reload}
      />

      <StateRegion label={t("securityScoreDetailPage.securityScore")} className="space-y-6">
        {data !== null && error && (
          <ReadFailed
            variant="warning"
            message={t("common:stateParts.error.refreshFailed")}
            onRetry={reload}
            retrying={loading}
            testId="security-score-stale"
            retryTestId="security-score-stale-retry"
          />
        )}
        {data === null && error ? (
          <LoadErrorState
            error={error}
            onRetry={reload}
            title={t("securityScoreDetailPage.unableToLoadScoreData")}
            testId="security-score-error"
          />
        ) : data === null ? (
          <LoadingState layout="cards" testId="security-score-loading" />
        ) : data.devicesAudited === 0 || data.overallScore === null || data.grade === null ? (
          <EmptyState
            title={t("securityScoreDetailPage.notMeasuredTitle")}
            description={t("securityScoreDetailPage.notMeasuredDescription")}
            testId="security-score-not-measured"
          />
        ) : (
          <>
      <div className="grid gap-4 sm:grid-cols-3">
        <SecurityStatCard
          icon={ShieldCheck}
          testId="security-score-overall"
          label={t("securityScoreDetailPage.overallScore")}
          value={`${data.overallScore}/100`}
          variant={
            data.overallScore >= 80
              ? "success"
              : data.overallScore >= 60
                ? "warning"
                : "danger"
          }
        />
        <SecurityStatCard
          icon={Target}
          testId="security-score-grade"
          label={t("securityScoreDetailPage.grade")}
          value={data.grade}
          variant={
            [
              t("securityScoreDetailPage.a"),
              t("securityScoreDetailPage.a2"),
              t("securityScoreDetailPage.a3"),
              t("securityScoreDetailPage.b"),
              t("securityScoreDetailPage.b2"),
              t("securityScoreDetailPage.b3"),
            ].includes(data.grade)
              ? "success"
              : [
                    t("securityScoreDetailPage.c"),
                    t("securityScoreDetailPage.c2"),
                    t("securityScoreDetailPage.c3"),
                  ].includes(data.grade)
                ? "warning"
                : "danger"
          }
        />
        <SecurityStatCard
          icon={Users}
          testId="security-score-devices-audited"
          label={t("securityScoreDetailPage.devicesAudited")}
          value={formatNumber(data.devicesAudited)}
        />
      </div>

      {data.devicesAudited >= POSTURE_DEVICES_MAX && (
        <p className="text-sm text-muted-foreground" data-testid="security-score-capped">
          {t("securitySecurityDashboard.postureCapped", { limit: formatNumber(POSTURE_DEVICES_MAX) })}
        </p>
      )}

      <div className="rounded-lg border bg-card shadow-xs">
        <div className="overflow-x-auto rounded-lg">
          <table className="min-w-full divide-y">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">
                  {t("securityScoreDetailPage.category")}
                </th>
                <th className="px-4 py-3">
                  {t("securityScoreDetailPage.score")}
                </th>
                <th className="px-4 py-3 text-center">
                  {t("securityScoreDetailPage.weight")}
                </th>
                <th className="px-4 py-3 text-center">
                  {t("securityScoreDetailPage.weighted")}
                </th>
                <th className="px-4 py-3 text-center">
                  {t("securityScoreDetailPage.status")}
                </th>
                <th className="px-4 py-3 text-right">
                  {t("securityScoreDetailPage.affected")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {data.components.map((comp) => (
                <tr
                  key={comp.category}
                  className="transition hover:bg-muted/40"
                >
                  <td className="px-4 py-3 text-sm font-medium">
                    {securityPartPage(comp.category) ? (
                      <a href={securityPartPage(comp.category)} onClick={(event) => claimSamePageHashClick(event)} className={ENTITY_LINK_CLASS}>
                        {securityFactorLabel(comp.category, t)}
                      </a>
                    ) : (
                      securityFactorLabel(comp.category, t)
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {comp.score === null ? (
                      <MissingValue reason="notReported" />
                    ) : (
                    <div className="flex items-center gap-3">
                      <div className="h-2 w-24 rounded-full bg-muted">
                        <div
                          className={cn(
                            "h-2 rounded-full",
                            statusBar[comp.status] ?? statusBar.warning,
                            widthPercentClass(comp.score),
                          )}
                        />
                      </div>
                      <span className="text-sm font-medium">{comp.score}%</span>
                    </div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-center text-sm text-muted-foreground">
                    {comp.weight}%
                  </td>
                  <td className="px-4 py-3 text-center text-sm font-medium">
                    {comp.score === null ? <MissingValue reason="notReported" /> : Math.round((comp.score * comp.weight) / 100)}
                  </td>
                  <td className="px-4 py-3 text-center">
                    <span
                      className={cn(
                        "inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold",
                        statusBadge[comp.status] ?? statusBadge.warning,
                      )}
                    >
                      {scoreStatusLabel(comp.status, t)}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right text-sm">
                    {comp.affectedDevices > 0 ? (
                      <span className="text-warning-ink">
                        {comp.affectedDevices}/{comp.totalDevices}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">
                        0/{comp.totalDevices}
                      </span>
                    )}
                    {(comp.noDataDevices ?? 0) > 0 && (
                      <p className="text-xs text-muted-foreground" data-testid={`security-score-no-data-${comp.category}`}>
                        {t("securityScoreDetailPage.noData", {
                          count: comp.noDataDevices,
                          countLabel: formatNumber(comp.noDataDevices!),
                        })}
                      </p>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
          </>
        )}
      </StateRegion>
    </div>
  );
}
