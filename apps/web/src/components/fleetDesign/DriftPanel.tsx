import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import type { FleetDesignDrift } from "@breeze/shared";
import { formatDate } from "@/lib/dateTimeFormat";
import { getDeviceFunctionLabel } from "@/lib/deviceFunctions";

/**
 * Fleet Designer W05 (#5655): the server-computed drift between the approved
 * (applied) design and the live fleet, rendered above the design itself on a
 * scheduled re-run. Nothing here is actionable — drift is a finding for the
 * technician; the design below it is what they review and apply.
 */
/** `functionLabels`: the names the design gives its custom functions, by key. */
export default function DriftPanel({ drift, functionLabels = {} }: { drift: FleetDesignDrift; functionLabels?: Record<string, string> }) {
  const { t } = useTranslation("fleetDesign");
  const functionName = (key: string) => getDeviceFunctionLabel(key, functionLabels[key]);
  /** The fields the server compares; another one is shown as sent. */
  const change = ({ field, approved, live }: FleetDesignDrift["changed"][number]): string => {
    switch (field) {
      case "enabled": {
        const word = (value: string) => (value === "true" ? t("drift.values.on") : t("drift.values.off"));
        return `${t("drift.fields.enabled")}: ${word(approved)} → ${word(live)}`;
      }
      case "severity": {
        const word = (value: string) => t(/* i18n-dynamic */ `devices:recordWords.severity.${value}`, { defaultValue: value });
        return `${t("drift.fields.severity")}: ${word(approved)} → ${word(live)}`;
      }
      case "cooldownMinutes":
        return `${t("drift.fields.cooldownMinutes")}: ${approved} → ${live}`;
      default:
        return `${field}: ${approved} → ${live}`;
    }
  };
  const rows: Array<{ key: string; kind: string; item: string; scope: string; detail: string; drift: string }> = [
    ...drift.missing.map((m, i) => ({
      key: `missing-${i}`, drift: t("drift.rows.missing"), kind: m.kind, item: m.name, scope: functionName(m.functionKey), detail: "—",
    })),
    ...drift.changed.map((c, i) => ({
      key: `changed-${i}`, drift: t("drift.rows.changed"), kind: c.kind, item: c.name, scope: functionName(c.functionKey),
      detail: change(c),
    })),
    ...drift.extra.map((e, i) => ({
      key: `extra-${i}`, drift: t("drift.rows.extra"), kind: e.kind, item: e.name, scope: e.policyName,
      detail: t("drift.deviceCount", { count: e.deviceCount }),
    })),
  ];

  return (
    <div className="space-y-2" data-testid="fleet-design-drift">
      <div
        className="flex items-start gap-2 rounded-md border border-amber-400/50 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/30 dark:text-amber-200"
        data-testid="fleet-design-drift-banner"
      >
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <p>
          {t("drift.banner", {
            date: formatDate(drift.appliedAt),
            missing: drift.missing.length,
            extra: drift.extra.length,
            changed: drift.changed.length,
          })}
        </p>
      </div>
      {rows.length > 0 && (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-sm" data-testid="fleet-design-drift-table">
            <thead>
              <tr className="border-b text-left text-xs font-medium text-muted-foreground">
                <th className="px-3 py-2">{t("drift.columns.drift")}</th>
                <th className="px-3 py-2">{t("drift.columns.kind")}</th>
                <th className="px-3 py-2">{t("drift.columns.item")}</th>
                <th className="px-3 py-2">{t("drift.columns.scope")}</th>
                <th className="px-3 py-2">{t("drift.columns.detail")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} className="border-b last:border-0">
                  <td className="px-3 py-2 font-medium">{r.drift}</td>
                  <td className="px-3 py-2">{t(/* i18n-dynamic */ `drift.kinds.${r.kind}`)}</td>
                  <td className="px-3 py-2">{r.item}</td>
                  <td className="px-3 py-2 text-muted-foreground">{r.scope}</td>
                  <td className="px-3 py-2 text-muted-foreground">{r.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
