import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "../shared/ConfirmDialog";

/**
 * Asks before a deployment is cancelled, from the list and from the deployment
 * itself. The server cancels the devices that are still pending and no others
 * (`cancelSoftwareDeployment`); an install that already reached a device is not
 * recalled, so the text says both.
 */
export function CancelDeploymentDialog({
  name,
  pendingCount,
  runningCount,
  isLoading,
  onClose,
  onConfirm,
}: {
  name: string;
  /** Devices that are still pending: what the server cancels. */
  pendingCount: number;
  /** Devices that already run the install: these go on. */
  runningCount: number;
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
      message={
        pendingCount > 0
          ? t("software.cancelDeployment.waiting", { count: pendingCount })
          : t("software.cancelDeployment.nonePending")
      }
      confirmDisabled={pendingCount === 0}
      confirmLabel={t("software.cancelDeployment.confirm")}
      cancelLabel={t("software.cancelDeployment.keep")}
      confirmTestId="confirm-cancel-deployment"
      isLoading={isLoading}
    >
      {runningCount > 0 && (
        <p className="mt-2 text-sm text-muted-foreground">
          {t("software.cancelDeployment.running", { count: runningCount })}
        </p>
      )}
      <p className="mt-2 text-sm text-muted-foreground">
        {t("software.cancelDeployment.started")}
      </p>
    </ConfirmDialog>
  );
}
