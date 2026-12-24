import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronRight,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  User,
} from "lucide-react";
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
import { cn, formatNumber, widthPercentClass } from "@/lib/utils";
import { fetchWithAuth } from "@/stores/auth";
import { useOrgStore } from "@/stores/orgStore";
import { MissingValue } from "../shared/states/MissingValue";
import { adminIssueLabel, severityLabel } from "./securityLabels";
import { errorKindOf, throwIfNotOk, type LoadErrorKind } from "@/lib/httpError";
import AccessDenied from "../shared/AccessDenied";
import { deviceDisplayLabel, deviceSecondaryHostname } from "../../lib/deviceDisplayLabel";
import { ENABLE_EDR_INTEGRATIONS } from "../../lib/featureFlags";
import EdrSummaryPanel from "./EdrSummaryPanel";
import { encodeVulnHash } from "../vulnerabilities/vulnHash";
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
  // `unknown` = devices whose agent collector failed or never reported (#8252);
  // counted on their own, never folded into unprotected / disabled.
  antivirus: {
    protected: number;
    unprotected: number;
    unknown: number;
  };
  firewall: {
    enabled: number;
    disabled: number;
    unknown: number;
  };
  encryption: {
    bitlockerEnabled: number;
    bitlockerPartial: number;
    filevaultEnabled: number;
    filevaultPartial: number;
    total: number;
  };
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
type ScoreMeta = {
  labelKey: string;
  text: string;
  bar: string;
  badge: string;
};
const priorityOrder: Record<Priority, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};
const priorityStyles: Record<Priority, string> = {
  critical: "bg-red-500/15 text-red-700 border-red-500/30",
  high: "bg-orange-500/15 text-orange-700 border-orange-500/30",
  medium: "bg-yellow-500/15 text-yellow-800 border-yellow-500/30",
  low: "bg-blue-500/15 text-blue-700 border-blue-500/30",
};
const severityStyles: Record<Priority, string> = {
  critical: "bg-red-500",
  high: "bg-orange-500",
  medium: "bg-yellow-500",
  low: "bg-blue-500",
};
const defaultOverview: SecurityOverview = {
  securityScore: null,
  antivirus: { protected: 0, unprotected: 0, unknown: 0 },
  firewall: { enabled: 0, disabled: 0, unknown: 0 },
  encryption: {
    bitlockerEnabled: 0,
    bitlockerPartial: 0,
    filevaultEnabled: 0,
    filevaultPartial: 0,
    total: 0,
  },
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
const getScoreMeta = (score: number): ScoreMeta => {
  if (score >= 80) {
    return {
      labelKey: "securitySecurityDashboard.strong",
      text: "text-emerald-600",
      bar: "bg-emerald-500",
      badge: "bg-emerald-500/10 text-emerald-700 border-emerald-500/30",
    };
  }
  if (score >= 60) {
    return {
      labelKey: "securitySecurityDashboard.elevated",
      text: "text-amber-600",
      bar: "bg-amber-500",
      badge: "bg-amber-500/10 text-amber-700 border-amber-500/30",
    };
  }
  return {
    labelKey: "securitySecurityDashboard.highRisk",
    text: "text-red-600",
    bar: "bg-red-500",
    badge: "bg-red-500/10 text-red-700 border-red-500/30",
  };
};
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
  return { compliant, measured, unknown, notReported, percent: measured > 0 ? Math.round((compliant / measured) * 100) : null };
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
  const antivirusRecord = getRecord(
    data.antivirus ??
      data.av ??
      data.endpointProtection ??
      data.protection ??
      data.antivirusStatus,
  );
  const antivirusProtected = pickNumber(
    antivirusRecord.protected,
    antivirusRecord.enabled,
    antivirusRecord.active,
    data.protectedDevices,
    data.protectedEndpoints,
  );
  const antivirusUnprotected = pickNumber(
    antivirusRecord.unprotected,
    antivirusRecord.disabled,
    antivirusRecord.inactive,
    data.unprotectedDevices,
    data.unprotectedEndpoints,
  );
  const antivirusUnknown = pickNumber(antivirusRecord.unknown);
  const firewallRecord = getRecord(data.firewall ?? data.firewallStatus);
  const firewallEnabled = pickNumber(
    firewallRecord.enabled,
    firewallRecord.active,
    firewallRecord.on,
    data.firewallEnabled,
  );
  const firewallDisabled = pickNumber(
    firewallRecord.disabled,
    firewallRecord.inactive,
    firewallRecord.off,
    data.firewallDisabled,
  );
  const firewallUnknown = pickNumber(firewallRecord.unknown);
  const encryptionRecord = getRecord(
    data.encryption ?? data.diskEncryption ?? data.encryptionStatus,
  );
  const bitlockerEnabled = pickNumber(
    encryptionRecord.bitlockerEnabled,
    encryptionRecord.bitlocker,
    encryptionRecord.windowsEnabled,
    encryptionRecord.bitlockerCount,
  );
  const filevaultEnabled = pickNumber(
    encryptionRecord.filevaultEnabled,
    encryptionRecord.filevault,
    encryptionRecord.macosEnabled,
    encryptionRecord.filevaultCount,
  );
  const bitlockerPartial = pickNumber(encryptionRecord.bitlockerPartial);
  const filevaultPartial = pickNumber(encryptionRecord.filevaultPartial);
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
    antivirus: {
      protected: antivirusProtected,
      unprotected: antivirusUnprotected,
      unknown: antivirusUnknown,
    },
    firewall: {
      enabled: firewallEnabled,
      disabled: firewallDisabled,
      unknown: firewallUnknown,
    },
    encryption: {
      bitlockerEnabled,
      bitlockerPartial,
      filevaultEnabled,
      filevaultPartial,
      total: encryptionTotal ?? bitlockerEnabled + filevaultEnabled,
    },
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
interface SecurityDashboardProps {
  timezone?: string;
}
export default function SecurityDashboard({
  timezone,
}: SecurityDashboardProps) {
  const { t } = useTranslation("security");
  const [overview, setOverview] = useState<SecurityOverview | null>(null);
  const [vulnerabilities, setVulnerabilities] =
    useState<VulnerabilitySummary | null>(null);
  // Each answer keeps the organization it is about: a failed overview read keeps
  // the earlier one on screen, and the counts must not be another organization's.
  const [overviewOrgId, setOverviewOrgId] = useState<string | null>(null);
  const [adminAnswer, setAdminAnswer] = useState<{
    orgId: string | null;
    reporting: AdminReporting;
  } | null>(null);
  const adminReporting =
    adminAnswer?.orgId === overviewOrgId ? (adminAnswer?.reporting ?? null) : null;
  // The admin counts are a read of their own: only their card waits for it.
  const [adminPending, setAdminPending] = useState(true);
  const [loading, setLoading] = useState(true);
  // Also while the devices on screen are still those of another organization.
  const adminLoading =
    !adminReporting &&
    (adminPending || (loading && adminAnswer?.orgId !== overviewOrgId));
  // Per-axis load outcome. Was a pair of booleans, which collapsed a 403 into
  // the same "failed" bit as a 500 and offered a Retry that could never
  // succeed (#2429).
  const [loadFailures, setLoadFailures] = useState<{
    overview: LoadErrorKind;
    vulnerabilities: LoadErrorKind;
  }>({
    overview: "none",
    vulnerabilities: "none",
  });
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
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
      setAdminAnswer(reporting && { orgId, reporting });
      setAdminPending(false);
    })();
    const failures: { overview: LoadErrorKind; vulnerabilities: LoadErrorKind } =
      { overview: "none", vulnerabilities: "none" };
    await Promise.all([
      (async () => {
        try {
          const overviewData = await fetchJson("/security/dashboard");
          if (isCurrent()) {
            setOverview(normalizeOverview(overviewData));
            setOverviewOrgId(orgId);
          }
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
            setVulnerabilities(normalizeVulnerabilities(vulnerabilityData));
        } catch (err) {
          failures.vulnerabilities = errorKindOf(err);
        }
      })(),
    ]);
    if (!isCurrent()) return;
    setLoadFailures(failures);
    setLastUpdated(new Date());
    setLoading(false);
  }, []);
  // Refetch when the header switcher changes org (#9642). fetchWithAuth reads the
  // selected org at call time, so currentOrgId only needs to drive the effect.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  useEffect(() => {
    fetchSecurityData();
  }, [fetchSecurityData, currentOrgId]);
  const score = overview?.securityScore ?? null;
  const scoreMeta = useMemo(
    () => (score === null ? null : getScoreMeta(score)),
    [score],
  );
  const ovData = overview ?? defaultOverview;
  const vulnData = vulnerabilities ?? defaultVulnerabilities;
  const antivirusTotal =
    ovData.antivirus.protected +
    ovData.antivirus.unprotected +
    ovData.antivirus.unknown;
  const antivirusProtectedPercent = antivirusTotal
    ? Math.round((ovData.antivirus.protected / antivirusTotal) * 100)
    : 0;
  const antivirusUnprotectedPercent = antivirusTotal
    ? Math.round((ovData.antivirus.unprotected / antivirusTotal) * 100)
    : 0;
  const antivirusUnknownPercent = antivirusTotal
    ? Math.round((ovData.antivirus.unknown / antivirusTotal) * 100)
    : 0;
  const firewallTotal =
    ovData.firewall.enabled +
    ovData.firewall.disabled +
    ovData.firewall.unknown;
  const firewallEnabledPercent = firewallTotal
    ? Math.round((ovData.firewall.enabled / firewallTotal) * 100)
    : 0;
  const firewallDisabledPercent = firewallTotal
    ? Math.round((ovData.firewall.disabled / firewallTotal) * 100)
    : 0;
  const firewallUnknownPercent = firewallTotal
    ? Math.round((ovData.firewall.unknown / firewallTotal) * 100)
    : 0;
  const encryptionEnabledTotal =
    ovData.encryption.bitlockerEnabled + ovData.encryption.filevaultEnabled;
  const encryptionTotal = ovData.encryption.total || encryptionEnabledTotal;
  const encryptionPercent = encryptionTotal
    ? Math.round((encryptionEnabledTotal / encryptionTotal) * 100)
    : 0;
  const { passwordPolicy } = ovData;
  const sortedRecommendations = useMemo(
    () =>
      [...ovData.recommendations].sort(
        (a, b) => priorityOrder[a.priority] - priorityOrder[b.priority],
      ),
    [ovData.recommendations],
  );
  const isInitialLoading = loading && !lastUpdated;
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
    antivirusTotal === 0 &&
    firewallTotal === 0 &&
    encryptionTotal === 0 &&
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
  const adminDevices = ovData.adminAudit.devices.slice(0, 3);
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
    <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
      <div>
        <h1 className="text-xl font-semibold">
          {t("securitySecurityDashboard.security")}
        </h1>
        <p className="text-sm text-muted-foreground">
          {t(
            "securitySecurityDashboard.trackProtectionCoverageVulnerabilitiesAndPolicyCompliance",
          )}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {/* Refresh is an error-recovery affordance here; on a fully-denied
            dashboard it could only 403 again, so it is withheld. */}
        {!bothDenied && (
          <button
            type="button"
            onClick={fetchSecurityData}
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
      </div>
    </div>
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
                onClick={fetchSecurityData}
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
                        scoreMeta ? scoreMeta.text : "text-muted-foreground",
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
                    scoreMeta?.badge ?? "bg-muted/30 text-muted-foreground",
                  )}
                >
                  <ShieldCheck className="h-4 w-4" />
                </div>
              </div>
              <div className="mt-4 space-y-2">
                {score !== null && scoreMeta ? (
                  <>
                    <div
                      className={cn(
                        "inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium",
                        scoreMeta.badge,
                      )}
                    >
                      {t(/* i18n-dynamic */ scoreMeta.labelKey)}
                    </div>
                    <div className="h-2 w-full rounded-full bg-muted">
                      <div
                        className={cn(
                          "h-2 rounded-full",
                          scoreMeta.bar,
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
                      ? t("securitySecurityDashboard.noDataAvailable")
                      : t("securitySecurityDashboard.dataUnavailable")}
                  </div>
                ) : (
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={overview.trend}>
                      <CartesianGrid
                        strokeDasharray="3 3"
                        className="stroke-muted"
                      />
                      <XAxis
                        dataKey="timestamp"
                        tick={{ fontSize: 10 }}
                        className="text-muted-foreground"
                      />
                      <YAxis
                        domain={[0, 100]}
                        tick={{ fontSize: 10 }}
                        className="text-muted-foreground"
                      />
                      <Tooltip wrapperClassName="chart-tooltip" />
                      <Line
                        type="monotone"
                        dataKey="score"
                        name="Score"
                        stroke="#22c55e"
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

            <div data-testid="security-overview-antivirus-card" className="rounded-lg border bg-card p-6 shadow-xs lg:col-span-4">
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm font-semibold">
                    {t("securitySecurityDashboard.antivirusCoverage")}
                  </p>
                  {overview && (
                    <p className="text-xs text-muted-foreground">
                      {t("securitySecurityDashboard.devicesTracked", {
                        count: formatNumber(antivirusTotal),
                      })}
                    </p>
                  )}
                </div>
                <div className="rounded-full border bg-muted/30 p-2.5">
                  <ShieldCheck className="h-4 w-4 text-muted-foreground" />
                </div>
              </div>
              <div className="mt-4 space-y-3">
                {overview ? (
                  <>
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-muted-foreground">
                        {t("securitySecurityDashboard.protected")}
                      </span>
                      <span className="font-medium">
                        {formatNumber(overview.antivirus.protected)} (
                        {antivirusProtectedPercent}%)
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-muted-foreground">
                        {t("securitySecurityDashboard.unprotected")}
                      </span>
                      <span className="font-medium">
                        {formatNumber(overview.antivirus.unprotected)} (
                        {antivirusUnprotectedPercent}%)
                      </span>
                    </div>
                    {overview.antivirus.unknown > 0 && (
                      <div
                        className="flex items-center justify-between text-sm"
                        data-testid="security-av-unknown"
                      >
                        <span className="text-muted-foreground">
                          {t("securitySecurityDashboard.unknown")}
                        </span>
                        <span className="font-medium">
                          {formatNumber(overview.antivirus.unknown)} (
                          {antivirusUnknownPercent}%)
                        </span>
                      </div>
                    )}
                    <div className="h-2 w-full rounded-full bg-muted">
                      <div
                        className={cn(
                          "h-2 rounded-full bg-emerald-500",
                          widthPercentClass(antivirusProtectedPercent),
                        )}
                      />
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t("securitySecurityDashboard.dataUnavailable")}
                  </p>
                )}
              </div>
              <div className="mt-4 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  {t("securitySecurityDashboard.realTimeProtection")}
                </span>
                <a
                  href="/security/antivirus"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {t("securitySecurityDashboard.viewDetails")}
                  <ChevronRight className="h-3 w-3" />
                </a>
              </div>
            </div>

            <div data-testid="security-overview-firewall-card" className="rounded-lg border bg-card p-6 shadow-xs lg:col-span-4">
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm font-semibold">
                    {t("securitySecurityDashboard.firewallStatus")}
                  </p>
                  {overview && (
                    <p className="text-xs text-muted-foreground">
                      {t("securitySecurityDashboard.devicesAudited", {
                        count: formatNumber(firewallTotal),
                      })}
                    </p>
                  )}
                </div>
                <div className="rounded-full border bg-muted/30 p-2.5">
                  <Shield className="h-4 w-4 text-muted-foreground" />
                </div>
              </div>
              <div className="mt-4 space-y-3">
                {overview ? (
                  <>
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-muted-foreground">
                        {t("securitySecurityDashboard.enabled")}
                      </span>
                      <span className="font-medium">
                        {formatNumber(overview.firewall.enabled)} (
                        {firewallEnabledPercent}%)
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-muted-foreground">
                        {t("securitySecurityDashboard.disabled")}
                      </span>
                      <span className="font-medium">
                        {formatNumber(overview.firewall.disabled)} (
                        {firewallDisabledPercent}%)
                      </span>
                    </div>
                    {overview.firewall.unknown > 0 && (
                      <div
                        className="flex items-center justify-between text-sm"
                        data-testid="security-firewall-unknown"
                      >
                        <span className="text-muted-foreground">
                          {t("securitySecurityDashboard.unknown")}
                        </span>
                        <span className="font-medium">
                          {formatNumber(overview.firewall.unknown)} (
                          {firewallUnknownPercent}%)
                        </span>
                      </div>
                    )}
                    <div className="h-2 w-full rounded-full bg-muted">
                      <div
                        className={cn(
                          "h-2 rounded-full bg-sky-500",
                          widthPercentClass(firewallEnabledPercent),
                        )}
                      />
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t("securitySecurityDashboard.dataUnavailable")}
                  </p>
                )}
              </div>
              <div className="mt-4 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  {t("securitySecurityDashboard.networkDefense")}
                </span>
                <a
                  href="/security/firewall"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {t("securitySecurityDashboard.viewDetails")}
                  <ChevronRight className="h-3 w-3" />
                </a>
              </div>
            </div>

            <div data-testid="security-overview-encryption-card" className="rounded-lg border bg-card p-6 shadow-xs lg:col-span-4">
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm font-semibold">
                    {t("securitySecurityDashboard.encryptionStatus")}
                  </p>
                  {overview && (
                    <p className="text-xs text-muted-foreground">
                      {t("securitySecurityDashboard.devicesReviewed", {
                        count: encryptionTotal,
                        countLabel: formatNumber(encryptionTotal),
                      })}
                    </p>
                  )}
                </div>
                <div className="rounded-full border bg-muted/30 p-2.5">
                  <Lock className="h-4 w-4 text-muted-foreground" />
                </div>
              </div>
              <div className="mt-4 space-y-3">
                {overview ? (
                  <>
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-muted-foreground">
                        {t("securitySecurityDashboard.bitlockerEnabled")}
                      </span>
                      <span className="font-medium">
                        {formatNumber(overview.encryption.bitlockerEnabled)}
                      </span>
                    </div>
                    {overview.encryption.bitlockerPartial > 0 && (
                      <div className="flex items-center justify-between text-sm">
                        <span className="text-muted-foreground">
                          {t("securitySecurityDashboard.bitlockerPartial")}
                        </span>
                        <span className="font-medium">
                          {formatNumber(overview.encryption.bitlockerPartial)}
                        </span>
                      </div>
                    )}
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-muted-foreground">
                        {t("securitySecurityDashboard.filevaultEnabled")}
                      </span>
                      <span className="font-medium">
                        {formatNumber(overview.encryption.filevaultEnabled)}
                      </span>
                    </div>
                    {overview.encryption.filevaultPartial > 0 && (
                      <div className="flex items-center justify-between text-sm">
                        <span className="text-muted-foreground">
                          {t("securitySecurityDashboard.filevaultPartial")}
                        </span>
                        <span className="font-medium">
                          {formatNumber(overview.encryption.filevaultPartial)}
                        </span>
                      </div>
                    )}
                    <div className="h-2 w-full rounded-full bg-muted">
                      <div
                        className={cn(
                          "h-2 rounded-full bg-violet-500",
                          widthPercentClass(encryptionPercent),
                        )}
                      />
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t("securitySecurityDashboard.dataUnavailable")}
                  </p>
                )}
              </div>
              <div className="mt-4 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  {t("securitySecurityDashboard.diskProtection")}
                </span>
                <a
                  href="/security/encryption"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {t("securitySecurityDashboard.viewDetails")}
                  <ChevronRight className="h-3 w-3" />
                </a>
              </div>
            </div>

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
                    {passwordPolicy.notReported > 0 && (
                      <p className="text-xs text-muted-foreground" data-testid="security-overview-password-not-reported">
                        {t("securitySecurityDashboard.passwordNotReported", {
                          count: passwordPolicy.notReported,
                          countLabel: formatNumber(passwordPolicy.notReported),
                        })}
                      </p>
                    )}
                    {passwordPolicy.unknown > 0 && (
                      <p className="text-xs text-muted-foreground" data-testid="security-overview-password-unknown">
                        {t("securitySecurityDashboard.passwordUnknown", {
                          count: passwordPolicy.unknown,
                          countLabel: formatNumber(passwordPolicy.unknown),
                        })}
                      </p>
                    )}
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
                      <p className="text-xs text-muted-foreground">
                        {t("securitySecurityDashboard.defaultAdmins")}
                      </p>
                      <p className="mt-1 text-lg font-semibold">
                        {adminCount(overview.adminAudit.defaultAccounts)}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        {t("securitySecurityDashboard.weakAdmins")}
                      </p>
                      <p className="mt-1 text-lg font-semibold">
                        {adminCount(overview.adminAudit.weakAccounts)}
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
                              <p className="font-medium">{device.name}</p>
                              {device.hostname && (
                                <p
                                  className="truncate text-muted-foreground"
                                  title={device.hostname}
                                >
                                  {device.hostname}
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
                            href="/security/admin-audit"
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
                        <div>
                          <p className="text-sm font-medium">{rec.title}</p>
                          {rec.description && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              {rec.description}
                            </p>
                          )}
                        </div>
                        <span
                          className={cn(
                            "rounded-full border px-2 py-1 chart-legend-xs font-semibold uppercase",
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
                  href="/security/recommendations"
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
