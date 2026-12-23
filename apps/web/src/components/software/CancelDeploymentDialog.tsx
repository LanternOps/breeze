import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "../shared/ConfirmDialog";

/**
 * Asks before a deployment is cancelled, from the list and from the deployment
 * itself. Cancelling marks the devices without a result as cancelled; an
 * install that already reached a device is not recalled, so the text says so.
 */
export function CancelDeploymentDialog({
  name,
  pendingCount,
  isLoading,
  onClose,
  onConfirm,
}: {
  name: string;
  /** Devices that have no result yet. */
  pendingCount: number;
  isLoading: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation("policies");
  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={onConfirm}
      title={t("software.cancelDeployment.title", { name })}
      message={t("software.cancelDeployment.waiting", { count: pendingCount })}
      confirmLabel={t("software.cancelDeployment.confirm")}
      cancelLabel={t("software.cancelDeployment.keep")}
      confirmTestId="confirm-cancel-deployment"
      isLoading={isLoading}
    >
      <p className="mt-2 text-sm text-muted-foreground">
        {t("software.cancelDeployment.started")}
      </p>
    </ConfirmDialog>
  );
}
