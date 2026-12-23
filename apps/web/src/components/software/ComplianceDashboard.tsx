import { useCallback, useEffect, useRef, useState } from "react";
import {
  Layers,
  AlertTriangle,
  Pencil,
  Plus,
  Power,
  ShieldCheck,
  Trash2,
  Wrench,
  X,} from "lucide-react";
import {
  SOFTWARE_POLICY_NEW_GRACE_PERIOD_HOURS,
  SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS,
} from "@breeze/shared";
import { fetchWithAuth } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import { useDefaultOwnerScope } from "@/hooks/useDefaultOwnerScope";
import { showToast } from "../shared/Toast";
import RemediateConfirmDialog from "./RemediateConfirmDialog";
import PolicyForm, {
  type CatalogOption,
  type PolicyFormValues,
} from "./PolicyForm";
import { useHashState } from "@/lib/useHashState";
import { asList } from "@/lib/asList";
import { runAction, ActionError, handleActionError } from "@/lib/runAction";
import { usePermissions } from "@/lib/permissions";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { replaceUrl, seedRouterHistoryState } from '../../lib/replaceUrl';
import SecurityAgentCoverageStateBadge from "../security/SecurityAgentCoverageStateBadge";
import SecurityAgentCoverageSetupLink from "../security/SecurityAgentCoverageSetupLink";
import SoftwarePolicyCoverageBadge from "./SoftwarePolicyCoverageBadge";
import { SwitchOnPolicyDialog } from "./SwitchOnPolicyDialog";
import { FilterSelect } from "../shared/FilterSelect";
import { EntityLink } from "../shared/EntityLink";
import { ErrorState, LoadingState, loadErrorFromThrown, readBody, useRead } from "../shared/states";
import { writeHashKeys } from "@/lib/hashParams";
import {
  COVERAGE_STATES,
  coverageReasonLabel,
  coverageStateLabel,
  fetchSecurityAgentCoverage,
  isCoverageState,
  totalCounts,
  vendorLabel,
  type CoverageRow,
  type CoverageState,
  type CoverageVendorSummary,
} from "../../lib/securityAgentCoverage";
import { DeviceCell } from "../shared/list";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { hintLabel, removalHint } from "./removal/removalColumn";
type Policy = {
  id: string;
  name: string;
  description?: string;
  // null = partner-wide ("All organizations") template (#2126). Optional
  // because client-side prefill drafts (not yet server rows) omit it.
  orgId?: string | null;
  partnerId?: string | null;
  // Non-null = generated from a configuration policy's feature link; the API
  // answers 409 managed_software_policy_read_only on PATCH/DELETE/remediate.
  managedByLinkId?: string | null;
  mode: "allowlist" | "blocklist" | "audit";
  rules?: {
    software: Array<{
      name: string;
      vendor?: string;
      minVersion?: string;
      maxVersion?: string;
      reason?: string;
      catalogId?: string;
      permittedOnly?: boolean;
      literalName?: boolean;
      autoRemove?: boolean;
    }>;
    allowUnknown?: boolean;
    // Not shown in the editor: programs whose administrator requests the policy answers.
    executable?: unknown[];
  };
  isActive: boolean;
  enforceMode: boolean;
  remediationOptions?: {
    autoUninstall?: boolean;
    autoInstall?: boolean;
    gracePeriod?: number;
    // Not shown in the editor; a save sends it back as stored.
    cooldownMinutes?: number;
  } | null;
  createdAt?: string;
  updatedAt?: string;
};
type ComplianceOverview = {
  total: number;
  compliant: number;
  violations: number;
  unknown: number;
};
type ViolationRow = {
  device: {
    id: string;
    hostname: string;
    displayName?: string | null;
  };
  compliance: {
    policyId: string;
    violations?: Array<{
      type: string;
      rule?: {
        catalogId?: string;
      };
      // #6958: the observed service behind a not_running / service_unverified violation.
      service?: {
        name: string;
        observedStatus: string | null;
        observedAt: string | null;
      };
    }>;
    remediationStatus?: string;
    // #14794: the newest stored reason (redacted agent message), projected by GET /violations.
    lastRemediationError?: string | null;
    // Desired-state install remediation, projected by GET /violations (#5509).
    // Absent on a policy that was never armed.
    installRemediationStatus?: string;
    lastInstallRemediationAttempt?: string;
    installRemediationAttempts?: number;
    lastChecked: string;
  };
};

const installStatusLabelKeys: Record<string, string> = {
  pending: "policies:software.complianceDashboard.installStatusPending",
  in_progress: "policies:software.complianceDashboard.installStatusInProgress",
  completed: "policies:software.complianceDashboard.installStatusCompleted",
  failed: "policies:software.complianceDashboard.installStatusFailed",
  gave_up: "policies:software.complianceDashboard.installStatusGaveUp",
  skipped: "policies:software.complianceDashboard.installStatusSkipped",
};

// #14640: the automatic uninstall's status (`remediation_status`), which
// ends at 'gave_up' after 5 consecutive attempts. An unknown value shows as stored.
function uninstallStatusLabel(status: string | undefined): string {
  switch (status) {
    case undefined:
    case "none":
      return i18n.t("policies:software.complianceDashboard.none");
    case "pending":
      return i18n.t("policies:software.complianceDashboard.uninstallStatusPending");
    case "in_progress":
      return i18n.t("policies:software.complianceDashboard.uninstallStatusInProgress");
    case "completed":
      return i18n.t("policies:software.complianceDashboard.uninstallStatusCompleted");
    case "failed":
      return i18n.t("policies:software.complianceDashboard.uninstallStatusFailed");
    case "gave_up":
      return i18n.t("policies:software.complianceDashboard.uninstallStatusGaveUp");
    default:
      return status;
  }
}

// #14794: the reason beside a failed or given-up automatic uninstall. A reason
// the drawer's Removal column recognizes gets its translated hint (the same
// mapping and keys); any other shows as stored. The full message is the title.
function uninstallReason(
  status: string | undefined,
  message: string | null | undefined,
): { text: string; full: string } | null {
  if (status !== "failed" && status !== "gave_up") return null;
  const full = message?.trim();
  if (!full) return null;
  const hint = removalHint("failed", full);
  return { text: hint ? hintLabel(hint) : full, full };
}

/** One line, truncated; the full message on hover, and on keyboard focus the line unwraps. */
function UninstallReason(props: {
  deviceId: string;
  status: string | undefined;
  message: string | null | undefined;
}) {
  const reason = uninstallReason(props.status, props.message);
  if (!reason) return null;
  return (
    <span
      data-testid={`remediation-reason-${props.deviceId}`}
      title={reason.full}
      tabIndex={0}
      className="block truncate rounded-sm focus-visible:whitespace-normal focus-visible:break-words focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {reason.text}
    </span>
  );
}

const installStatusBadgeStyles: Record<string, string> = {
  pending: "bg-blue-100 text-blue-700",
  in_progress: "bg-blue-100 text-blue-700",
  completed: "bg-emerald-100 text-emerald-700",
  failed: "bg-amber-100 text-amber-700",
  // 'gave_up' is a distinct TERMINAL state, not another shade of "failed":
  // the install loop has stopped retrying this device entirely. Destructive
  // red so it reads as "Breeze stopped trying", not "one attempt failed".
  gave_up: "bg-destructive/10 text-destructive",
  skipped: "bg-slate-100 text-slate-600",
};

// #6958: per-type labels for the recent-violations breakdown. Unknown types
// render their raw value.
const violationTypeLabelKeys: Record<string, string> = {
  unauthorized: "policies:software.complianceDashboard.violationTypes.unauthorized",
  missing: "policies:software.complianceDashboard.violationTypes.missing",
  outdated: "policies:software.complianceDashboard.violationTypes.outdated",
  not_running: "policies:software.complianceDashboard.violationTypes.not_running",
  service_unverified:
    "policies:software.complianceDashboard.violationTypes.service_unverified",
};

const violationTypeBadgeStyles: Record<string, string> = {
  not_running: "bg-red-100 text-red-700",
  service_unverified: "bg-muted text-muted-foreground",
};

type ViolationTypeGroup = { type: string; count: number; serviceName?: string };

function groupViolationsByType(
  violations: ViolationRow["compliance"]["violations"],
): ViolationTypeGroup[] {
  if (!Array.isArray(violations)) return [];
  const groups = new Map<string, ViolationTypeGroup>();
  for (const violation of violations) {
    const type = typeof violation?.type === "string" ? violation.type : "unknown";
    const group = groups.get(type) ?? { type, count: 0 };
    group.count += 1;
    if (!group.serviceName && violation.service?.name) {
      group.serviceName = violation.service.name;
    }
    groups.set(type, group);
  }
  return Array.from(groups.values());
}

function installStatusBadgeClass(status: string): string {
  return installStatusBadgeStyles[status] ?? installStatusBadgeStyles.failed;
}

// A 'skipped' status collapses three causes the worker does not persist
// separately: no catalogId on the rule, the per-pass install cap, or no
// install method for the device's platform. Only the first is reconstructable
// from data this route already returns (the violation's own rule carries
// catalogId), so only that case gets a specific, actionable explanation; the
// other two share one honest, hedged sentence rather than a false claim of
// precision the data cannot support.
function installSkipHasMissingCatalogLink(row: ViolationRow): boolean {
  return (row.compliance.violations ?? []).some(
    (violation) => violation.type === "missing" && !violation.rule?.catalogId,
  );
}
type ModalMode = "closed" | "create" | "edit" | "delete";
type ComplianceDashboardProps = {
  prefill?: {
    name: string;
    vendor?: string;
    mode?: string;
  } | null;
};
function parsePolicyMode(
  value: string | null | undefined,
): Policy["mode"] | null {
  return value === "allowlist" || value === "blocklist" || value === "audit"
    ? value
    : null;
}
const COVERAGE_HASH_KEY = "coverage";

/** The selected coverage state from `#coverage=<state>`, composing with any other hash pairs. */
function parseCoverageHash(hash: string): CoverageState | null {
  const value = new URLSearchParams(hash).get(COVERAGE_HASH_KEY);
  return isCoverageState(value) ? value : null;
}

/** Which policies the table lists. */
type PolicyStatusChoice = "active" | "inactive" | "all";
const POLICY_STATUS_HASH_KEY = "policyStatus";

/** `#policyStatus=inactive|all`; the active ones need no entry. */
function parsePolicyStatusHash(hash: string): PolicyStatusChoice {
  const value = new URLSearchParams(hash).get(POLICY_STATUS_HASH_KEY);
  return value === "inactive" || value === "all" ? value : "active";
}

/** The tabs of SoftwarePage: the leading word of the hash, which stays as it is. */
const SOFTWARE_PAGE_TABS = ["inventory", "policies"];

function writeDashboardHash(key: string, value: string | null): void {
  seedRouterHistoryState();
  window.location.hash = writeHashKeys(
    window.location.hash,
    { [key]: value ? [value] : null },
    SOFTWARE_PAGE_TABS,
  );
}

type PolicyPage = { rows: Policy[]; total: number };

/** One page of policies with the server's total; an older answer without one counts its rows. */
function toPolicyPage(body: { data?: unknown; pagination?: { total?: unknown } } | null): PolicyPage {
  const rows = Array.isArray(body?.data) ? (body.data as Policy[]) : [];
  return { rows, total: Math.max(Number(body?.pagination?.total) || 0, rows.length) };
}

const INACTIVE_POLICIES_URL = "/software-policies?limit=100&isActive=false";
async function readInactivePolicies(url: string, signal: AbortSignal): Promise<PolicyPage> {
  const body = await readBody<{ data?: unknown }>(await fetchWithAuth(url, { signal }));
  if (!Array.isArray(body?.data)) throw new Error("inactive software policies: malformed response");
  return toPolicyPage(body);
}

export default function ComplianceDashboard({
  prefill,
}: ComplianceDashboardProps = {}) {
  useTranslation("policies");
  const { t: tSecurity } = useTranslation("security");
  const [activePolicies, setActivePolicies] = useState<PolicyPage>({ rows: [], total: 0 });
  const [policyStatus, setPolicyStatus] = useHashState<PolicyStatusChoice>(
    "active",
    parsePolicyStatusHash,
  );
  const inactivePolicies = useRead(
    policyStatus === "active" ? null : INACTIVE_POLICIES_URL,
    readInactivePolicies,
  );
  const reloadInactive = inactivePolicies.reload;
  const readingInactive = inactivePolicies.loading && inactivePolicies.data === null;
  // The two reads answer at different times: a policy that was just switched on
  // can still be in the older answer, and is listed once, as active.
  const activeIds = new Set(activePolicies.rows.map((policy) => policy.id));
  const inactiveRows = (inactivePolicies.data?.rows ?? []).filter((policy) => !activeIds.has(policy.id));
  const listedPages = [
    policyStatus === "inactive" ? null : activePolicies,
    inactivePolicies.data && {
      rows: inactiveRows,
      total: inactivePolicies.data.total - (inactivePolicies.data.rows.length - inactiveRows.length),
    },
  ].filter((page): page is PolicyPage => page !== null);
  const policies = listedPages.flatMap((page) => page.rows);
  const listedTotal = listedPages.reduce((sum, page) => sum + page.total, 0);
  const [overview, setOverview] = useState<ComplianceOverview>({
    total: 0,
    compliant: 0,
    violations: 0,
    unknown: 0,
  });
  const [violations, setViolations] = useState<ViolationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [modalMode, setModalMode] = useState<ModalMode>("closed");
  const [selectedPolicy, setSelectedPolicy] = useState<Policy | null>(null);
  // Bumped for every prefilled create so a second prefill re-mounts the form.
  const [prefillNonce, setPrefillNonce] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  // Catalog items for PolicyForm's per-rule catalog-link picker (#5509).
  // Fetched on its own rather than inside refresh()'s Promise.all: a catalog
  // hiccup must not blank the whole dashboard.
  const [catalogItems, setCatalogItems] = useState<CatalogOption[]>([]);
  // An empty picker because the fetch failed must never look like an empty
  // picker because the org has no catalog items — the authoring warning would
  // otherwise blame the operator for a broken data source.
  const [catalogUnavailable, setCatalogUnavailable] = useState(false);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchWithAuth("/software/catalog");
        if (cancelled) return;
        if (!res.ok) {
          console.warn(
            "[ComplianceDashboard] Software catalog fetch failed for policy linking:",
            res.status,
          );
          setCatalogUnavailable(true);
          return;
        }
        const payload = await res.json();
        const rows = asList<Record<string, unknown>>(payload, "catalog");
        const items = rows
          .map((item) => ({
            id: String(item.id ?? ""),
            name: String(item.name ?? ""),
            vendor: item.vendor ? String(item.vendor) : undefined,
          }))
          .filter((item) => item.id.length > 0);
        if (!cancelled) setCatalogItems(items);
      } catch (err) {
        // Non-fatal for the rest of the dashboard, but the picker must say so.
        console.warn(
          "[ComplianceDashboard] Failed to load software catalog for policy linking:",
          err,
        );
        if (!cancelled) setCatalogUnavailable(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  // Ownership axis (#2126, mirrors ConfigPolicyCreatePage #1724): partner-scope
  // creators may own a policy partner-wide.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  const organizationName = (orgId: string | null | undefined) =>
    orgId ? organizations.find((org) => org.id === orgId)?.name : undefined;
  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  const { can } = usePermissions();
  // Security agent coverage (read-only). Own fetch: a failure only omits the strip.
  const [coverageSummary, setCoverageSummary] = useState<
    CoverageVendorSummary[]
  >([]);
  const [coverageRows, setCoverageRows] = useState<CoverageRow[]>([]);
  const [coverageTotal, setCoverageTotal] = useState(0);
  const [coverageFilter, setCoverageFilter] = useHashState<CoverageState | null>(
    null,
    parseCoverageHash,
  );
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchSecurityAgentCoverage({
          orgId: currentOrgId,
          // Server-side filter: a client-side filter over one page would show a
          // near-empty table for a state whose rows fall past the page limit.
          states: coverageFilter ? [coverageFilter] : undefined,
          limit: 200,
        });
        if (cancelled) return;
        // The API computes the summary over all states regardless of the filter.
        setCoverageSummary(res.summary);
        setCoverageRows(res.data);
        setCoverageTotal(res.pagination.total);
      } catch (err) {
        if (cancelled) return;
        console.error(
          "[ComplianceDashboard] security agent coverage failed:",
          err,
        );
        setCoverageSummary([]);
        setCoverageRows([]);
        setCoverageTotal(0);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentOrgId, coverageFilter]);
  const coverageCounts = totalCounts(coverageSummary);
  const hasCoverage =
    coverageRows.length > 0 ||
    COVERAGE_STATES.some((st) => coverageCounts[st] > 0);
  const visibleCoverageRows = coverageRows;
  const toggleCoverageFilter = (state: CoverageState) => {
    const next = coverageFilter === state ? null : state;
    setCoverageFilter(next);
    writeDashboardHash(COVERAGE_HASH_KEY, next);
  };
  const refresh = useCallback(async () => {
    setLoading(true);
    reloadInactive();
    setError(null);
    try {
      const [policiesRes, overviewRes, violationsRes] = await Promise.all([
        fetchWithAuth("/software-policies?limit=100&isActive=true"),
        fetchWithAuth("/software-policies/compliance/overview"),
        fetchWithAuth("/software-policies/violations?limit=25"),
      ]);
      if (!policiesRes.ok || !overviewRes.ok || !violationsRes.ok) {
        throw new Error(
          i18n.t(
            "policies:software.complianceDashboard.failedToLoadSoftwarePolicyData",
          ),
        );
      }
      const [policiesData, overviewData, violationsData] = await Promise.all([
        policiesRes.json(),
        overviewRes.json(),
        violationsRes.json(),
      ]);
      setActivePolicies(toPolicyPage(policiesData));
      setOverview({
        total: Number(overviewData.total ?? 0),
        compliant: Number(overviewData.compliant ?? 0),
        violations: Number(overviewData.violations ?? 0),
        unknown: Number(overviewData.unknown ?? 0),
      });
      setViolations(
        Array.isArray(violationsData.data) ? violationsData.data : [],
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to load software policy data",
      );
    } finally {
      setLoading(false);
    }
  }, [reloadInactive]);
  useEffect(() => {
    refresh();
  }, [refresh]);
  // Support prefill from prop or URL: ?prefill=1&name=...&vendor=...&mode=...
  useEffect(() => {
    let name = "";
    let prefillVendor = "";
    let mode: "allowlist" | "blocklist" | "audit" | null = null;
    if (prefill?.name) {
      name = prefill.name;
      prefillVendor = prefill.vendor ?? "";
      mode = parsePolicyMode(prefill.mode);
    } else if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      if (params.get("prefill") !== "1") return;
      name = params.get("name") ?? "";
      prefillVendor = params.get("vendor") ?? "";
      mode = parsePolicyMode(params.get("mode"));
      for (const key of ["prefill", "name", "vendor", "mode"]) params.delete(key);
      const search = params.toString();
      replaceUrl(
        window.location.pathname + (search ? `?${search}` : "") + window.location.hash,
      );
    }
    if (name) {
      setSelectedPolicy({
        id: "",
        name: `${name} Policy`,
        mode: mode ?? "blocklist",
        rules: {
          software: [{ name, vendor: prefillVendor || undefined }],
        },
        isActive: true,
        enforceMode: false,
      });
      setPrefillNonce((n) => n + 1);
      setModalMode("create");
    }
  }, [prefill]);
  const handleCreate = () => {
    setSelectedPolicy(null);
    setModalMode("create");
  };
  const handleEdit = async (policy: Policy) => {
    try {
      const res = await fetchWithAuth(`/software-policies/${policy.id}`);
      if (res.ok) {
        const data = await res.json();
        setSelectedPolicy(data.data ?? policy);
      } else {
        console.warn(
          `[ComplianceDashboard] Failed to load policy ${policy.id}: ${res.status}`,
        );
        showToast({
          type: "error",
          message: i18n.t(
            "policies:software.complianceDashboard.couldNotLoadLatestPolicyDetailsShowing",
          ),
        });
        setSelectedPolicy(policy);
      }
    } catch (err) {
      console.warn(
        "[ComplianceDashboard] Error fetching policy for edit:",
        err,
      );
      showToast({
        type: "error",
        message: i18n.t(
          "policies:software.complianceDashboard.couldNotLoadPolicyDetailsShowingCached",
        ),
      });
      setSelectedPolicy(policy);
    }
    setModalMode("edit");
  };
  // Arming refusals are coded 403s: MFA_REQUIRED from requireMfa(), and
  // DEVICES_EXECUTE_REQUIRED from the server's assertMayArmInstall permission
  // check, plus ARM_REMOVE_EXECUTE_DENIED (Uninstall when found needs
  // devices.execute) and the 409 SOFTWARE_POLICY_CHANGED (raced edit). None may
  // be swallowed (CLAUDE.md runAction contract, #5509).
  const armInstallFriendly = (code: string) => {
    if (code === "MFA_REQUIRED") {
      return i18n.t(
        "policies:software.complianceDashboard.armInstallRequiresMfa",
      );
    }
    if (code === "DEVICES_EXECUTE_REQUIRED") {
      return i18n.t(
        "policies:software.complianceDashboard.armInstallRequiresPermission",
      );
    }
    if (code === "ARM_REMOVE_EXECUTE_DENIED") {
      return i18n.t("errors:ARM_REMOVE_EXECUTE_DENIED");
    }
    if (code === "SOFTWARE_POLICY_CHANGED") {
      return i18n.t("errors:SOFTWARE_POLICY_CHANGED");
    }
    return undefined;
  };

  const handleFormSubmit = async (values: PolicyFormValues) => {
    setSubmitting(true);
    const isEdit = modalMode === "edit" && selectedPolicy;
    const storedOptions = isEdit ? selectedPolicy.remediationOptions : null;
    // An edit of an enforced policy with no grace period writes one only when
    // the person changed what the field showed (#14840). A new policy, and one
    // whose enforcement is turned on here, gets it explicitly.
    const graceStaysUnset =
      isEdit &&
      selectedPolicy.enforceMode &&
      storedOptions?.gracePeriod == null &&
      values.gracePeriod === SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS;
    const body = {
      name: values.name,
      description: values.description || undefined,
      mode: values.mode,
      // Ownership is immutable after create — only send the intent on create.
      // The server derives the partner from the caller's own token (#2126).
      ownerScope: modalMode === "create" ? values.ownerScope : undefined,
      rules: {
        software: values.software.map((s) => ({
          name: s.name,
          vendor: s.vendor || undefined,
          minVersion: s.minVersion || undefined,
          maxVersion: s.maxVersion || undefined,
          reason: s.reason || undefined,
          catalogId: s.catalogId || undefined,
          // Only meaningful (and only accepted) on an allowlist policy.
          permittedOnly:
            values.mode === "allowlist" && s.permittedOnly ? true : undefined,
          literalName: s.literalName ? true : undefined,
          // Blocklist only; the server refuses it on allowlist and audit.
          autoRemove:
            values.mode === "blocklist" && s.autoRemove ? true : undefined,
        })),
        allowUnknown:
          values.mode === "allowlist" ? values.allowUnknown : undefined,
      },
      enforceMode: values.enforceMode,
      // The API replaces the stored object with this one, so the options the
      // editor does not show (cooldownMinutes) go back as they were (#14840).
      remediationOptions: values.enforceMode
        ? {
            ...storedOptions,
            autoUninstall: values.autoUninstall,
            // Arming is meaningless outside allowlist mode — only allowlist
            // rules ever produce a 'missing' violation. The checkbox unmounts
            // when the operator switches mode away, but react-hook-form keeps
            // its last value, so guard here (same shape as allowUnknown).
            autoInstall:
              values.mode === "allowlist" ? values.autoInstall : undefined,
            gracePeriod: graceStaysUnset ? undefined : values.gracePeriod,
          }
        : isEdit
          ? undefined
          : // Kept for when enforcement is turned on: unset would be no wait at all.
            { gracePeriod: values.gracePeriod },
    };
    const url = isEdit
      ? `/software-policies/${selectedPolicy.id}`
      : "/software-policies";
    const method = isEdit ? "PATCH" : "POST";
    try {
      await runAction({
        request: () =>
          fetchWithAuth(url, { method, body: JSON.stringify(body) }),
        errorFallback: i18n.t(
          /* i18n-dynamic */ isEdit
            ? "policies:software.complianceDashboard.failedToUpdatePolicy"
            : "policies:software.complianceDashboard.failedToCreatePolicy",
        ),
        friendly: armInstallFriendly,
        successMessage: i18n.t(
          /* i18n-dynamic */ isEdit
            ? "policies:software.complianceDashboard.policyUpdated"
            : "policies:software.complianceDashboard.policyCreated",
        ),
      });
    } catch (err) {
      // runAction already toasted an ActionError (including the friendly
      // arming-refusal copy above) — never a silent no-op. Anything else
      // still needs its own toast. The modal stays open for retry.
      if (!(err instanceof ActionError)) {
        showToast({ type: "error", message: "Failed to save policy" });
      }
      setSubmitting(false);
      return;
    }
    setSubmitting(false);
    setModalMode("closed");
    setSelectedPolicy(null);
    // refresh() surfaces its own failures via setError()'s banner and does not
    // rethrow, so this catch is belt-and-braces rather than the operative error
    // path — it exists only so that if refresh() ever starts throwing, the save
    // (which genuinely succeeded) is not reported back as a failure.
    try {
      await refresh();
    } catch (err) {
      console.error(
        "[ComplianceDashboard] refresh() failed after a successful policy save",
        err,
      );
    }
  };
  const handleDelete = (policy: Policy) => {
    setSelectedPolicy(policy);
    setModalMode("delete");
  };
  const handleConfirmDelete = async () => {
    if (!selectedPolicy) return;
    setSubmitting(true);
    try {
      const res = await fetchWithAuth(
        `/software-policies/${selectedPolicy.id}`,
        {
          method: "DELETE",
        },
      );
      if (!res.ok) {
        throw new Error(
          i18n.t(
            "policies:software.complianceDashboard.failedToDeactivatePolicy",
          ),
        );
      }
      showToast({
        type: "success",
        message: `Policy "${selectedPolicy.name}" deactivated`,
      });
      setModalMode("closed");
      setSelectedPolicy(null);
      await refresh();
    } catch (err) {
      showToast({
        type: "error",
        message:
          err instanceof Error ? err.message : "Failed to deactivate policy",
      });
    } finally {
      setSubmitting(false);
    }
  };
  // An inactive policy takes effect again. The server can refuse it as it
  // refuses arming: with a code that says what is missing.
  const [switchOnPolicy, setSwitchOnPolicy] = useState<Policy | null>(null);
  const [switchingOn, setSwitchingOn] = useState(false);
  const [readingToSwitchOn, setReadingToSwitchOn] = useState<string | null>(null);
  const modalModeRef = useRef(modalMode);
  modalModeRef.current = modalMode;
  // The question says what the policy does, so the policy is read first: the
  // row can be older than what would take effect.
  const askToSwitchOn = async (policy: Policy) => {
    if (readingToSwitchOn !== null) return;
    setReadingToSwitchOn(policy.id);
    try {
      const body = await readBody<{ data?: Policy | null } | null>(
        await fetchWithAuth(`/software-policies/${policy.id}`),
      );
      const latest = body?.data;
      if (!latest) throw new Error("software policy: malformed response");
      if (latest.isActive) {
        showToast({
          type: "info",
          message: i18n.t("policies:software.switchOnPolicy.alreadyActive", { name: latest.name }),
        });
        await refresh();
        return;
      }
      // A form or question that was opened during the read stays the only one.
      if (modalModeRef.current === "closed") setSwitchOnPolicy(latest);
    } catch (err) {
      // Null: the session ended, and the redirect to the login page takes over.
      if (loadErrorFromThrown(err) === null) return;
      showToast({
        type: "error",
        message: i18n.t("policies:software.switchOnPolicy.couldNotRead", { name: policy.name }),
      });
    } finally {
      setReadingToSwitchOn(null);
    }
  };
  const handleSwitchOn = async (policy: Policy) => {
    const failed = i18n.t(
      "policies:software.complianceDashboard.failedToSwitchOnPolicy",
    );
    setSwitchingOn(true);
    try {
      const answer = await runAction<{ warning?: string | null } | null>({
        request: () =>
          fetchWithAuth(`/software-policies/${policy.id}`, {
            method: "PATCH",
            body: JSON.stringify({ isActive: true }),
          }),
        errorFallback: failed,
        // Here the second factor is asked for the change itself, not for arming.
        friendly: (code) =>
          code === "MFA_REQUIRED" ? i18n.t("errors:MFA_REQUIRED") : armInstallFriendly(code),
      });
      // The policy is active either way; `warning` means its check was not scheduled.
      showToast(
        answer?.warning
          ? {
              type: "warning",
              message: i18n.t(
                "policies:software.complianceDashboard.policySwitchedOnNoCheck",
                { name: policy.name },
              ),
            }
          : {
              type: "success",
              message: i18n.t(
                "policies:software.complianceDashboard.policySwitchedOn",
                { name: policy.name },
              ),
            },
      );
    } catch (err) {
      handleActionError(err, failed);
      return;
    } finally {
      setSwitchingOn(false);
      setSwitchOnPolicy(null);
    }
    await refresh();
  };
  const handleCheckCompliance = async (policy: Policy) => {
    try {
      await runAction({
        request: () => fetchWithAuth(`/software-policies/${policy.id}/check`, {
          method: "POST",
          body: JSON.stringify({}),
        }),
        errorFallback: i18n.t(
          "policies:software.complianceDashboard.failedToScheduleComplianceCheck",
        ),
        successMessage: i18n.t(
          "policies:software.complianceDashboard.complianceCheckQueued",
        ),
      });
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({
          type: "error",
          message: i18n.t(
            "policies:software.complianceDashboard.failedToScheduleComplianceCheck",
          ),
        });
      }
    }
  };

  // Remediate uninstalls software on real machines. It opens a server-backed
  // preview + confirmation (#3616, incident #3381) rather than POSTing
  // directly; the dialog confirms with exactly the previewed device ids.
  const [remediatePolicy, setRemediatePolicy] = useState<Policy | null>(null);
  const closeModal = () => {
    setModalMode("closed");
    setSelectedPolicy(null);
  };
  const policyToFormDefaults = (policy: Policy): Partial<PolicyFormValues> => ({
    name: policy.name,
    description: policy.description ?? "",
    mode: policy.mode,
    software: policy.rules?.software?.map((s) => ({
      name: s.name,
      vendor: s.vendor ?? "",
      minVersion: s.minVersion ?? "",
      maxVersion: s.maxVersion ?? "",
      reason: s.reason ?? "",
      catalogId: s.catalogId ?? "",
      ...(s.permittedOnly ? { permittedOnly: true } : {}),
      ...(s.literalName ? { literalName: true } : {}),
      ...(s.autoRemove ? { autoRemove: true } : {}),
    })) ?? [
      {
        name: "",
        vendor: "",
        minVersion: "",
        maxVersion: "",
        reason: "",
        catalogId: "",
      },
    ],
    allowUnknown: policy.rules?.allowUnknown ?? false,
    enforceMode: policy.enforceMode,
    autoUninstall: policy.remediationOptions?.autoUninstall ?? false,
    autoInstall: policy.remediationOptions?.autoInstall ?? false,
  });
  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-3 text-sm text-muted-foreground">
            {i18n.t(
              "policies:software.complianceDashboard.loadingSoftwarePolicyCompliance",
            )}
          </p>
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={refresh}
          className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted/40"
        >
          {i18n.t("common:actions.refresh")}
        </button>
        <button
          type="button"
          onClick={handleCreate}
          className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          <Plus className="h-4 w-4" />
          {i18n.t("policies:software.complianceDashboard.createPolicy")}
        </button>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-4">
        <div className="rounded-lg border bg-card p-4">
          <p className="text-sm text-muted-foreground">
            {i18n.t("policies:software.complianceDashboard.activePolicies")}
          </p>
          <p className="mt-2 text-2xl font-bold" data-testid="software-policy-count">
            {activePolicies.total}
          </p>
        </div>
        <div className="rounded-lg border bg-card p-4">
          <p className="text-sm text-muted-foreground">
            {i18n.t("policies:software.complianceDashboard.devicesChecked")}
          </p>
          <p className="mt-2 text-2xl font-bold">{overview.total}</p>
        </div>
        <div className="rounded-lg border bg-card p-4">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
            {i18n.t("policies:software.complianceDashboard.compliant")}
          </div>
          <p className="mt-2 text-2xl font-bold">{overview.compliant}</p>
        </div>
        <div className="rounded-lg border bg-card p-4">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <AlertTriangle className="h-4 w-4 text-amber-600" />
            {i18n.t("policies:software.complianceDashboard.violations")}
          </div>
          <p className="mt-2 text-2xl font-bold">{overview.violations}</p>
        </div>
      </div>

      {hasCoverage && (
        <div
          className="rounded-lg border bg-card"
          data-testid="compliance-security-agent-coverage"
        >
          <div className="border-b px-4 py-3">
            <h2 className="font-semibold">
              {i18n.t("policies:software.complianceDashboard.securityAgentCoverage")}
            </h2>
          </div>
          <div className="flex flex-wrap gap-2 px-4 py-3">
            {COVERAGE_STATES.map((state) => (
              <button
                key={state}
                type="button"
                data-testid={`coverage-chip-${state}`}
                aria-pressed={coverageFilter === state}
                onClick={() => toggleCoverageFilter(state)}
                className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-sm hover:bg-muted/40 ${coverageFilter === state ? "border-primary bg-primary/10" : ""}`}
              >
                <span>{coverageStateLabel(tSecurity, state)}</span>
                <span className="font-semibold">{coverageCounts[state]}</span>
              </button>
            ))}
          </div>
          {coverageTotal > visibleCoverageRows.length && (
            <p
              className="border-t px-4 py-2 text-xs text-muted-foreground"
              data-testid="coverage-rows-note"
            >
              {i18n.t("policies:software.complianceDashboard.coverageRowsNote", {
                shown: visibleCoverageRows.length,
                total: coverageTotal,
              })}
            </p>
          )}
          {visibleCoverageRows.length > 0 && (
            <div className="overflow-x-auto border-t">
              <table className="min-w-full text-sm">
                <thead className="bg-muted/30 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2">
                      {i18n.t("policies:software.complianceDashboard.coverageDevice")}
                    </th>
                    <th className="px-4 py-2">
                      {i18n.t("policies:software.complianceDashboard.coverageVendor")}
                    </th>
                    <th className="px-4 py-2">{i18n.t("common:labels.status")}</th>
                    <th className="px-4 py-2">
                      {i18n.t("policies:software.complianceDashboard.coverageReason")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visibleCoverageRows.map((row) => (
                    <tr
                      key={row.id}
                      className="border-t"
                      data-testid="coverage-row"
                    >
                      <td className="px-4 py-2">
                        {row.deviceId && row.deviceName ? (
                          <DeviceCell
                            device={{ id: row.deviceId, name: row.deviceName, hostname: row.deviceHostname }}
                            showOrg={false}
                          />
                        ) : (
                          row.deviceName ??
                          i18n.t("policies:software.complianceDashboard.vendorOnlyAgent")
                        )}
                      </td>
                      <td className="px-4 py-2">{vendorLabel(row.vendor)}</td>
                      <td className="px-4 py-2">
                        <SecurityAgentCoverageStateBadge state={row.state} />
                      </td>
                      <td className="px-4 py-2 text-muted-foreground">
                        <span className="flex flex-wrap items-center gap-2">
                          <span>{coverageReasonLabel(tSecurity, row.reasonCode, row.vendor)}</span>
                          <SecurityAgentCoverageSetupLink row={row} />
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="rounded-lg border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
          <h2 className="font-semibold">
            {i18n.t("policies:software.complianceDashboard.policyDefinitions")}
          </h2>
          <FilterSelect
            label={i18n.t("policies:software.complianceDashboard.policyStatusLabel")}
            value={policyStatus}
            data-testid="software-policy-status-filter"
            onChange={(event) => {
              const next = event.target.value as PolicyStatusChoice;
              setPolicyStatus(next);
              writeDashboardHash(POLICY_STATUS_HASH_KEY, next === "active" ? null : next);
            }}
          >
            <option value="active">
              {i18n.t("policies:software.complianceDashboard.statusActive")}
            </option>
            <option value="inactive">
              {i18n.t("policies:software.complianceDashboard.statusInactive")}
            </option>
            <option value="all">
              {i18n.t("policies:software.complianceDashboard.statusAll")}
            </option>
          </FilterSelect>
        </div>
        {inactivePolicies.error && (
          <div className="border-b p-4">
            <ErrorState
              size="sm"
              title={i18n.t("policies:software.complianceDashboard.inactiveFailed")}
              message={inactivePolicies.error.message}
              onRetry={reloadInactive}
              testId="software-policy-inactive-error"
            />
          </div>
        )}
        {listedTotal > policies.length && (
          <p
            className="border-b px-4 py-2 text-xs text-muted-foreground"
            data-testid="software-policy-rows-note"
          >
            {i18n.t("policies:software.complianceDashboard.policyRowsNote", {
              shown: policies.length,
              total: listedTotal,
            })}
          </p>
        )}
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="bg-muted/30 text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-4 py-3">{i18n.t("common:labels.name")}</th>
                <th className="px-4 py-3">
                  {i18n.t("policies:software.complianceDashboard.mode")}
                </th>
                <th className="px-4 py-3">{i18n.t("common:labels.status")}</th>
                <th className="px-4 py-3 text-right">
                  {i18n.t("common:labels.actions")}
                </th>
              </tr>
            </thead>
            <tbody>
              {policies.map((policy) => (
                <tr key={policy.id} className="border-t">
                  <td className="px-4 py-3 font-medium">
                    <div className="flex flex-wrap items-center gap-2">
                      <span>{policy.name}</span>
                      {policy.isActive && <SoftwarePolicyCoverageBadge policyId={policy.id} />}
                      {policy.isActive && policy.enforceMode && policy.remediationOptions?.autoInstall && (
                        <span
                          data-testid="policy-autoinstall-badge"
                          className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-800 dark:text-amber-300"
                        >
                          {i18n.t("policies:software.complianceDashboard.autoInstallArmed")}
                        </span>
                      )}
                      {policy.managedByLinkId && (
                        <a
                          href="/configuration-policies"
                          data-testid="software-policy-managed-badge"
                          className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary hover:bg-primary/20"
                          title={i18n.t(
                            "policies:software.complianceDashboard.managedByConfigPolicyHint",
                          )}
                        >
                          <Layers className="h-3 w-3" />
                          {i18n.t(
                            "policies:software.complianceDashboard.managedByConfigPolicy",
                          )}
                        </a>
                      )}
                      {policy.orgId === null && (
                        <span
                          className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                          title={i18n.t(
                            "policies:software.complianceDashboard.partnerWideTemplateAppliesToEveryOrganization",
                          )}
                          data-testid="software-policy-partner-wide-badge"
                        >
                          <Layers className="h-3 w-3" />
                          {i18n.t(
                            "policies:software.complianceDashboard.allOrgs",
                          )}
                        </span>
                      )}
                    </div>
                    {organizations.length > 1 && policy.orgId && organizationName(policy.orgId) && (
                      <EntityLink
                        kind="org"
                        id={policy.orgId}
                        name={organizationName(policy.orgId)!}
                        tone="muted"
                        className="text-xs font-normal"
                      />
                    )}
                  </td>
                  <td className="px-4 py-3 capitalize">{policy.mode}</td>
                  <td className="px-4 py-3">
                    <span
                      className={`rounded-full px-2 py-1 text-xs font-medium ${
                        policy.isActive
                          ? "bg-emerald-100 text-emerald-700"
                          : "bg-muted text-muted-foreground"
                      }`}
                    >
                      {policy.isActive
                        ? i18n.t("common:states.active")
                        : i18n.t("common:states.inactive")}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-1">
                      {!policy.isActive && !policy.managedByLinkId && (
                        <button
                          type="button"
                          data-testid={`policy-switch-on-${policy.id}`}
                          onClick={() => void askToSwitchOn(policy)}
                          // Not `disabled`: the button would lose the focus the question returns to it.
                          aria-disabled={readingToSwitchOn !== null}
                          aria-busy={readingToSwitchOn === policy.id}
                          className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md border px-2.5 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                        >
                          <Power className="h-4 w-4" aria-hidden="true" />
                          {i18n.t("policies:software.complianceDashboard.switchOn")}
                        </button>
                      )}
                      {policy.isActive && (
                      <button
                        type="button"
                        data-testid={`policy-check-compliance-${policy.id}`}
                        onClick={() => handleCheckCompliance(policy)}
                        className="inline-flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted"
                        title={i18n.t(
                          "policies:software.complianceDashboard.checkCompliance",
                        )}
                      >
                        <ShieldCheck className="h-4 w-4" />
                      </button>
                      )}
                      {/*
                        `mode` is the softwarePolicies enum
                        ("allowlist" | "blocklist" | "audit"), so it must be
                        compared to the literal. Comparing it to the translated
                        label offered Remediate on audit-only policies wherever
                        the catalog actually translated "audit" (fr: "Audit",
                        de: "Prüfung", es: "auditoría") — audit mode means
                        report, never change.
                      */}
                      {policy.isActive && policy.mode !== "audit" && !policy.managedByLinkId && (
                        <button
                          type="button"
                          data-testid={`policy-remediate-${policy.id}`}
                          onClick={() => setRemediatePolicy(policy)}
                          className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md border border-destructive/40 px-2.5 text-sm font-medium text-destructive hover:bg-destructive/10"
                        >
                          <Wrench className="h-4 w-4" aria-hidden="true" />
                          {i18n.t(
                            "policies:software.complianceDashboard.remediate",
                          )}
                        </button>
                      )}
                      {!policy.managedByLinkId && (
                        <>
                      <button
                        type="button"
                        onClick={() => handleEdit(policy)}
                        className="inline-flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted"
                        title={i18n.t("common:actions.edit")}
                      >
                        <Pencil className="h-4 w-4" />
                      </button>
                      {policy.isActive && (
                      <button
                        type="button"
                        onClick={() => handleDelete(policy)}
                        className="inline-flex h-8 w-8 items-center justify-center rounded-md border text-destructive hover:bg-destructive/10"
                        title={i18n.t(
                          "policies:software.complianceDashboard.deactivate",
                        )}
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                      )}
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {readingInactive && (
                <tr>
                  <td colSpan={4}>
                    <LoadingState layout="rows" columns={4} rows={3} testId="software-policy-inactive-loading" />
                  </td>
                </tr>
              )}
              {policies.length === 0 && !readingInactive && !inactivePolicies.error && (
                <tr>
                  <td
                    colSpan={4}
                    className="px-4 py-6 text-center text-muted-foreground"
                  >
                    {policyStatus === "inactive"
                      ? i18n.t("policies:software.complianceDashboard.noInactivePolicies")
                      : i18n.t(
                          "policies:software.complianceDashboard.noSoftwarePoliciesFoundCreateOneTo",
                        )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="rounded-lg border bg-card">
        <div className="border-b px-4 py-3">
          <h2 className="font-semibold">
            {i18n.t("policies:software.complianceDashboard.recentViolations")}
          </h2>
        </div>
        <div className="divide-y">
          {violations.length === 0 && (
            <p className="px-4 py-6 text-sm text-muted-foreground">
              {i18n.t(
                "policies:software.complianceDashboard.noCurrentSoftwareViolations",
              )}
            </p>
          )}
          {violations.map((row) => (
            <div
              key={`${row.compliance.policyId}:${row.device.id}`}
              className="flex flex-col gap-2 px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
            >
              <div>
                <DeviceCell
                  device={{ id: row.device.id, name: deviceDisplayLabel(row.device.displayName, row.device.hostname), hostname: row.device.hostname }}
                  showOrg={false}
                />
                <p className="text-xs text-muted-foreground">
                  {i18n.t("policies:software.complianceDashboard.violationCount", {
                    count: Array.isArray(row.compliance.violations)
                      ? row.compliance.violations.length
                      : 0,
                  })}
                </p>
                {groupViolationsByType(row.compliance.violations).length > 0 && (
                  <div
                    className="mt-1 flex flex-wrap gap-1"
                    data-testid={`violation-types-${row.device.id}`}
                  >
                    {groupViolationsByType(row.compliance.violations).map((group) => {
                      const labelKey = violationTypeLabelKeys[group.type];
                      const label = labelKey
                        ? i18n.t(/* i18n-dynamic */ labelKey)
                        : group.type;
                      return (
                        <span
                          key={group.type}
                          data-testid={`violation-type-${group.type}`}
                          title={
                            group.serviceName
                              ? i18n.t(
                                  "policies:software.complianceDashboard.violationTypes.serviceTitle",
                                  { name: group.serviceName },
                                )
                              : undefined
                          }
                          className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                            violationTypeBadgeStyles[group.type] ??
                            "bg-amber-100 text-amber-700"
                          }`}
                        >
                          {group.count > 1 ? `${label} ×${group.count}` : label}
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="min-w-0 max-w-full text-xs text-muted-foreground sm:max-w-[16rem] xl:max-w-xs">
                {i18n.t("policies:software.complianceDashboard.remediation", {
                  value: uninstallStatusLabel(row.compliance.remediationStatus),
                })}
                <UninstallReason
                  deviceId={row.device.id}
                  status={row.compliance.remediationStatus}
                  message={row.compliance.lastRemediationError}
                />
              </div>
              {row.compliance.installRemediationStatus &&
                row.compliance.installRemediationStatus !== "none" && (
                  <div
                    className="flex flex-col items-start gap-1 text-xs text-muted-foreground sm:items-end"
                    data-testid={`install-remediation-${row.device.id}`}
                  >
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-medium ${installStatusBadgeClass(
                        row.compliance.installRemediationStatus,
                      )}`}
                    >
                      {i18n.t(
                        /* i18n-dynamic */ installStatusLabelKeys[
                          row.compliance.installRemediationStatus
                        ] ?? installStatusLabelKeys.failed,
                      )}
                    </span>
                    {row.compliance.installRemediationStatus === "skipped" && (
                      <span>
                        {installSkipHasMissingCatalogLink(row)
                          ? i18n.t(
                              "policies:software.complianceDashboard.installSkippedNoCatalog",
                            )
                          : i18n.t(
                              "policies:software.complianceDashboard.installSkippedCapOrPlatform",
                            )}
                      </span>
                    )}
                    {!!row.compliance.installRemediationAttempts && (
                      <span>
                        {i18n.t(
                          "policies:software.complianceDashboard.installAttempts",
                          {
                            count: row.compliance.installRemediationAttempts,
                          },
                        )}
                      </span>
                    )}
                    {row.compliance.lastInstallRemediationAttempt && (
                      <span>
                        {i18n.t(
                          "policies:software.complianceDashboard.installLastAttempt",
                        )}
                        {formatDateTime(
                          row.compliance.lastInstallRemediationAttempt,
                        )}
                      </span>
                    )}
                  </div>
                )}
              <div className="text-xs text-muted-foreground">
                {i18n.t("policies:software.complianceDashboard.checked", {
                  date: formatDateTime(row.compliance.lastChecked),
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Create/Edit Modal */}
      {(modalMode === "create" || modalMode === "edit") && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 px-4">
          <div className="flex w-full max-w-3xl max-h-[calc(100vh-2rem)] flex-col rounded-lg border bg-card shadow-xs">
            <div className="flex items-center justify-between border-b px-6 py-4 shrink-0">
              <h2 className="text-lg font-semibold">
                {modalMode === "create"
                  ? i18n.t(
                      "policies:software.complianceDashboard.createSoftwarePolicy",
                    )
                  : i18n.t(
                      "policies:software.complianceDashboard.editSoftwarePolicy",
                    )}
              </h2>
              <button
                type="button"
                onClick={closeModal}
                className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="overflow-y-auto px-6 py-4">
              <PolicyForm
                canArmRemoval={can("devices", "execute")}
                key={
                  modalMode === "create"
                    ? `create-${prefillNonce}`
                    : (selectedPolicy?.id ?? "create")
                }
                onSubmit={handleFormSubmit}
                onCancel={closeModal}
                defaultValues={
                  modalMode === "edit" && selectedPolicy
                    ? {
                        ...policyToFormDefaults(selectedPolicy),
                        // What the compliance worker applies, unset included;
                        // before enforcement, a new policy's default (#14840).
                        gracePeriod:
                          selectedPolicy.remediationOptions?.gracePeriod ??
                          (selectedPolicy.enforceMode
                            ? SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS
                            : SOFTWARE_POLICY_NEW_GRACE_PERIOD_HOURS),
                      }
                    : modalMode === "create" && selectedPolicy
                      ? {
                          ...policyToFormDefaults(selectedPolicy),
                          ownerScope: defaultOwnerScope,
                        }
                      : { ownerScope: defaultOwnerScope }
                }
                submitLabel={
                  modalMode === "create"
                    ? i18n.t(
                        "policies:software.complianceDashboard.createPolicy",
                      )
                    : i18n.t(
                        "policies:software.complianceDashboard.updatePolicy",
                      )
                }
                loading={submitting}
                showOwnerScope={
                  modalMode === "create" && isPartnerScope
                }
                policyId={
                  modalMode === "edit" ? selectedPolicy?.id || undefined : undefined
                }
                catalogItems={catalogItems}
                catalogUnavailable={catalogUnavailable}
              />
            </div>
          </div>
        </div>
      )}

      <RemediateConfirmDialog
        open={remediatePolicy !== null}
        policy={remediatePolicy}
        onClose={() => setRemediatePolicy(null)}
        onQueued={() => {
          refresh().catch((err) =>
            console.error(
              "[ComplianceDashboard] refresh() failed after queuing remediation",
              err,
            ),
          );
        }}
      />

      {switchOnPolicy && (
        <SwitchOnPolicyDialog
          policy={switchOnPolicy}
          organizationName={organizationName(switchOnPolicy.orgId)}
          isLoading={switchingOn}
          onClose={() => setSwitchOnPolicy(null)}
          onConfirm={() => void handleSwitchOn(switchOnPolicy)}
        />
      )}

      {/* Delete Confirmation Modal */}
      {modalMode === "delete" && selectedPolicy && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 px-4 py-8">
          <div className="w-full max-w-md rounded-lg border bg-card p-6 shadow-xs">
            <h2 className="text-lg font-semibold">
              {i18n.t("policies:software.complianceDashboard.deactivatePolicy")}
            </h2>
            <p className="mt-2 text-sm text-muted-foreground">
              {i18n.t(
                "policies:software.complianceDashboard.areYouSureYouWantToDeactivate",
              )}{" "}
              <span className="font-medium">{selectedPolicy.name}</span>
              {i18n.t(
                "policies:software.complianceDashboard.thePolicyWillBeMarkedInactiveAnd",
              )}
            </p>
            <div className="mt-6 flex justify-end gap-3">
              <button
                type="button"
                onClick={closeModal}
                className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
              >
                {i18n.t("common:actions.cancel")}
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={submitting}
                className="inline-flex h-10 items-center justify-center rounded-md bg-destructive px-4 text-sm font-medium text-destructive-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {submitting
                  ? i18n.t("policies:software.complianceDashboard.deactivating")
                  : i18n.t("policies:software.complianceDashboard.deactivate")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
