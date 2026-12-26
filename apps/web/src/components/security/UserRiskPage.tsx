import { useTranslation } from "react-i18next";
import MaturityBadge from '../shared/MaturityBadge';
import "@/lib/i18n";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldAlert,
  UserCheck,
  XCircle,
} from "lucide-react";
import { runAction, handleActionError } from "../../lib/runAction";
import {
  errorKindOf,
  HttpError,
  type LoadErrorKind,
} from "../../lib/httpError";
import AccessDenied from "../shared/AccessDenied";
import { MissingValue } from "../shared/states/MissingValue";
import { showToast } from "../shared/Toast";
import { fetchWithAuth } from "../../stores/auth";
import { useMlFeatureFlags } from "../../hooks/useMlFeatureFlags";
import { formatDateTime } from "@/lib/dateTimeFormat";
type UserRiskScore = {
  orgId: string;
  userId: string;
  userName: string;
  userEmail: string;
  score: number;
  trendDirection: "up" | "down" | "stable" | null;
  calculatedAt: string;
  factors: Record<string, number>;
};
type UserRiskEvent = {
  id: string;
  eventType: string;
  severity: string | null;
  scoreImpact: number;
  description: string;
  occurredAt: string;
};
type UserRiskDetail = {
  user: {
    id: string;
    name: string;
    email: string;
  };
  latestScore: {
    score: number;
    severity: "low" | "medium" | "high" | "critical";
    factors: Record<string, number>;
    calculatedAt: string;
  };
  recentEvents: UserRiskEvent[];
};
type FeedbackOutcome = "true_positive" | "false_positive";
/** The settled detail answer, with the person it is for. */
type LoadedDetail = {
  person: string;
  detail: UserRiskDetail | null;
  error: string | null;
  errorKind: LoadErrorKind;
};
const personKey = (person: { orgId: string; userId: string }): string =>
  `${person.orgId}:${person.userId}`;
type Evaluation = {
  windowDays: number;
  totalLabels: number;
  truePositives: number;
  falsePositives: number;
  precision: number | null;
  trainingAssigned: number;
  trainingCompleted: number;
  trainingCompletionRate: number | null;
  riskSignals: number;
  usersWithRiskSignals: number;
  repeatSignalUsers: number;
  repeatSignalRate: number | null;
};
const scoreTextClass = (score: number): string => {
  if (score >= 85) return "text-destructive-ink";
  if (score >= 70) return "text-orange-800 dark:text-orange-300";
  if (score >= 50) return "text-warning-ink";
  return "text-success-ink";
};
const scoreBarClass = (score: number): string => {
  if (score >= 85) return "bg-red-500";
  if (score >= 70) return "bg-orange-500";
  if (score >= 50) return "bg-amber-500";
  return "bg-emerald-500";
};
// Risk-factor (driver) bars represent how much a factor *contributes* to risk,
// so they use a warm risk palette and never green — a low contribution is still
// risk, not "good" (which an emerald bar would imply on a high-risk user).
const driverBarClass = (value: number): string => {
  if (value >= 25) return "bg-red-500";
  if (value >= 15) return "bg-orange-500";
  return "bg-amber-500";
};
const severityClass = (severity: string | null): string => {
  if (severity === "critical")
    return "border-destructive/40 bg-destructive/10 text-destructive-ink";
  if (severity === "high")
    return "border-orange-500/40 bg-orange-500/10 text-orange-800 dark:text-orange-300";
  if (severity === "medium")
    return "border-warning/40 bg-warning/10 text-warning-ink";
  return "border-primary/40 bg-primary/10 text-primary-ink";
};
const formatPercent = (value: number | null): string =>
  value === null ? "n/a" : `${Math.round(value * 100)}%`;
const formatDate = (value: string): string => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDateTime(date, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};
// Factor keys the scorer emits (apps/api userRiskScoring.ts). Each has a label +
// description under securityUserRiskPage.factors.<key>; anything else falls back
// to the humanised key below.
const KNOWN_FACTORS = new Set([
  "mfaRisk",
  "authFailureRisk",
  "sessionAnomalyRisk",
  "threatExposureRisk",
  "softwareViolationRisk",
  "deviceSecurityRisk",
  "staleAccessRisk",
  "recentImpactRisk",
]);
const formatFactor = (value: string): string =>
  value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .toLowerCase();
export default function UserRiskPage() {
  const { t } = useTranslation("security");
  const mlFlags = useMlFeatureFlags();
  const [scores, setScores] = useState<UserRiskScore[]>([]);
  const [loadedDetail, setLoadedDetail] = useState<LoadedDetail | null>(null);
  const [evaluation, setEvaluation] = useState<Evaluation | null>(null);
  const [selected, setSelected] = useState<UserRiskScore | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<LoadErrorKind>("none");
  const [detailReloadKey, setDetailReloadKey] = useState(0);
  // Saves in flight, by person: one person's save must not spin on another's.
  const [labelingBy, setLabelingBy] = useState<Record<string, FeedbackOutcome>>(
    {},
  );
  const selectedKey = selected ? personKey(selected) : null;
  // Only the selected person's own answer is ever read, so an earlier person's
  // detail or error is off the screen in the same render that selects the next.
  const current = loadedDetail?.person === selectedKey ? loadedDetail : null;
  const detail = current?.detail ?? null;
  const detailError = current?.error ?? null;
  const detailErrorKind = current?.errorKind ?? "none";
  const detailLoading = selected !== null && current === null;
  const labeling = (selectedKey && labelingBy[selectedKey]) || null;
  const userRiskDisabled = mlFlags.isDisabled("ml.user_risk_v0.enabled");
  const [refreshing, setRefreshing] = useState(false);
  // `background` refreshes (after a label save) keep the current data on screen
  // and show an inline spinner instead of swapping in the full-page one (#9684).
  const loadScores = useCallback(async (background = false) => {
    if (!mlFlags.loaded || userRiskDisabled) {
      setLoading(false);
      return;
    }
    if (background) setRefreshing(true);
    else setLoading(true);
    setError(null);
    setErrorKind("none");
    try {
      const [scoresResponse, evaluationResponse] = await Promise.all([
        fetchWithAuth("/user-risk/scores?limit=25&minScore=50"),
        fetchWithAuth("/user-risk/evaluation?days=30"),
      ]);
      // A 403 must survive the throw as an HttpError so the render can show a
      // permissions message instead of a Retry that can never succeed (#2429).
      // Every other status keeps its existing user-facing copy.
      if (!scoresResponse.ok) {
        if (scoresResponse.status === 403)
          throw new HttpError(scoresResponse.status, scoresResponse.statusText);
        throw new Error(t("securityUserRiskPage.failedToLoadUserRiskScores"));
      }
      if (!evaluationResponse.ok) {
        if (evaluationResponse.status === 403)
          throw new HttpError(
            evaluationResponse.status,
            evaluationResponse.statusText,
          );
        throw new Error(
          t("securityUserRiskPage.failedToLoadUserRiskEvaluation"),
        );
      }
      const scoresJson = await scoresResponse.json();
      const evaluationJson = await evaluationResponse.json();
      const rows = Array.isArray(scoresJson?.data)
        ? (scoresJson.data as UserRiskScore[])
        : [];
      setScores(rows);
      setEvaluation(evaluationJson?.data ?? null);
      setSelected((current) => current ?? rows[0] ?? null);
    } catch (err) {
      // Log on BOTH paths. A 'denied' render swallows the error object (the
      // AccessDenied panel supplies its own copy), so without this a 403 caused
      // by a bug — a bad orgId in the query, a mis-scoped token — would leave no
      // artifact anywhere to debug from. (#2429)
      console.error("[UserRiskPage] failed to load user risk scores:", err);
      const kind = errorKindOf(err);
      // A failed background refresh must not discard the data already on screen;
      // surface it as a toast instead of the full-page error panel (#9684).
      if (background && kind === "other") {
        showToast({
          type: "error",
          message:
            err instanceof Error
              ? err.message
              : t("securityUserRiskPage.failedToLoadUserRisk"),
        });
        return;
      }
      setErrorKind(kind);
      // 'denied' renders AccessDenied, which supplies its own copy.
      if (kind === "other")
        setError(
          err instanceof Error
            ? err.message
            : t("securityUserRiskPage.failedToLoadUserRisk"),
        );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [mlFlags.loaded, userRiskDisabled]);
  useEffect(() => {
    if (!mlFlags.loaded) return;
    if (userRiskDisabled) {
      setScores([]);
      setEvaluation(null);
      setSelected(null);
      setError(null);
      setErrorKind("none");
      setLoading(false);
      return;
    }
    void loadScores();
  }, [loadScores, mlFlags.loaded, userRiskDisabled]);
  useEffect(() => {
    setLoadedDetail(null);
    if (userRiskDisabled || !selected) return;
    const person = personKey(selected);
    let active = true;
    fetchWithAuth(`/user-risk/users/${selected.userId}?orgId=${selected.orgId}`)
      .then(async (response) => {
        if (!response.ok) {
          // A 403 must survive the throw as an HttpError so the render can show
          // a permissions message instead of a Retry that can never succeed
          // (#2429). Every other status keeps its existing copy.
          if (response.status === 403)
            throw new HttpError(response.status, response.statusText);
          throw new Error(t("securityUserRiskPage.failedToLoadUserRiskDetail"));
        }
        const json = await response.json();
        // An answer with no record in it was not read; it is not "no evidence".
        if (!json?.data)
          throw new Error(t("securityUserRiskPage.failedToLoadUserRiskDetail"));
        if (active)
          setLoadedDetail({
            person,
            detail: json.data,
            error: null,
            errorKind: "none",
          });
      })
      .catch((err) => {
        // Logged unconditionally — see the note in loadScores: the 'denied'
        // branch discards the error object, so this is the only artifact.
        console.error("[UserRiskPage] failed to load user risk detail:", err);
        if (active) {
          const kind = errorKindOf(err);
          setLoadedDetail({
            person,
            detail: null,
            // 'denied' renders AccessDenied, which supplies its own copy.
            error:
              kind !== "other"
                ? null
                : err instanceof Error
                  ? err.message
                  : t("securityUserRiskPage.failedToLoadUserRiskDetail"),
            errorKind: kind,
          });
        }
      });
    return () => {
      active = false;
    };
  }, [selected, userRiskDisabled, detailReloadKey]);
  const factors = useMemo(
    () =>
      Object.entries(detail?.latestScore.factors ?? selected?.factors ?? {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5),
    [detail?.latestScore.factors, selected?.factors],
  );
  async function submitLabel(outcome: FeedbackOutcome) {
    if (!selected) return;
    const person = personKey(selected);
    setLabelingBy((saves) => ({ ...saves, [person]: outcome }));
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/user-risk/users/${selected.userId}/feedback`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              orgId: selected.orgId,
              outcome,
              score: selected.score,
            }),
          }),
        errorFallback: t("securityUserRiskPage.couldNotSaveUserRiskFeedback"),
        successMessage:
          outcome === "true_positive"
            ? t("securityUserRiskPage.truePositiveLabelSaved", {
                name: selected.userName,
              })
            : t("securityUserRiskPage.falsePositiveLabelSaved", {
                name: selected.userName,
              }),
      });
      await loadScores(true);
    } catch (err) {
      handleActionError(
        err,
        t("securityUserRiskPage.couldNotSaveUserRiskFeedback"),
      );
    } finally {
      setLabelingBy(({ [person]: _done, ...rest }) => rest);
    }
  }
  if (loading) {
    return (
      <div
        className="flex u-min-h-px-420 items-center justify-center"
        data-testid="user-risk-loading"
      >
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (userRiskDisabled) {
    return (
      <div className="space-y-5" data-testid="user-risk-page">
        <header>
          <h1 className="text-2xl font-semibold tracking-normal">
            {t("securityUserRiskPage.userRisk")} <MaturityBadge feature="user_risk" />
          </h1>
          <p className="text-sm text-muted-foreground">
            {t("securityUserRiskPage.reviewUserRiskScoresEvidenceAnd")}
          </p>
        </header>
        <section
          className="rounded-lg border bg-card p-6"
          data-testid="user-risk-disabled"
        >
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 h-5 w-5 text-muted-foreground" />
            <div>
              <h2 className="text-sm font-semibold">
                {t("securityUserRiskPage.userRiskScoringIsDisabledForThis")}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {t(
                  "securityUserRiskPage.scoresEvidenceAndLabelsWillAppearHere",
                )}
              </p>
            </div>
          </div>
        </section>
      </div>
    );
  }
  // A 403 is terminal for this user — the permission gate will deny a retry too,
  // so show the access-denied panel (no Retry button) instead of the transient
  // failure banner below (#2429).
  if (errorKind === "denied") {
    return <AccessDenied testId="user-risk-denied" />;
  }
  if (error) {
    return (
      <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-5 text-sm text-destructive-ink">
        <div className="flex items-center gap-2">
          <AlertTriangle className="h-4 w-4" />
          <span>{error}</span>
        </div>
        <button
          type="button"
          onClick={() => void loadScores()}
          className="mt-4 inline-flex items-center gap-2 rounded-md border px-3 py-2 text-xs font-medium"
        >
          <RefreshCw className="h-4 w-4" />
          {t("securityUserRiskPage.retry")}
        </button>
      </div>
    );
  }
  return (
    <div className="space-y-5" data-testid="user-risk-page">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-normal">
            {t("securityUserRiskPage.userRisk")} <MaturityBadge feature="user_risk" />
          </h1>
          <p className="text-sm text-muted-foreground">
            {t("securityUserRiskPage.reviewUserRiskScoresEvidenceAnd")}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {refreshing && (
            <Loader2
              className="h-4 w-4 animate-spin text-muted-foreground"
              data-testid="user-risk-refreshing"
              aria-label={t("securityUserRiskPage.refreshing")}
            />
          )}
          <button
            type="button"
            onClick={() => void loadScores(true)}
            className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted"
          >
            <RefreshCw className="h-4 w-4" />
            {t("securityUserRiskPage.refresh")}
          </button>
        </div>
      </header>

      <section className="grid gap-3 md:grid-cols-4">
        <MetricCard
          label={t("securityUserRiskPage.precision")}
          value={formatPercent(evaluation?.precision ?? null)}
        />
        <MetricCard
          label={t("securityUserRiskPage.labels")}
          value={`${evaluation?.totalLabels ?? 0}`}
        />
        <MetricCard
          label={t("securityUserRiskPage.trainingCompletion")}
          value={formatPercent(evaluation?.trainingCompletionRate ?? null)}
        />
        <MetricCard
          label={t("securityUserRiskPage.repeatSignalUsers")}
          value={`${evaluation?.repeatSignalUsers ?? 0}`}
        />
      </section>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.35fr)]">
        <section className="rounded-lg border bg-card">
          <div className="border-b p-4">
            <h2 className="text-sm font-semibold">
              {t("securityUserRiskPage.atRiskUsers")}
            </h2>
          </div>
          <div className="max-h-[620px] divide-y overflow-y-auto">
            {scores.length === 0 ? (
              <div className="p-5 text-sm text-muted-foreground">
                {t("securityUserRiskPage.noUsersAreAboveTheCurrentRisk")}
              </div>
            ) : (
              scores.map((score) => (
                <button
                  key={`${score.orgId}:${score.userId}`}
                  type="button"
                  onClick={() => setSelected(score)}
                  className={`block w-full p-4 text-left hover:bg-muted/60 ${selected?.userId === score.userId && selected.orgId === score.orgId ? "bg-muted" : ""}`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">
                        {score.userName}
                      </div>
                      <div className="truncate text-xs text-muted-foreground">
                        {score.userEmail}
                      </div>
                    </div>
                    <div
                      className={`text-xl font-semibold ${scoreTextClass(score.score)}`}
                    >
                      {score.score}
                    </div>
                  </div>
                  <div className="mt-3 h-2 rounded-full bg-muted">
                    <div
                      className={`h-2 rounded-full ${scoreBarClass(score.score)}`}
                      style={{ width: `${score.score}%` }}
                    />
                  </div>
                </button>
              ))
            )}
          </div>
        </section>

        <section className="rounded-lg border bg-card">
          {!selected ? (
            <div className="p-6 text-sm text-muted-foreground">
              {t("securityUserRiskPage.selectAUserToInspectRiskEvidence")}
            </div>
          ) : (
            <div className="space-y-5 p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <ShieldAlert className="h-5 w-5 text-orange-600" />
                    <h2 className="text-lg font-semibold">
                      {detail?.user.name ?? selected.userName}
                    </h2>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {detail?.user.email ?? selected.userEmail}
                  </p>
                </div>
                <span
                  className={`rounded-full border px-2.5 py-1 text-xs font-medium ${severityClass(detail?.latestScore.severity ?? null)}`}
                >
                  {detail?.latestScore.severity ?? "score"}{" "}
                  {detail?.latestScore.score ?? selected.score}
                </span>
              </div>

              {/* A 403 on the detail fetch is terminal — reloading it would 403
                  again, so no Retry is offered on that path (#2429). */}
              {detailErrorKind === "denied" ? (
                <AccessDenied testId="user-risk-detail-denied" />
              ) : detailError ? (
                <div
                  className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive-ink"
                  data-testid="user-risk-detail-error"
                >
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4" />
                    <span>{detailError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setDetailReloadKey((key) => key + 1)}
                    className="mt-3 inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted"
                  >
                    <RefreshCw className="h-4 w-4" />
                    {t("securityUserRiskPage.retry")}
                  </button>
                </div>
              ) : null}

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void submitLabel("true_positive")}
                  disabled={!detail || labeling !== null}
                  className="inline-flex items-center gap-2 rounded-md border border-success/40 px-3 py-2 text-sm font-medium text-success-ink hover:bg-success/10 disabled:opacity-60"
                >
                  {labeling === "true_positive" ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-4 w-4" />
                  )}
                  {t("securityUserRiskPage.truePositive")}
                </button>
                <button
                  type="button"
                  onClick={() => void submitLabel("false_positive")}
                  disabled={!detail || labeling !== null}
                  className="inline-flex items-center gap-2 rounded-md border border-slate-400/50 px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-60"
                >
                  {labeling === "false_positive" ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <XCircle className="h-4 w-4" />
                  )}
                  {t("securityUserRiskPage.falsePositive")}
                </button>
              </div>

              <div>
                <h3 className="mb-3 text-sm font-semibold">
                  {t("securityUserRiskPage.topDrivers")}
                </h3>
                <div className="space-y-3">
                  {factors.map(([factor, value]) => (
                    <div key={factor}>
                      <div className="mb-1 flex items-center justify-between gap-3 text-xs">
                        <span
                          className={
                            KNOWN_FACTORS.has(factor)
                              ? "font-medium"
                              : "capitalize text-muted-foreground"
                          }
                        >
                          {KNOWN_FACTORS.has(factor)
                            ? t(/* i18n-dynamic */ `securityUserRiskPage.factors.${factor}.label`)
                            : formatFactor(factor)}
                        </span>
                        <span className="font-medium">{value}</span>
                      </div>
                      {KNOWN_FACTORS.has(factor) && (
                        <p className="mb-1 text-xs text-muted-foreground">
                          {t(/* i18n-dynamic */ `securityUserRiskPage.factors.${factor}.description`)}
                        </p>
                      )}
                      <div className="h-2 rounded-full bg-muted">
                        <div
                          className={`h-2 rounded-full ${driverBarClass(value)}`}
                          style={{ width: `${value}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <h3 className="mb-3 text-sm font-semibold">
                  {t("securityUserRiskPage.recentEvidence")}
                </h3>
                {detailLoading ? (
                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("securityUserRiskPage.loadingEvidence")}
                  </div>
                ) : detail?.recentEvents?.length ? (
                  <div className="space-y-2">
                    {detail.recentEvents.slice(0, 6).map((event) => (
                      <div key={event.id} className="rounded-md border p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-sm font-medium">
                            {event.description}
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-xs ${severityClass(event.severity)}`}
                          >
                            {event.severity ?? "info"}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                          <span>{event.eventType}</span>
                          <span>{formatDate(event.occurredAt)}</span>
                          <span>
                            {t("securityUserRiskPage.scoreImpact", {
                              value: `${event.scoreImpact >= 0 ? "+" : ""}${event.scoreImpact}`,
                            })}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : detail ? (
                  <div className="rounded-md border p-3 text-sm text-muted-foreground">
                    {t(
                      "securityUserRiskPage.noRecentEvidenceFoundForThisScore",
                    )}
                  </div>
                ) : (
                  // Not read: the error above says so, and offers Retry.
                  <MissingValue reason="unknown" />
                )}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
function MetricCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border bg-card p-4">
      <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <UserCheck className="h-4 w-4" />
        {label}
      </div>
      <div className="mt-2 text-2xl font-semibold">{value}</div>
    </div>
  );
}
