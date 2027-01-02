import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  Copy,
  Eye,
  KeyRound,
  Loader2,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { formatDateTime as formatUserDateTime } from "@/lib/dateTimeFormat";
import { fetchWithAuth } from "@/stores/auth";
import { useRecordFetch } from "@/hooks/useRecordOrg";
import { ActionError, handleActionError, runAction } from "@/lib/runAction";
import {
  suppressSecondFactorStepUpToast,
  useSecondFactorStepUp,
} from "../shared/useSecondFactorStepUp";
import { usePermissions } from "@/lib/permissions";
import AccessDenied from "../shared/AccessDenied";
import { CHIP_TONE } from "../shared/chipTones";
import { Dialog } from "../shared/Dialog";
import { useDiscardGuard } from "../settings/useDiscardGuard";
import { LoadErrorState } from "../shared/states/LoadErrorState";
import { StateRegion } from "../shared/states/StateRegion";
import { loadErrorFromThrown, type LoadError } from "../shared/states/loadError";
import { readBody } from "../shared/states/useRead";
import ReadFailed from "../shared/ReadFailed";
type KeyMeta = {
  id: string;
  keyType: "bitlocker_recovery_password" | "filevault_personal_recovery_key";
  volumeMount: string | null;
  protectorId: string | null;
  status: "active" | "superseded";
  escrowedAt: string;
  supersededAt: string | null;
};
type AccessEvent = {
  id: string;
  keyId: string;
  userEmail: string;
  userName?: string | null;
  action: string;
  createdAt: string;
};
type PanelData = {
  device: {
    id: string;
    hostname: string;
    os: string;
  };
  keys: KeyMeta[];
  accessHistory: AccessEvent[];
};
function fmt(value: string | null, notReported: string, timezone?: string): string {
  return formatUserDateTime(
    value,
    timezone ? { timeZone: timezone, fallback: notReported } : { fallback: notReported },
  );
}
type RecoveryKeysPanelProps = { deviceId: string; timezone?: string };
/** One panel per device: keys, revealed keys and failures of another device never stay on screen. */
export default function RecoveryKeysPanel(props: RecoveryKeysPanelProps) {
  const { t } = useTranslation("security");
  return (
    <StateRegion label={t("securityRecoveryKeysPanel.recoveryKeys")}>
      <DeviceRecoveryKeys key={props.deviceId} {...props} />
    </StateRegion>
  );
}
const EMPTY_ROTATE_FORM = { username: "", password: "", currentRecoveryKey: "" };
function DeviceRecoveryKeys({ deviceId, timezone }: RecoveryKeysPanelProps) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation("security");
  const { can } = usePermissions();
  const canExecute = can("devices", "execute");
  const rotateTitleId = useId();
  const [data, setData] = useState<PanelData | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<LoadError | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [busyKeyId, setBusyKeyId] = useState<string | null>(null);
  const [rotateOpen, setRotateOpen] = useState(false);
  const [rotateForm, setRotateForm] = useState(EMPTY_ROTATE_FORM);
  const [rotating, setRotating] = useState(false);
  const [rotateVolume, setRotateVolume] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const keyTypeLabels: Record<KeyMeta["keyType"], string> = {
    bitlocker_recovery_password: t("securityRecoveryKeysPanel.bitlocker"),
    filevault_personal_recovery_key: t("securityRecoveryKeysPanel.filevault"),
  };
  // Windows volumes that hold an active escrowed key: the rotate target choices.
  const escrowedVolumes = Array.from(
    new Set(
      (data?.keys ?? [])
        .filter((k) => k.status === "active" && k.volumeMount)
        .map((k) => k.volumeMount as string),
    ),
  );
  const volumeChoice = escrowedVolumes.includes(rotateVolume)
    ? rotateVolume
    : (escrowedVolumes[0] ?? "");
  const accessActionLabel = (action: string) =>
    action === "revealed" ? t("securityRecoveryKeysPanel.accessRevealed") : action;
  const fetchKeys = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await fetchWithAuth(
        `/security/encryption/devices/${deviceId}/recovery-keys`,
        { signal: controller.signal },
      );
      const json = await readBody<{ data?: PanelData | null }>(res);
      if (controller.signal.aborted) return;
      if (!json.data) throw new Error("Unexpected recovery keys response");
      setData(json.data);
      setFailure(null);
    } catch (err) {
      if (controller.signal.aborted) return;
      const next = loadErrorFromThrown(err);
      // Null: the session ended and the auth redirect takes over.
      if (!next) return;
      // Recovery keys are one of the most tightly gated reads in the product: a
      // refusal is an ordinary outcome, and nothing read before it stays. (#2472)
      if (next.kind === "forbidden") setData(null);
      setFailure(next);
    }
    setLoading(false);
  }, [deviceId]);
  useEffect(() => {
    fetchKeys();
    return () => abortRef.current?.abort();
  }, [fetchKeys]);
  const secondFactor = useSecondFactorStepUp();
  const revealKey = async (keyId: string) => {
    setBusyKeyId(keyId);
    try {
      // The server may ask for a second factor; the prompt mints a grant for
      // this key and the reveal is resubmitted with it.
      const outcome = await secondFactor.run((secondFactorGrant) =>
        runAction<string>({
          request: () =>
            fetchWithAuth(
              `/security/encryption/devices/${deviceId}/recovery-keys/${keyId}/reveal`,
              secondFactorGrant
                ? { method: "POST", body: JSON.stringify({ secondFactorGrant }) }
                : { method: "POST" },
            ),
          errorFallback: t("securityRecoveryKeysPanel.failedToRevealRecoveryKey"),
          suppressErrorToast: suppressSecondFactorStepUpToast,
          parseSuccess: (body) =>
            (
              body as {
                data: {
                  recoveryKey: string;
                };
              }
            ).data.recoveryKey,
        }),
      );
      if (!outcome.confirmed) return;
      const key = outcome.value;
      setRevealed((prev) => ({ ...prev, [keyId]: key }));
      fetchKeys(); // refresh access history with this reveal
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError))
        handleActionError(
          err,
          t("securityRecoveryKeysPanel.failedToRevealRecoveryKey"),
        );
    } finally {
      setBusyKeyId(null);
    }
  };
  const rotate = async () => {
    const os = data?.device.os ?? "";
    setRotating(true);
    try {
      const body =
        os === "macos"
          ? {
              username: rotateForm.username || undefined,
              password: rotateForm.password || undefined,
              currentRecoveryKey: rotateForm.currentRecoveryKey || undefined,
            }
          : { volumeMount: volumeChoice || undefined };
      await runAction({
        request: () =>
          fetchWithAuth(
            `/security/encryption/devices/${deviceId}/recovery-keys/rotate`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            },
          ),
        errorFallback: t("securityRecoveryKeysPanel.failedToQueueKeyRotation"),
        successMessage: t(
          "securityRecoveryKeysPanel.keyRotationQueuedTheNewKeyWill",
        ),
      });
      closeRotate();
      fetchKeys();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError))
        handleActionError(
          err,
          t("securityRecoveryKeysPanel.failedToQueueKeyRotation"),
        );
    } finally {
      setRotating(false);
    }
  };
  const collectNow = async () => {
    try {
      await runAction({
        request: () =>
          fetchWithAuth(
            `/security/encryption/devices/${deviceId}/recovery-keys/collect`,
            { method: "POST" },
          ),
        errorFallback: t(
          "securityRecoveryKeysPanel.failedToQueueKeyCollection",
        ),
        successMessage: t("securityRecoveryKeysPanel.keyCollectionQueued"),
      });
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError))
        handleActionError(
          err,
          t("securityRecoveryKeysPanel.failedToQueueKeyCollection"),
        );
    }
  };
  const closeRotate = () => {
    setRotateOpen(false);
    setRotateForm(EMPTY_ROTATE_FORM);
  };
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: rotateOpen && data !== null && Object.values(rotateForm).some((value) => value !== ""),
    busy: rotating,
    onClose: closeRotate,
  });
  if (loading) {
    return (
      <div role="status" data-state-loading="" className="flex items-center justify-center py-8">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }
  // Not an error state: this tech simply may not read recovery keys. A retry
  // would hit the same gate, so show the denial instead of a red failure. (#2472)
  if (failure?.kind === "forbidden") {
    return <AccessDenied testId="recovery-keys-denied" />;
  }
  if (failure && !data) {
    return (
      <LoadErrorState
        error={failure}
        title={t("securityRecoveryKeysPanel.loadFailed")}
        onRetry={() => {
          setLoading(true);
          setFailure(null);
          void fetchKeys();
        }}
        testId="recovery-keys-error"
      />
    );
  }
  const os = data?.device.os ?? "";
  // Both routes ask for the right to run things on the device.
  const canRotate = canExecute && (os === "windows" || os === "macos");
  const canCollect = canExecute && os === "windows";
  // The server rotates the key of a volume it holds one for.
  const nothingToRotate = os === "windows" && escrowedVolumes.length === 0;
  const credentialsMissing =
    os === "macos" && !((rotateForm.username && rotateForm.password) || rotateForm.currentRecoveryKey);
  return (
    <div className="space-y-4" data-testid="recovery-keys-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="flex items-center gap-2 text-sm font-semibold">
          <KeyRound className="h-4 w-4" />
          {t("securityRecoveryKeysPanel.recoveryKeys")}
        </h4>
        <div className="flex flex-wrap gap-2">
          {canCollect && (
            <button
              type="button"
              onClick={collectNow}
              data-testid="recovery-collect"
              className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted/40"
            >
              <RefreshCw className="h-3 w-3" />
              {t("securityRecoveryKeysPanel.collectNow")}
            </button>
          )}
          {canRotate && (
            <button
              type="button"
              onClick={() => setRotateOpen(true)}
              disabled={nothingToRotate}
              aria-describedby={nothingToRotate ? "recovery-rotate-blocked" : undefined}
              data-testid="recovery-rotate-open"
              className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted/40 disabled:opacity-50"
            >
              <RotateCcw className="h-3 w-3" />
              {t("securityRecoveryKeysPanel.rotateKey")}
            </button>
          )}
        </div>
      </div>

      {canRotate && nothingToRotate && (
        <p id="recovery-rotate-blocked" className="text-xs text-muted-foreground">
          {t("securityRecoveryKeysPanel.rotateNeedsEscrowedKey")}
        </p>
      )}

      {secondFactor.prompt}

      {/* The keys stay: one of them may have been revealed a moment ago. */}
      {failure && (
        <ReadFailed
          variant="warning"
          message={t("securityRecoveryKeysPanel.refreshFailed")}
          onRetry={fetchKeys}
          testId="recovery-keys-refresh-failed"
          retryTestId="recovery-keys-refresh-retry"
        />
      )}

      {(data?.keys.length ?? 0) === 0 ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid="recovery-keys-empty"
        >
          {t("securityRecoveryKeysPanel.noRecoveryKeysEscrowed")}
          {os === "macos" &&
            t("securityRecoveryKeysPanel.filevaultKeysCanOnlyBeCapturedBy")}
          {os === "linux" &&
            t("securityRecoveryKeysPanel.recoveryKeyEscrowIsNotSupportedOn")}
        </p>
      ) : (
        <div className="space-y-2">
          {data!.keys.map((k) => (
            <div
              key={k.id}
              data-testid={`recovery-key-${k.id}`}
              className="rounded-md border p-3"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="text-sm">
                  <span className="font-medium">
                    {keyTypeLabels[k.keyType]}
                  </span>
                  {k.volumeMount && (
                    <span className="ml-2 text-muted-foreground">
                      {k.volumeMount}
                    </span>
                  )}
                  <span
                    className={cn(
                      "ml-2 inline-flex rounded-full border px-2 py-0.5 text-xs",
                      k.status === "active"
                        ? CHIP_TONE.success
                        : CHIP_TONE.neutral,
                    )}
                  >
                    {k.status === "active"
                      ? t("securityRecoveryKeysPanel.statusActive")
                      : t("securityRecoveryKeysPanel.statusSuperseded")}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span>
                    {t("securityRecoveryKeysPanel.escrowed", {
                      time: fmt(k.escrowedAt, t("securityDeviceList.notReported"), timezone),
                    })}
                  </span>
                  {revealed[k.id] ? (
                    <button
                      type="button"
                      data-testid={`recovery-key-copy-${k.id}`}
                      onClick={() =>
                        navigator.clipboard.writeText(revealed[k.id])
                      }
                      className="inline-flex items-center gap-1 rounded-md border px-2 py-1 hover:bg-muted/40"
                    >
                      <Copy className="h-3 w-3" />
                      {t("securityRecoveryKeysPanel.copy")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-testid={`recovery-key-reveal-${k.id}`}
                      disabled={busyKeyId === k.id}
                      onClick={() => revealKey(k.id)}
                      className="inline-flex items-center gap-1 rounded-md border px-2 py-1 hover:bg-muted/40 disabled:opacity-50"
                    >
                      {busyKeyId === k.id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Eye className="h-3 w-3" />
                      )}
                      {t("securityRecoveryKeysPanel.reveal")}
                    </button>
                  )}
                </div>
              </div>
              {revealed[k.id] && (
                <div className="mt-2 rounded bg-muted/40 p-2">
                  <code
                    className="break-all font-mono text-sm"
                    data-testid={`recovery-key-value-${k.id}`}
                  >
                    {revealed[k.id]}
                  </code>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t(
                      "securityRecoveryKeysPanel.thisAccessHasBeenRecordedInThe",
                    )}
                  </p>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {(data?.accessHistory.length ?? 0) > 0 && (
        <div>
          <h5 className="mb-1 text-xs font-semibold uppercase text-muted-foreground">
            {t("securityRecoveryKeysPanel.recentAccess")}
          </h5>
          <ul
            className="space-y-1 text-xs text-muted-foreground"
            data-testid="recovery-access-list"
          >
            {data!.accessHistory.map((event) => (
              <li key={event.id} data-testid={`recovery-access-${event.id}`}>
                {event.userName || event.userEmail}{" "}
                {accessActionLabel(event.action)} ·{" "}
                {fmt(event.createdAt, t("securityDeviceList.notReported"), timezone)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {rotateOpen && (
        <Dialog
          open
          onClose={requestClose}
          title={t("securityRecoveryKeysPanel.rotateRecoveryKey")}
          labelledBy={rotateTitleId}
          maxWidth="md"
          className="p-5"
        >
          <div data-testid="recovery-rotate-dialog">
            <h2 id={rotateTitleId} className="text-sm font-semibold">
              {t("securityRecoveryKeysPanel.rotateRecoveryKey")}
            </h2>
            <p className="text-sm">{data?.device.hostname}</p>
            {os === "macos" ? (
              <>
                <p className="mt-2 text-sm text-muted-foreground">
                  {t(
                    "securityRecoveryKeysPanel.macosOnlyRevealsTheFileVaultPersonalRecovery",
                  )}
                </p>
                <div className="mt-3 space-y-2">
                  <label className="block text-sm">
                    <span className="mb-1 block text-xs text-muted-foreground">
                      {t("securityRecoveryKeysPanel.filevaultUsername")}
                    </span>
                  <input
                    autoComplete="off"
                    type="text"
                    value={rotateForm.username}
                    onChange={(e) =>
                      setRotateForm((f) => ({ ...f, username: e.target.value }))
                    }
                    className="h-9 w-full rounded-md border bg-background px-3 text-sm"
                  />
                  </label>
                  <label className="block text-sm">
                    <span className="mb-1 block text-xs text-muted-foreground">
                      {t("securityRecoveryKeysPanel.password")}
                    </span>
                  <input
                    autoComplete="new-password"
                    type="password"
                    value={rotateForm.password}
                    onChange={(e) =>
                      setRotateForm((f) => ({ ...f, password: e.target.value }))
                    }
                    className="h-9 w-full rounded-md border bg-background px-3 text-sm"
                  />
                  </label>
                  <p className="text-center text-xs text-muted-foreground">
                    {t("securityRecoveryKeysPanel.or")}
                  </p>
                  <label className="block text-sm">
                    <span className="mb-1 block text-xs text-muted-foreground">
                      {t("securityRecoveryKeysPanel.currentRecoveryKey")}
                    </span>
                  <input
                    autoComplete="off"
                    type="text"
                    value={rotateForm.currentRecoveryKey}
                    onChange={(e) =>
                      setRotateForm((f) => ({
                        ...f,
                        currentRecoveryKey: e.target.value,
                      }))
                    }
                    className="h-9 w-full rounded-md border bg-background px-3 text-sm"
                  />
                  </label>
                </div>
              </>
            ) : (
              <>
                <p className="mt-2 text-sm text-muted-foreground">
                  {t(
                    "securityRecoveryKeysPanel.aNewBitLockerRecoveryPasswordWillBe",
                  )}
                </p>
                {escrowedVolumes.length > 0 && (
                  <label className="mt-3 block text-sm">
                    <span className="mb-1 block text-xs text-muted-foreground">
                      {t("securityRecoveryKeysPanel.rotateVolume")}
                    </span>
                    <select
                      value={volumeChoice}
                      onChange={(e) => setRotateVolume(e.target.value)}
                      data-testid="recovery-rotate-volume"
                      className="h-9 w-full rounded-md border bg-background px-3 text-sm"
                    >
                      {escrowedVolumes.map((v) => (
                        <option key={v} value={v}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </>
            )}
            {credentialsMissing && (
              <p id="recovery-rotate-needs" className="mt-3 text-xs text-muted-foreground">
                {t("securityRecoveryKeysPanel.rotateNeedsCredentials")}
              </p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={rotating}
                data-testid="recovery-rotate-cancel"
                onClick={requestClose}
                className="rounded-md border px-3 py-1.5 text-sm"
              >
                {t("securityRecoveryKeysPanel.cancel")}
              </button>
              <button
                type="button"
                data-testid="recovery-rotate-confirm"
                disabled={rotating || (os === "windows" && !volumeChoice) || credentialsMissing}
                aria-describedby={credentialsMissing ? "recovery-rotate-needs" : undefined}
                onClick={rotate}
                className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
              >
                {rotating ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  t("securityRecoveryKeysPanel.rotate")
                )}
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {discardDialog}
    </div>
  );
}
