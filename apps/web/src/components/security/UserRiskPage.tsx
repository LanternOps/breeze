import { useTranslation } from "react-i18next";
import MaturityBadge from '../shared/MaturityBadge';
import "@/lib/i18n";
import { usePageHistory } from "@/lib/usePageHistory";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import {
  AlertTriangle,
  CheckCircle2,
  GraduationCap,
  Loader2,
  RefreshCw,
  ShieldAlert,
  UserCheck,
  XCircle,
} from "lucide-react";
import { ActionError, runAction, handleActionError } from "../../lib/runAction";
import {
  errorKindOf,
  HttpError,
  type LoadErrorKind,
} from "../../lib/httpError";
import { encodeAuditHash } from "../audit/auditFilterParams";
import AccessDenied from "../shared/AccessDenied";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { ErrorState, LoadingState, StateRegion } from "../shared/states";
import { MissingValue } from "../shared/states/MissingValue";
import { showToast } from "../shared/Toast";
import { fetchWithAuth, useAuthStore } from "../../stores/auth";
import { useMlFeatureFlags } from "../../hooks/useMlFeatureFlags";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { formatNumber } from "@/lib/utils";
import { useJwtClaims } from "@/lib/authScope";
import { useFullPartnerAccess } from "@/lib/fullPartnerAccess";
import { usePermissions } from "@/lib/permissions";
import { useOrgStore } from "@/stores/orgStore";
import { PageHeader } from "../shared/PageHeader";
import { ENTITY_LINK_CLASS } from "../shared/EntityLink";
import { FilterSelect } from "../shared/FilterSelect";
import { SearchBox } from "../shared/filter/SearchBox";
import { ListPager } from "../shared/list/ListPager";
import { claimSamePageHashClick } from "../../lib/samePageHashClick";
import SecurityStatCard from "./SecurityStatCard";
import { severityLabel } from "./securityLabels";
import { JudgementLine, JudgementNote, outcomeLabel, outcomesToOffer, type FeedbackOutcome, type Judgement } from "./UserRiskJudgement";
import { addressWithKeys, isRecordId, pageFrom, useAddressKeys } from "./useAddressKeys";
type UserRiskScore = {
  orgId: string;
  userId: string;
  userName: string;
  userEmail: string;
  score: number;
  trendDirection: "up" | "down" | "stable" | null;
  calculatedAt: string;
  factors: Record<string, number>;
  /** Null: nobody judged. An older server sends none. */
  judgement?: Judgement | null;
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
  judgement?: Judgement | null;
};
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
/** Where the risk levels of an organization begin. A server sends them in this order, each at or above the one before. */
type Thresholds = { medium: number; high: number; critical: number };
/** DEFAULT_USER_RISK_THRESHOLDS in apps/api/src/services/userRiskScoring.ts. */
const STANDARD_THRESHOLDS: Thresholds = { medium: 50, high: 70, critical: 85 };
const thresholdsFrom = (value: unknown): Thresholds | null => {
  const { medium, high, critical } = (value ?? {}) as Partial<Record<keyof Thresholds, unknown>>;
  return typeof medium === "number" && typeof high === "number" && typeof critical === "number"
    ? { medium, high, critical }
    : null;
};
const scoreTextClass = (score: number, { medium, high, critical }: Thresholds): string => {
  if (score >= critical) return "text-destructive-ink";
  if (score >= high) return "text-orange-800 dark:text-orange-300";
  if (score >= medium) return "text-warning-ink";
  return "text-success-ink";
};
const scoreBarClass = (score: number, { medium, high, critical }: Thresholds): string => {
  if (score >= critical) return "bg-red-500";
  if (score >= high) return "bg-orange-500";
  if (score >= medium) return "bg-amber-500";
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
  value === null ? "—" : `${Math.round(value * 100)}%`;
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
/** The evidence shown before "Show all"; the server sends the latest 100. */
const EVENTS_SHOWN = 6;
const EVENTS_MAX = 100;
const PAGE_SIZE = 25;
/** What the server takes; a longer search is refused. */
const SEARCH_MAX = 255;
type Band = { id: string; from: number; max: number | null; variant: "danger" | "warning" | "default" };
/** The bands of the list, as the numbers are coloured; a level that begins where the next one does has none. */
const bandsOf = ({ medium, high, critical }: Thresholds): Band[] =>
  [
    { id: String(critical), from: critical, max: null, variant: "danger" } as const,
    { id: String(high), from: high, max: critical - 1, variant: "warning" } as const,
    { id: String(medium), from: medium, max: high - 1, variant: "default" } as const,
  ].filter(({ from, max }) => max === null || max >= from);
/** Every score, also below the lowest level of risk. */
const ALL_SCORES: Band = { id: "all", from: 0, max: null, variant: "default" };
const bandQuery = ({ from, max }: Pick<Band, "from" | "max">): Record<string, string> =>
  max === null ? { minScore: String(from) } : { minScore: String(from), maxScore: String(max) };
/** What was counted: two organizations can have a band that begins at the same score. */
const bandKey = ({ from, max }: Band): string => `${from}-${max ?? 100}`;
const ADDRESS_KEYS = ["q", "band", "page", "user"] as const;
/** The words for the events the server records; another one is shown as it came. */
const EVENT_KEYS: Record<string, string> = {
  auth_failure_burst: "failedSignIns",
  remote_session_burst: "remoteSessions",
  privilege_elevation_burst: "elevations",
  "script.off_hours_mass_execution": "offHoursScripts",
  "auth.login.new_geography": "newCountry",
  training_assigned: "trainingAssigned",
  "training.assigned": "trainingAssigned",
  "training.completed": "trainingCompleted",
};
const eventLabel = (type: string, t: TFunction<"security">): string =>
  Object.hasOwn(EVENT_KEYS, type)
    ? t(/* i18n-dynamic */ `securityUserRiskPage.events.${EVENT_KEYS[type]}`)
    : formatFactor(type.replaceAll(".", " "));
/** Only two ids name a person; an address of another form names nobody. The person a link names who is not among the rows read: the detail brings the rest. */
const personFromAddress = (value: string): UserRiskScore | null => {
  const [orgId, userId, ...more] = value.split(":");
  return isRecordId(orgId) && isRecordId(userId) && more.length === 0
    ? { orgId, userId, userName: "", userEmail: "", score: 0, trendDirection: null, calculatedAt: "", factors: {} }
    : null;
};
export default function UserRiskPage() {
  usePageHistory();
  const { t } = useTranslation("security");
  const mlFlags = useMlFeatureFlags();
  const [scores, setScores] = useState<UserRiskScore[]>([]);
  const [loadedDetail, setLoadedDetail] = useState<LoadedDetail | null>(null);
  const [evaluation, setEvaluation] = useState<Evaluation | null>(null);
  const [address, setAddress] = useAddressKeys(ADDRESS_KEYS);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const session = useJwtClaims();
  /** Whose thresholds count. Null: several organizations are in view, and each can have its own. */
  const policyOrg = currentOrgId ?? (session.status === "resolved" && session.claims.scope === "organization" ? "own" : null);
  /** The thresholds read last, with the organization they are of; null thresholds: they could not be read. */
  const [policy, setPolicy] = useState<{ org: string; thresholds: Thresholds | null } | null>(null);
  const ownPolicy = policy && policy.org === policyOrg ? policy : null;
  /** False until the one organization in view has answered: where the list starts is not known before. */
  const startKnown = policyOrg === null || ownPolicy !== null;
  const thresholds = ownPolicy?.thresholds ?? STANDARD_THRESHOLDS;
  const lowest = thresholds.medium;
  const bands = useMemo(() => bandsOf(thresholds), [thresholds]);
  const choices = lowest > 0 ? [...bands, ALL_SCORES] : bands;
  const band = choices.find((b) => b.id === address.band) ?? null;
  const page = pageFrom(address.page);
  const search = address.q.slice(0, SEARCH_MAX);
  const filtered = band !== null || search !== "";
  // The first person of the list until one is chosen; the address names the chosen one.
  const [first, setFirst] = useState<UserRiskScore | null>(null);
  const chosen = useMemo(
    () => (address.user ? scores.find((s) => personKey(s) === address.user) ?? null : null),
    [scores, address.user],
  );
  const linked = useMemo(() => (address.user ? personFromAddress(address.user) : null), [address.user]);
  // A chosen person stays open while the list goes on to other rows.
  const [picked, setPicked] = useState<UserRiskScore | null>(null);
  const kept = picked && personKey(picked) === address.user ? picked : null;
  const selected = linked ? chosen ?? kept ?? linked : first;
  const [total, setTotal] = useState<number | null>(null);
  const [bandTotals, setBandTotals] = useState<Record<string, number | undefined>>({});
  const [allEvents, setAllEvents] = useState<string | null>(null);
  // Only the last question's answer is shown.
  const asked = useRef(0);
  const shownList = useRef<string | null>(null);
  const organizations = useOrgStore((s) => s.organizations);
  const allOrgsInView = currentOrgId === null;
  const { can } = usePermissions();
  const fullPartnerAccess = useFullPartnerAccess();
  /** Where this person is listed: the Users page holds the caller's own colleagues, so a partner finds them in the organization. */
  const userHref = ({ orgId, userId }: UserRiskScore): string | null => {
    if (session.status === "resolved" && session.claims.scope === "organization") return `/settings/users#${encodeURIComponent(userId)}`;
    return fullPartnerAccess ? `/organizations/${encodeURIComponent(orgId)}#users` : null;
  };
  const orgName = (orgId: string) => organizations.find((o) => o.id === orgId)?.name ?? null;
  /** A link can open a person of another organization than the chosen one: the remark that says so. */
  const otherOrganization = (orgId: string): string | null =>
    currentOrgId === null || orgId === currentOrgId
      ? null
      : t("securityUserRiskPage.otherOrganization", {
          organization: orgName(orgId) ?? t("common:stateParts.missing.unknown"),
          chosen: orgName(currentOrgId) ?? t("common:stateParts.missing.unknown"),
        });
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
  const judgement = detail?.judgement ?? null;
  const judgementNote = useRef<HTMLDivElement>(null);
  const ownName = useAuthStore((s) => s.user?.name) ?? null;
  /** The pressed button goes once the judgement is saved: the keyboard then goes to the judgement. */
  const justJudged = useRef(false);
  useEffect(() => {
    if (!justJudged.current) return;
    justJudged.current = false;
    if (!document.activeElement || document.activeElement === document.body) judgementNote.current?.focus();
  }, [judgement]);
  const [refreshing, setRefreshing] = useState(false);
  // `background` refreshes (after a label save) keep the current data on screen
  // and show an inline spinner instead of swapping in the full-page one (#9684).
  const params = new URLSearchParams({ limit: String(PAGE_SIZE), ...bandQuery(band ?? { from: lowest, max: null }) });
  if (search) params.set("search", search);
  if (page > 1) params.set("page", String(page));
  const listUrl = `/user-risk/scores?${params}`;
  const listKey = `${policyOrg} ${listUrl}`;
  const loadScores = useCallback(async (background = false) => {
    const mine = ++asked.current;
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
        fetchWithAuth(listUrl),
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
      if (mine !== asked.current) return;
      const pagination = scoresJson?.pagination as { total?: number; totalPages?: number } | undefined;
      const sameList = shownList.current === listKey;
      shownList.current = listKey;
      setScores(rows);
      setTotal(typeof pagination?.total === "number" ? pagination.total : null);
      setEvaluation(evaluationJson?.data ?? null);
      // Another list has another first person; a refresh keeps the one on screen, with the new score.
      setFirst((current) => {
        if (!sameList || !current) return rows[0] ?? null;
        return rows.find((row) => personKey(row) === personKey(current)) ?? current;
      });
      // A page past the last one is not an empty list.
      if (rows.length === 0 && page > (pagination?.totalPages ?? 1)) setAddress({ page: "" });
    } catch (err) {
      if (mine !== asked.current) return;
      // Log on BOTH paths. A 'denied' render swallows the error object (the
      // AccessDenied panel supplies its own copy), so without this a 403 caused
      // by a bug — a bad orgId in the query, a mis-scoped token — would leave no
      // artifact anywhere to debug from. (#2429)
      console.error("[UserRiskPage] failed to load user risk scores:", err);
      const kind = errorKindOf(err);
      // A failed background refresh must not discard the data already on screen;
      // surface it as a toast instead of the full-page error panel (#9684).
      if (background && kind === "other" && shownList.current === listKey) {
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
      if (mine === asked.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [mlFlags.loaded, userRiskDisabled, listUrl, listKey]);
  const policyAsked = useRef(0);
  const loadPolicy = useCallback(async () => {
    const mine = ++policyAsked.current;
    if (!mlFlags.loaded || userRiskDisabled || policyOrg === null) return;
    let read: Thresholds | null = null;
    try {
      const res = await fetchWithAuth("/user-risk/policy");
      if (!res.ok) throw new HttpError(res.status, res.statusText);
      read = thresholdsFrom(((await res.json()) as { data?: { thresholds?: unknown } } | null)?.data?.thresholds);
      if (!read) throw new Error("user risk policy: no thresholds in the answer");
    } catch (err) {
      console.error("[UserRiskPage] failed to read where the risk levels begin:", err);
    }
    if (mine !== policyAsked.current) return;
    // A failed read says nothing new: what this organization answered before stays, and so does the list.
    setPolicy((before) => {
      if (before?.org !== policyOrg) return { org: policyOrg, thresholds: read };
      const same = !read || (before.thresholds !== null && JSON.stringify(before.thresholds) === JSON.stringify(read));
      return same ? before : { org: policyOrg, thresholds: read };
    });
  }, [mlFlags.loaded, userRiskDisabled, policyOrg]);
  useEffect(() => {
    void loadPolicy();
  }, [loadPolicy]);
  // How many people stand in each band, whatever the list shows; one that could not be read stays a dash.
  const loadBands = useCallback(async () => {
    if (!mlFlags.loaded || userRiskDisabled || !startKnown) return;
    await Promise.all(bands.map(async (counted) => {
      const key = `${policyOrg} ${bandKey(counted)}`;
      try {
        const res = await fetchWithAuth(`/user-risk/scores?${new URLSearchParams({ limit: "1", ...bandQuery(counted) })}`);
        const count = res.ok ? ((await res.json()) as { pagination?: { total?: number } }).pagination?.total : undefined;
        setBandTotals((prev) => ({ ...prev, [key]: count }));
      } catch (err) {
        console.error("[UserRiskPage] failed to count a score band:", err);
        setBandTotals((prev) => ({ ...prev, [key]: undefined }));
      }
    }));
  }, [mlFlags.loaded, userRiskDisabled, startKnown, policyOrg, bands]);
  useEffect(() => {
    void loadBands();
  }, [loadBands]);
  const refresh = () => {
    void loadPolicy();
    void loadBands();
    setDetailReloadKey((key) => key + 1);
    return loadScores(true);
  };
  // What an action reads after its answer: the filter can have changed since it was sent.
  const refreshNow = useRef(refresh);
  refreshNow.current = refresh;
  useEffect(() => {
    if (!mlFlags.loaded) return;
    if (userRiskDisabled) {
      setScores([]);
      setEvaluation(null);
      setFirst(null);
      setError(null);
      setErrorKind("none");
      setLoading(false);
      return;
    }
    if (!startKnown) return;
    // After the first answer another filter keeps the page, and the search box, on screen.
    void loadScores(shownList.current !== null);
  }, [loadScores, mlFlags.loaded, userRiskDisabled, startKnown]);
  /** Whose evidence is on screen. */
  const detailOf = useRef<string | null>(null);
  useEffect(() => {
    detailOf.current = loadedDetail?.detail ? loadedDetail.person : null;
  }, [loadedDetail]);
  useEffect(() => {
    const person = selected && !userRiskDisabled ? personKey(selected) : null;
    // Read again for the same person, the evidence stays until the answer.
    setLoadedDetail((shown) => (shown?.person === person && shown.detail ? shown : null));
    if (!selected || !person) return;
    let active = true;
    fetchWithAuth(`/user-risk/users/${encodeURIComponent(selected.userId)}?orgId=${encodeURIComponent(selected.orgId)}`)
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
          const message =
            err instanceof Error
              ? err.message
              : t("securityUserRiskPage.failedToLoadUserRiskDetail");
          if (kind === "other" && detailOf.current === person) {
            showToast({ type: "error", message });
            return;
          }
          setLoadedDetail({
            person,
            detail: null,
            // 'denied' renders AccessDenied, which supplies its own copy.
            error: kind === "other" ? message : null,
            errorKind: kind,
          });
        }
      });
    return () => {
      active = false;
    };
    // The person, not the row object: a list read again must not read the same detail again.
  }, [selectedKey, userRiskDisabled, detailReloadKey]);
  const factors = useMemo(
    () =>
      Object.entries(detail?.latestScore.factors ?? selected?.factors ?? {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5),
    [detail?.latestScore.factors, selected?.factors],
  );
  async function submitLabel(outcome: FeedbackOutcome) {
    if (!selected || !detail) return;
    const person = personKey(selected);
    const { name } = detail.user;
    const { score } = detail.latestScore;
    setLabelingBy((saves) => ({ ...saves, [person]: outcome }));
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/user-risk/users/${encodeURIComponent(selected.userId)}/feedback`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              orgId: selected.orgId,
              outcome,
              score,
            }),
          }),
        errorFallback: t("securityUserRiskPage.couldNotSaveUserRiskFeedback"),
        successMessage:
          outcome === "true_positive"
            ? t("securityUserRiskPage.truePositiveLabelSaved", {
                name,
              })
            : t("securityUserRiskPage.falsePositiveLabelSaved", {
                name,
              }),
      });
      // It stands at once: until the next read, or when that fails, the one before is not shown again.
      const saved: Judgement = { outcome, score, judgedAt: new Date().toISOString(), judgedBy: ownName, outdated: false };
      // A server that sends no judgement keeps none either.
      const judged = <T extends { judgement?: Judgement | null }>(record: T): T =>
        record.judgement === undefined ? record : { ...record, judgement: saved };
      justJudged.current = detailOf.current === person && detail.judgement !== undefined;
      setLoadedDetail((shown) => (shown?.person === person && shown.detail ? { ...shown, detail: judged(shown.detail) } : shown));
      setScores((rows) => rows.map((row) => (personKey(row) === person ? judged(row) : row)));
      await refreshNow.current();
    } catch (err) {
      handleActionError(
        err,
        t("securityUserRiskPage.couldNotSaveUserRiskFeedback"),
      );
    } finally {
      setLabelingBy(({ [person]: _done, ...rest }) => rest);
    }
  }
  // The question keeps the person it was opened for.
  const [trainingFor, setTrainingFor] = useState<{ orgId: string; userId: string; name: string } | null>(null);
  const [assigning, setAssigning] = useState(false);
  /** Whom the server refused the training, with the reason it was given. */
  const [refusedTraining, setRefusedTraining] = useState<Record<string, string>>({});
  async function assignTraining() {
    if (!trainingFor) return;
    const { name, ...person } = trainingFor;
    const refused = t("securityUserRiskPage.training.refused", { name });
    setAssigning(true);
    try {
      await runAction<{ deduplicated?: boolean }>({
        request: () =>
          fetchWithAuth("/user-risk/assign-training", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(person),
          }),
        errorFallback: t("securityUserRiskPage.training.failed"),
        suppressErrorToast: (status) => status === 404,
        successMessage: ({ deduplicated }) =>
          deduplicated ? t("securityUserRiskPage.training.already", { name }) : t("securityUserRiskPage.training.assigned", { name }),
      });
      setTrainingFor(null);
      void refreshNow.current();
    } catch (err) {
      // The server gives the training to active members of the organization only; another try cannot help.
      if (err instanceof ActionError && err.status === 404) {
        setTrainingFor(null);
        setRefusedTraining((before) => ({ ...before, [personKey(person)]: refused }));
        showToast({ type: "error", message: refused });
        return;
      }
      handleActionError(err, t("securityUserRiskPage.training.failed"));
    } finally {
      setAssigning(false);
    }
  }
  const selectedName = detail?.user.name ?? (selected?.userName || "—");
  const eventTotal = detail?.recentEvents.length ?? 0;
  const eventCounts = { shown: allEvents === selectedKey ? eventTotal : Math.min(eventTotal, EVENTS_SHOWN), total: eventTotal };
  /** The title and the description stand in every state; only what is below them changes. */
  const framed = (body: ReactNode, actions?: ReactNode) => (
    <div className="space-y-5">
      <PageHeader
        title={t("securityUserRiskPage.userRisk")}
        badge={<MaturityBadge feature="user_risk" />}
        description={t("securityUserRiskPage.reviewUserRiskScoresEvidenceAnd")}
        actions={actions}
      />
      <StateRegion label={t("securityUserRiskPage.userRisk")}>{body}</StateRegion>
    </div>
  );
  if (loading || (!startKnown && !userRiskDisabled)) return framed(<LoadingState layout="cards" testId="user-risk-loading" />);
  if (userRiskDisabled) {
    const onServer = mlFlags.flags["ml.user_risk_v0.enabled"]?.source === "global_kill_switch";
    return framed(
      <section className="rounded-lg border bg-card p-6" data-testid="user-risk-disabled">
        <div className="flex items-start gap-3">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
          <div>
            <h2 className="text-sm font-semibold">
              {onServer
                ? t("securityUserRiskPage.switchedOff.title")
                : t("securityUserRiskPage.userRiskScoringIsDisabledForThis")}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {onServer
                ? t("securityUserRiskPage.switchedOff.onServer")
                : t("securityUserRiskPage.switchedOff.inSettings")}
            </p>
          </div>
        </div>
      </section>,
    );
  }
  // A 403 is terminal for this user — the permission gate will deny a retry too,
  // so show the access-denied panel (no Retry button) instead of the transient
  // failure banner below (#2429).
  if (errorKind === "denied") return framed(<AccessDenied testId="user-risk-denied" />);
  if (error) return framed(<ErrorState title={error} onRetry={() => { void loadPolicy(); void loadBands(); void loadScores(); }} testId="user-risk-error" />);
  return framed(
    <div className="space-y-5" data-testid="user-risk-page">
      <section className="grid gap-3 sm:grid-cols-3">
        {bands.map((tile) => {
          const count = bandTotals[`${policyOrg} ${bandKey(tile)}`];
          return (
            <SecurityStatCard
              key={tile.id}
              icon={ShieldAlert}
              testId={`user-risk-band-${tile.id}`}
              label={t("securityUserRiskPage.scoreBand", { from: tile.from, to: tile.max ?? 100 })}
              value={count === undefined ? "—" : formatNumber(count)}
              variant={count ? tile.variant : "default"}
              active={band?.id === tile.id}
              href={count === undefined ? undefined : addressWithKeys("/security/user-risk", { band: tile.id, q: "", page: "", user: linked ? address.user : "" })}
            />
          );
        })}
      </section>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.35fr)]">
        <section className="rounded-lg border bg-card">
          <div className="border-b p-4">
            <h2 className="text-sm font-semibold">
              {t("securityUserRiskPage.atRiskUsers")}
            </h2>
            <p
              className={`mt-1 text-xs ${policyOrg !== null && !ownPolicy?.thresholds ? "text-warning-ink" : "text-muted-foreground"}`}
              data-testid="user-risk-start"
            >
              {policyOrg === null
                ? t("securityUserRiskPage.riskStart.standard", { score: lowest })
                : ownPolicy?.thresholds
                  ? t("securityUserRiskPage.riskStart.own", { score: lowest })
                  : t("securityUserRiskPage.riskStart.unread", { score: lowest })}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <SearchBox
                value={search}
                onChange={(q) => setAddress({ q, page: "" })}
                scope={t("securityUserRiskPage.searchUsers")}
                testId="user-risk-search"
                framed
                className="flex-1"
              />
              <FilterSelect
                label={t("securityUserRiskPage.scoreFilterLabel")}
                value={band?.id ?? ""}
                onChange={(e) => setAddress({ band: e.target.value, page: "" })}
                className="h-10"
              >
                <option value="">{t("securityUserRiskPage.scoreBand", { from: lowest, to: 100 })}</option>
                {choices.map(({ id, from, max }) => (
                  <option key={id} value={id}>{t("securityUserRiskPage.scoreBand", { from, to: max ?? 100 })}</option>
                ))}
              </FilterSelect>
            </div>
          </div>
          <div className="max-h-[620px] divide-y overflow-y-auto" aria-busy={refreshing || undefined}>
            {scores.length === 0 ? (
              <div className="p-5 text-sm text-muted-foreground">
                {filtered ? t("securityUserRiskPage.noUsersMatch") : t("securityUserRiskPage.noUsersAreAboveTheCurrentRisk")}
                {filtered && (
                  <button
                    type="button"
                    onClick={() => setAddress({ q: "", band: "", page: "" })}
                    className="mt-2 block text-primary hover:underline"
                  >
                    {t("securityUserRiskPage.clearFilters")}
                  </button>
                )}
              </div>
            ) : (
              scores.map((score) => (
                <button
                  key={`${score.orgId}:${score.userId}`}
                  type="button"
                  aria-pressed={selectedKey === personKey(score)}
                  onClick={() => {
                    setPicked(score);
                    setAddress({ user: personKey(score) });
                  }}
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
                      {allOrgsInView && orgName(score.orgId) && (
                        <div className="truncate text-xs text-muted-foreground" data-testid={`user-risk-org-${score.userId}`}>
                          {orgName(score.orgId)}
                        </div>
                      )}
                    </div>
                    <div
                      className={`text-xl font-semibold ${scoreTextClass(score.score, thresholds)}`}
                    >
                      {score.score}
                    </div>
                  </div>
                  <div className="mt-3 h-2 rounded-full bg-muted">
                    <div
                      className={`h-2 rounded-full ${scoreBarClass(score.score, thresholds)}`}
                      style={{ width: `${score.score}%` }}
                    />
                  </div>
                  {score.judgement && <JudgementLine judgement={score.judgement} testId={`user-risk-judgement-${score.userId}`} />}
                </button>
              ))
            )}
          </div>
          {total !== null && total > 0 && (
            <div className="border-t px-4 pb-4" data-testid="user-risk-pager">
              <ListPager
                page={page}
                pageSize={PAGE_SIZE}
                pageSizes={[PAGE_SIZE]}
                total={total}
                pageRowCount={scores.length}
                onPageChange={(next) => setAddress({ page: next > 1 ? String(next) : "" })}
                onPageSizeChange={() => {}}
                busy={refreshing}
                testId="user-risk-pages"
              />
            </div>
          )}
        </section>

        <section className="rounded-lg border bg-card">
          {!selected ? (
            <div className="p-6 text-sm text-muted-foreground">
              {t("securityUserRiskPage.selectAUserToInspectRiskEvidence")}
            </div>
          ) : (
            <div className="space-y-5 p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <div className="flex items-center gap-2">
                    <ShieldAlert className="h-5 w-5 shrink-0 text-orange-600" />
                    <h2 className="text-lg font-semibold">
                      {userHref(selected) ? (
                        <a href={userHref(selected)!} onClick={(event) => claimSamePageHashClick(event)} className={ENTITY_LINK_CLASS}>
                          {selectedName}
                        </a>
                      ) : (
                        selectedName
                      )}
                    </h2>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {detail?.user.email ?? selected.userEmail}
                    {allOrgsInView && orgName(selected.orgId) && ` · ${orgName(selected.orgId)}`}
                  </p>
                  {otherOrganization(selected.orgId) && (
                    <p className="mt-1 text-sm text-warning-ink" data-testid="user-risk-other-organization">
                      {otherOrganization(selected.orgId)}
                    </p>
                  )}
                </div>
                <span
                  className={`rounded-full border px-2.5 py-1 text-xs font-medium ${severityClass(detail?.latestScore.severity ?? null)}`}
                >
                  {detail ? `${severityLabel(detail.latestScore.severity, t)} ` : ""}
                  {detail?.latestScore.score ?? (selected === linked ? "—" : selected.score)}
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

              {judgement && <JudgementNote ref={judgementNote} judgement={judgement} canJudge={can("users", "write")} />}

              {/* users:write is what the feedback and the training routes ask for, audit:read what the audit log does. */}
              {(can("users", "write") || can("audit", "read")) && (
              <div className="flex flex-wrap items-center gap-2">
                {can("users", "write") && (<>
                {outcomesToOffer(judgement).map((outcome) => {
                  const Icon = outcome === "true_positive" ? CheckCircle2 : XCircle;
                  const label = outcomeLabel(outcome, t);
                  return (
                    <button
                      key={outcome}
                      type="button"
                      onClick={() => void submitLabel(outcome)}
                      disabled={!detail || labeling !== null}
                      data-testid={`user-risk-judge-${outcome}`}
                      className={`inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium disabled:opacity-60 ${
                        outcome === "true_positive" ? "border-success/40 text-success-ink hover:bg-success/10" : "border-slate-400/50 hover:bg-muted"
                      }`}
                    >
                      {labeling === outcome ? <Loader2 className="h-4 w-4 animate-spin" /> : <Icon className="h-4 w-4" />}
                      {outcomesToOffer(judgement).length === 1 ? t("securityUserRiskPage.judgement.change", { outcome: label }) : label}
                    </button>
                  );
                })}
                {!refusedTraining[personKey(selected)] && <button
                  type="button"
                  onClick={() => detail && setTrainingFor({ orgId: selected.orgId, userId: selected.userId, name: detail.user.name })}
                  disabled={!detail}
                  data-testid="user-risk-assign-training"
                  className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-60"
                >
                  <GraduationCap className="h-4 w-4" />
                  {t("securityUserRiskPage.training.assign")}
                </button>}
                </>)}
                {can("audit", "read") && (
                  <a
                    href={`/audit${encodeAuditHash("", { filters: { datePreset: "any", userId: selected.userId, actions: [], resources: [], search: "" }, page: 1 })}`}
                    onClick={(event) => claimSamePageHashClick(event)}
                    className="px-1 text-sm text-primary hover:underline"
                  >
                    {t("securityUserRiskPage.auditLink")}
                  </a>
                )}
                {refusedTraining[personKey(selected)] && (
                  <p className="basis-full text-sm text-muted-foreground" data-testid="user-risk-training-refused">
                    {refusedTraining[personKey(selected)]}
                  </p>
                )}
              </div>
              )}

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
                    {(allEvents === selectedKey ? detail.recentEvents : detail.recentEvents.slice(0, EVENTS_SHOWN)).map((event) => (
                      <div key={event.id} className="rounded-md border p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-sm font-medium">
                            {event.description}
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-xs ${severityClass(event.severity)}`}
                          >
                            {severityLabel(event.severity ?? "info", t)}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                          <span>{eventLabel(event.eventType, t)}</span>
                          <span>{formatDate(event.occurredAt)}</span>
                          <span>
                            {t("securityUserRiskPage.scoreImpact", {
                              value: `${event.scoreImpact >= 0 ? "+" : ""}${event.scoreImpact}`,
                            })}
                          </span>
                        </div>
                      </div>
                    ))}
                    {detail.recentEvents.length > EVENTS_SHOWN && (
                      <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="user-risk-events-shown">
                        {detail.recentEvents.length >= EVENTS_MAX
                          ? t("securityUserRiskPage.eventsShownOfLatest", eventCounts)
                          : t("securityUserRiskPage.eventsShown", eventCounts)}
                        {allEvents !== selectedKey && (
                          <button type="button" onClick={() => setAllEvents(selectedKey)} className="text-primary hover:underline">
                            {t("securityUserRiskPage.showAllEvents")}
                          </button>
                        )}
                      </p>
                    )}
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

      <ConfirmDialog
        open={trainingFor !== null}
        // While it is sent the question stays: its answer belongs to it.
        onClose={() => !assigning && setTrainingFor(null)}
        onConfirm={() => void assignTraining()}
        title={t("securityUserRiskPage.training.assign")}
        message={t("securityUserRiskPage.training.question", { name: trainingFor?.name ?? "" })}
        confirmLabel={t("securityUserRiskPage.training.assign")}
        variant="warning"
        isLoading={assigning}
        confirmTestId="user-risk-training-confirm"
        dialogTestId="user-risk-training-dialog"
      >
        {trainingFor && (
          <div className="space-y-1 text-sm">
            <p>{t("securityScope.org", { name: orgName(trainingFor.orgId) ?? t("common:stateParts.missing.unknown") })}</p>
            {otherOrganization(trainingFor.orgId) && <p className="text-warning-ink">{otherOrganization(trainingFor.orgId)}</p>}
          </div>
        )}
      </ConfirmDialog>

      <div className="space-y-2">
        <h2 className="text-sm font-semibold">
          {t("securityUserRiskPage.scoringQuality", { count: evaluation?.windowDays ?? 30 })}
        </h2>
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
      </div>
    </div>,
    <>
      {refreshing && (
        <Loader2
          className="h-4 w-4 animate-spin text-muted-foreground"
          data-testid="user-risk-refreshing"
          aria-label={t("securityUserRiskPage.refreshing")}
        />
      )}
      <button
        type="button"
        onClick={() => void refresh()}
        className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted"
      >
        <RefreshCw className="h-4 w-4" />
        {t("securityUserRiskPage.refresh")}
      </button>
    </>,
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
