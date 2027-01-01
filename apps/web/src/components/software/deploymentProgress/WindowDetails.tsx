import type { ReactNode } from "react";
import { CalendarClock } from "lucide-react";
import { useTranslation } from "react-i18next";
import { orgConfigPolicies } from "@/lib/orgLinks";
import { claimSamePageHashClick } from "@/lib/samePageHashClick";
import { cn } from "@/lib/utils";
import { ENTITY_LINK_CLASS } from "../../shared/EntityLink";
import { openingText, windowTime, type PolicyWindowResultFields, type WindowState } from "../deploymentPolicyWindow";

const WAITS = "border-border bg-muted text-foreground/80";
const AT_RISK = "border-warning/40 bg-warning/15 text-warning-ink";

/** The chip of each state: waiting for a window is no fault, having none is. */
export const windowStateStyles: Record<WindowState, { labelKey: string; color: string }> = {
  starts: { labelKey: "policies:software.deploymentProgress.policyWindow.startsInWindow", color: WAITS },
  none: { labelKey: "policies:software.deploymentProgress.policyWindow.noWindow", color: AT_RISK },
  too_late: { labelKey: "policies:software.deploymentProgress.policyWindow.opensTooLate", color: AT_RISK },
  cancelled_too_late: { labelKey: "policies:software.deploymentProgress.policyWindow.cancelledTooLate", color: AT_RISK },
};

/** Where a device gets its window from: the policies of the deployment's organization, whatever the header shows. */
export function SetWindowLink({ orgId }: { orgId: string | undefined }) {
  const { t } = useTranslation("policies");
  return (
    <a
      href={orgConfigPolicies(orgId ?? "") ?? "/configuration-policies"}
      onClick={(event) => claimSamePageHashClick(event)}
      className={cn(ENTITY_LINK_CLASS, "text-xs")}
    >
      {t("software.deploymentProgress.policyWindow.setWindow")}
    </a>
  );
}

/** The reason under the chip of a device that has not ended. */
export function WindowDetails({ row, state, orgId }: {
  row: PolicyWindowResultFields & { id: string };
  state: WindowState;
  orgId: string | undefined;
}) {
  const { t } = useTranslation("policies");
  if (state === "cancelled_too_late") {
    return (
      <p className="mt-1 min-w-56 max-w-xs text-xs text-muted-foreground">
        {t("software.deploymentProgress.policyWindow.alreadyHandedOver")}
      </p>
    );
  }
  const opening = state === "none" ? null : openingText(row);
  return (
    <div className="mt-1 min-w-56 max-w-xs space-y-1 text-xs text-muted-foreground">
      {opening && <p data-testid={`deployment-result-window-${row.id}`}>{opening}</p>}
      {state !== "starts" && row.waitUntil && (
        <p>{t("software.deploymentProgress.policyWindow.waitsUntil", { time: windowTime(row.waitUntil, null) })}</p>
      )}
      {row.missedWindow && <p>{t("software.deploymentProgress.policyWindow.missedWindow")}</p>}
      {row.windowReason === "earlier_install_may_run" && (
        <p>{t("software.deploymentProgress.policyWindow.earlierInstall")}</p>
      )}
      {state !== "starts" && <SetWindowLink orgId={orgId} />}
    </div>
  );
}

/**
 * One problem in place of N rows: these devices end without an install unless a
 * policy gives them a window. `otherPages`: devices on other pages may be meant too.
 */
export function WithoutWindowNotice({ count, otherPages, orgId, children }: {
  count: number;
  otherPages: boolean;
  orgId: string | undefined;
  children?: ReactNode;
}) {
  const { t } = useTranslation("policies");
  if (count === 0) {
    return otherPages ? (
      <p className="mt-4 text-sm text-muted-foreground" data-testid="deployment-without-window-not-counted">
        {t("software.deploymentProgress.policyWindow.withoutWindowNoneOnPage")}
      </p>
    ) : null;
  }
  return (
    <div
      className="mt-4 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning-ink"
      data-testid="deployment-without-window"
    >
      <CalendarClock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div>
        <p>
          {t("software.deploymentProgress.policyWindow.withoutWindow", { count })}
          {children}
        </p>
        <SetWindowLink orgId={orgId} />
      </div>
    </div>
  );
}
