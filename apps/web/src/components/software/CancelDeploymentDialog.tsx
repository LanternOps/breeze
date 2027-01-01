import { useTranslation } from "react-i18next";
import { formatNumber } from "@/lib/i18n/format";
import { ConfirmDialog } from "../shared/ConfirmDialog";

/**
 * Asks before a deployment is cancelled, from the list and from the deployment
 * itself. The server cancels the devices that are still pending and no others
 * (`cancelSoftwareDeployment`); an install that already reached a device is not
 * recalled, so the text says both. A deployment in maintenance windows records
 * the outcome of such an install, and says so.
 */
export function CancelDeploymentDialog({
  name,
  pendingCount,
  runningCount,
  windows,
  isLoading,
  onClose,
  onConfirm,
}: {
  name: string;
  /** Devices that are still pending: what the server cancels. */
  pendingCount: number;
  /** Devices that already run the install: these go on. */
  runningCount: number;
  /** Of a deployment in maintenance windows: who waits, and whose install may be with the device. */
  windows?: { toStart: number; onTheWay: number };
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
        windows
          ? windows.toStart > 0
            ? t("software.cancelDeployment.policyWindow.toStart", { count: windows.toStart, formatted: formatNumber(windows.toStart) })
            : t("software.cancelDeployment.policyWindow.noneToStart")
          : pendingCount > 0
          ? t("software.cancelDeployment.waiting", { count: pendingCount })
          : t("software.cancelDeployment.nonePending")
      }
      confirmDisabled={windows ? windows.toStart + windows.onTheWay === 0 : pendingCount === 0}
      confirmLabel={t("software.cancelDeployment.confirm")}
      cancelLabel={t("software.cancelDeployment.keep")}
      confirmTestId="confirm-cancel-deployment"
      isLoading={isLoading}
    >
      {windows && windows.onTheWay > 0 && (
        <p className="mt-2 text-sm text-muted-foreground">
          {t("software.cancelDeployment.policyWindow.onTheWay", { count: windows.onTheWay, formatted: formatNumber(windows.onTheWay) })}
        </p>
      )}
      {!windows && runningCount > 0 && (
        <p className="mt-2 text-sm text-muted-foreground">
          {t("software.cancelDeployment.running", { count: runningCount })}
        </p>
      )}
      {!windows && (
        <p className="mt-2 text-sm text-muted-foreground">
          {t("software.cancelDeployment.started")}
        </p>
      )}
    </ConfirmDialog>
  );
}
