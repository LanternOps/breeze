import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Plus, RefreshCw, ShieldCheck, X } from "lucide-react";
import {
  SOFTWARE_POLICY_NEW_GRACE_PERIOD_HOURS,
  SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS,
} from "@breeze/shared";
import { fetchWithAuth, useAuthStore } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import { useDefaultOwnerScope } from "@/hooks/useDefaultOwnerScope";
import { showToast } from "../shared/Toast";
import RemediateConfirmDialog from "./RemediateConfirmDialog";
import PolicyForm, { type PolicyFormValues } from "./PolicyForm";
import { useJwtClaims } from "@/lib/authScope";
import { usePolicyCatalog, type PolicyOwner } from "./usePolicyCatalog";
import { forgetRunningCoverage, PolicyCoverageVersionContext } from "./policyCoverageReads";
import { useHashState } from "@/lib/useHashState";
import { runAction, ActionError, handleActionError } from "@/lib/runAction";
import { usePermissions } from "@/lib/permissions";
import { formatNumber } from "@/lib/i18n/format";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { replaceUrl, seedRouterHistoryState } from '../../lib/replaceUrl';
import SecurityAgentCoverageStateBadge from "../security/SecurityAgentCoverageStateBadge";
import SecurityAgentCoverageSetupLink from "../security/SecurityAgentCoverageSetupLink";
import SoftwarePolicyCoverageBadge from "./SoftwarePolicyCoverageBadge";
import SoftwarePolicyList from "./SoftwarePolicyList";
import { readSoftwarePolicies, type SoftwarePolicy as Policy, type SoftwarePolicyRows } from "./softwarePolicies";
import { softwarePolicyDisplayName } from "./softwarePolicyName";
import { SwitchOnPolicyDialog } from "./SwitchOnPolicyDialog";
import { FilterSelect } from "../shared/FilterSelect";
import { EntityLink } from "../shared/EntityLink";
import { Dialog } from "../shared/Dialog";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useDiscardGuard } from "../settings/useDiscardGuard";
import { ErrorState, loadErrorFromThrown, readBody, useRead } from "../shared/states";
import { writeHashKeys } from "@/lib/hashParams";
import { scrollWithinNearest } from "@/lib/scrollWithin";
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
import type { PolicyPrefill, SoftwareTitleKey } from "./titles/types";
import RecentViolations, { MAX_VIOLATIONS, useRecentViolations } from "./RecentViolations";
type ComplianceOverview = {
  total: number;
  compliant: number;
  violations: number;
  unknown: number;
};
type ModalMode = "closed" | "create" | "edit" | "delete";
type ComplianceDashboardProps = {
  prefill?: PolicyPrefill | null;
};
type SoftwareRule = NonNullable<Policy["rules"]>["software"][number];
/** The rule that names a title of the inventory: a `*` in its name is no wildcard. */
const ruleOfTitle = ({ name, vendor }: SoftwareTitleKey): SoftwareRule => ({
  name,
  vendor: vendor || undefined,
  ...(name.includes("*") ? { literalName: true } : {}),
});
/** The rule of a title that is put into the form. As Approve does it, an allowlist allows it where it is
 *  installed and does not demand it everywhere; the form keeps to that when the mode changes. */
const ruleOfAddedTitle = (title: SoftwareTitleKey, mode: Policy["mode"]): SoftwareRule & { addedTitle: true } => ({
  ...ruleOfTitle(title),
  addedTitle: true,
  ...(mode === "allowlist" ? { permittedOnly: true } : {}),
});
/** Whether a rule already names exactly this title. */
const namesTitle = (rule: SoftwareRule, title: SoftwareTitleKey) =>
  rule.name.toLowerCase() === title.name.toLowerCase() &&
  (rule.vendor ?? "").toLowerCase() === (title.vendor ?? "").toLowerCase() &&
  (!rule.name.includes("*") || rule.literalName === true);
/** The software rules of the form as a request holds them under a mode. */
function softwareRulesToSend(software: PolicyFormValues["software"], mode: Policy["mode"]) {
  return software.map((s) => ({
    name: s.name,
    vendor: s.vendor || undefined,
    minVersion: s.minVersion || undefined,
    maxVersion: s.maxVersion || undefined,
    reason: s.reason || undefined,
    catalogId: s.catalogId || undefined,
    // Only meaningful (and only accepted) on an allowlist policy.
    permittedOnly: mode === "allowlist" && s.permittedOnly ? true : undefined,
    literalName: s.literalName ? true : undefined,
    // Blocklist only; the server refuses it on allowlist and audit.
    autoRemove: mode === "blocklist" && s.autoRemove ? true : undefined,
  }));
}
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

/** The stored policy; throws when it cannot be read, null when the server has none for this person. */
async function readPolicy(id: string): Promise<Policy | null> {
  const res = await fetchWithAuth(`/software-policies/${id}`);
  if (res.status === 404) return null;
  const policy = (await readBody<{ data?: Policy | null } | null>(res))?.data;
  if (!policy) throw new Error("software policy: malformed response");
  return policy;
}

/** What changes when somebody saves a policy: its stamps, and all that a save can write. */
const versionOf = (policy: Policy) =>
  JSON.stringify([
    policy.updatedAt, policy.approvalGeneration, policy.name, policy.description, policy.mode, policy.rules,
    policy.isActive, policy.enforceMode, policy.remediationOptions, policy.managedByLinkId,
  ]);

const readInactivePolicies = (_key: string, signal: AbortSignal) => readSoftwarePolicies(false, signal);

/** The one policy the violations are of, from `#violationsOf=<id>`; null for all. */
const VIOLATIONS_HASH_KEY = "violationsOf";
const parseViolationsHash = (hash: string): string | null => new URLSearchParams(hash).get(VIOLATIONS_HASH_KEY);

export default function ComplianceDashboard({
  prefill,
}: ComplianceDashboardProps = {}) {
  useTranslation("policies");
  const { t: tSecurity } = useTranslation("security");
  const [activePolicies, setActivePolicies] = useState<SoftwarePolicyRows>({ rows: [], total: 0 });
  // False until the active ones were read: an empty list then says nothing.
  const [activeRead, setActiveRead] = useState(false);
  const [policyStatus, setPolicyStatus] = useHashState<PolicyStatusChoice>(
    "active",
    parsePolicyStatusHash,
  );
  const [violationsOf, setViolationsOf] = useHashState<string | null>(null, parseViolationsHash);
  const violations = useRecentViolations(violationsOf);
  const { read: readViolations } = violations;
  const [loading, setLoading] = useState(true);
  const activeSettled = activeRead || !loading;
  const activeIds = new Set(activePolicies.rows.map((policy) => policy.id));
  // A violation of a policy that is not active: its name is among the inactive ones.
  const namesMissing = activeSettled && (
    (violationsOf !== null && !activeIds.has(violationsOf)) ||
    (violations.rows ?? []).some((row) => !activeIds.has(row.compliance.policyId))
  );
  const inactivePolicies = useRead(
    policyStatus !== "active" || namesMissing ? "inactive-software-policies" : null,
    readInactivePolicies,
  );
  const reloadInactive = inactivePolicies.reload;
  const inactive = inactivePolicies.data;
  const activeRows = activePolicies.rows;
  // The two reads answer at different times: a policy that was just switched on
  // can still be in the older answer, and is listed once, as active.
  const policies = useMemo(() => {
    if (policyStatus === "active") return activeRows;
    const ids = new Set(activeRows.map((policy) => policy.id));
    const inactiveRows = (inactive?.rows ?? []).filter((policy) => !ids.has(policy.id));
    return policyStatus === "inactive" ? inactiveRows : [...activeRows, ...inactiveRows];
  }, [policyStatus, activeRows, inactive]);
  const missing = (page: SoftwarePolicyRows | null) => (page ? page.total - page.rows.length : 0);
  const listedTotal =
    policies.length +
    (policyStatus === "inactive" ? 0 : missing(activePolicies)) +
    (policyStatus === "active" ? 0 : missing(inactive));
  // A failed read is not an empty list.
  const inactiveUnknown = inactivePolicies.error !== null && !inactive;
  const listUnknown =
    policyStatus === "inactive" ? inactiveUnknown
      : !activeRead || (policyStatus === "all" && inactiveUnknown && activeRows.length === 0);
  // Null until it was read: a number that is not known is no 0.
  const [overview, setOverview] = useState<ComplianceOverview | null>(null);
  const violationsHeading = useRef<HTMLHeadingElement>(null);
  const policiesHeading = useRef<HTMLHeadingElement>(null);
  const [error, setError] = useState<string | null>(null);
  const activeListed = activeRead && missing(activePolicies) === 0;
  // Policies that were read by their id; null for one the server does not show this person.
  const [readById, setReadById] = useState<ReadonlyMap<string, Policy | null>>(new Map());
  const namedPolicies = useMemo(
    () => new Map(
      [...[...readById.values()].filter((policy) => policy !== null), ...(inactive?.rows ?? []), ...activeRows]
        .map((policy) => [policy.id, policy]),
    ),
    [readById, inactive, activeRows],
  );
  /** How many policies have a name, so that a shared one is found without comparing them all. */
  const nameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { name } of namedPolicies.values()) {
      const shown = softwarePolicyDisplayName(name);
      counts.set(shown, (counts.get(shown) ?? 0) + 1);
    }
    return counts;
  }, [namedPolicies]);
  // A number opens a list only when that list shows exactly what it counts.
  const violatingDevices = new Set((violations.rows ?? []).map((row) => row.device.id)).size;
  // Before all are read, the press reads the rest; more than the server gives in
  // one answer cannot be listed as a whole.
  const canShowViolations =
    overview !== null && overview.violations > 0 && !violations.failed &&
    (violations.complete && violationsOf === null
      ? !violations.loading && violatingDevices === overview.violations
      : overview.violations <= MAX_VIOLATIONS && !violations.allCapped);
  const canShowActivePolicies = activePolicies.total > 0 && activeListed;
  const goTo = (heading: HTMLHeadingElement | null) => {
    if (!heading) return;
    heading.focus({ preventScroll: true });
    scrollWithinNearest(heading, { block: "start", behavior: "smooth" });
  };
  const [modalMode, setModalMode] = useState<ModalMode>("closed");
  const [selectedPolicy, setSelectedPolicy] = useState<Policy | null>(null);
  // Bumped for every prefilled create so a second prefill re-mounts the form.
  const [prefillNonce, setPrefillNonce] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  // Ownership axis (#2126, mirrors ConfigPolicyCreatePage #1724): partner-scope
  // creators may own a policy partner-wide.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  const organizationNames = useMemo(() => new Map(organizations.map((org) => [org.id, org.name])), [organizations]);
  const organizationName = (orgId: string | null | undefined) => (orgId ? organizationNames.get(orgId) : undefined);
  /** The name of a policy, with its owner where another policy has the same one. */
  const distinctName = (policy: Pick<Policy, "id" | "name" | "orgId">) => {
    const name = softwarePolicyDisplayName(policy.name);
    const shared = (nameCounts.get(name) ?? 0) > (namedPolicies.has(policy.id) ? 1 : 0);
    const owner = policy.orgId ? organizationName(policy.orgId) : i18n.t("policies:software.complianceDashboard.allOrgs");
    return shared && owner ? `${name} (${owner})` : name;
  };
  // An inactive policy that the violations are narrowed to is a choice as well.
  const chosenPolicy = violationsOf !== null && !activeIds.has(violationsOf) ? namedPolicies.get(violationsOf) : undefined;
  const policyChoices = useMemo(
    () => (chosenPolicy ? [...activeRows, chosenPolicy] : activeRows)
      .map((policy) => ({ id: policy.id, name: distinctName(policy) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    // `distinctName` follows the names and the organizations; its words follow the language.
    [activeRows, chosenPolicy, nameCounts, organizationNames, i18n.language],
  );
  const { isPartnerScope, defaultOwnerScope: usualOwnerScope } = useDefaultOwnerScope();
  // A person of one organization can be limited to some of its sites, which is not known here.
  const jwt = useJwtClaims();
  const seesWholeOrganizations = jwt.status === "resolved" && (jwt.claims.scope === "partner" || jwt.claims.scope === "system");
  const { can, permissions } = usePermissions();
  // Absent from an older API: then the server's answer decides.
  const mayChangePartnerWide = useAuthStore((state) => state.user?.canManagePartnerWide) ?? true;
  const defaultOwnerScope = mayChangePartnerWide ? usualOwnerScope : "organization";
  // With one organization there is nothing to choose in the header.
  const headerOrgId = currentOrgId ?? (organizations.length === 1 ? organizations[0]!.id : null);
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
  const choosePolicyStatus = (next: PolicyStatusChoice) => {
    setPolicyStatus(next);
    writeDashboardHash(POLICY_STATUS_HASH_KEY, next === "active" ? null : next);
  };
  const chooseViolationsOf = (id: string | null) => {
    setViolationsOf(id);
    writeDashboardHash(VIOLATIONS_HASH_KEY, id);
  };
  // The number counts every active policy, so the list opens without a search or a filter.
  const showActivePolicies = () => {
    setPolicyStatus("active");
    seedRouterHistoryState();
    window.location.hash = writeHashKeys(
      window.location.hash,
      { [POLICY_STATUS_HASH_KEY]: null, q: null, filters: null, page: null },
      SOFTWARE_PAGE_TABS,
    );
    goTo(policiesHeading.current);
  };
  const showViolations = async () => {
    if (violationsOf !== null) chooseViolationsOf(null);
    if (!violations.complete || violationsOf !== null) await violations.loadAll();
    goTo(violationsHeading.current);
  };
  // The device numbers and the packages belong to the state that was read: a refresh reads them again.
  const [readVersion, setReadVersion] = useState(0);
  const newestRefresh = useRef(0);
  const refresh = useCallback(async () => {
    const run = ++newestRefresh.current;
    setLoading(true);
    if (run > 1) {
      forgetRunningCoverage();
      setReadVersion(run);
    }
    // One that could not be shown is asked for again.
    setReadById((earlier) => new Map([...earlier].filter(([, policy]) => policy !== null)));
    reloadInactive();
    setError(null);
    void readViolations();
    // Each answer is used on its own: one that fails does not hide the other.
    const [active, numbers] = await Promise.allSettled([
      readSoftwarePolicies(true),
      fetchWithAuth("/software-policies/compliance/overview")
        .then((res) => readBody<Partial<ComplianceOverview> | null>(res)),
    ]);
    // An older answer never replaces a newer one.
    if (run !== newestRefresh.current) return;
    if (active.status === "fulfilled") {
      setActivePolicies(active.value);
      setActiveRead(true);
    }
    if (numbers.status === "fulfilled") {
      setOverview({
        total: Number(numbers.value?.total ?? 0),
        compliant: Number(numbers.value?.compliant ?? 0),
        violations: Number(numbers.value?.violations ?? 0),
        unknown: Number(numbers.value?.unknown ?? 0),
      });
    }
    // Null: the session ended, and the redirect to the login page takes over.
    if ([active, numbers].some((read) => read.status === "rejected" && loadErrorFromThrown(read.reason) !== null)) {
      setError(i18n.t("policies:software.complianceDashboard.failedToLoadSoftwarePolicyData"));
    }
    setLoading(false);
  }, [reloadInactive, readViolations]);
  useEffect(() => {
    refresh();
  }, [refresh]);
  // The titles that were put into the open form, and those its policy had already (#15264).
  // `selectedPolicy` stays as it was read: the save compares it with what is stored then.
  const [titlesAdded, setTitlesAdded] = useState<{ added: SoftwareRule[]; already: string[] } | null>(null);
  const openWithTitles = async (id: string, titles: SoftwareTitleKey[], left: () => boolean) => {
    try {
      const policy = await readPolicy(id);
      if (!policy) throw new Error("software policy: malformed response");
      // Gone to another tab, or another form was opened meanwhile.
      if (left() || modalModeRef.current !== "closed") return;
      if (policy.managedByLinkId) {
        showToast({ type: "info", message: i18n.t("policies:software.complianceDashboard.managedByConfigPolicyHint") });
        return;
      }
      // Its form could not be saved.
      if (policy.orgId === null && !mayChangePartnerWide) {
        showToast({ type: "info", message: i18n.t("policies:software.complianceDashboard.partnerWideReadOnlyHint") });
        return;
      }
      const stored = policy.rules?.software ?? [];
      const isStored = (title: SoftwareTitleKey) => stored.some((rule) => namesTitle(rule, title));
      const added = titles.filter((title) => !isStored(title)).map((title) => ruleOfAddedTitle(title, policy.mode));
      setTitlesAdded({ added, already: titles.filter(isStored).map((title) => title.name) });
      setSelectedPolicy(policy);
      setModalMode("edit");
    } catch (err) {
      // Null: the session ended, and the redirect to the login page takes over.
      if (loadErrorFromThrown(err) === null || left()) return;
      showToast({ type: "error", message: i18n.t("policies:software.complianceDashboard.policyReadFailed") });
    }
  };
  const canWrite = can("devices", "write");
  // Such a person creates policies for one organization, so one has to be chosen.
  const createNeedsOrganization = canWrite && isPartnerScope && !mayChangePartnerWide && !currentOrgId && organizations.length > 1;
  const canCreate = canWrite && !createNeedsOrganization;
  const mayCreate = useRef(canCreate);
  mayCreate.current = canCreate;
  // A restored session learns the permissions a moment later: the link waits for them.
  const permissionsKnown = permissions !== undefined;
  // Support prefill from prop or URL: ?prefill=1&name=...&vendor=...&mode=...
  useEffect(() => {
    if (!permissionsKnown) return;
    let titles: SoftwareTitleKey[] = [];
    let mode: "allowlist" | "blocklist" | "audit" | null = null;
    if (prefill?.policyId) {
      let left = false;
      void openWithTitles(prefill.policyId, prefill.titles, () => left);
      return () => {
        left = true;
      };
    }
    if (prefill) {
      titles = prefill.titles;
      mode = prefill.mode ?? null;
    } else if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      if (params.get("prefill") !== "1") return;
      const name = params.get("name");
      if (name) titles = [{ name, vendor: params.get("vendor") }];
      mode = parsePolicyMode(params.get("mode"));
      for (const key of ["prefill", "name", "vendor", "mode"]) params.delete(key);
      const search = params.toString();
      replaceUrl(
        window.location.pathname + (search ? `?${search}` : "") + window.location.hash,
      );
    }
    if (titles.length > 0 && mayCreate.current) {
      setSelectedPolicy({
        id: "",
        // Several titles have no name of their own: the person gives one.
        name: titles.length === 1 ? `${titles[0]!.name} Policy` : "",
        mode: mode ?? "blocklist",
        rules: {
          software: titles.map((title) => ruleOfAddedTitle(title, mode ?? "blocklist")),
        },
        isActive: true,
        enforceMode: false,
      });
      setPrefillNonce((n) => n + 1);
      setModalMode("create");
    }
  }, [prefill, permissionsKnown]);
  const handleCreate = () => {
    setSelectedPolicy(null);
    setModalMode("create");
  };
  // Only the newest press opens something: an answer that comes after another
  // press, or after a form or question was opened or closed, opens nothing.
  const newestPress = useRef(0);
  // The button whose policy is being read.
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const remember = (id: string, policy: Policy | null) =>
    setReadById((earlier) => new Map(earlier).set(id, policy));

  /** Opens a policy as it is stored now. While that cannot be read nothing opens: a save would write old rules back. */
  const openPolicy = async (id: string, key: string) => {
    if (modalModeRef.current !== "closed") return;
    const press = ++newestPress.current;
    setOpeningKey(key);
    try {
      const policy = await readPolicy(id);
      // Of a violation, only the id was known: that the server shows no such policy is said there.
      if (policy !== null || !namedPolicies.has(id)) remember(id, policy);
      if (press !== newestPress.current) return;
      if (policy !== null) {
        setSelectedPolicy(policy);
        setModalMode("edit");
      } else if (namedPolicies.has(id)) {
        showToast({ type: "error", message: i18n.t("policies:software.complianceDashboard.policyReadFailed") });
      }
    } catch (err) {
      console.warn(`[ComplianceDashboard] Failed to load policy ${id}:`, err);
      // Null: the session ended, and the redirect to the login page takes over.
      if (loadErrorFromThrown(err) === null || press !== newestPress.current) return;
      showToast({ type: "error", message: i18n.t("policies:software.complianceDashboard.policyReadFailed") });
    } finally {
      if (press === newestPress.current) setOpeningKey(null);
    }
  };
  // Arming refusals are coded 403s: MFA_REQUIRED from requireMfa(), and
  // DEVICES_EXECUTE_REQUIRED from the server's assertMayArmInstall permission
  // check, plus ARM_REMOVE_EXECUTE_DENIED (Uninstall when found and
  // Auto-uninstall need devices.execute) and the 409 SOFTWARE_POLICY_CHANGED
  // (raced edit). None may be swallowed (CLAUDE.md runAction contract, #5509).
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
    if (code === "SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY") {
      return i18n.t("errors:SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY");
    }
    return undefined;
  };

  // The refusal the open form shows at Auto-uninstall.
  const [autoUninstallError, setAutoUninstallError] = useState<string | null>(null);
  // A save that waits for a yes: `latest` is what somebody else stored after the form opened.
  const [changedMeanwhile, setChangedMeanwhile] = useState<{ values: PolicyFormValues; latest: Policy } | null>(null);
  /** `seen`: the version of the policy that the person knows they replace. */
  const handleFormSubmit = async (values: PolicyFormValues, seen: Policy | null = selectedPolicy) => {
    setSubmitting(true);
    setAutoUninstallError(null);
    const shown = newestPress.current;
    const isEdit = modalMode === "edit" && selectedPolicy;
    let stored: Policy | null = null;
    if (isEdit && seen) {
      try {
        stored = await readPolicy(selectedPolicy.id);
        if (stored === null) throw new Error("software policy: not found");
      } catch (err) {
        setSubmitting(false);
        // Null: the session ended, and the redirect to the login page takes over.
        if (loadErrorFromThrown(err) === null) return;
        console.warn(`[ComplianceDashboard] Policy ${selectedPolicy.id} could not be read before the save:`, err);
        showToast({ type: "error", message: i18n.t("policies:software.complianceDashboard.notSavedReadFailed") });
        return;
      }
      if (versionOf(stored) !== versionOf(seen)) {
        setSubmitting(false);
        setChangedMeanwhile({ values, latest: stored });
        return;
      }
    }
    setChangedMeanwhile(null);
    const storedOptions = stored?.remediationOptions ?? null;
    // An edit of an enforced policy with no grace period writes one only when
    // the person changed what the field showed (#14840). A new policy, and one
    // whose enforcement is turned on here, gets it explicitly.
    const graceStaysUnset =
      isEdit &&
      selectedPolicy.enforceMode &&
      selectedPolicy.remediationOptions?.gracePeriod == null &&
      values.gracePeriod === SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS;
    // An edit sends only what the person changed: the server keeps a list that
    // the request leaves out, as it is stored (#15440). The software rules and
    // the mode go together, because the mode says what the rules mean, and
    // `allowUnknown` goes with them, because the server reads it as off when it
    // is missing beside new rules.
    const before = isEdit ? policyToFormDefaults(selectedPolicy) : null;
    const modeChanged = before?.mode !== values.mode;
    const software = softwareRulesToSend(values.software, values.mode);
    const softwareEdited =
      modeChanged ||
      JSON.stringify(software) !== JSON.stringify(softwareRulesToSend(before?.software ?? [], values.mode));
    const allowUnknownEdited =
      values.mode === "allowlist" && (softwareEdited || values.allowUnknown !== before?.allowUnknown);
    const body = {
      name: values.name,
      // The server keeps the stored text when this is left out, so an edit
      // sends an emptied field too.
      description: isEdit ? values.description : values.description || undefined,
      mode: softwareEdited ? values.mode : undefined,
      // Ownership is immutable after create — only send the intent on create.
      // The server derives the partner from the caller's own token (#2126).
      ownerScope: modalMode === "create" ? values.ownerScope : undefined,
      rules: softwareEdited || allowUnknownEdited
        ? {
            software: softwareEdited ? software : undefined,
            allowUnknown: allowUnknownEdited ? values.allowUnknown : undefined,
          }
        : undefined,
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
        showToast({ type: "error", message: i18n.t(
          /* i18n-dynamic */ isEdit
            ? "policies:software.complianceDashboard.failedToUpdatePolicy"
            : "policies:software.complianceDashboard.failedToCreatePolicy",
        ) });
      } else if (err.code === "SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY" && shown === newestPress.current) {
        setAutoUninstallError(err.message);
      }
      setSubmitting(false);
      return;
    }
    setSubmitting(false);
    // The lists can lack the policy: its name in the violations comes from here.
    if (isEdit && readById.has(selectedPolicy.id)) remember(selectedPolicy.id, { ...selectedPolicy, name: values.name });
    if (shown === newestPress.current) closeModal();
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
  const handleConfirmDelete = async (policy: Policy) => {
    const failed = i18n.t("policies:software.complianceDashboard.failedToDeactivatePolicy");
    setSubmitting(true);
    // Closed meanwhile, or another form opened: the answer closes nothing.
    const shown = newestPress.current;
    try {
      await runAction({
        request: () => fetchWithAuth(`/software-policies/${policy.id}`, { method: "DELETE" }),
        errorFallback: failed,
        successMessage: i18n.t("policies:software.complianceDashboard.policyDeactivated", {
          name: softwarePolicyDisplayName(policy.name),
          interpolation: { escapeValue: false },
        }),
      });
    } catch (err) {
      handleActionError(err, failed);
      return;
    } finally {
      setSubmitting(false);
    }
    if (shown === newestPress.current) closeModal();
    await refresh();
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
    const press = ++newestPress.current;
    setOpeningKey(null);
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
          message: i18n.t("policies:software.switchOnPolicy.alreadyActive", { name: softwarePolicyDisplayName(latest.name) }),
        });
        await refresh();
        return;
      }
      // A form or question that was opened during the read stays the only one.
      if (press === newestPress.current && modalModeRef.current === "closed") setSwitchOnPolicy(latest);
    } catch (err) {
      // Null: the session ended, and the redirect to the login page takes over.
      if (loadErrorFromThrown(err) === null) return;
      showToast({
        type: "error",
        message: i18n.t("policies:software.switchOnPolicy.couldNotRead", { name: softwarePolicyDisplayName(policy.name) }),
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
                { name: softwarePolicyDisplayName(policy.name) },
              ),
            }
          : {
              type: "success",
              message: i18n.t(
                "policies:software.complianceDashboard.policySwitchedOn",
                { name: softwarePolicyDisplayName(policy.name) },
              ),
            },
      );
    } catch (err) {
      handleActionError(err, failed);
      return;
    } finally {
      setSwitchingOn(false);
      setSwitchOnPolicy((shown) => (shown === policy ? null : shown));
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
  // Whatever opens or closes, a policy that is still being read stays closed.
  useEffect(() => {
    newestPress.current += 1;
    setOpeningKey(null);
  }, [modalMode, remediatePolicy, switchOnPolicy]);
  const closeModal = () => {
    setFormDirty(false);
    setModalMode("closed");
    setSelectedPolicy(null);
    setAutoUninstallError(null);
    setTitlesAdded(null);
    setChangedMeanwhile(null);
    setChosenScope(undefined);
  };
  const [formDirty, setFormDirty] = useState(false);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: formDirty, busy: submitting, onClose: closeModal });
  // What cannot be saved is shown, not offered for a change.
  const partnerWideReadOnly = !mayChangePartnerWide && selectedPolicy?.orgId === null;
  const formReadOnly =
    modalMode === "edit" && (!canWrite || partnerWideReadOnly || Boolean(selectedPolicy?.managedByLinkId));
  const showOwnerScope = modalMode === "create" && isPartnerScope && mayChangePartnerWide;
  // The form says which owner is chosen for a new policy; without a choice it is the organization in the header.
  const [chosenScope, setChosenScope] = useState<PolicyFormValues["ownerScope"]>();
  const formOwner: PolicyOwner | null =
    modalMode === "edit"
      ? selectedPolicy?.orgId ? { orgId: selectedPolicy.orgId } : "partner"
      : modalMode === "create"
        ? showOwnerScope && (chosenScope ?? defaultOwnerScope) === "partner"
          ? "partner"
          : headerOrgId ? { orgId: headerOrgId } : "partner"
        : null;
  // A form that only shows a policy needs the names of the linked packages, and nothing when there are none.
  const needsCatalog = !formReadOnly || Boolean(selectedPolicy?.rules?.software?.some((rule) => rule.catalogId));
  const catalog = usePolicyCatalog(
    needsCatalog ? formOwner : null,
    isPartnerScope ? currentOrgId ?? organizations[0]?.id ?? null : null,
    readVersion,
  );
  const formTitle =
    modalMode === "create"
      ? i18n.t("policies:software.complianceDashboard.createSoftwarePolicy")
      : formReadOnly
        ? i18n.t("policies:software.complianceDashboard.viewSoftwarePolicy")
        : i18n.t("policies:software.complianceDashboard.editSoftwarePolicy");
  /** `added`: the rules put into the open form (#15264). Without them it is what is stored, which a save compares with. */
  const policyToFormDefaults = (policy: Policy, added: SoftwareRule[] = []): Partial<PolicyFormValues> => ({
    name: policy.name,
    description: policy.description ?? "",
    mode: policy.mode,
    software: (added.length > 0 ? [...(policy.rules?.software ?? []), ...added] : policy.rules?.software)?.map((s) => ({
      name: s.name,
      vendor: s.vendor ?? "",
      minVersion: s.minVersion ?? "",
      maxVersion: s.maxVersion ?? "",
      reason: s.reason ?? "",
      catalogId: s.catalogId ?? "",
      ...(s.permittedOnly ? { permittedOnly: true } : {}),
      ...(s.literalName ? { literalName: true } : {}),
      ...("addedTitle" in s ? { addedTitle: true } : {}),
      ...(s.autoRemove ? { autoRemove: true } : {}),
    })) ??
      // One blank row to fill in, unless approved or denied titles stand alone.
      (policy.rules?.approved?.length || policy.rules?.denied?.length
        ? []
        : [
            {
              name: "",
              vendor: "",
              minVersion: "",
              maxVersion: "",
              reason: "",
              catalogId: "",
            },
          ]),
    allowUnknown: policy.rules?.allowUnknown ?? false,
    enforceMode: policy.enforceMode,
    autoUninstall: policy.remediationOptions?.autoUninstall ?? false,
    autoInstall: policy.remediationOptions?.autoInstall ?? false,
  });
  // Only before the first answer: a later read keeps the page as it is.
  if (!activeSettled && modalMode === "closed") {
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
          onClick={() => void refresh()}
          aria-busy={loading}
          className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted/40"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          {i18n.t("common:actions.refresh")}
        </button>
        {canCreate && (
        <button
          type="button"
          onClick={handleCreate}
          className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          <Plus className="h-4 w-4" />
          {i18n.t("policies:software.complianceDashboard.createPolicy")}
        </button>
        )}
      </div>

      {createNeedsOrganization && (
        <p className="text-right text-sm text-muted-foreground" data-testid="software-policy-create-note">
          {i18n.t("policies:software.complianceDashboard.createNeedsOrganization")}
        </p>
      )}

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
            {canShowActivePolicies ? (
              <button
                type="button"
                aria-label={i18n.t("policies:software.complianceDashboard.showActivePolicies", { count: activePolicies.total })}
                onClick={showActivePolicies}
                className="text-primary hover:underline"
              >
                {activePolicies.total}
              </button>
            ) : (
              activePolicies.total
            )}
          </p>
        </div>
        <div className="rounded-lg border bg-card p-4">
          <p className="text-sm text-muted-foreground">
            {i18n.t("policies:software.complianceDashboard.devicesChecked")}
          </p>
          <p className="mt-2 text-2xl font-bold" data-testid="software-devices-checked">{overview?.total ?? "–"}</p>
          {overview !== null && overview.unknown > 0 && (
            <p className="mt-1 text-xs text-muted-foreground" data-testid="software-devices-unknown">
              {i18n.t("policies:software.complianceDashboard.devicesUnknown", { count: overview.unknown })}
            </p>
          )}
        </div>
        <div className="rounded-lg border bg-card p-4">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
            {i18n.t("policies:software.complianceDashboard.compliant")}
          </div>
          <p className="mt-2 text-2xl font-bold" data-testid="software-devices-compliant">{overview?.compliant ?? "–"}</p>
        </div>
        <div className="rounded-lg border bg-card p-4">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <AlertTriangle className="h-4 w-4 text-amber-600" />
            {i18n.t("policies:software.complianceDashboard.violations")}
          </div>
          <p className="mt-2 text-2xl font-bold" data-testid="software-devices-violating">
            {canShowViolations ? (
              <button
                type="button"
                aria-label={i18n.t("policies:software.complianceDashboard.showViolatingDevices", { count: overview.violations })}
                onClick={() => void showViolations()}
                className="text-primary hover:underline"
              >
                {overview.violations}
              </button>
            ) : (
              overview?.violations ?? "–"
            )}
          </p>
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
                            device={{
                              id: row.deviceId, name: row.deviceName, hostname: row.deviceHostname,
                              orgId: row.orgId, orgName: organizationName(row.orgId),
                            }}
                            showOrg={organizations.length > 1}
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
          <h2 ref={policiesHeading} tabIndex={-1} data-testid="policy-definitions" className="font-semibold">
            {i18n.t("policies:software.complianceDashboard.policyDefinitions")}
          </h2>
          <FilterSelect
            label={i18n.t("policies:software.complianceDashboard.policyStatusLabel")}
            value={policyStatus}
            data-testid="software-policy-status-filter"
            onChange={(event) => {
              choosePolicyStatus(event.target.value as PolicyStatusChoice);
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
        {inactivePolicies.error && policyStatus !== "active" && (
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
        {!mayChangePartnerWide && (canWrite || can("devices", "execute")) && policies.some((policy) => policy.orgId === null) && (
          <p className="border-b px-4 py-2 text-xs text-muted-foreground" data-testid="software-policy-partner-wide-note">
            {i18n.t("policies:software.complianceDashboard.partnerWideReadOnlyHint")}
          </p>
        )}
        {!listUnknown && (
          <div className="p-4">
            <PolicyCoverageVersionContext.Provider value={readVersion}>
            <SoftwarePolicyList
              policies={policies}
              loading={policyStatus !== "active" && inactive === null && inactivePolicies.loading}
              status={policyStatus}
              organizations={organizations}
              openingId={openingKey?.startsWith("table:") ? openingKey.slice("table:".length) : null}
              onOpen={can("devices", "read") || canWrite ? (policy) => void openPolicy(policy.id, `table:${policy.id}`) : undefined}
              onSwitchOn={(policy) => void askToSwitchOn(policy)}
              readingToSwitchOn={readingToSwitchOn !== null}
              onCheck={(policy) => void handleCheckCompliance(policy)}
              onRemediate={setRemediatePolicy}
              onDeactivate={handleDelete}
              mayChangePartnerWide={mayChangePartnerWide}
            />
            </PolicyCoverageVersionContext.Provider>
          </div>
        )}
      </div>

      <RecentViolations
        headingRef={violationsHeading}
        violations={violations}
        policyOf={(id) => namedPolicies.get(id)}
        policiesRead={activeSettled && (!namesMissing || inactive !== null)}
        onRetryPolicies={namesMissing && inactivePolicies.error ? reloadInactive : undefined}
        notShown={(id) => readById.get(id) === null || (activeListed && inactive !== null && missing(inactive) === 0)}
        policy={violationsOf}
        policyChoices={policyChoices}
        onChoosePolicy={chooseViolationsOf}
        openingKey={openingKey}
        onOpenPolicy={
          can("devices", "read")
            ? (id, key) => void openPolicy(id, key)
            : undefined
        }
      />

      <Dialog
        open={modalMode === "create" || modalMode === "edit"}
        onClose={requestClose}
        title={formTitle}
        labelledBy="software-policy-form-title"
        maxWidth="3xl"
        className="flex max-h-[calc(100vh-2rem)] flex-col"
      >
            <div className="flex items-center justify-between border-b px-6 py-4 shrink-0">
              <h2 id="software-policy-form-title" className="text-lg font-semibold">{formTitle}</h2>
              <button
                type="button"
                aria-label={i18n.t("common:actions.close")}
                onClick={requestClose}
                className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>
            <div className="overflow-y-auto px-6 py-4">
              {titlesAdded && (
                <div role="status" data-testid="policy-titles-added" className="mb-4 space-y-1 rounded-md border bg-muted/40 px-3 py-2 text-sm">
                  {titlesAdded.added.length > 0 && (
                    <p>{i18n.t("policies:software.addToPolicy.added", { formatted: formatNumber(titlesAdded.added.length) })}</p>
                  )}
                  {titlesAdded.already.length > 0 && (
                    <p>{i18n.t("policies:software.addToPolicy.already", { names: titlesAdded.already.join(", ") })}</p>
                  )}
                </div>
              )}
              {formReadOnly && (
                <p className="mb-4 rounded-md border bg-muted/20 p-3 text-sm" data-testid="software-policy-read-only">
                  {selectedPolicy?.managedByLinkId
                    ? i18n.t("policies:software.complianceDashboard.managedByConfigPolicyHint")
                    : canWrite
                      ? i18n.t("policies:software.complianceDashboard.partnerWideReadOnlyHint")
                      : i18n.t("policies:software.complianceDashboard.readOnlyHint")}
                </p>
              )}
              <PolicyForm
                canArmRemoval={can("devices", "execute")}
                readOnly={formReadOnly}
                onDirtyChange={setFormDirty}
                key={
                  modalMode === "create"
                    ? `create-${prefillNonce}`
                    : (selectedPolicy?.id ?? "create")
                }
                onSubmit={(values) => handleFormSubmit(values)}
                onCancel={requestClose}
                defaultValues={
                  modalMode === "edit" && selectedPolicy
                    ? {
                        ...policyToFormDefaults(selectedPolicy, titlesAdded?.added),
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
                          ...policyToFormDefaults(selectedPolicy, titlesAdded?.added),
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
                showOwnerScope={showOwnerScope}
                onOwnerScopeChange={setChosenScope}
                organizationName={organizationName(headerOrgId)}
                ownerName={formOwner === "partner" ? (modalMode === "edit" ? null : undefined) : organizationName(formOwner?.orgId)}
                // The server counts the devices that the person can see.
                reachIsLeast={selectedPolicy?.orgId === null || !seesWholeOrganizations}
                policyId={
                  modalMode === "edit" ? selectedPolicy?.id || undefined : undefined
                }
                executableRuleCount={
                  modalMode === "edit"
                    ? selectedPolicy?.rules?.executable?.length
                    : undefined
                }
                keptRules={
                  modalMode === "edit" ? selectedPolicy?.rules : undefined
                }
                autoUninstallError={autoUninstallError}
                catalogItems={catalog.items}
                catalogTruncated={catalog.truncated}
                catalogUnavailable={catalog.unavailable}
                catalogLoading={catalog.loading}
              />
            </div>
      </Dialog>
      {discardDialog}
      {changedMeanwhile && (
        <ConfirmDialog
          open
          onClose={() => setChangedMeanwhile(null)}
          onConfirm={() => void handleFormSubmit(changedMeanwhile.values, changedMeanwhile.latest)}
          title={i18n.t("policies:software.complianceDashboard.changedMeanwhileTitle")}
          message={i18n.t("policies:software.complianceDashboard.changedMeanwhile", {
            name: softwarePolicyDisplayName(changedMeanwhile.latest.name),
            interpolation: { escapeValue: false },
          })}
          variant="warning"
          confirmLabel={i18n.t("policies:software.complianceDashboard.saveAnyway")}
          cancelLabel={i18n.t("policies:software.complianceDashboard.keepEditing")}
          isLoading={submitting}
          confirmTestId="software-policy-save-anyway"
          dialogTestId="software-policy-changed-dialog"
        />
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

      {modalMode === "delete" && selectedPolicy && (
        <ConfirmDialog
          open
          onClose={closeModal}
          onConfirm={() => void handleConfirmDelete(selectedPolicy)}
          title={i18n.t("policies:software.complianceDashboard.deactivatePolicy")}
          message={i18n.t("policies:software.complianceDashboard.deactivateQuestion", {
            name: distinctName(selectedPolicy),
            interpolation: { escapeValue: false },
          })}
          confirmLabel={i18n.t("policies:software.complianceDashboard.deactivate")}
          isLoading={submitting}
          confirmTestId="confirm-deactivate-policy"
        >
          <SoftwarePolicyCoverageBadge policyId={selectedPolicy.id} />
        </ConfirmDialog>
      )}
    </div>
  );
}
