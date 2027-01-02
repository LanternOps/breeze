import { Fragment, useContext, useEffect, useRef, useState } from "react";
import { AlertTriangle, MonitorCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ENTITY_LINK_CLASS } from "../shared/EntityLink";
import { PolicyCoverageVersionContext, queuePolicyCoverage, readPolicyCoverage } from "./policyCoverageReads";
import { competitorLabel, competitorList, type SoftwarePolicyCoverage } from "./softwarePolicyCompetitors";

/**
 * #9635 — how many devices a software policy actually governs. A device
 * follows ONE software policy (closest assignment, then priority, then age), so
 * a policy can be assigned yet apply to no device; this says so, and names the
 * policy that wins instead. Read-only; says nothing until it has an answer.
 *
 * `inList`: one of many rows. It reads once the row is on screen, a few rows at
 * a time. Without it the number is read at once (a question about the policy).
 */
export default function SoftwarePolicyCoverageBadge({ policyId, inList = false }: { policyId: string; inList?: boolean }) {
  const { t } = useTranslation("policies");
  const [coverage, setCoverage] = useState<SoftwarePolicyCoverage | null>(null);
  const [failed, setFailed] = useState(false);

  const version = useContext(PolicyCoverageVersionContext);
  const place = useRef<HTMLSpanElement>(null);
  const [onScreen, setOnScreen] = useState(!inList);

  // Until it was seen. The table row and the phone card of a policy are both
  // in the page; the one that is not shown is never seen.
  useEffect(() => {
    if (onScreen) return undefined;
    if (typeof IntersectionObserver === "undefined" || !place.current) {
      setOnScreen(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => { if (entries.some((entry) => entry.isIntersecting)) setOnScreen(true); },
      { rootMargin: "100px" },
    );
    observer.observe(place.current);
    return () => observer.disconnect();
  }, [onScreen]);

  const shownPolicy = useRef(policyId);
  useEffect(() => {
    // The number of another policy goes at once; an older one of this policy stays until the new one is here.
    if (shownPolicy.current !== policyId) {
      shownPolicy.current = policyId;
      setCoverage(null);
      setFailed(false);
    }
    if (!onScreen) return undefined;
    const answered = (data: SoftwarePolicyCoverage) => {
      setCoverage(data);
      setFailed(false);
    };
    const refused = (err: unknown) => {
      // Not "nothing to flag": the badge's job is to warn that a policy governs no device.
      console.warn(`[SoftwarePolicyCoverageBadge] coverage for ${policyId} unavailable:`, err);
      setCoverage(null);
      setFailed(true);
    };
    if (inList) return queuePolicyCoverage(policyId, answered, refused);
    let cancelled = false;
    readPolicyCoverage(policyId).then(
      (data) => { if (!cancelled) answered(data); },
      (err: unknown) => { if (!cancelled) refused(err); },
    );
    return () => {
      cancelled = true;
    };
  }, [policyId, inList, onScreen, version]);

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

  // Something to look at for the observer, without a size of its own.
  if (!coverage) return onScreen ? null : <span ref={place} aria-hidden="true" className="h-4 w-px" />;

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
