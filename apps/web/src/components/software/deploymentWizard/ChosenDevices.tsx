import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { UseDeviceOptionsResult } from "../../../hooks/useDeviceOptions";
import { deviceDisplayLabel, deviceLabelWithHostname } from "../../../lib/deviceDisplayLabel";
import ReadFailed from "../../shared/ReadFailed";

/**
 * The devices the deployment goes to, by name, whatever the list beside it is
 * filtered to. Each can be taken out here, also one that has no name any more.
 */
export function ChosenDevices({ ids, result, onChange }: {
  ids: ReadonlySet<string>;
  /** Names of the chosen devices; it can hold others too. */
  result: UseDeviceOptionsResult;
  onChange: (ids: Set<string>) => void;
}) {
  const { t } = useTranslation(["policies", "devices"]);
  const named = result.options.filter((device) => ids.has(device.id));
  const names = new Set(named.map((device) => device.id));
  const unnamed = [...ids].filter((id) => !names.has(id));
  const reading = result.state === "loading" || result.state === "stale";
  return (
    <div className="rounded-lg border bg-card p-4 shadow-xs" data-testid="deployment-chosen-devices">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">
          {t("policies:software.deploymentWizard.selectedTargets")}:{" "}
          <span role="status">{t("policies:software.deploymentWizard.deviceCount", { count: ids.size })}</span>
        </h3>
        {ids.size > 0 && (
          <button
            type="button"
            onClick={() => onChange(new Set())}
            data-testid="deployment-chosen-clear"
            className="text-xs font-medium text-primary underline-offset-4 hover:underline"
          >
            {t("policies:software.deploymentWizard.removeAllDevices")}
          </button>
        )}
      </div>
      {named.length > 0 && (
        <ul
          tabIndex={0}
          aria-label={t("policies:software.deploymentWizard.selectedTargets")}
          className="mt-2 flex max-h-28 flex-wrap gap-2 overflow-y-auto rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {named.map((device) => {
            const name = deviceDisplayLabel(device.displayName, device.hostname);
            return (
              <li key={device.id} className="inline-flex max-w-full items-center gap-1 rounded-full border bg-background py-0.5 pl-3 pr-1 text-xs">
                <span className="truncate" title={deviceLabelWithHostname(device.displayName, device.hostname)}>{name}</span>
                <button
                  type="button"
                  onClick={() => onChange(new Set([...ids].filter((id) => id !== device.id)))}
                  aria-label={t("policies:software.deploymentWizard.removeDeviceNamed", { name })}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {ids.size > 0 && reading && (
        <p className="mt-2 text-xs text-muted-foreground">{t("devices:deviceOptionPicker.loading")}</p>
      )}
      {ids.size > 0 && result.state === "error" && (
        <div className="mt-2">
          <ReadFailed message={t("devices:deviceOptionPicker.failed")} onRetry={result.retry} testId="deployment-chosen-failed" />
        </div>
      )}
      {result.state === "truncated" && unnamed.length > 0 && (
        <p role="alert" className="mt-2 text-xs text-destructive" data-testid="deployment-chosen-unresolved">
          {t("devices:deviceOptionPicker.unresolved", { count: unnamed.length })}{" "}
          <button
            type="button"
            onClick={() => onChange(new Set(names))}
            className="font-medium underline underline-offset-4"
          >
            {t("policies:software.deploymentWizard.removeDevice")}
          </button>
        </p>
      )}
    </div>
  );
}
