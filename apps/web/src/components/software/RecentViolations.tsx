import { useCallback, useEffect, useRef, useState, type Ref } from "react";
import { Loader2 } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { asList } from "@/lib/asList";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { i18n } from "@/lib/i18n";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { DeviceCell } from "../shared/list";
import { FilterSelect } from "../shared/FilterSelect";
import { useOrgStore } from "../../stores/orgStore";
import { ErrorState, LoadingState, readBody } from "../shared/states";
import { softwarePolicyDisplayName } from "./softwarePolicyName";
import { hintLabel, removalHint } from "./removal/removalColumn";

export type ViolationRow = {
  device: {
    id: string;
    hostname: string;
    displayName?: string | null;
    /** Not sent yet by GET /violations; until then only a policy of one organization says whose the device is. */
    orgId?: string;
  };
  compliance: {
    policyId: string;
    violations?: Array<{
      type: string;
      software?: { name?: string | null } | null;
      rule?: {
        name?: string | null;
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
/** The rows asked for, step by step; GET /software-policies/violations gives at most 500. */
const VIOLATION_LIMITS = [25, 100, 250, 500] as const;
export const MAX_VIOLATIONS = VIOLATION_LIMITS[VIOLATION_LIMITS.length - 1];

type ViolationsState = {
  /** null until a read has answered. */
  rows: ViolationRow[] | null;
  /** The limit `rows` were read with: with fewer rows than that, there are no more. */
  limit: number;
  loading: boolean;
  failed: boolean;
};

/**
 * The newest violations. The server has no page and no total for them, so
 * "more" reads again with a larger limit. The rows of the last answer stay
 * while a read runs and when it fails. `policyId`: only those of one policy,
 * which reaches rows that are older than the newest ones of all.
 */
export function useRecentViolations(policyId: string | null) {
  const [state, setState] = useState<ViolationsState>({
    rows: null,
    limit: VIOLATION_LIMITS[0],
    loading: true,
    failed: false,
  });
  const wantedLimit = useRef<number>(VIOLATION_LIMITS[0]);
  const lastRead = useRef(0);
  // All policies together have more rows than one answer gives.
  const [allCapped, setAllCapped] = useState(false);
  const wantedPolicy = useRef(policyId);
  const read = useCallback(async () => {
    const limit = wantedLimit.current;
    const id = ++lastRead.current;
    const ofAll = wantedPolicy.current === null;
    setState((prev) => ({ ...prev, loading: true, failed: false }));
    try {
      const body = await readBody(await fetchWithAuth(`/software-policies/violations?limit=${limit}${wantedPolicy.current ? `&policyId=${encodeURIComponent(wantedPolicy.current)}` : ""}`));
      const rows = asList<ViolationRow>(body, "violations");
      if (id !== lastRead.current) return;
      setState({ rows, limit, loading: false, failed: false });
      if (ofAll) setAllCapped(rows.length >= MAX_VIOLATIONS);
    } catch (err) {
      console.warn("[ComplianceDashboard] Failed to load violations:", err);
      if (id === lastRead.current) setState((prev) => ({ ...prev, loading: false, failed: true }));
    }
  }, []);
  const loadMore = useCallback(() => {
    wantedLimit.current = VIOLATION_LIMITS.find((limit) => limit > wantedLimit.current) ?? MAX_VIOLATIONS;
    return read();
  }, [read]);
  const loadAll = useCallback(() => {
    wantedLimit.current = MAX_VIOLATIONS;
    return read();
  }, [read]);
  // The rows of another policy go at once.
  useEffect(() => {
    if (wantedPolicy.current === policyId) return;
    wantedPolicy.current = policyId;
    setState((prev) => ({ ...prev, rows: null }));
    void read();
  }, [policyId, read]);
  const complete = state.rows !== null && state.rows.length < state.limit;
  return { ...state, complete, allCapped, read, loadMore, loadAll };
}

/** The applications a row is about, each once. */
function applicationsOf(row: ViolationRow): string[] {
  const names = (row.compliance.violations ?? []).map((v) => v.software?.name ?? v.rule?.name);
  return Array.from(new Set(names.filter((name): name is string => Boolean(name))));
}

const APPLICATIONS_SHOWN = 5;
function Applications({ names }: { names: string[] }) {
  const [all, setAll] = useState(false);
  if (names.length === 0) return null;
  return (
    <p className="break-words text-xs text-muted-foreground" data-testid="violation-applications">
      {i18n.t("policies:software.complianceDashboard.violationApplications", {
        names: (all ? names : names.slice(0, APPLICATIONS_SHOWN)).join(", "),
        interpolation: { escapeValue: false },
      })}
      {!all && names.length > APPLICATIONS_SHOWN && (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="ml-2 font-medium text-primary hover:underline"
        >
          {i18n.t("policies:software.complianceDashboard.showAllApplications", { total: names.length })}
        </button>
      )}
    </p>
  );
}

type NamedPolicy = { name: string; orgId?: string | null };

function PolicyOfViolation({ policy, read, notShown, opening, onOpen }: {
  policy?: NamedPolicy;
  read: boolean;
  notShown: boolean;
  opening: boolean;
  onOpen?: () => void;
}) {
  if (!policy && !read) return null;
  const notThere = !policy && notShown;
  const label = policy
    ? softwarePolicyDisplayName(policy.name)
    : notShown
      ? i18n.t("policies:software.complianceDashboard.policyNotShown")
      : i18n.t("policies:software.complianceDashboard.policyNameNotLoaded");
  return (
    <p className="text-xs text-muted-foreground">
      {onOpen && !notThere ? (
        <button
          type="button"
          onClick={onOpen}
          aria-busy={opening}
          className="inline-flex items-center gap-1 text-left font-medium text-primary hover:underline"
        >
          {label}
          {opening && <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />}
        </button>
      ) : (
        <span className={policy ? "font-medium text-foreground" : undefined}>{label}</span>
      )}
    </p>
  );
}

type Props = {
  violations: ReturnType<typeof useRecentViolations>;
  policyOf: (policyId: string) => NamedPolicy | undefined;
  /** False while the names that are missing were not read yet, or could not be. */
  policiesRead: boolean;
  /** Set when that read failed. */
  onRetryPolicies?: () => void;
  /** True for a policy without a name that is known not to be there for this person; else its name was only not read. */
  notShown: (policyId: string) => boolean;
  /** The key of the button whose policy is being read. */
  openingKey: string | null;
  /** Absent for a person who may not open policies. */
  onOpenPolicy?: (policyId: string, key: string) => void;
  /** The one policy the rows are of; null for all. */
  policy: string | null;
  /** The policies to choose from, with the names they have on screen. */
  policyChoices: ReadonlyArray<{ id: string; name: string }>;
  onChoosePolicy: (policyId: string | null) => void;
  headingRef?: Ref<HTMLHeadingElement>;
};

export default function RecentViolations({ violations, policyOf, policiesRead, onRetryPolicies, notShown, openingKey, onOpenPolicy, policy, policyChoices, onChoosePolicy, headingRef }: Props) {
  const { rows, limit, loading, failed, complete, read, loadMore } = violations;
  const atLimit = limit >= MAX_VIOLATIONS;
  const organizations = useOrgStore((s) => s.organizations);
  // A policy of one organization only reaches that one's devices.
  const ownerOf = (row: ViolationRow) => {
    const orgId = row.device.orgId ?? policyOf(row.compliance.policyId)?.orgId;
    return { orgId, orgName: organizations.find((org) => org.id === orgId)?.name };
  };
  return (
    <div className="rounded-lg border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
        <h2 ref={headingRef} tabIndex={-1} data-testid="recent-violations" className="font-semibold">
          {i18n.t("policies:software.complianceDashboard.recentViolations")}
        </h2>
        {(policyChoices.length > 1 || policy !== null) && (
          <FilterSelect
            label={i18n.t("policies:software.complianceDashboard.violationsOfPolicy")}
            value={policy ?? ""}
            data-testid="violations-policy"
            className="min-w-0 max-w-full sm:max-w-xs"
            onChange={(event) => onChoosePolicy(event.target.value || null)}
          >
            <option value="">{i18n.t("policies:software.complianceDashboard.violationsOfAllPolicies")}</option>
            {policy !== null && !policyChoices.some((choice) => choice.id === policy) && (
              <option value={policy}>
                {i18n.t("policies:software.complianceDashboard.policyNameNotLoaded")}
              </option>
            )}
            {policyChoices.map((choice) => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
          </FilterSelect>
        )}
      </div>
      {failed && (
        <div className="border-b p-4">
          <ErrorState
            size="sm"
            title={i18n.t("policies:software.complianceDashboard.violationsFailed")}
            message={rows ? i18n.t("policies:software.complianceDashboard.violationsFromEarlierRead") : undefined}
            onRetry={() => void read()}
            testId="violations-error"
          />
        </div>
      )}
      {onRetryPolicies && (
        <div className="border-b p-4">
          <ErrorState
            size="sm"
            title={i18n.t("policies:software.complianceDashboard.policyNamesFailed")}
            onRetry={onRetryPolicies}
            testId="violation-policies-error"
          />
        </div>
      )}
      {!rows && loading && <LoadingState layout="rows" columns={3} rows={3} testId="violations-loading" />}
      {rows && (
        <>
        <div className="divide-y">
          {rows.length === 0 && (
            <p className="px-4 py-6 text-sm text-muted-foreground">
              {policy === null
                ? i18n.t("policies:software.complianceDashboard.noCurrentSoftwareViolations")
                : i18n.t("policies:software.complianceDashboard.noViolationsOfPolicy")}
            </p>
          )}
          {rows.map((row) => (
            <div
              key={`${row.compliance.policyId}:${row.device.id}`}
              data-testid={`violation-row-${row.compliance.policyId}-${row.device.id}`}
              className="flex flex-col gap-2 px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
            >
              <div>
                <DeviceCell
                  device={{ id: row.device.id, name: deviceDisplayLabel(row.device.displayName, row.device.hostname), hostname: row.device.hostname, ...ownerOf(row) }}
                />
                <p className="text-xs text-muted-foreground">
                  {i18n.t("policies:software.complianceDashboard.violationCount", {
                    count: Array.isArray(row.compliance.violations)
                      ? row.compliance.violations.length
                      : 0,
                  })}
                </p>
                <PolicyOfViolation
                  policy={policyOf(row.compliance.policyId)}
                  read={policiesRead}
                  notShown={notShown(row.compliance.policyId)}
                  opening={openingKey === `${row.compliance.policyId}:${row.device.id}`}
                  onOpen={onOpenPolicy && (() => onOpenPolicy(row.compliance.policyId, `${row.compliance.policyId}:${row.device.id}`))}
                />
                <Applications names={applicationsOf(row)} />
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
        {rows.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 text-xs text-muted-foreground">
            <p role="status" data-testid="violations-note">
              {complete
                ? i18n.t("policies:software.complianceDashboard.violationsAllShown", { shown: rows.length })
                : atLimit
                  ? i18n.t("policies:software.complianceDashboard.violationsLimitReached", { shown: rows.length })
                  : i18n.t("policies:software.complianceDashboard.violationsNewestShown", { shown: rows.length })}
            </p>
            {!complete && !atLimit && !failed && (
              <button
                type="button"
                data-testid="violations-load-more"
                // Not `disabled`: the button would lose the focus.
                aria-disabled={loading}
                aria-busy={loading}
                onClick={() => {
                  if (!loading) void loadMore();
                }}
                className="inline-flex h-8 items-center rounded-md border px-3 text-sm font-medium text-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              >
                {i18n.t("policies:software.complianceDashboard.loadMoreViolations")}
              </button>
            )}
          </div>
        )}
        </>
      )}
    </div>
  );
}
