import { useEffect, useRef, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { usePermissions } from "@/lib/permissions";
import { useQuarantineActions, useQuarantineReason, type QuarantineOutcome } from "../admin/quarantineActions";
import { useFocusAfterAction } from "../shared/record/useFocusAfterAction";
import type { Device } from "./deviceTypes";

/** What the record's answer says of a quarantine; each is left out where the device as read does not carry it. */
export interface QuarantineFacts {
  quarantinedAt?: string | null;
  quarantinedReason?: string | null;
}

interface QuarantineNoticeProps {
  device: Device & QuarantineFacts;
  /** Reads the device again: it was approved or denied, here or meanwhile by somebody else. */
  onDecided?: () => void;
}

const BUTTON =
  "inline-flex min-h-9 items-center rounded-md px-3 py-1.5 text-sm font-medium transition aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

/**
 * Why a quarantined device waits, and Approve and Deny for a person who may
 * decide: the actions of `/admin/quarantined`, on the device's own record.
 * Draws nothing for any other device, and stays mounted then: when its buttons
 * go with the decision, the focus goes to the record's title.
 */
export default function QuarantineNotice({ device, onDecided }: QuarantineNoticeProps) {
  const recordRef = useRef<HTMLElement | null>(null);
  const keepFocus = useFocusAfterAction(recordRef);
  const startAction = (control: HTMLElement) => {
    // The nearest box around this notice that holds the record's title.
    let box = control.parentElement;
    while (box && !box.querySelector("h1")) box = box.parentElement;
    recordRef.current = box;
    keepFocus();
  };
  return <WaitingDevice key={device.id} device={device} onDecided={onDecided} startAction={startAction} />;
}

function WaitingDevice({ device, onDecided, startAction }: QuarantineNoticeProps & { startAction: (control: HTMLElement) => void }) {
  const { t } = useTranslation("devices");
  const reasonInWords = useQuarantineReason();
  const { permissions, can } = usePermissions();
  const mayDecide = can("devices", "write");

  // The device as it was read when it was decided on. Until it is read again the
  // same decision is not offered twice, also when that read fails.
  const latest = useRef(device);
  latest.current = device;
  const [decided, setDecided] = useState<{ device: Device; outcome: QuarantineOutcome } | null>(null);
  const outcome = decided?.device === device ? decided.outcome : null;
  const { approve, requestDeny, withdrawDeny, asking, denyDialog, busy } = useQuarantineActions((result) => {
    setDecided({ device: latest.current, outcome: result });
    onDecided?.();
  });
  const waits = device.status === "quarantined";
  useEffect(() => {
    // An answer that is being sent says itself what came of it.
    if (!waits && asking && !busy) withdrawDeny();
  }, [waits, asking, busy]);
  if (!waits) return <>{denyDialog}</>;
  const target = { id: device.id, hostname: device.displayName || device.hostname };

  return (
    <section
      data-testid="device-quarantine-notice"
      aria-labelledby="device-quarantine-title"
      className="flex items-start gap-3 rounded-lg border border-warning/40 bg-warning/10 px-4 py-3"
    >
      <ShieldAlert aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-warning-strong" />
      <div className="min-w-0 space-y-1 text-sm text-muted-foreground">
        <h2 id="device-quarantine-title" className="font-medium text-foreground">
          {t("deviceRecord.quarantine.title")}
        </h2>
        {(device.quarantinedAt || device.quarantinedReason) && (
          <p className="flex flex-wrap gap-x-4 gap-y-1 text-foreground">
            {device.quarantinedReason && (
              <span data-testid="device-quarantine-reason" className="min-w-0 break-words">
                {t("deviceRecord.quarantine.reason", { reason: reasonInWords(device.quarantinedReason) })}
              </span>
            )}
            {device.quarantinedAt && (
              <span data-testid="device-quarantine-since">
                {t("deviceRecord.quarantine.since", { date: formatDateTime(device.quarantinedAt) })}
              </span>
            )}
          </p>
        )}
        {!outcome && <p>{t("deviceRecord.quarantine.meaning")}</p>}
        {outcome ? (
          <p data-testid="device-quarantine-decided" className="text-foreground">
            {outcome === "approved"
              ? t("deviceRecord.quarantine.approved")
              : outcome === "denied"
                ? t("deviceRecord.quarantine.denied")
                : t("deviceRecord.quarantine.gone")}
          </p>
        ) : mayDecide ? (
          <>
            <p>{t("deviceRecord.quarantine.choice")}</p>
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                data-testid="device-quarantine-approve"
                // Not `disabled`: the button keeps the focus while its request runs.
                aria-disabled={busy}
                aria-busy={busy}
                onClick={(event) => {
                  if (busy) return;
                  startAction(event.currentTarget);
                  void approve(target);
                }}
                className={`${BUTTON} bg-primary text-primary-foreground hover:bg-primary/90`}
              >
                {t("admin:admin.quarantinedDevices.actions.approve")}
              </button>
              <button
                type="button"
                data-testid="device-quarantine-deny"
                aria-disabled={busy}
                onClick={(event) => {
                  if (busy) return;
                  startAction(event.currentTarget);
                  requestDeny(target);
                }}
                className={`${BUTTON} border border-destructive/40 text-destructive hover:bg-destructive/10`}
              >
                {t("admin:admin.quarantinedDevices.actions.deny")}
              </button>
            </div>
          </>
        ) : (
          // Nothing while the permissions are still being read.
          permissions && <p data-testid="device-quarantine-who">{t("deviceRecord.quarantine.whoDecides")}</p>
        )}
      </div>
      {denyDialog}
    </section>
  );
}
