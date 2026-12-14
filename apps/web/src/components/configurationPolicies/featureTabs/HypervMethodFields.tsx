import { i18n } from "@/lib/i18n";
import { useHypervCheckpointAvailability } from "../../../hooks/useHypervCheckpointAvailability";

const NOTE_CLASS =
  "rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900";
const SELECT_CLASS =
  "mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring";

// Backup method + consistency selects of the policy Backup tab's Hyper-V
// section (#13125 W07b). Its own component so the availability request is made
// only while the Hyper-V section is shown, for the policy's own org (a
// partner-wide policy asks without one).
//
// The method select appears only when the server says the checkpoint method is
// available for the org. Otherwise it is absent and `targets.method` is never
// touched, so a stored `checkpoint` survives a save: a definitive "off" answer
// shows an explanatory note, a failed check shows a separate note, and while
// loading nothing is claimed.
export default function HypervMethodFields({
  orgId,
  targets,
  setTargets,
}: {
  orgId: string | null;
  targets: Record<string, unknown>;
  setTargets: (next: Record<string, unknown>) => void;
}) {
  const status = useHypervCheckpointAvailability(orgId);
  const method = targets.method === "checkpoint" ? "checkpoint" : "export";
  const checkpointSelected = status === "available" && method === "checkpoint";

  return (
    <>
      {status === "available" ? (
        <div>
          <label
            htmlFor="backup-hyperv-method"
            className="text-sm font-medium text-foreground"
          >
            {i18n.t("policies:configurationPolicies.featureTabs.backupTab.hypervMethod")}
          </label>
          <select
            id="backup-hyperv-method"
            data-testid="backup-hyperv-method"
            value={method}
            aria-describedby="backup-hyperv-method-help"
            onChange={(e) => setTargets({ ...targets, method: e.target.value })}
            className={SELECT_CLASS}
          >
            <option value="export">{i18n.t("policies:configurationPolicies.featureTabs.backupTab.hypervMethodExport")}</option>
            <option value="checkpoint">{i18n.t("policies:configurationPolicies.featureTabs.backupTab.hypervMethodCheckpoint")}</option>
          </select>
          <p
            id="backup-hyperv-method-help"
            className="mt-1 chart-legend-xs text-muted-foreground"
          >
            {i18n.t("policies:configurationPolicies.featureTabs.backupTab.hypervMethodHelp")}
          </p>
        </div>
      ) : method === "checkpoint" && status === "unavailable" ? (
        <p data-testid="backup-hyperv-method-off-note" className={NOTE_CLASS}>
          {i18n.t("policies:configurationPolicies.featureTabs.backupTab.hypervMethodOffNote")}
        </p>
      ) : method === "checkpoint" && status === "error" ? (
        <p data-testid="backup-hyperv-method-check-failed-note" className={NOTE_CLASS}>
          {i18n.t("policies:configurationPolicies.featureTabs.backupTab.hypervMethodCheckFailedNote")}
        </p>
      ) : null}
      <div>
        <label
          htmlFor="backup-hyperv-consistency"
          className="text-sm font-medium text-foreground"
        >
          {i18n.t("policies:configurationPolicies.featureTabs.backupTab.consistencyType")}
        </label>
        <select
          id="backup-hyperv-consistency"
          data-testid="backup-hyperv-consistency"
          disabled={checkpointSelected}
          value={(targets.consistencyType as string) ?? "application"}
          onChange={(e) => setTargets({ ...targets, consistencyType: e.target.value })}
          className={SELECT_CLASS}
        >
          <option value="application">{i18n.t("policies:configurationPolicies.featureTabs.backupTab.applicationConsistentVSS")}</option>
          <option value="crash">{i18n.t("policies:configurationPolicies.featureTabs.backupTab.crashConsistent")}</option>
        </select>
        {checkpointSelected ? (
          <p
            data-testid="backup-hyperv-consistency-checkpoint-note"
            className="mt-1 chart-legend-xs text-muted-foreground"
          >
            {i18n.t("policies:configurationPolicies.featureTabs.backupTab.hypervConsistencyCheckpointNote")}
          </p>
        ) : (
          <p
            data-testid="backup-hyperv-consistency-export-help"
            className="mt-1 chart-legend-xs text-muted-foreground"
          >
            {i18n.t("policies:configurationPolicies.featureTabs.backupTab.hypervConsistencyExportHelp")}
          </p>
        )}
      </div>
    </>
  );
}
