import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { ownerKind, type YaraRuleSetSummary } from "./ruleSetsApi";
import { ruleSetStatuses } from "./ruleSetFilter";

const BADGE = "inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium";

/**
 * Owner + status badges for a rule set, shared by the Detection rules list and
 * editor and the Security tab picker. Status badges ("Has errors", "Not
 * published", "Disabled") describe the set. A stale set the server could not
 * check (`staleReason: checker_unavailable`, #10306) shows "Compiler
 * unavailable" instead of "Has errors": a missing compiler is not an error in
 * the user's rules.
 */
export default function RuleSetBadges({
  set,
  testIdPrefix = "rule-set-badge",
}: {
  set: Pick<YaraRuleSetSummary, "isBuiltin" | "orgId" | "stale" | "staleReason" | "publishedVersion" | "enabled">;
  testIdPrefix?: string;
}) {
  const { t } = useTranslation("security");
  const owner = ownerKind(set);
  const statuses = ruleSetStatuses(set);
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {owner === "builtin" && (
        <span data-testid={`${testIdPrefix}-builtin`} className={`${BADGE} border-primary/40 bg-primary/10 text-primary-ink`}>
          {t("detectionRules.badges.builtin")}
        </span>
      )}
      {owner === "partner" && (
        <span data-testid={`${testIdPrefix}-all-orgs`} className={`${BADGE} border-primary/40 bg-primary/10 text-primary-ink`}>
          {t("detectionRules.badges.allOrgs")}
        </span>
      )}
      {statuses.includes("checkerUnavailable") && (
        <span
          data-testid={`${testIdPrefix}-checker-unavailable`}
          className={`${BADGE} border-warning/40 bg-warning/10 text-warning-ink`}
        >
          {t("detectionRules.badges.checkerUnavailable")}
        </span>
      )}
      {statuses.includes("errors") && (
        <span data-testid={`${testIdPrefix}-errors`} className={`${BADGE} border-destructive/40 bg-destructive/10 text-destructive-ink`}>
          {t("detectionRules.badges.errors")}
        </span>
      )}
      {statuses.includes("unpublished") && (
        <span data-testid={`${testIdPrefix}-unpublished`} className={`${BADGE} border-warning/40 bg-warning/10 text-warning-ink`}>
          {t("detectionRules.badges.unpublished")}
        </span>
      )}
      {statuses.includes("disabled") && (
        <span data-testid={`${testIdPrefix}-disabled`} className={`${BADGE} bg-muted text-muted-foreground`}>
          {t("detectionRules.badges.disabled")}
        </span>
      )}
    </span>
  );
}
