import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { POLICY_WINDOW_WAIT_DAYS } from "@breeze/shared";
import { formatNumber } from "@/lib/i18n/format";
import { ConfirmDialog } from "../../shared/ConfirmDialog";
import { ErrorState } from "../../shared/states";
import { readFailedDevices, type FailedDevices } from "./retryDeployment";

/**
 * Asks before failed devices of a policy window deployment go back to waiting.
 * It reads them once, when it opens, and the answer is about exactly those: a
 * device that fails while the question is open is not part of it.
 */
export function RetryDeploymentDialog({
  name,
  deploymentId,
  orgId,
  isLoading,
  onClose,
  onConfirm,
}: {
  name: string;
  deploymentId: string;
  orgId?: string;
  isLoading: boolean;
  onClose: () => void;
  onConfirm: (deviceIds: string[]) => void;
}) {
  const { t } = useTranslation("policies");
  const [failed, setFailed] = useState<FailedDevices | "reading" | "error">("reading");
  const newest = useRef(0);
  const read = useCallback(async () => {
    const mine = ++newest.current;
    setFailed("reading");
    const answer = await readFailedDevices(deploymentId, orgId).catch((err: unknown) => {
      console.error("[RetryDeploymentDialog] failed devices not read", err);
      return "error" as const;
    });
    if (mine === newest.current) setFailed(answer);
  }, [deploymentId, orgId]);
  useEffect(() => {
    void read();
    return () => { newest.current += 1; };
  }, [read]);

  const known = typeof failed === "object" ? failed : null;
  const count = known?.deviceIds.length ?? 0;
  return (
    <ConfirmDialog
      open
      variant="warning"
      onClose={onClose}
      onConfirm={() => onConfirm(known?.deviceIds ?? [])}
      title={t("software.deploymentProgress.policyWindow.retryTitle", { name })}
      message={
        failed === "reading"
          ? t("software.deploymentProgress.policyWindow.retryReading")
          : count > 0
            ? t("software.deploymentProgress.policyWindow.retryDevices", { count, formatted: formatNumber(count) })
            : known && t("software.deploymentProgress.policyWindow.retryNone")
      }
      confirmDisabled={count === 0}
      confirmLabel={t("software.deploymentProgress.policyWindow.retryConfirm")}
      confirmTestId="confirm-retry-deployment"
      isLoading={isLoading}
    >
      {failed === "error" ? (
        <ErrorState
          size="sm"
          title={t("software.deploymentProgress.policyWindow.retryReadFailed")}
          onRetry={() => void read()}
          testId="retry-deployment-error"
        />
      ) : count > 0 && (
        <div className="space-y-2 text-sm text-muted-foreground">
          <p>{t("software.deploymentProgress.policyWindow.retryWindows", { days: POLICY_WINDOW_WAIT_DAYS })}</p>
          <p>{t("software.deploymentProgress.policyWindow.retryRunsAgain")}</p>
          {known!.left > 0 && (
            <p>{t("software.deploymentProgress.policyWindow.retryLeft", { count: known!.left, formatted: formatNumber(known!.left) })}</p>
          )}
        </div>
      )}
    </ConfirmDialog>
  );
}
