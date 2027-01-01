import { useTranslation } from "react-i18next";
import { softwarePolicyDisplayName } from "./softwarePolicyName";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { softwarePolicyChanges, type SoftwarePolicyRules } from "./softwarePolicyChanges";

/**
 * Asks before an inactive software policy takes effect again, and says what it
 * then does by itself, when that starts, and for whose devices.
 */
export function SwitchOnPolicyDialog({
  policy,
  organizationName,
  isLoading,
  onClose,
  onConfirm,
}: {
  /** The policy as it was just read, not the row of a list. `orgId` null: partner-wide. */
  policy: SoftwarePolicyRules & { name: string; orgId?: string | null };
  /** The name of the policy's organization, when it is known. */
  organizationName?: string;
  isLoading: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation("policies");
  const { uninstalls, installs, afterHours, limitsVersions, administratorRequests } = softwarePolicyChanges(policy);
  const lines = [
    policy.orgId === null
      ? t("software.switchOnPolicy.forAll")
      : organizationName
        ? t("software.switchOnPolicy.forOrganization", { name: organizationName })
        : t("software.switchOnPolicy.forItsOrganization"),
  ];
  if (uninstalls === "listed") lines.push(t("software.switchOnPolicy.uninstallsListed"));
  if (uninstalls === "notListed" || uninstalls === "notListedAndDenied") lines.push(t("software.switchOnPolicy.uninstallsNotListed"));
  if (uninstalls === "denied" || uninstalls === "notListedAndDenied") lines.push(t("software.oppositeRules.uninstallsDenied"));
  if (uninstalls === "deniedMarked") lines.push(t("software.oppositeRules.uninstallsDeniedMarked"));
  if (uninstalls === "marked") lines.push(t("software.switchOnPolicy.uninstallsMarked"));
  if (installs) lines.push(t("software.switchOnPolicy.installs"));
  if (uninstalls || installs) {
    if (limitsVersions) lines.push(t("software.switchOnPolicy.versionLimits"));
    lines.push(
      afterHours > 0
        ? t("software.switchOnPolicy.startsAfter", { count: afterHours })
        : t("software.switchOnPolicy.startsAtOnce"),
    );
  }
  if (administratorRequests === "approves") lines.push(t("software.switchOnPolicy.approvesRequests"));
  if (administratorRequests === "denies") lines.push(t("software.switchOnPolicy.deniesRequests"));
  if (!uninstalls && !installs && !administratorRequests) lines.push(t("software.switchOnPolicy.onlyReports"));

  return (
    <ConfirmDialog
      open
      variant="warning"
      onClose={onClose}
      onConfirm={onConfirm}
      title={t("software.complianceDashboard.switchOnTitle", { name: softwarePolicyDisplayName(policy.name) })}
      message={t("software.complianceDashboard.switchOnMessage")}
      confirmLabel={t("software.complianceDashboard.switchOn")}
      confirmTestId="confirm-switch-on-policy"
      isLoading={isLoading}
    >
      <div className="mt-2 space-y-2 text-sm text-muted-foreground">
        {lines.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
    </ConfirmDialog>
  );
}
