import { useEffect, useState } from "react";
import { softwarePolicyDisplayName } from "./softwarePolicyName";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import {
  TypedCountConfirm,
  typedCountMatches,
} from "../shared/TypedCountConfirm";
import { showToast } from "../shared/Toast";
import { fetchWithAuth } from "../../stores/auth";
import { runAction, ActionError } from "@/lib/runAction";
import {
  LoadErrorState,
  LoadingState,
  StateRegion,
  loadErrorFromStatus,
  loadErrorFromThrown,
  type LoadError,
} from "../shared/states";

export { TYPED_CONFIRM_THRESHOLD } from "../shared/TypedCountConfirm";

type PolicyRef = {
  id: string;
  name: string;
  mode: "allowlist" | "blocklist" | "audit";
};

type RemediationPreview = {
  deviceIds: string[];
  deviceCount: number;
  uninstallCount: number;
  software: Array<{ name: string; deviceCount: number }>;
  softwareDistinctCount: number;
  sampleDevices: Array<{
    deviceId: string;
    hostname: string | null;
    uninstalls: Array<{ name: string; version?: string }>;
  }>;
  totalTargetDevices: number;
  capped: boolean;
  maxDevices: number;
  /** Every device with every title it would lose. An older server sends none. */
  targets?: Array<{
    deviceId: string;
    titles: Array<{ name: string; vendor: string | null; version: string | null }>;
  }>;
  /** There are more titles than one order may name, and `targets` is empty. */
  targetsCapped?: boolean;
  /** Findings that Breeze itself manages, so they stay: the shape of `targets`.
   *  They are in no count above. An older server sends none. */
  managedByBreeze?: unknown;
};

type RemediationAnswer = {
  queued?: number;
  /** Confirmed titles that are no finding of their device now, counted for each device. */
  droppedTitles?: number;
  /** Devices that got no order, because nothing was left to remove there. */
  withoutTitles?: number;
};

// Every settled state carries the policy it was loaded for. The dialog stays
// mounted across close/reopen, so on the first render after reopening for a
// DIFFERENT policy the previous policy's preview is still in state until the
// effect resets it; tagging lets render treat that as loading, so another
// policy's deviceIds can never be confirmed against this one.
type PreviewState =
  | { status: "loading" }
  // A null `error`: the session ended, and the auth redirect takes over.
  | { status: "error"; policyId: string; error: LoadError | null }
  | { status: "ready"; policyId: string; preview: RemediationPreview };

export interface RemediateConfirmDialogProps {
  open: boolean;
  policy: PolicyRef | null;
  onClose: () => void;
  /** Called after the server accepted the remediation. */
  onQueued?: () => void;
}

function isPreview(value: unknown): value is RemediationPreview {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    Array.isArray(v.deviceIds) &&
    typeof v.deviceCount === "number" &&
    Array.isArray(v.software) &&
    Array.isArray(v.sampleDevices)
  );
}

/** The titles to confirm, or null where the order can only name devices. */
function titlesToConfirm(preview: RemediationPreview): RemediationPreview["targets"] | null {
  const { targets, targetsCapped } = preview;
  return Array.isArray(targets) && targets.length > 0 && !targetsCapped ? targets : null;
}

/** The managed titles by name, with the number of devices, grouped as the server groups `software`. */
function readManagedTitles(preview: RemediationPreview): Array<{ name: string; deviceCount: number }> {
  if (!Array.isArray(preview.managedByBreeze)) return [];
  const byName = new Map<string, { name: string; devices: Set<string> }>();
  for (const device of preview.managedByBreeze as Array<{ deviceId?: unknown; titles?: unknown } | null>) {
    if (typeof device?.deviceId !== "string" || !Array.isArray(device.titles)) continue;
    for (const title of device.titles as Array<{ name?: unknown } | null>) {
      const name = typeof title?.name === "string" ? title.name.trim() : "";
      if (!name) continue;
      const entry = byName.get(name.toLowerCase()) ?? { name, devices: new Set<string>() };
      entry.devices.add(device.deviceId);
      byName.set(name.toLowerCase(), entry);
    }
  }
  return [...byName.values()]
    .map(({ name, devices }) => ({ name, deviceCount: devices.size }))
    .sort((a, b) => b.deviceCount - a.deviceCount || a.name.localeCompare(b.name));
}

/**
 * Confirmation for software-policy Remediate (#3616, incident #3381).
 *
 * Remediate uninstalls software on real machines. It used to fire from an
 * unlabelled icon with an empty body, letting the server resolve up to 500
 * devices on its own — 259 machines lost software from one click with no count
 * shown. This dialog asks the server for the target set first
 * (GET /:id/remediate/preview), states the blast radius — device count,
 * policy name and mode, the software that will be removed, and a sample of
 * devices — and confirms by POSTing exactly the previewed `targets` (devices
 * with their titles, #15440), so the set that runs is the set that was shown.
 * `deviceIds` go beside them for an older server. Where the preview gives no
 * titles, the order covers whatever is found then, and the dialog says so.
 *
 * Deliberately says nothing about `enforceMode` / auto-uninstall: those govern
 * unattended remediation and are not what authorizes this operator action.
 */
export default function RemediateConfirmDialog({
  open,
  policy,
  onClose,
  onQueued,
}: RemediateConfirmDialogProps) {
  const { t } = useTranslation("policies");
  const [state, setState] = useState<PreviewState>({ status: "loading" });
  const [typedCount, setTypedCount] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const policyId = policy?.id;

  useEffect(() => {
    if (!open || !policyId) return;
    let cancelled = false;
    setState({ status: "loading" });
    // Reset between openings so a count typed for one preview can never arm
    // the button for a different one.
    setTypedCount("");
    (async () => {
      try {
        const res = await fetchWithAuth(
          `/software-policies/${policyId}/remediate/preview`,
        );
        const data: unknown = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok || !isPreview(data)) {
          console.error(
            "[RemediateConfirmDialog] remediation preview failed",
            res.status,
            data,
          );
          // The error carries the server's reason (audit-only policy, not
          // found, …) when it gave one.
          setState({
            status: "error",
            policyId,
            error: res.ok ? { kind: "error", retryable: true } : loadErrorFromStatus(res.status, data),
          });
          return;
        }
        setState({ status: "ready", policyId, preview: data });
      } catch (err) {
        if (cancelled) return;
        setState({ status: "error", policyId, error: loadErrorFromThrown(err) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, policyId, attempt]);

  if (!policy) return null;

  const current: PreviewState =
    state.status !== "loading" && state.policyId !== policy.id
      ? { status: "loading" }
      : state;
  const preview = current.status === "ready" ? current.preview : null;
  const count = preview?.deviceCount ?? 0;
  const targets = preview && titlesToConfirm(preview);
  const managedTitles = preview ? readManagedTitles(preview) : [];
  const typedOk = typedCountMatches(count, typedCount);
  const modeLabel =
    policy.mode === "allowlist"
      ? t("software.remediateConfirm.modeAllowlist")
      : t("software.remediateConfirm.modeBlocklist");

  const handleConfirm = async () => {
    if (!preview || preview.deviceIds.length === 0) return;
    setSubmitting(true);
    const requested = preview.deviceIds.length;
    try {
      const data = await runAction<RemediationAnswer | undefined>({
        request: () =>
          fetchWithAuth(`/software-policies/${policy.id}/remediate`, {
            method: "POST",
            body: JSON.stringify({
              ...(targets ? { targets } : {}),
              deviceIds: preview.deviceIds,
            }),
          }),
        errorFallback: t("software.remediateConfirm.failed"),
      });
      // A 200 is not proof anything was queued: devices can leave scope or
      // already have remediation pending between preview and confirm, and the
      // route answers those with `queued: 0` (or fewer than requested). Never
      // report that as a plain success.
      const queued = typeof data?.queued === "number" ? data.queued : 0;
      const dropped = data?.droppedTitles ?? 0;
      const without = data?.withoutTitles ?? 0;
      const detail =
        [
          dropped > 0 && t("software.remediateConfirm.droppedTitles", { count: dropped }),
          without > 0 && t("software.remediateConfirm.withoutTitles", { count: without }),
        ]
          .filter(Boolean)
          .join(" ") || undefined;
      if (queued === 0) {
        showToast({ type: "warning", message: t("software.remediateConfirm.queuedNone"), detail });
      } else if (queued < requested) {
        showToast({
          type: "warning",
          message: t("software.remediateConfirm.queuedPartial", { queued, requested }),
          detail,
        });
      } else {
        showToast({
          type: "success",
          message: t("software.remediateConfirm.queued", { count: queued }),
          detail,
        });
      }
      onQueued?.();
      onClose();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: "error", message: t("software.remediateConfirm.failed") });
      }
    } finally {
      setSubmitting(false);
    }
  };

  let message: string;
  if (current.status === "loading") {
    message = t("software.remediateConfirm.loading");
  } else if (current.status === "error") {
    message = t("software.remediateConfirm.nothingQueued");
  } else if (count === 0) {
    message = t("software.remediateConfirm.nothingToRemove");
  } else {
    message = t("software.remediateConfirm.message", {
      count,
      uninstallCount: preview!.uninstallCount,
      name: softwarePolicyDisplayName(policy.name),
      mode: modeLabel,
    });
  }

  const moreSoftware = preview
    ? preview.softwareDistinctCount - preview.software.length
    : 0;
  const moreDevices = preview ? count - preview.sampleDevices.length : 0;

  const managedNote = managedTitles.length > 0 && (
    <div data-testid="software-remediate-managed" className="space-y-1 text-sm">
      <p>{t("software.remediateConfirm.managed")}</p>
      <ul className="max-h-32 space-y-0.5 overflow-y-auto">
        {managedTitles.map((title) => (
          <li key={title.name} className="flex justify-between gap-2">
            <span className="truncate">{title.name}</span>
            <span className="shrink-0 text-muted-foreground">
              {t("software.remediateConfirm.onDevices", { count: title.deviceCount })}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );

  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      onConfirm={() => void handleConfirm()}
      title={t("software.remediateConfirm.title", { name: softwarePolicyDisplayName(policy.name) })}
      message={message}
      confirmLabel={t("software.remediateConfirm.confirm", { count })}
      variant="destructive"
      isLoading={submitting}
      confirmDisabled={current.status !== "ready" || count === 0 || !typedOk}
      confirmTestId="confirm-software-remediate"
      dialogTestId="software-remediate-dialog"
      scrollBody
    >
      <StateRegion label={t("software.remediateConfirm.devicesHeading")}>
      {current.status === "error" && current.error && (
        <LoadErrorState
          error={current.error}
          onRetry={() => setAttempt((n) => n + 1)}
          title={t("software.remediateConfirm.previewFailed")}
          size="sm"
          testId="software-remediate-preview-error"
        />
      )}
      {current.status === "loading" && (
        <LoadingState layout="block" label={t("software.remediateConfirm.loading")} testId="software-remediate-loading" />
      )}
      {preview && count === 0 && (
        <div className="space-y-3">
          <p data-testid="software-remediate-empty" className="text-sm text-muted-foreground">
            {t("software.remediateConfirm.nothingQueued")}
          </p>
          {managedNote}
        </div>
      )}
      {preview && count > 0 && (
        <div data-testid="software-remediate-preview" className="space-y-3 text-sm">
          <p className="font-medium text-foreground">
            {t("software.remediateConfirm.summary", {
              count,
              name: softwarePolicyDisplayName(policy.name),
              mode: modeLabel,
            })}
          </p>

          {preview.capped && (
            <p data-testid="software-remediate-capped" className="text-warning">
              {t("software.remediateConfirm.capped", {
                total: preview.totalTargetDevices,
                max: preview.maxDevices,
              })}
            </p>
          )}

          {!targets && (
            <p data-testid="software-remediate-everything" className="text-warning-ink">
              {t("software.remediateConfirm.everything")}
            </p>
          )}

          <div>
            <p className="text-xs font-medium uppercase text-muted-foreground">
              {t("software.remediateConfirm.softwareHeading")}
            </p>
            <ul className="mt-1 max-h-32 space-y-0.5 overflow-y-auto">
              {preview.software.map((s) => (
                <li key={s.name} className="flex justify-between gap-2">
                  <span className="truncate">{s.name}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {t("software.remediateConfirm.onDevices", { count: s.deviceCount })}
                  </span>
                </li>
              ))}
              {moreSoftware > 0 && (
                <li className="text-xs text-muted-foreground">
                  {t("software.remediateConfirm.moreSoftware", { count: moreSoftware })}
                </li>
              )}
            </ul>
          </div>

          <div>
            <p className="text-xs font-medium uppercase text-muted-foreground">
              {t("software.remediateConfirm.devicesHeading")}
            </p>
            <ul className="mt-1 max-h-32 space-y-0.5 overflow-y-auto">
              {preview.sampleDevices.map((d) => (
                <li key={d.deviceId} className="truncate text-xs">
                  <span className="font-mono">{d.hostname ?? d.deviceId}</span>
                  <span className="text-muted-foreground">
                    {" — "}
                    {d.uninstalls
                      .map((u) => (u.version ? `${u.name} ${u.version}` : u.name))
                      .join(", ")}
                  </span>
                </li>
              ))}
              {moreDevices > 0 && (
                <li className="text-xs text-muted-foreground">
                  {t("software.remediateConfirm.moreDevices", { count: moreDevices })}
                </li>
              )}
            </ul>
          </div>

          {managedNote}

          <TypedCountConfirm
            count={count}
            value={typedCount}
            onChange={setTypedCount}
            label={t("software.remediateConfirm.typeCount", { count })}
            testId="software-remediate-count"
          />
        </div>
      )}
      </StateRegion>
    </ConfirmDialog>
  );
}
