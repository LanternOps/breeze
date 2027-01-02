import { useCallback, useMemo, type ReactNode } from "react";
import { Layers, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { EntityLink, ENTITY_LINK_CLASS } from "../shared/EntityLink";
import { EmptyState } from "../shared/EmptyState";
import { FilterBar } from "../shared/filter/FilterBar";
import { ObjectList, type ListColumn, type ListSource } from "../shared/list";
import type { ListQueryState, ObjectAction } from "../shared/list/types";
import SoftwarePolicyCoverageBadge from "./SoftwarePolicyCoverageBadge";
import { matchesPolicy, policyFilterFields, policyFilterSupports, policyModeLabel, withOwners } from "./softwarePolicyFilter";
import type { SoftwarePolicy } from "./softwarePolicies";
import { softwarePolicyDisplayName } from "./softwarePolicyName";
import { CHIP_TONE } from "../shared/chipTones";

const PILL = "inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary-ink";
const policyId = (policy: SoftwarePolicy) => policy.id;
const nameOf = (policy: SoftwarePolicy) => softwarePolicyDisplayName(policy.name);

export type SoftwarePolicyListProps = {
  policies: SoftwarePolicy[];
  loading: boolean;
  /** Which policies are listed (active, inactive, all). Another choice goes back to page one. */
  status: string;
  organizations: readonly { id: string; name: string }[];
  /** The policy that is being read before its form or question opens. */
  openingId: string | null;
  /** Absent for a person who may not open policies. */
  onOpen?: (policy: SoftwarePolicy) => void;
  onSwitchOn: (policy: SoftwarePolicy) => void;
  /** A policy is being read before the question about activating it. */
  readingToSwitchOn: boolean;
  onCheck: (policy: SoftwarePolicy) => void;
  onRemediate: (policy: SoftwarePolicy) => void;
  onDeactivate: (policy: SoftwarePolicy) => void;
  /** False for a person whose changes to policies of all organizations the server refuses. */
  mayChangePartnerWide: boolean;
};

/** Every software policy of the chosen status: searched, filtered and sorted in the browser. */
export default function SoftwarePolicyList({
  policies, loading, status, organizations, openingId, onOpen,
  onSwitchOn, readingToSwitchOn, onCheck, onRemediate, onDeactivate, mayChangePartnerWide,
}: SoftwarePolicyListProps) {
  const { t, i18n: { language } } = useTranslation(["policies", "common"]);
  const orgNames = useMemo(() => new Map(organizations.map((org) => [org.id.toLowerCase(), org.name])), [organizations]);
  const ownerOf = useCallback(
    (policy: SoftwarePolicy) =>
      policy.orgId === null
        ? t("policies:software.complianceDashboard.allOrgs")
        : orgNames.get(policy.orgId?.toLowerCase() ?? "") ?? "",
    [t, orgNames],
  );
  const statusOf = (policy: SoftwarePolicy) => (policy.isActive ? t("common:states.active") : t("common:states.inactive"));

  const supports = useMemo(() => policyFilterSupports(t), [t]);
  const matches = useCallback(
    (policy: SoftwarePolicy, state: Pick<ListQueryState, "filter" | "search">) =>
      // A default list is found under the name on screen and under its stored one.
      matchesPolicy(policy, state, [policy.name, nameOf(policy), policyModeLabel(t, policy.mode), ownerOf(policy)]),
    // The words follow the language.
    [t, language, ownerOf],
  );
  const source = useMemo<ListSource<SoftwarePolicy, never>>(
    () => ({ kind: "static", rows: policies, loading, supports, matches }),
    [policies, loading, supports, matches],
  );
  const owners = useMemo(
    () => new Map(
      [...new Set(policies.map((policy) => policy.orgId?.toLowerCase()))]
        .flatMap((id): [string, string][] => (id && orgNames.has(id) ? [[id, orgNames.get(id)!]] : []))
        .sort((a, b) => a[1].localeCompare(b[1])),
    ),
    [policies, orgNames],
  );
  const fields = useMemo(() => policyFilterFields(t).map(withOwners(owners)), [t, language, owners]);

  const nameCell = (policy: SoftwarePolicy): ReactNode => (
    <div className="flex flex-wrap items-center gap-2">
      {onOpen ? (
        <button
          type="button"
          data-testid={`software-policy-open-${policy.id}`}
          onClick={() => onOpen(policy)}
          aria-busy={openingId === policy.id}
          className={`${ENTITY_LINK_CLASS} gap-1 text-left font-medium`}
        >
          {nameOf(policy)}
          {openingId === policy.id && <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />}
        </button>
      ) : (
        <span className="font-medium">{nameOf(policy)}</span>
      )}
      {policy.isActive && <SoftwarePolicyCoverageBadge policyId={policy.id} inList />}
      {policy.isActive && policy.enforceMode && policy.remediationOptions?.autoInstall && (
        <span
          data-testid="policy-autoinstall-badge"
          className="rounded-full border border-warning/30 bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning-ink"
        >
          {t("policies:software.complianceDashboard.autoInstallArmed")}
        </span>
      )}
      {policy.managedByLinkId && (
        <a
          href="/configuration-policies"
          data-testid="software-policy-managed-badge"
          className={`${PILL} hover:bg-primary/20`}
          title={t("policies:software.complianceDashboard.managedByConfigPolicyHint")}
        >
          <Layers className="h-3 w-3" aria-hidden="true" />
          {t("policies:software.complianceDashboard.managedByConfigPolicy")}
        </a>
      )}
    </div>
  );

  const showOwner = organizations.length > 1 || policies.some((policy) => policy.orgId === null);
  const columns: ListColumn<SoftwarePolicy>[] = [
    { id: "name", label: t("common:labels.name"), locked: true, card: "title", sortKey: "name", exportValue: nameOf, cell: nameCell },
    {
      id: "mode", label: t("policies:software.complianceDashboard.mode"), sortKey: "mode",
      exportValue: (policy) => policyModeLabel(t, policy.mode), cell: (policy) => policyModeLabel(t, policy.mode),
    },
    ...(showOwner
      ? [{
          id: "owner", label: t("common:labels.organization"), sortKey: "owner", exportValue: ownerOf,
          cell: (policy: SoftwarePolicy) =>
            policy.orgId === null ? (
              <span
                className={PILL}
                title={t("policies:software.complianceDashboard.partnerWideTemplateAppliesToEveryOrganization")}
                data-testid="software-policy-partner-wide-badge"
              >
                <Layers className="h-3 w-3" aria-hidden="true" />
                {t("policies:software.complianceDashboard.allOrgs")}
              </span>
            ) : policy.orgId && ownerOf(policy) ? (
              <EntityLink kind="org" id={policy.orgId} name={ownerOf(policy)} tone="muted" />
            ) : null,
        }]
      : []),
    {
      id: "status", label: t("common:labels.status"), sortKey: "status", exportValue: statusOf,
      cell: (policy) => (
        <span className={`rounded-full px-2 py-1 text-xs font-medium ${policy.isActive ? CHIP_TONE.success : CHIP_TONE.neutral}`}>
          {statusOf(policy)}
        </span>
      ),
    },
    {
      id: "changed", label: t("policies:software.complianceDashboard.lastChanged"), sortKey: "changed",
      exportValue: (policy) => policy.updatedAt ?? null,
      cell: (policy) => (policy.updatedAt ? formatDateTime(policy.updatedAt) : null),
    },
  ];

  const byId = new Map(policies.map((policy) => [policy.id, policy]));
  const on = (run: (policy: SoftwarePolicy) => void): ObjectAction<SoftwarePolicy, never>["run"] => async (targets) => {
    const policy = targets.mode === "ids" ? byId.get(targets.ids[0]!) : undefined;
    if (policy) run(policy);
  };
  const action = (
    id: string, label: string, permission: string, visibleFor: (policy: SoftwarePolicy) => boolean,
    run: (policy: SoftwarePolicy) => void, more: Partial<ObjectAction<SoftwarePolicy, never>> = {},
  ): ObjectAction<SoftwarePolicy, never> => ({
    id, label, permission, visibleFor, appliesTo: () => true, surfaces: ["row"], run: on(run), ...more,
  });
  // The permissions of the routes. A policy that a configuration policy makes
  // is changed there; the server refuses all but a check here. A policy of all
  // organizations can only be remediated without access to each of them.
  const mayChange = (p: SoftwarePolicy) => mayChangePartnerWide || p.orgId !== null;
  const actions = [
    action("switch-on", t("policies:software.complianceDashboard.switchOn"), "devices:write",
      (p) => !p.isActive && !p.managedByLinkId && mayChange(p), onSwitchOn,
      { primary: true, blockedReason: readingToSwitchOn ? t("policies:software.complianceDashboard.readingPolicy") : undefined }),
    // `mode` is compared to the stored value, never to a translated word: an
    // audit policy reports and changes nothing.
    action("remediate", t("policies:software.complianceDashboard.remediate"), "devices:execute",
      (p) => p.isActive && p.mode !== "audit" && !p.managedByLinkId, onRemediate, { primary: true }),
    action("check", t("policies:software.complianceDashboard.checkCompliance"), "devices:execute", (p) => p.isActive && mayChange(p), onCheck),
    action("edit", t("common:actions.edit"), "devices:write", (p) => !p.managedByLinkId && mayChange(p), (p) => onOpen?.(p)),
    action("deactivate", t("policies:software.complianceDashboard.deactivate"), "devices:write",
      (p) => p.isActive && !p.managedByLinkId && mayChange(p), onDeactivate, { confirm: "destructive" }),
  ];

  return (
    <ObjectList<SoftwarePolicy, never>
      listId="software-policies"
      label={t("policies:software.complianceDashboard.policyDefinitions")}
      object={t("policies:software.complianceDashboard.policiesObject")}
      columns={columns}
      defaultColumns={["name", "mode", ...(showOwner ? ["owner"] : []), "status"]}
      source={source}
      getRowId={policyId}
      getRowLabel={nameOf}
      actions={actions}
      rowSelection={false}
      narrowKey={status}
      toolbar={(list) => (
        <div className="min-w-0 flex-1 basis-3xl">
          <FilterBar
            state={{ ...list, listKey: "" }}
            fields={fields}
            quickFilters={[]}
            supports={supports}
            // The rows are here already: the list follows each key.
            search={{ scope: t("policies:software.complianceDashboard.searchScope"), wait: false }}
            testId="software-policies-filter"
          />
        </div>
      )}
      states={{
        empty: (
          <EmptyState
            size="sm"
            variant="plain"
            testId="software-policies-empty"
            title={status === "inactive"
              ? t("policies:software.complianceDashboard.noInactivePolicies")
              : t("policies:software.complianceDashboard.noSoftwarePoliciesFoundCreateOneTo")}
          />
        ),
      }}
      testId="software-policies"
    />
  );
}
