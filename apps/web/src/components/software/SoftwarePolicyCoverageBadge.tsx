import { Fragment, useEffect, useState } from "react";
import { AlertTriangle, MonitorCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { fetchWithAuth } from "../../stores/auth";
import { ENTITY_LINK_CLASS } from "../shared/EntityLink";
import { readBody } from "../shared/states";
import { competitorLabel, competitorList, type SoftwarePolicyCoverage } from "./softwarePolicyCompetitors";

const running = new Map<string, Promise<SoftwarePolicyCoverage>>();

/**
 * How many devices a policy governs, and which policy wins on the others. Those
 * who ask while a read runs share it: a list draws each row as a table row and
 * as a phone card.
 */
export function readPolicyCoverage(policyId: string): Promise<SoftwarePolicyCoverage> {
  const shared = running.get(policyId);
  if (shared) return shared;
  const read = (async () => {
    const data = (await readBody<{ data?: SoftwarePolicyCoverage } | null>(
      await fetchWithAuth(`/software-policies/${policyId}/coverage`),
    ))?.data;
    if (
      typeof data?.appliesToDeviceCount !== "number" ||
      typeof data.assignedDeviceCount !== "number" ||
      !Array.isArray(data.overriddenBy)
    ) {
      throw new Error("malformed response");
    }
    return data;
  })().finally(() => running.delete(policyId));
  running.set(policyId, read);
  return read;
}

/**
 * #9635 — how many devices a software policy actually governs. A device
 * follows ONE software policy (closest assignment, then priority, then age), so
 * a policy can be assigned yet apply to no device; this says so, and names the
 * policy that wins instead. Read-only; renders nothing until it has an answer.
 */
export default function SoftwarePolicyCoverageBadge({ policyId }: { policyId: string }) {
  const { t } = useTranslation("policies");
  const [coverage, setCoverage] = useState<SoftwarePolicyCoverage | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setCoverage(null);
    setFailed(false);
    readPolicyCoverage(policyId).then(
      (data) => {
        if (!cancelled) setCoverage(data);
      },
      (err: unknown) => {
        if (cancelled) return;
        // Not "nothing to flag": the badge's job is to warn that a policy governs no device.
        console.warn(`[SoftwarePolicyCoverageBadge] coverage for ${policyId} unavailable:`, err);
        setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [policyId]);

  const chip = "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium";

  if (failed) {
    return (
      <span
        data-testid="software-policy-coverage"
        data-state="unavailable"
        className={`${chip} border-muted bg-muted/40 text-muted-foreground`}
      >
        {t("software.policyCoverage.unavailable")}
      </span>
    );
  }

  if (!coverage) return null;

  const names = competitorList(coverage.overriddenBy);

  if (coverage.appliesToDeviceCount > 0) {
    return (
      <span
        data-testid="software-policy-coverage"
        data-state="applies"
        className={`${chip} border-muted bg-muted/40 text-muted-foreground`}
        title={
          coverage.overriddenBy.length > 0
            ? t("software.policyCoverage.partlyOverriddenHint", { names })
            : undefined
        }
      >
        <MonitorCheck className="h-3 w-3" />
        {t("software.policyCoverage.appliesTo", { count: coverage.appliesToDeviceCount })}
      </span>
    );
  }

  if (coverage.overriddenBy.length === 0) {
    return (
      <span
        data-testid="software-policy-coverage"
        data-state="unassigned"
        className={`${chip} border-muted bg-muted/40 text-muted-foreground`}
        title={t("software.policyCoverage.notAssigned")}
      >
        {t("software.policyCoverage.appliesToNone")}
      </span>
    );
  }

  const [before, after] = t("software.policyCoverage.overriddenBy", { names: "\u0000" }).split("\u0000");
  return (
    <span
      data-testid="software-policy-coverage"
      data-state="overridden"
      className={`${chip} border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300`}
      title={t("software.policyCoverage.overriddenHint", { names })}
    >
      <AlertTriangle className="h-3 w-3" />
      {t("software.policyCoverage.appliesToNone")}
      <span aria-hidden="true">·</span>
      <span data-testid="software-policy-overridden-by">
        {before}
        {coverage.overriddenBy.map((winner, i) => (
          <Fragment key={`${winner.configPolicyId}:${i}`}>
            {i > 0 && ", "}
            {competitorLabel(winner)}
            {/* The configuration policy that brings the winner; without a name it cannot be read. */}
            {winner.configPolicyName && winner.configPolicyId && (
              <>
                {" ("}
                <a href={`/configuration-policies/${winner.configPolicyId}`} className={ENTITY_LINK_CLASS}>{winner.configPolicyName}</a>
                {")"}
              </>
            )}
          </Fragment>
        ))}
        {after}
      </span>
    </span>
  );
}
