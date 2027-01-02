import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronRight,
  KeyRound,
  Loader2,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  User,
  type LucideIcon,
} from "lucide-react";
import type { FilterCondition } from "@breeze/shared";
import { formatTime } from "@/lib/dateTimeFormat";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { useChartWidth } from "@/hooks/usePrinting";
import { cn, formatNumber, widthPercentClass } from "@/lib/utils";
import { fetchWithAuth } from "@/stores/auth";
import { useReadOrgId } from "@/hooks/useReadOrgId";
import { useOrgStore } from "@/stores/orgStore";
import { useDeviceOrganizations } from "./useDeviceOrganizations";
import { loadDeviceListCounts, toDeviceListQuery } from "../../lib/deviceList/deviceListClient";
import { claimSamePageHashClick } from "../../lib/samePageHashClick";
import ReadFailed from "../shared/ReadFailed";
import { StateRegion, useRead, type Read } from "../shared/states";
import { MissingValue } from "../shared/states/MissingValue";
import { scoreBand, scoreWord } from "./scoreBand";
import { securityListHref } from "./securityListHref";
import { adminIssueLabel, severityLabel } from "./securityLabels";
import { errorKindOf, throwIfNotOk, type LoadErrorKind } from "@/lib/httpError";
import AccessDenied from "../shared/AccessDenied";
import { deviceDisplayLabel, deviceSecondaryHostname } from "../../lib/deviceDisplayLabel";
import { ENABLE_EDR_INTEGRATIONS } from "../../lib/featureFlags";
import EdrSummaryPanel from "./EdrSummaryPanel";
import EncryptionOverviewCard, { CountsMissing, useEncryptionCounts } from "./EncryptionOverviewCard";
import { chartDate } from "./chartDate";
import { POSTURE_DEVICES_MAX } from "./securityPosture";
import { PageHeader } from "../shared/PageHeader";
import { encodeVulnHash } from "../vulnerabilities/vulnHash";
import { SEVERITY_CHIP } from "../shared/chipTones";

type Priority = "critical" | "high" | "medium" | "low";
type Recommendation = {
  id: string;
  title: string;
  description?: string;
  priority: Priority;
};
type AdminDevice = {
  id: string;
  name: string;
  hostname?: string;
  issue?: string;
};
type SecurityOverview = {
  /** `null` when no device was measured, which is not a score of 0. */
  securityScore: number | null;
  encryption: { total: number };
  /** How many devices comply, as the Password Policy page counts them; null when the answer does not say it. */
  passwordPolicy: PasswordPolicyShare | null;
  /** `null` when the answer does not say it. */
  totalDevices: number | null;
  adminAudit: {
    defaultAccounts: number;
    weakAccounts: number;
    deviceCount: number;
    devices: AdminDevice[];
  };
  recommendations: Recommendation[];
  trend: Array<{
    timestamp: string;
    score: number;
  }>;
};
type PasswordPolicyShare = {
  compliant: number;
  nonCompliant: number;
  /** Compliant and non-compliant devices: the ones whose policy is known. */
  measured: number;
  /** Devices that sent a report without a readable password policy. */
  unknown: number;
  notReported: number;
  /** Of the measured devices; null when there is none. */
  percent: number | null;
};
/** How many devices reported their administrators, and how many have an issue. */
type AdminReporting = {
  devicesWithIssues: number;
  notReported: number;
  reported: number;
  total: number;
};
/** `/security/dashboard` sends at most this many flagged devices. */
const FLAGGED_DEVICES_MAX = 10;
type VulnerabilitySummary = {
  critical: number;
  high: number;
  medium: number;
  low: number;
  total: number;
};
const priorityOrder: Record<Priority, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};
const priorityStyles: Record<Priority, string> = {
  critical: SEVERITY_CHIP.critical,
  high: SEVERITY_CHIP.high,
  medium: SEVERITY_CHIP.medium,
  low: SEVERITY_CHIP.low,
};
const severityStyles: Record<Priority, string> = {
  critical: "bg-red-500",
  high: "bg-orange-500",
  medium: "bg-yellow-500",
  low: "bg-blue-500",
};
const defaultOverview: SecurityOverview = {
  securityScore: null,
  encryption: { total: 0 },
  passwordPolicy: null,
  totalDevices: null,
  adminAudit: {
    defaultAccounts: 0,
    weakAccounts: 0,
    deviceCount: 0,
    devices: [],
  },
  recommendations: [],
  trend: [],
};
const defaultVulnerabilities: VulnerabilitySummary = {
  critical: 0,
  high: 0,
  medium: 0,
  low: 0,
  total: 0,
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const getRecord = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : {};
const parseNumber = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};
const pickOptionalNumber = (...values: unknown[]): number | undefined => {
  for (const value of values) {
    const parsed = parseNumber(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
};
const pickNumber = (...values: unknown[]): number =>
  pickOptionalNumber(...values) ?? 0;
const clamp = (value: number, min = 0, max = 100) =>
  Math.min(Math.max(value, min), max);
const clampScore = (value: number | undefined): number | null =>
  value === undefined ? null : clamp(value);
/** The sentence of `/security/score` for a score no device was measured for. */
function NotMeasured({ testId }: { testId: string }) {
  const { t } = useTranslation("security");
  return (
    <div data-testid={testId}>
      <p className="text-sm font-medium">
        {t("securityScoreDetailPage.notMeasuredTitle")}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        {t("securityScoreDetailPage.notMeasuredDescription")}
      </p>
    </div>
  );
}
const normalizeTrendData = (
  raw: unknown,
): Array<{
  timestamp: string;
  score: number;
}> => {
  if (!raw) return [];
  const record = getRecord(raw);
  const data = Array.isArray(raw)
    ? raw
    : Array.isArray(record.data)
      ? record.data
      : Array.isArray(record.trend)
        ? record.trend
        : Array.isArray(record.history)
          ? record.history
          : [];
  if (!Array.isArray(data)) return [];
  return data
    .map((entry, index) => {
      const item = getRecord(entry);
      const label = item.timestamp ?? item.date ?? item.label ?? item.period;
      const timestamp = label ? String(label) : String(index + 1);
      const score = pickOptionalNumber(
        item.score,
        item.securityScore,
        item.value,
        item.total,
        item.average,
      );
      if (score === undefined) return null;
      return { timestamp, score };
    })
    .filter(
      (
        item,
      ): item is {
        timestamp: string;
        score: number;
      } => Boolean(item),
    );
};
const normalizeRecommendations = (raw: unknown): Recommendation[] => {
  if (!raw) return [];
  const record = getRecord(raw);
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(record.recommendations)
      ? record.recommendations
      : Array.isArray(record.items)
        ? record.items
        : Array.isArray(record.actions)
          ? record.actions
          : Array.isArray(record.remediations)
            ? record.remediations
            : [];
  return list
    .map((entry, index) => {
      const item = getRecord(entry);
      const title =
        item.title ?? item.name ?? item.summary ?? item.recommendation;
      if (!title) return null;
      const rawPriority = String(
        item.priority ?? item.severity ?? item.level ?? "medium",
      ).toLowerCase();
      const priority: Priority =
        rawPriority === "critical"
          ? "critical"
          : rawPriority === "high"
            ? "high"
            : rawPriority === "low"
              ? "low"
              : "medium";
      const description =
        typeof item.description === "string"
          ? item.description
          : typeof item.details === "string"
            ? item.details
            : undefined;
      const recommendation: Recommendation = {
        id: String(item.id ?? `${title}-${index}`),
        title: String(title),
        priority,
      };
      if (description !== undefined) {
        recommendation.description = description;
      }
      return recommendation;
    })
    .filter((item): item is Recommendation => item !== null);
};
const normalizeAdminAudit = (raw: unknown) => {
  const record = getRecord(raw);
  const deviceList = Array.isArray(record.devices)
    ? record.devices
    : Array.isArray(record.deviceList)
      ? record.deviceList
      : Array.isArray(record.items)
        ? record.items
        : [];
  const devices = deviceList
    .map((entry, index) => {
      const item = getRecord(entry);
      // `name` is the hostname; the display name travels beside it.
      const hostname = item.name ?? item.deviceName ?? item.hostname ?? item.asset;
      const name = deviceDisplayLabel(
        typeof item.displayName === "string" ? item.displayName : null,
        hostname == null ? null : String(hostname),
      );
      if (!name) return null;
      const issue =
        typeof item.issue === "string"
          ? item.issue
          : typeof item.reason === "string"
            ? item.reason
            : typeof item.summary === "string"
              ? item.summary
              : undefined;
      const device: AdminDevice = {
        id: String(item.id ?? hostname ?? index),
        name,
      };
      const secondaryHostname = deviceSecondaryHostname(
        name,
        hostname == null ? null : String(hostname),
      );
      if (secondaryHostname) device.hostname = secondaryHostname;
      if (issue !== undefined) {
        device.issue = issue;
      }
      return device;
    })
    .filter((item): item is AdminDevice => item !== null);
  const defaultAccounts = pickNumber(
    record.defaultAccounts,
    record.default,
    record.defaults,
    record.defaultCount,
  );
  const weakAccounts = pickNumber(
    record.weakAccounts,
    record.weak,
    record.weakCount,
    record.weakAdminAccounts,
    record.atRisk,
  );
  const deviceCount = pickOptionalNumber(
    record.deviceCount,
    record.devicesAffected,
    record.affectedDevices,
    record.count,
  );
  return {
    defaultAccounts,
    weakAccounts,
    deviceCount: deviceCount ?? devices.length,
    devices,
  };
};
const normalizePasswordPolicy = (raw: unknown): PasswordPolicyShare | null => {
  const record = getRecord(raw);
  const [compliant, nonCompliant, unknown, notReported] = [record.compliant, record.nonCompliant, record.unknown, record.notReported].map(parseNumber);
  if (compliant === undefined || nonCompliant === undefined || unknown === undefined || notReported === undefined) return null;
  const measured = compliant + nonCompliant;
  return { compliant, nonCompliant, measured, unknown, notReported, percent: measured > 0 ? Math.round((compliant / measured) * 100) : null };
};
const normalizeOverview = (raw: unknown): SecurityOverview => {
  const record = getRecord(raw);
  const data = isRecord(record.data) ? record.data : record;
  const securityScore = clampScore(
    pickOptionalNumber(
      data.securityScore,
      data.score,
      data.overallScore,
      data.postureScore,
      data.rating,
    ),
  );
  const encryptionRecord = getRecord(
    data.encryption ?? data.diskEncryption ?? data.encryptionStatus,
  );
  const encryptionTotal = pickOptionalNumber(
    encryptionRecord.total,
    encryptionRecord.devices,
    encryptionRecord.deviceCount,
    data.totalDevices,
  );
  const passwordPolicy = normalizePasswordPolicy(data.passwordPolicy);
  const adminAudit = normalizeAdminAudit(
    data.adminAccountAudit ??
      data.adminAccounts ??
      data.adminAudit ??
      data.admins,
  );
  const recommendations = normalizeRecommendations(
    data.recommendations ??
      data.recommendationList ??
      data.actions ??
      data.remediations,
  );
  const trend = normalizeTrendData(
    data.trend ??
      data.scoreTrend ??
      data.securityScoreTrend ??
      data.history ??
      data.trends,
  );
  return {
    securityScore,
    encryption: { total: encryptionTotal ?? 0 },
    passwordPolicy,
    totalDevices: parseNumber(data.totalDevices) ?? null,
    adminAudit,
    recommendations,
    trend,
  };
};
// GET /vulnerabilities/stats — open CVE findings by severity over ALL findings
// in the selected org scope (the same data the linked Vulnerabilities page
// uses). Not the AV threats feed (#9640).
const normalizeVulnerabilities = (raw: unknown): VulnerabilitySummary => {
  const record = getRecord(raw);
  const by = isRecord(record.openBySeverity) ? record.openBySeverity : {};
  const critical = pickNumber(by.critical);
  const high = pickNumber(by.high);
  const medium = pickNumber(by.medium);
  const low = pickNumber(by.low);
  return { critical, high, medium, low, total: critical + high + medium + low };
};
/** `null` when the answer does not say it: then the card must not claim it either. */
const normalizeAdminReporting = (raw: unknown): AdminReporting | null => {
  const summary = getRecord(getRecord(raw).summary);
  const total = parseNumber(summary.totalDevices);
  const devicesWithIssues = parseNumber(summary.devicesWithIssues);
  const notReported = parseNumber(summary.notReported);
  if (total === undefined || devicesWithIssues === undefined || notReported === undefined)
    return null;
  return { devicesWithIssues, notReported, reported: total - notReported, total };
};
const fetchJson = async (url: string) => {
  const response = await fetchWithAuth(url);
  // HttpError (not bare Error) so a 403 survives the throw and the caller can
  // tell "you may not see this" from "this broke, try again" (#2429).
  throwIfNotOk(response);
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    // Do NOT swallow this into `null`. A null payload normalizes to a fully
    // zeroed overview, which the caller records as a SUCCESS and `isEmptyTenant`
    // then renders as a confident "No devices reporting yet" — i.e. a truncated
    // or HTML (proxy/error-page) body would be shown to the user as a clean bill
    // of health. Surface it as a retryable failure instead. (#2429)
    console.error(`[SecurityDashboard] invalid JSON from ${url}:`, err);
    throw new Error(`Invalid JSON response from ${url}`);
  }
};
// Each card counts as the page it opens: the devices of that page's list, under
// the conditions of its tiles. Those pages are not loaded here; the test compares
// the two. The password card's numbers come with the overview, counted the same way.
const reads = (field: string, value: string | boolean): FilterCondition => ({ field: `securityStatus.${field}`, operator: "equals", value });
const unread = (field: string): FilterCondition => ({ field: `securityStatus.${field}`, operator: "isNull", value: "" });
const NOT_REPORTED = reads("reported", false);
export const ANTIVIRUS_COUNTS = {
  protected: reads("antivirusStatus", "protected"),
  unprotected: reads("antivirusStatus", "unprotected"),
  unknown: reads("antivirusStatus", "unknown"),
  notReported: NOT_REPORTED,
};
export const FIREWALL_COUNTS = {
  enabled: reads("firewallEnabled", true),
  disabled: reads("firewallEnabled", false),
  unknown: unread("firewallEnabled"),
  notReported: NOT_REPORTED,
};
export const PASSWORD_COUNTS = {
  compliant: reads("passwordPolicyCompliant", true),
  nonCompliant: reads("passwordPolicyCompliant", false),
  unknown: unread("passwordPolicyCompliant"),
  notReported: NOT_REPORTED,
};
/** The card shows the open recommendations only. */
const OPEN_RECOMMENDATIONS = securityListHref("/security/recommendations", { field: "status", operator: "equals", value: "open" });

type CountConditions<K extends string> = Readonly<Record<K, FilterCondition>>;

// One request holds at most 8 counts (MAX_LIST_COUNTS). These two cards share one of 7, and the encryption card
// has one of its own, which reads "not reported" again: so each card stands by one answer.
const PROTECTION_COUNTS = {
  antivirusProtected: ANTIVIRUS_COUNTS.protected,
  antivirusUnprotected: ANTIVIRUS_COUNTS.unprotected,
  antivirusUnknown: ANTIVIRUS_COUNTS.unknown,
  firewallEnabled: FIREWALL_COUNTS.enabled,
  firewallDisabled: FIREWALL_COUNTS.disabled,
  firewallUnknown: FIREWALL_COUNTS.unknown,
  notReported: NOT_REPORTED,
};
type ProtectionCounts = Record<keyof typeof PROTECTION_COUNTS, number>;

/** The devices of the two pages' lists in view under each condition of the antivirus and the firewall card. */
function useProtectionCounts(): { antivirus: Read<Record<keyof typeof ANTIVIRUS_COUNTS, number>>; firewall: Read<Record<keyof typeof FIREWALL_COUNTS, number>>; reload: () => void } {
  const orgId = useReadOrgId();
  const read = useRead<ProtectionCounts>(`security-overview-protection|${orgId ?? ""}`, async (_key, signal) => {
    const query = toDeviceListQuery(
      { filter: null, search: "", sort: null, page: 1, pageSize: 25, cls: "agent" },
      orgId ? { scope: "org", orgId } : { scope: "all" },
      { include: [{ name: "securityStatus", args: {} }] },
    );
    const counts = Object.entries(PROTECTION_COUNTS).map(([key, condition]) => ({ key, filter: { operator: "AND" as const, conditions: [condition] } }));
    return (await loadDeviceListCounts({ query, counts }, signal)) as ProtectionCounts;
  }, { keepOnFailure: () => true });
  const { data } = read;
  return {
    antivirus: { ...read, data: data && { protected: data.antivirusProtected, unprotected: data.antivirusUnprotected, unknown: data.antivirusUnknown, notReported: data.notReported } },
    firewall: { ...read, data: data && { enabled: data.firewallEnabled, disabled: data.firewallDisabled, unknown: data.firewallUnknown, notReported: data.notReported } },
    reload: read.reload,
  };
}

interface CountRow {
  key: string;
  label: string;
  count: number;
  condition: FilterCondition;
  /** Of the devices that sent a report. */
  percent?: number;
  /** Shown at 0 too. */
  always?: boolean;
}

/** Numbers of devices, each a link to exactly those devices. */
function DeviceCountLinks({ path, rows }: { path: string; rows: CountRow[] }) {
  return rows.filter((row) => row.always || row.count > 0).map((row) => (
    <a
      key={row.key}
      href={securityListHref(path, row.condition)}
      onClick={(event) => claimSamePageHashClick(event)}
      className="-mx-2 flex items-center justify-between gap-2 rounded-md px-2 py-1 text-sm hover:bg-muted/50"
    >
      <span className="text-muted-foreground">{row.label}</span>{" "}
      <span className="inline-flex items-center gap-1 font-medium">
        {formatNumber(row.count)}
        {row.percent !== undefined && ` (${row.percent}%)`}
        <ChevronRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
      </span>
    </a>
  ));
}

interface DeviceCountsCardProps<K extends string> {
  testId: string;
  title: string;
  /** Says how many devices sent a report: the percentages are of those. */
  caption: (reporting: number) => string;
  icon: LucideIcon;
  read: Read<Record<K | "notReported", number>>;
  path: string;
  conditions: CountConditions<K | "notReported">;
  labels: Record<K | "notReported", string>;
  /** The state the bar shows the share of. */
  covered: NoInfer<K>;
  bar: string;
  footer: string;
}

/** The states of the devices of one security page, as `EncryptionOverviewCard` shows those of the Encryption page. */
function DeviceCountsCard<K extends string>({ testId, title, caption, icon: Icon, read, path, conditions, labels, covered, bar, footer }: DeviceCountsCardProps<K>) {
  const { t } = useTranslation("security");
  const counts = read.data;
  const keys = Object.keys(conditions) as Array<K | "notReported">;
  const reporting = counts ? keys.reduce((sum, key) => (key === "notReported" ? sum : sum + counts[key]), 0) : 0;
  const percentOf = (count: number) => (reporting > 0 ? Math.round((count / reporting) * 100) : 0);
  return (
    <div data-testid={testId} className="rounded-lg border bg-card p-6 shadow-xs lg:col-span-4">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-sm font-semibold">{title}</p>
          {counts && <p className="text-xs text-muted-foreground">{caption(reporting)}</p>}
        </div>
        <div className="rounded-full border bg-muted/30 p-2.5">
          <Icon className="h-4 w-4 text-muted-foreground" />
        </div>
      </div>
      <StateRegion label={title} className="mt-4 space-y-3">
        {counts ? (
          <>
            {read.error && (
              <ReadFailed message={t("common:stateParts.error.refreshFailed")} onRetry={read.reload} retrying={read.loading} />
            )}
            <DeviceCountLinks
              path={path}
              rows={keys.map((key) => ({
                key,
                label: labels[key],
                count: counts[key],
                condition: conditions[key],
                percent: key === "notReported" || reporting === 0 ? undefined : percentOf(counts[key]),
                always: key !== "notReported" && key !== "unknown",
              }))}
            />
            <div className="h-2 w-full rounded-full bg-muted" aria-hidden="true">
              <div className={cn("h-2 rounded-full", bar, widthPercentClass(percentOf(counts[covered])))} />
            </div>
          </>
        ) : (
          <CountsMissing read={read} title={title} />
        )}
      </StateRegion>
      <div className="mt-4 flex items-center justify-between text-xs">
        <span className="text-muted-foreground">{footer}</span>
        <a href={path} className="inline-flex items-center gap-1 text-primary hover:underline">
          {t("securitySecurityDashboard.viewDetails")}
          <ChevronRight className="h-3 w-3" />
        </a>
      </div>
    </div>
  );
}
interface SecurityDashboardProps {
  timezone?: string;
}
type LoadFailures = { overview: LoadErrorKind; vulnerabilities: LoadErrorKind };
const NO_FAILURES: LoadFailures = { overview: "none", vulnerabilities: "none" };

/** What a read said, with the organization it was about. */
type Answer<T> = { orgId: string | null; value: T } | null;
const answerFor = <T,>(answer: Answer<T>, orgId: string | null): T | null =>
  answer && answer.orgId === orgId ? answer.value : null;

export default function SecurityDashboard({
  timezone,
}: SecurityDashboardProps) {
  const { t } = useTranslation("security");
  const chartWidth = useChartWidth();
  const currentOrgId = useOrgStore((s) => s.currentOrgId) ?? null;
  const readOrgId = useReadOrgId();
  // Every answer keeps the organization it is about, and only that of the
  // organization in view is shown: after a switch nothing of the former one
  // stays, also when the next read fails. A failed refresh keeps the numbers.
  const [overviewAnswer, setOverviewAnswer] = useState<Answer<SecurityOverview>>(null);
  const [vulnerabilityAnswer, setVulnerabilityAnswer] = useState<Answer<VulnerabilitySummary>>(null);
  const [adminAnswer, setAdminAnswer] = useState<Answer<AdminReporting>>(null);
  // When everything on screen was last read: a refresh that failed, also in
  // part, leaves older numbers there, and the time with them. The cards that
  // count devices by a read of their own say their own failure.
  const [updatedAnswer, setUpdatedAnswer] = useState<Answer<Date>>(null);
  // Per-axis load outcome. Was a pair of booleans, which collapsed a 403 into
  // the same "failed" bit as a 500 and offered a Retry that could never
  // succeed (#2429).
  const [failuresAnswer, setFailuresAnswer] = useState<Answer<LoadFailures>>(null);
  const overview = answerFor(overviewAnswer, currentOrgId);
  const vulnerabilities = answerFor(vulnerabilityAnswer, currentOrgId);
  const adminReporting = answerFor(adminAnswer, currentOrgId);
  const lastUpdated = answerFor(updatedAnswer, currentOrgId);
  // No outcome yet for this organization: its first read is still running.
  const outcome = answerFor(failuresAnswer, currentOrgId);
  const isInitialLoading = outcome === null;
  const loadFailures = outcome ?? NO_FAILURES;
  // The admin counts are a read of their own: only their card waits for it.
  const [adminPending, setAdminPending] = useState(true);
  const adminLoading = !adminReporting && adminPending;
  const [loading, setLoading] = useState(true);
  const { antivirus, firewall, reload: reloadProtection } = useProtectionCounts();
  const encryption = useEncryptionCounts();
  // Monotonic request id: a slow response for the previous org must not
  // overwrite the data for the org just switched to.
  const requestSeq = useRef(0);
  const fetchSecurityData = useCallback(async () => {
    const seq = ++requestSeq.current;
    const isCurrent = () => seq === requestSeq.current;
    const orgId = useOrgStore.getState().currentOrgId ?? null;
    setLoading(true);
    setAdminPending(true);
    void (async () => {
      // The dashboard answer counts every device and cuts its list of flagged
      // ones, so the card reads the audit's own counts. A failure is said in
      // the card, not in the page banner: every other card is unaffected.
      let reporting: AdminReporting | null = null;
      try {
        reporting = normalizeAdminReporting(
          await fetchJson("/security/admin-audit?limit=1"),
        );
      } catch (err) {
        console.warn("[SecurityDashboard] admin audit counts failed:", err);
      }
      if (!isCurrent()) return;
      setAdminAnswer(reporting && { orgId, value: reporting });
      setAdminPending(false);
    })();
    const failures: LoadFailures = { ...NO_FAILURES };
    await Promise.all([
      (async () => {
        try {
          const overviewData = await fetchJson("/security/dashboard");
          if (isCurrent())
            setOverviewAnswer({ orgId, value: normalizeOverview(overviewData) });
        } catch (err) {
          // Keep any previously loaded data on refresh failure rather than
          // clobbering the dashboard with fabricated zeros.
          failures.overview = errorKindOf(err);
        }
      })(),
      (async () => {
        try {
          const vulnerabilityData = await fetchJson("/vulnerabilities/stats");
          if (isCurrent())
            setVulnerabilityAnswer({ orgId, value: normalizeVulnerabilities(vulnerabilityData) });
        } catch (err) {
          failures.vulnerabilities = errorKindOf(err);
        }
      })(),
    ]);
    if (!isCurrent()) return;
    setFailuresAnswer({ orgId, value: failures });
    const outcomes = Object.values(failures);
    if (outcomes.includes("none") && !outcomes.includes("other")) setUpdatedAnswer({ orgId, value: new Date() });
    setLoading(false);
  }, []);
  // Refetch when the header switcher changes org (#9642). fetchWithAuth reads the
  // selected org at call time, so readOrgId only needs to drive the effect.
  useEffect(() => {
    fetchSecurityData();
  }, [fetchSecurityData, readOrgId]);
  const { reload: reloadEncryption } = encryption;
  const refreshAll = useCallback(() => {
    void fetchSecurityData();
    reloadProtection();
    reloadEncryption();
  }, [fetchSecurityData, reloadProtection, reloadEncryption]);
  const score = overview?.securityScore ?? null;
  const band = score === null ? null : scoreBand(score);
  const ovData = overview ?? defaultOverview;
  const adminDevices = ovData.adminAudit.devices.slice(0, 3);
  const organizationOf = useDeviceOrganizations(adminDevices.map(({ id, name, hostname }) => ({ id, hostname: hostname ?? name })));
  const vulnData = vulnerabilities ?? defaultVulnerabilities;
  const { passwordPolicy } = ovData;
  // The percentage above them is of the measured devices, so the rows have none.
  const passwordRows: CountRow[] = passwordPolicy
    ? [
        { key: "compliant", label: t("securityPasswordPolicyPage.compliant"), count: passwordPolicy.compliant, always: passwordPolicy.measured > 0 },
        { key: "nonCompliant", label: t("securityPasswordPolicyPage.nonCompliant"), count: passwordPolicy.nonCompliant, always: passwordPolicy.measured > 0 },
        { key: "unknown", label: t("securityPasswordPolicyPage.unknown"), count: passwordPolicy.unknown },
        { key: "notReported", label: t("securityDeviceList.notReported"), count: passwordPolicy.notReported },
      ].map((row) => ({ ...row, condition: PASSWORD_COUNTS[row.key as keyof typeof PASSWORD_COUNTS] }))
    : [];
  const sortedRecommendations = useMemo(
    () =>
      [...ovData.recommendations].sort(
        (a, b) => priorityOrder[a.priority] - priorityOrder[b.priority],
      ),
    [ovData.recommendations],
  );
  // NB: these are LoadErrorKind strings now, so they must be compared against
  // 'none' — a bare truthiness check would treat "none" as a failure.
  const anyLoadFailed =
    loadFailures.overview !== "none" || loadFailures.vulnerabilities !== "none";
  const bothDenied =
    loadFailures.overview === "denied" &&
    loadFailures.vulnerabilities === "denied";
  const anyDenied =
    loadFailures.overview === "denied" ||
    loadFailures.vulnerabilities === "denied";
  // Retry is only offered when something retryable actually failed. A 403 is
  // terminal for this user, so a Retry beside it would loop forever.
  const anyTransient =
    loadFailures.overview === "other" || loadFailures.vulnerabilities === "other";
  const bothFailed =
    loadFailures.overview !== "none" && loadFailures.vulnerabilities !== "none";
  // A tenant with no devices reporting gets a real empty state, never a
  // fabricated 0/100 "High risk" screen.
  const isEmptyTenant =
    overview !== null &&
    !anyLoadFailed &&
    ovData.encryption.total === 0 &&
    ovData.adminAudit.deviceCount === 0 &&
    ovData.trend.length === 0 &&
    ovData.recommendations.length === 0 &&
    vulnData.total === 0;
  const vulnerabilityRows = [
    {
      label: t("securitySecurityDashboard.critical"),
      value: vulnData.critical,
      severity: "critical" as const,
    },
    {
      label: t("securitySecurityDashboard.high"),
      value: vulnData.high,
      severity: "high" as const,
    },
    {
      label: t("securitySecurityDashboard.medium"),
      value: vulnData.medium,
      severity: "medium" as const,
    },
    {
      label: t("securitySecurityDashboard.low"),
      value: vulnData.low,
      severity: "low" as const,
    },
  ];
  const flaggedDevices = Math.max(
    adminReporting?.devicesWithIssues ?? 0,
    ovData.adminAudit.devices.length,
  );
  const flaggedCountIsMinimum =
    !adminReporting && ovData.adminAudit.devices.length >= FLAGGED_DEVICES_MAX;
  const noDeviceReportedAdmins =
    adminReporting?.reported === 0 && flaggedDevices === 0;
  const noAdminDevices = (adminReporting?.total ?? ovData.totalDevices) === 0;
  const adminCount = (value: number) =>
    // A zero is a reading only when some device reported.
    value === 0 && !adminReporting?.reported ? (
      adminLoading ? (
        <span aria-hidden="true" className="text-muted-foreground">
          …
        </span>
      ) : (
        <MissingValue
          reason={
            noAdminDevices
              ? "notApplicable"
              : adminReporting
                ? "notReported"
                : "unknown"
          }
        />
      )
    ) : (
      formatNumber(value)
    );

  const pageHeader = (
    <PageHeader
      title={t("securitySecurityDashboard.security")}
      description={t(
        "securitySecurityDashboard.trackProtectionCoverageVulnerabilitiesAndPolicyCompliance",
      )}
      actions={<>
        {/* Refresh is an error-recovery affordance here; on a fully-denied
            dashboard it could only 403 again, so it is withheld. */}
        {!bothDenied && (
          <button
            type="button"
            onClick={refreshAll}
            title={t("securitySecurityDashboard.refreshTooltip")}
            className="inline-flex h-9 items-center gap-2 rounded-md border bg-background px-3 text-sm hover:bg-muted"
            disabled={loading}
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="h-4 w-4" />
            )}
            {t("securitySecurityDashboard.refresh")}
          </button>
        )}
        {lastUpdated && !bothDenied && (
          <span className="text-xs text-muted-foreground">
            {t("securitySecurityDashboard.updated", {
              time: formatTime(lastUpdated, { timeZone: timezone }),
            })}
          </span>
        )}
      </>}
    />
  );

  // Nothing on this dashboard is readable by this user. Terminate the render
  // here: falling through would paint the normal body from `defaultOverview` /
  // `defaultVulnerabilities` and tell someone who is not allowed to see the data
  // that they have 0 critical vulnerabilities and 0% AV coverage — exactly the
  // fabricated-zeros hazard `isEmptyTenant` exists to prevent (it can't help
  // here: it requires `overview !== null`, and a 403 leaves it null). (#2429)
  if (bothDenied) {
    return (
      <div className="space-y-6">
        {pageHeader}
        <AccessDenied
          testId="security-dashboard-denied"
          message={t("securitySecurityDashboard.accessDeniedMessage")}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {pageHeader}

      {anyLoadFailed && (
          <div
            className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-center"
            data-testid="security-dashboard-load-error"
            role="alert"
          >
            <p className="text-sm text-destructive">
              {/* Copy must match the affordance below it. The "everything is
                  broken, check your connection" line is reserved for a purely
                  transient total failure — a mixed denied+transient load is
                  partial, and blaming the user's connection for a permission
                  denial would be wrong. With nothing retryable, say so plainly
                  and render no Retry. */}
              {!anyTransient
                ? t("securitySecurityDashboard.someSecurityDataPermissionDenied")
                : bothFailed && !anyDenied
                  ? t("securitySecurityDashboard.securityDataCouldNotBeLoaded")
                  : t(
                      "securitySecurityDashboard.someSecurityDataCouldNotBeLoaded",
                    )}
            </p>
            {anyTransient && (
              <button
                type="button"
                onClick={refreshAll}
                data-testid="security-dashboard-retry"
                className="mt-2 inline-flex items-center gap-1 text-sm text-primary hover:underline"
              >
                <RefreshCw className="h-3 w-3" />
                {t("securitySecurityDashboard.retry")}
              </button>
            )}
          </div>
      )}

      {ENABLE_EDR_INTEGRATIONS && <EdrSummaryPanel />}

      <div className="grid gap-6 lg:grid-cols-12">
        {isInitialLoading ? (
          <>
            <div className="h-64 rounded-lg border bg-muted/30 p-6 shadow-xs lg:col-span-4" />
            <div className="h-64 rounded-lg border bg-muted/30 p-6 shadow-xs lg:col-span-8" />
            <div className="h-56 rounded-lg border bg-muted/30 p-6 shadow-xs lg:col-span-4" />
            <div className="h-56 rounded-lg border bg-muted/30 p-6 shadow-xs lg:col-span-4" />
            <div className="h-56 rounded-lg border bg-muted/30 p-6 shadow-xs lg:col-span-4" />
            <div className="h-56 rounded-lg border bg-muted/30 p-6 shadow-xs lg:col-span-4" />
            <div className="h-56 rounded-lg border bg-muted/30 p-6 shadow-xs lg:col-span-4" />
            <div className="h-56 rounded-lg border bg-muted/30 p-6 shadow-xs lg:col-span-4" />
            <div className="h-64 rounded-lg border bg-muted/30 p-6 shadow-xs lg:col-span-12" />
          </>
        ) : isEmptyTenant ? (
          <div className="rounded-lg border border-dashed bg-card p-10 text-center lg:col-span-12">
            <ShieldCheck className="mx-auto h-8 w-8 text-muted-foreground" />
            <p className="mt-3 text-sm font-semibold">
              {t("securitySecurityDashboard.noDevicesReportingYet")}
            </p>
            <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
              {t(
                "securitySecurityDashboard.securityPostureAppearsOnceDevicesReport",
              )}
            </p>
            <a
              href="/devices"
              className="mt-4 inline-flex items-center gap-1 text-sm text-primary hover:underline"
            >
              {t("securitySecurityDashboard.goToDevices")}
              <ChevronRight className="h-3 w-3" />
            </a>
          </div>
        ) : (
          <>
            <div data-testid="security-overview-score-card" className="rounded-lg border bg-card p-6 shadow-xs lg:col-span-4">
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm text-muted-foreground">
                    {t("securitySecurityDashboard.securityScore")}
                  </p>
                  <div className="mt-2 flex items-baseline gap-2">
                    <span
                      className={cn(
                        "text-3xl font-semibold",
                        band ? band.text : "text-muted-foreground",
                      )}
                    >
                      {score === null ? "—" : Math.round(score)}
                    </span>
                    {(score !== null || !overview) && (
                      <span className="text-sm text-muted-foreground">/ 100</span>
                    )}
                  </div>
                </div>
                <div
                  className={cn(
                    "rounded-full border p-2.5",
                    band?.chip ?? "bg-muted/30 text-muted-foreground",
                  )}
                >
                  <ShieldCheck className="h-4 w-4" />
                </div>
              </div>
              <div className="mt-4 space-y-2">
                {score !== null && band ? (
                  <>
                    <div
                      className={cn(
                        "inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium",
                        band.chip,
                      )}
                    >
                      {scoreWord(score, t)}
                    </div>
                    <div className="h-2 w-full rounded-full bg-muted">
                      <div
                        className={cn(
                          "h-2 rounded-full",
                          band.mark,
                          widthPercentClass(score),
                        )}
                      />
                    </div>
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>0</span>
                      <span>100</span>
                    </div>
                  </>
                ) : overview ? (
                  <NotMeasured testId="security-overview-score-not-measured" />
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t("securitySecurityDashboard.dataUnavailable")}
                  </p>
                )}
              </div>
              {(ovData.totalDevices ?? 0) >= POSTURE_DEVICES_MAX && (
                <p className="mt-3 text-xs text-muted-foreground">
                  {t("securitySecurityDashboard.postureCapped", { limit: formatNumber(POSTURE_DEVICES_MAX) })}
                </p>
              )}
              <div className="mt-4 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  {t("securitySecurityDashboard.overallPosture")}
                </span>
                <a
                  href="/security/score"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {t("securitySecurityDashboard.viewDetails")}
                  <ChevronRight className="h-3 w-3" />
                </a>
              </div>
            </div>

            <div data-testid="security-overview-trend-card" className="rounded-lg border bg-card p-6 shadow-xs lg:col-span-8">
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm font-semibold">
                    {t("securitySecurityDashboard.securityScoreTrend")}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t("securitySecurityDashboard.scoreMovementOverTime")}
                  </p>
                </div>
                <div className="rounded-full border bg-muted/30 p-2.5">
                  <TrendingUp className="h-4 w-4 text-muted-foreground" />
                </div>
              </div>
              <div className="mt-4 h-64">
                {!overview || overview.trend.length === 0 ? (
                  <div className="flex h-full items-center justify-center rounded-md border border-dashed text-xs text-muted-foreground">
                    {overview
                      ? t("securityScoreDetailPage.notMeasuredTitle")
                      : t("securitySecurityDashboard.dataUnavailable")}
                  </div>
                ) : (
                  <ResponsiveContainer width={chartWidth} height="100%">
                    <LineChart data={overview.trend}>
                      <CartesianGrid
                        strokeDasharray="3 3"
                        className="stroke-muted"
                      />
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
                      <Line
                        type="monotone"
                        isAnimationActive={false}
                        dataKey="score"
                        name={t("securitySecurityDashboard.securityScore")}
                        stroke={band?.line ?? "hsl(var(--muted-foreground))"}
                        strokeWidth={2}
                        dot={false}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                )}
              </div>
              <div className="mt-4 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  {t("securitySecurityDashboard.trendInsights")}
                </span>
                <a
                  href="/security/trends"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {t("securitySecurityDashboard.viewDetails")}
                  <ChevronRight className="h-3 w-3" />
                </a>
              </div>
            </div>

            <div data-testid="security-overview-vulnerabilities-card" className="rounded-lg border bg-card p-6 shadow-xs lg:col-span-4">
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm font-semibold">
                    {t("securitySecurityDashboard.vulnerabilities")}
                  </p>
                  {vulnerabilities && (
                    <p className="text-xs text-muted-foreground">
                      {t("securitySecurityDashboard.openItems", {
                        count: vulnerabilities.total,
                        countLabel: formatNumber(vulnerabilities.total),
                      })}
                    </p>
                  )}
                </div>
                <div className="rounded-full border bg-muted/30 p-2.5">
                  <AlertTriangle className="h-4 w-4 text-muted-foreground" />
                </div>
              </div>
              <div className="mt-4 space-y-3">
                {vulnerabilities ? (
                  vulnerabilityRows.map((row) => (
                    <a
                      key={row.label}
                      href={`/vulnerabilities${encodeVulnHash({ tab: "cves", status: "open", severity: row.severity })}`}
                      className="-mx-2 flex items-center justify-between rounded-md px-2 py-1 text-sm hover:bg-muted/50"
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            "h-2.5 w-2.5 rounded-full",
                            severityStyles[row.severity],
                          )}
                        />
                        <span>{row.label}</span>
                      </div>
                      <span className="inline-flex items-center gap-1 font-medium">
                        {formatNumber(row.value)}
                        <ChevronRight className="h-3 w-3 text-muted-foreground" />
                      </span>
                    </a>
                  ))
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t("securitySecurityDashboard.dataUnavailable")}
                  </p>
                )}
              </div>
              <div className="mt-4 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  {t("securitySecurityDashboard.acrossAllAssets")}
                </span>
                <a
                  href="/vulnerabilities"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {t("securitySecurityDashboard.viewDetails")}
                  <ChevronRight className="h-3 w-3" />
                </a>
              </div>
            </div>

            <DeviceCountsCard
              testId="security-overview-antivirus-card"
              title={t("securitySecurityDashboard.antivirusCoverage")}
              caption={(count) => t("securitySecurityDashboard.devicesTracked", { count, countLabel: formatNumber(count) })}
              icon={ShieldCheck}
              read={antivirus}
              path="/security/antivirus"
              conditions={ANTIVIRUS_COUNTS}
              labels={{
                protected: t("securityAntivirusPage.protected"),
                unprotected: t("securityAntivirusPage.unprotected"),
                unknown: t("securityAntivirusPage.statusUnknown"),
                notReported: t("securityDeviceList.notReported"),
              }}
              covered="protected"
              bar="bg-emerald-500"
              footer={t("securitySecurityDashboard.realTimeProtection")}
            />

            <DeviceCountsCard
              testId="security-overview-firewall-card"
              title={t("securitySecurityDashboard.firewallStatus")}
              caption={(count) => t("securitySecurityDashboard.devicesAudited", { count, countLabel: formatNumber(count) })}
              icon={Shield}
              read={firewall}
              path="/security/firewall"
              conditions={FIREWALL_COUNTS}
              labels={{
                enabled: t("factsSecurity:values.on"),
                disabled: t("factsSecurity:values.off"),
                unknown: t("securityFirewallPage.unknown"),
                notReported: t("securityDeviceList.notReported"),
              }}
              covered="enabled"
              bar="bg-sky-500"
              footer={t("securitySecurityDashboard.networkDefense")}
            />

            <EncryptionOverviewCard read={encryption} />

            <div data-testid="security-overview-password-card" className="rounded-lg border bg-card p-6 shadow-xs lg:col-span-4">
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm font-semibold">
                    {t("securitySecurityDashboard.passwordPolicy")}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t("securitySecurityDashboard.compliantDevices")}
                  </p>
                </div>
                <div className="rounded-full border bg-muted/30 p-2.5">
                  <KeyRound className="h-4 w-4 text-muted-foreground" />
                </div>
              </div>
              <div className="mt-4 space-y-3">
                {passwordPolicy ? (
                  <>
                    {passwordPolicy.percent === null ? (
                      <p className="text-sm font-medium" data-testid="security-overview-password-not-measured">
                        {t("securitySecurityDashboard.passwordNoData")}
                      </p>
                    ) : (
                      <>
                        <div className="flex flex-wrap items-baseline gap-x-2">
                          <span className="text-3xl font-semibold" data-testid="security-overview-password-percent">
                            {passwordPolicy.percent}%
                          </span>
                          <span className="text-xs text-muted-foreground" data-testid="security-overview-password-measured">
                            {t("securitySecurityDashboard.passwordCompliantOf", {
                              count: passwordPolicy.measured,
                              compliant: formatNumber(passwordPolicy.compliant),
                              measured: formatNumber(passwordPolicy.measured),
                            })}
                          </span>
                        </div>
                        <div className="h-2 w-full rounded-full bg-muted">
                          <div
                            className={cn(
                              "h-2 rounded-full bg-emerald-500",
                              widthPercentClass(passwordPolicy.percent),
                            )}
                          />
                        </div>
                      </>
                    )}
                    <DeviceCountLinks path="/security/password-policy" rows={passwordRows} />
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t("securitySecurityDashboard.dataUnavailable")}
                  </p>
                )}
              </div>
              <div className="mt-4 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  {t("securitySecurityDashboard.policyAdherence")}
                </span>
                <a
                  href="/security/password-policy"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {t("securitySecurityDashboard.viewDetails")}
                  <ChevronRight className="h-3 w-3" />
                </a>
              </div>
            </div>

            <div data-testid="security-overview-admin-card" className="rounded-lg border bg-card p-6 shadow-xs lg:col-span-4">
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm font-semibold">
                    {t("securitySecurityDashboard.adminAccountAudit")}
                  </p>
                  {overview && (flaggedDevices > 0 || Boolean(adminReporting?.reported)) && (
                    <p className="text-xs text-muted-foreground">
                      {flaggedCountIsMinimum
                        ? t("securitySecurityDashboard.devicesFlaggedAtLeast", {
                            count: flaggedDevices,
                            countLabel: formatNumber(flaggedDevices),
                          })
                        : t("securitySecurityDashboard.devicesFlagged", {
                            count: flaggedDevices,
                            countLabel: formatNumber(flaggedDevices),
                          })}
                    </p>
                  )}
                </div>
                <div className="rounded-full border bg-muted/30 p-2.5">
                  <User className="h-4 w-4 text-muted-foreground" />
                </div>
              </div>
              {overview ? (
                <>
                  <div className="mt-4 grid grid-cols-2 gap-3">
                    <div>
                      <p className="hyphens-auto wrap-break-word text-xs text-muted-foreground">
                        {t("securitySecurityDashboard.defaultAdmins")}
                      </p>
                      <p className="mt-1 text-lg font-semibold">
                        {adminCount(overview.adminAudit.defaultAccounts)}
                      </p>
                    </div>
                    <div>
                      <p className="hyphens-auto wrap-break-word text-xs text-muted-foreground">
                        {t("securitySecurityDashboard.weakAdmins")}
                      </p>
                      <p className="mt-1 text-lg font-semibold">
                        {/* No agent sends the age of a password yet, so 0 is not "none is old". */}
                        {overview.adminAudit.weakAccounts === 0 ? t("securityDeviceList.notReported") : adminCount(overview.adminAudit.weakAccounts)}
                      </p>
                    </div>
                  </div>
                  <div className="mt-4 space-y-2">
                    {adminDevices.length > 0 ? (
                      <div className="divide-y">
                        {adminDevices.map((device) => (
                          <a
                            key={device.id}
                            href={`/devices/${device.id}`}
                            className="-mx-2 flex items-center justify-between gap-2 rounded-md px-2 py-2 text-xs hover:bg-muted/50"
                          >
                            <div className="min-w-0">
                              <p className="font-medium [overflow-wrap:anywhere]">{device.name}</p>
                              {device.hostname && (
                                <p
                                  className="truncate text-muted-foreground"
                                  title={device.hostname}
                                >
                                  {device.hostname}
                                </p>
                              )}
                              {organizationOf(device.id) !== undefined && (
                                <p className="truncate text-muted-foreground" data-testid={`security-overview-admin-org-${device.id}`}>
                                  {organizationOf(device.id) ?? t("securityScope.org", { name: t("common:stateParts.missing.unknown") })}
                                </p>
                              )}
                              {device.issue && (
                                <p className="text-muted-foreground">
                                  {adminIssueLabel(device.issue, t)}
                                </p>
                              )}
                            </div>
                            <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                          </a>
                        ))}
                        {flaggedDevices > adminDevices.length && (
                          <a
                            href="/security/admin-audit#accounts=any_issue"
                            className="block py-2 text-xs text-primary hover:underline"
                          >
                            {flaggedCountIsMinimum
                              ? t("securitySecurityDashboard.viewAllFlagged")
                              : t("securitySecurityDashboard.moreDevices", {
                                  count: flaggedDevices - adminDevices.length,
                                })}
                          </a>
                        )}
                      </div>
                    ) : (
                      flaggedDevices === 0 &&
                      Boolean(adminReporting?.reported) && (
                        <p className="text-xs text-muted-foreground">
                          {t(
                            "securitySecurityDashboard.noWeakAdminAccountsDetected",
                          )}
                        </p>
                      )
                    )}
                    {adminLoading ? (
                      <p
                        role="status"
                        data-testid="security-overview-admin-loading"
                        className="text-xs text-muted-foreground"
                      >
                        {t("common:states.loading")}
                      </p>
                    ) : noAdminDevices ? (
                      <p className="text-xs text-muted-foreground">
                        {t("securitySecurityDashboard.adminNoDevices")}
                      </p>
                    ) : !adminReporting ? (
                      <p className="text-xs text-muted-foreground">
                        {t("securitySecurityDashboard.adminReportingUnknown")}
                      </p>
                    ) : (
                      adminReporting.notReported > 0 && (
                        <p className="text-xs text-muted-foreground">
                          {t("securitySecurityDashboard.adminNotReported", {
                            count: adminReporting.notReported,
                            countLabel: formatNumber(
                              adminReporting.notReported,
                            ),
                          })}
                        </p>
                      )
                    )}
                  </div>
                </>
              ) : (
                <p className="mt-4 text-xs text-muted-foreground">
                  {t("securitySecurityDashboard.dataUnavailable")}
                </p>
              )}
              <div className="mt-4 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  {t("securitySecurityDashboard.privilegedAccess")}
                </span>
                <a
                  href="/security/admin-audit"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {t("securitySecurityDashboard.viewDetails")}
                  <ChevronRight className="h-3 w-3" />
                </a>
              </div>
            </div>

            <div data-testid="security-overview-recommendations-card" className="rounded-lg border bg-card p-6 shadow-xs lg:col-span-12">
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm font-semibold">
                    {t("securitySecurityDashboard.securityRecommendations")}
                  </p>
                  {overview && (
                    <p className="text-xs text-muted-foreground">
                      {t("securitySecurityDashboard.actionsPrioritized", {
                        count: sortedRecommendations.length,
                        countLabel: formatNumber(sortedRecommendations.length),
                      })}
                    </p>
                  )}
                </div>
                <div className="rounded-full border bg-muted/30 p-2.5">
                  <Sparkles className="h-4 w-4 text-muted-foreground" />
                </div>
              </div>
              <div className="mt-4 grid gap-3 lg:grid-cols-2">
                {!overview ? (
                  <p className="text-xs text-muted-foreground lg:col-span-2">
                    {t("securitySecurityDashboard.dataUnavailable")}
                  </p>
                ) : sortedRecommendations.length > 0 ? (
                  sortedRecommendations.map((rec) => (
                    <div key={rec.id} className="rounded-md bg-muted/30 p-4">
                      <div className="flex items-start justify-between gap-4">
                        <div className="min-w-0 [overflow-wrap:anywhere]">
                          <p className="text-sm font-medium">{rec.title}</p>
                          {rec.description && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              {rec.description}
                            </p>
                          )}
                        </div>
                        <span
                          className={cn(
                            "shrink-0 rounded-full border px-2 py-1 chart-legend-xs font-semibold uppercase",
                            priorityStyles[rec.priority],
                          )}
                        >
                          {severityLabel(rec.priority, t)}
                        </span>
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground lg:col-span-2">
                    {t(
                      "securitySecurityDashboard.noRecommendationsRightNowKeepMonitoringFor",
                    )}
                  </div>
                )}
              </div>
              <div className="mt-4 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  {t("securitySecurityDashboard.remediationGuidance")}
                </span>
                <a
                  href={OPEN_RECOMMENDATIONS}
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {t("securitySecurityDashboard.viewDetails")}
                  <ChevronRight className="h-3 w-3" />
                </a>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
