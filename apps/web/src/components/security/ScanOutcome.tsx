import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { AlertTriangle, CheckCircle2, Timer, XCircle } from "lucide-react";
import type { ScanRecord } from "./useFleetScans";

const RED = "bg-red-500/10 text-red-700 dark:text-red-400";

// A finished scan's pill must never read "Clean" next to a non-zero threat
// count, and a deadline hit (`timed_out`) still carries real detections (#9659).
function outcomeOf(scan: ScanRecord, t: TFunction<"security">) {
  const found = scan.threatsFound > 0 ? scan.threatsFound : 0;
  if (scan.status === "timed_out") {
    return {
      kind: "timed_out",
      icon: AlertTriangle,
      className: "bg-warning/15 text-warning-ink",
      label:
        found > 0
          ? t("securitySecurityScanManager.scanTimedOutWithCount", { count: found })
          : t("securitySecurityScanManager.scanTimedOut"),
    };
  }
  // Sweep outcomes (#6263 W05): a cancelled or expired scan never finished,
  // so it carries no verdict either way.
  if (scan.status === "cancelled" || scan.status === "expired") {
    return {
      kind: scan.status,
      icon: scan.status === "cancelled" ? XCircle : Timer,
      className: "bg-muted text-muted-foreground",
      label: t(/* i18n-dynamic */ `securitySecurityScanManager.scanStatus.${scan.status}`),
    };
  }
  if (scan.status === "failed") {
    return { kind: "failed", icon: XCircle, className: RED, label: t("securitySecurityScanManager.failed") };
  }
  if (found > 0) {
    return {
      kind: "threats_found",
      icon: AlertTriangle,
      className: RED,
      label: t("securitySecurityScanManager.scanThreatsFound", { count: found }),
    };
  }
  return {
    kind: "clean",
    icon: CheckCircle2,
    className: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
    label: t("securitySecurityScanManager.scanClean"),
  };
}

/** Why it failed: the reason recorded for it, or that the rules of its sweep were changed before it began. */
function reasonOf(scan: ScanRecord, t: TFunction<"security">) {
  if (scan.status !== "failed") return null;
  if (scan.failureReason) return scan.failureReason;
  return scan.ruleSetErrors?.some(({ code }) => code === "rule_set_changed") ? t("sweeps.panel.rulesChanged") : null;
}

/** What came of an ended scan. */
export default function ScanOutcome({ scan }: { scan: ScanRecord }) {
  const { t } = useTranslation("security");
  const outcome = outcomeOf(scan, t);
  const Icon = outcome.icon;
  const reason = reasonOf(scan, t);
  return (
    <span data-testid={`scan-history-status-${scan.status}`}>
      <span
        data-testid="scan-history-outcome"
        data-outcome={outcome.kind}
        className={`inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs font-semibold ${outcome.className}`}
      >
        <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
        {outcome.label}
      </span>
      {reason && <span className="mt-1 block max-w-xs text-xs text-muted-foreground wrap-anywhere" data-testid="scan-failure-reason">{reason}</span>}
    </span>
  );
}
