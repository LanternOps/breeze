import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "../shared/ConfirmDialog";

/** Asks before an inactive software policy takes effect again. */
export function SwitchOnPolicyDialog({
  policy,
  isLoading,
  onClose,
  onConfirm,
}: {
  policy: { name: string; mode: string; enforceMode: boolean };
  isLoading: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation("policies");
  return (
    <ConfirmDialog
      open
      variant="warning"
      onClose={onClose}
      onConfirm={onConfirm}
      title={t("software.complianceDashboard.switchOnTitle", { name: policy.name })}
      message={t("software.complianceDashboard.switchOnMessage")}
      confirmLabel={t("software.complianceDashboard.switchOn")}
      confirmTestId="confirm-switch-on-policy"
      isLoading={isLoading}
    >
      {policy.enforceMode && policy.mode !== "audit" && (
        <p className="mt-2 text-sm text-muted-foreground">
          {t("software.complianceDashboard.switchOnEnforces")}
        </p>
      )}
    </ConfirmDialog>
  );
}
