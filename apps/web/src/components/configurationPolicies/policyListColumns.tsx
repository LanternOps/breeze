import { AlertTriangle, Layers } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatDate } from "@/lib/dateTimeFormat";
import { i18n } from "@/lib/i18n";
import { EntityLink } from "../shared/EntityLink";
import type { ListColumn } from "../shared/list";
import { MissingValue } from "../shared/states";
import type { ConfigPolicyReach } from "./appliesTo/appliesToApi";
import ReachCount from "./appliesTo/ReachCount";
import { appliesToState, formatAppliesToTargets, notAppliedTone, parseAppliesTo } from "./appliesToSummary";
import type { ConfigPolicy, ConfigPolicyStatus } from "./ConfigPolicyList";
import { FEATURE_META, type FeatureType } from "./featureTabs/types";
import { TargetLink } from "./TargetLink";

const createStatusConfig = (): Record<
  ConfigPolicyStatus,
  {
    label: string;
    color: string;
  }
> => ({
  active: {
    label: i18n.t("common:states.active"),
    color: "bg-success/15 text-success border-success/30",
  },
  inactive: {
    label: i18n.t("common:states.inactive"),
    color: "bg-warning/15 text-warning border-warning/30",
  },
  archived: {
    label: i18n.t("policies:configurationPolicies.configPolicyList.archived"),
    color: "bg-muted text-muted-foreground border-border",
  },
});
// Feature badge labels come from FEATURE_META — the same registry the policy
// editor's feature tabs render — so the list can't drift from the tab names the
// user just clicked. The previous local map covered 8 of the 18 canonical
// feature types and silently fell through to raw enum values for the rest.
function featureTypeLabel(featureType: string): string {
  return FEATURE_META[featureType as FeatureType]?.label ?? featureType;
}
type AppliesTo = ReturnType<typeof parseAppliesTo>;

// The first targets and +N, from the API's unfiltered count (#12306). An absent
// or malformed summary is unknown: an em dash, never "Not applied". The device
// count follows when the page's reach read answered (#12467), and says that it is
// unknown when that read failed.
// `policyOrgId`: an organization's policy applies to groups of that organization only.
function AppliesToCell({ policyOrgId, summary, reach, reachFailed }: { policyOrgId: string | null; summary: AppliesTo; reach?: ConfigPolicyReach; reachFailed: boolean }) {
  const unknownCount = !reach && reachFailed && (
    <span className="text-xs" data-testid="config-policy-applies-to-reach-unknown">
      <MissingValue reason="unknown" hint={i18n.t("policies:configurationPolicies.configPolicyList.deviceCountsFailed")} />
    </span>
  );
  const state = summary ? appliesToState(summary) : null;
  if (!summary || state !== "applied") {
    return (
      <div className="flex flex-col gap-0.5">
        <span className="text-muted-foreground" aria-hidden="true">
          &mdash;
        </span>
        {reach && state === "in_use_through_children" && (
          <ReachCount reach={reach} count="throughChildren" testId="config-policy-applies-to-reach" />
        )}
        {state === "in_use_through_children" && unknownCount}
      </div>
    );
  }
  const { shown, more } = formatAppliesToTargets(summary);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-1">
        {shown.map((target) => (
          <span
            key={target.key}
            className="inline-flex items-center gap-1 rounded-full border bg-muted/50 px-2 py-0.5 text-xs text-foreground"
          >
            <TargetLink level={target.level} id={target.targetId} name={target.text} orgId={policyOrgId ?? undefined} />
          </span>
        ))}
        {more > 0 && (
          <span className="text-xs font-medium text-muted-foreground">+{more}</span>
        )}
      </div>
      {reach && <ReachCount reach={reach} count="direct" testId="config-policy-applies-to-reach" />}
      {unknownCount}
    </div>
  );
}

// One state chip beside the status: Not applied (a warning only when active)
// or In use through N policies for a parent with no rows of its own.
function AppliesToStateChip({
  status,
  summary,
}: {
  status: ConfigPolicyStatus;
  summary: AppliesTo;
}) {
  if (!summary) return null;
  const state = appliesToState(summary);
  if (state === "in_use_through_children") {
    return (
      <span
        className="inline-flex items-center rounded-full border bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground"
        data-testid="config-policy-in-use-badge"
      >
        <Layers className="mr-1 h-3 w-3" aria-hidden="true" />
        {i18n.t("policies:configurationPolicies.configPolicyList.inUseChip", {
          count: summary.childPolicyCount,
        })}
      </span>
    );
  }
  const tone = notAppliedTone(status, state);
  if (!tone) return null;
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium",
        tone === "warning"
          ? "border-warning/30 bg-warning/15 text-warning"
          : "bg-muted/60 text-muted-foreground",
      )}
      data-testid="config-policy-not-applied-badge"
      data-tone={tone}
    >
      {tone === "warning" && <AlertTriangle className="mr-1 h-3 w-3" aria-hidden="true" />}
      {i18n.t("policies:configurationPolicies.configPolicyList.notAppliedChip")}
    </span>
  );
}

type RowReach = { reachById: Record<string, ConfigPolicyReach>; reachFailed: boolean };

/** The columns of the policy list; its phone cards show the same cells. */
export function policyListColumns({ reachById, reachFailed }: RowReach): ListColumn<ConfigPolicy>[] {
  const statusConfig = createStatusConfig();
  return [
    {
      id: "name",
      label: i18n.t("common:labels.name"),
      card: "title",
      // The way into a policy for everyone, also without the right to edit it.
      cell: (policy) => (
        <a href={`/configuration-policies/${policy.id}`} className="break-words font-medium text-foreground hover:underline">
          {policy.name}
        </a>
      ),
    },
    {
      id: "appliesTo",
      label: i18n.t("policies:configurationPolicies.configPolicyList.appliesToHeader"),
      cell: (policy) => (
        <div data-testid="config-policy-applies-to-cell">
          <AppliesToCell policyOrgId={policy.orgId} summary={parseAppliesTo(policy.appliesTo)} reach={reachById[policy.id]} reachFailed={reachFailed} />
        </div>
      ),
    },
    {
      id: "status",
      label: i18n.t("common:labels.status"),
      cell: (policy) => (
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={cn(
              "inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium",
              statusConfig[policy.status].color,
            )}
          >
            {statusConfig[policy.status].label}
          </span>
          <AppliesToStateChip status={policy.status} summary={parseAppliesTo(policy.appliesTo)} />
          {policy.parentPolicyId && (
            <span
              className="inline-flex items-center rounded-full border bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground"
              data-testid="config-policy-inherits-badge"
            >
              {i18n.t(
                "policies:configurationPolicies.configPolicyList.inheritsBadge",
              )}
            </span>
          )}
        </div>
      ),
    },
    {
      id: "managedBy",
      label: i18n.t("policies:configurationPolicies.configPolicyList.managedByHeader"),
      cell: (policy) => (
        <span data-testid="config-policy-managed-by">
          {policy.orgId === null ? (
            <span className="text-muted-foreground">
              {i18n.t("policies:configurationPolicies.configPolicyList.managedByYourMsp")}
            </span>
          ) : policy.orgName ? (
            <EntityLink kind="org" id={policy.orgId} name={policy.orgName} tone="muted" />
          ) : (
            <MissingValue reason="unknown" />
          )}
        </span>
      ),
    },
    {
      id: "features",
      label: i18n.t("policies:configurationPolicies.configPolicyList.features"),
      cell: (policy) => (
        <div className="flex flex-wrap gap-1">
          {policy.featureLinks && policy.featureLinks.length > 0 ? (
            policy.featureLinks.map((link) => (
              <span
                key={link.id}
                className="inline-flex items-center rounded-full border bg-muted/50 px-2 py-0.5 text-xs text-muted-foreground"
                data-testid="config-policy-feature-badge"
                data-feature-type={link.featureType}
              >
                {featureTypeLabel(link.featureType)}
              </span>
            ))
          ) : policy.featureLinks ? (
            // Present-but-empty: the endpoint answered, and the
            // answer is "no features". Safe to say so out loud.
            <span
              className="text-muted-foreground"
              data-testid="config-policy-features-empty"
            >
              <span aria-hidden="true">&mdash;</span>
              <span className="sr-only">
                {i18n.t("common:labels.none")}
              </span>
            </span>
          ) : (
            // Field absent: an API a release behind does not send featureLinks.
            // Whether there are none is not known, so assistive tech hears nothing.
            <span
              className="text-muted-foreground"
              aria-hidden="true"
              data-testid="config-policy-features-unknown"
            >
              &mdash;
            </span>
          )}
        </div>
      ),
    },
    {
      id: "updated",
      label: i18n.t("common:labels.updatedAt"),
      cell: (policy) => <span className="text-muted-foreground">{formatDate(policy.updatedAt)}</span>,
    },
  ];
}
