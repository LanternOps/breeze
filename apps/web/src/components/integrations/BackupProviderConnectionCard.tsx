import { useEffect, useState } from "react";
import { Activity, AlertTriangle, CheckCircle2, Eye, EyeOff, KeyRound, Loader2, PowerOff, RefreshCw, Save, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { fetchWithAuth } from "../../stores/auth";
import { CHIP_TONE } from "../shared/chipTones";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { MissingValue } from "../shared/states/MissingValue";
import { showToast } from "../shared/Toast";
import MaturityBadge from "../shared/MaturityBadge";
import { ActionError, handleActionError, runAction } from "@/lib/runAction";
import { formatRelativeTime } from "@/lib/dateTimeFormat";
import { getBackupProviderForm, rotationCredentials, valuesAfterRotation, type BackupCredentialField } from "./backupProviderForms";
import "@/lib/i18n";
import PermissionFieldset, { useMayChange } from "../settings/PermissionFieldset";
import { useUnsavedForm } from "../settings/unsavedForms";

export type BackupProviderConnection = {
  id: string;
  provider: string;
  name: string;
  baseUrl: string;
  vendorRootName: string | null;
  isActive: boolean;
  status: "connected" | "error" | "reauth_required";
  syncIntervalMinutes: number;
  showProviderNameInPortal: boolean;
  lastSyncAt: string | null;
  lastSyncStatus: "running" | "success" | "partial" | "error" | null;
  lastSyncError: string | null;
  lastSyncCustomers: number | null;
  lastSyncUnmappedCustomers: number | null;
  lastSyncDevices: number | null;
  lastSyncUnmappedDevices: number | null;
  lastSyncLinkedDevices: number | null;
  lastSyncAmbiguousDevices: number | null;
  hasCredentials: boolean;
};

export type BackupProviderTestResult = {
  success: boolean;
  message?: string;
  error?: string;
  rootName?: string;
  customerCount?: number;
};

/**
 * Copied from SecurityIntegration.tsx:76-119 rather than imported: that one is
 * file-local and typed against Huntress' own row shape. A shared badge would
 * have to satisfy two value domains for no gain.
 *
 * What stops the next sync comes before how the last one ended.
 */
function syncStatusBadge(connection: BackupProviderConnection, t: (key: string) => string) {
  if (!connection.isActive) {
    return (
      <span data-testid="backup-connection-badge-inactive" className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.neutral}`}>
        <PowerOff className="h-3.5 w-3.5" /> {t("common:states.inactive")}
      </span>
    );
  }
  if (connection.status === "reauth_required") {
    return (
      <span data-testid="backup-connection-badge-reauth" className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.warning}`}>
        <KeyRound className="h-3.5 w-3.5" /> {t("backupProviders.reauthRequired")}
      </span>
    );
  }
  if (connection.status === "error" || connection.lastSyncStatus === "error") {
    return (
      <span data-testid="backup-connection-badge-error" className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.danger}`}>
        <AlertTriangle className="h-3.5 w-3.5" /> {t("common:states.error")}
      </span>
    );
  }
  if (connection.lastSyncStatus === "success" || connection.lastSyncStatus === "partial") {
    return (
      <span data-testid="backup-connection-badge-active" className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.success}`}>
        <CheckCircle2 className="h-3.5 w-3.5" /> {t("common:states.active")}
      </span>
    );
  }
  if (connection.lastSyncStatus === "running") {
    return (
      <span data-testid="backup-connection-badge-syncing" className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.warning}`}>
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t("common:states.processing")}
      </span>
    );
  }
  return (
    <span data-testid="backup-connection-badge-pending" className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.neutral}`}>
      <Activity className="h-3.5 w-3.5" /> {t("common:states.pending")}
    </span>
  );
}

function Counter({ testId, label, value }: { testId: string; label: string; value: number | null }) {
  // Label and number are SEPARATE elements on purpose: extractionQuality.test.ts
  // bans `{t('k')}{expr}` adjacency, and a `{{count}}` interpolation would pull
  // the whole key into keyUsage's plural contract.
  return (
    <div data-testid={testId} className="rounded-md border bg-muted/20 px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm font-semibold text-foreground">{value ?? <MissingValue reason="notReported" />}</dd>
    </div>
  );
}

/** One credential input, shared by the create form and the rotate form. */
export function BackupCredentialInput({
  field,
  testIdPrefix,
  value,
  onChange,
  required,
  revealed,
  onToggleReveal,
}: {
  field: BackupCredentialField;
  testIdPrefix: "backup-add" | "backup-connection";
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  revealed: boolean;
  onToggleReveal: () => void;
}) {
  const { t } = useTranslation("integrations");
  const testId = `${testIdPrefix}-${field.testIdSuffix}`;
  const inputClass = "h-9 w-full rounded-md border bg-background px-2 text-sm";
  return (
    <label className="text-sm">
      <span className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ field.labelKey)}</span>
      {field.input === "revealable_secret" ? (
        <div className="mt-1 flex items-center gap-1">
          <input data-testid={testId} type={revealed ? "text" : "password"} autoComplete="new-password" required={required} value={value} onChange={(e) => onChange(e.target.value)} className={inputClass} />
          <button
            type="button"
            data-testid={`${testId}-toggle`}
            aria-label={revealed ? t("backupProviders.hidePassword") : t("backupProviders.showPassword")}
            onClick={onToggleReveal}
            className="rounded-md border px-2 py-1.5"
          >
            {revealed ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        </div>
      ) : field.input === "secret" ? (
        <input data-testid={testId} type="password" autoComplete="new-password" required={required} value={value} onChange={(e) => onChange(e.target.value)} className={`mt-1 ${inputClass}`} />
      ) : (
        <input data-testid={testId} autoComplete={field.autoComplete} required={required} value={value} onChange={(e) => onChange(e.target.value)} className={`mt-1 ${inputClass}`} />
      )}
    </label>
  );
}

export default function BackupProviderConnectionCard({
  connection,
  onChanged,
  onTestResult,
}: {
  connection: BackupProviderConnection;
  onChanged: () => void;
  onTestResult: (result: BackupProviderTestResult) => void;
}) {
  const { t } = useTranslation("integrations");
  const mayChange = useMayChange("organizations", "write", { partnerWide: true });
  const form = getBackupProviderForm(connection.provider);
  const isSaas = form.inventory === "saas";
  const [name, setName] = useState(connection.name);
  const [isActive, setIsActive] = useState(connection.isActive);
  const [showInPortal, setShowInPortal] = useState(connection.showProviderNameInPortal);
  // The card stays open while the list is read again. A field nobody touched
  // follows the stored value, or a save would write an old one back.
  const [stored, setStored] = useState<Pick<BackupProviderConnection, "name" | "isActive" | "showProviderNameInPortal">>(connection);
  useEffect(() => {
    setStored(connection);
    setName((v) => (v === stored.name ? connection.name : v));
    setIsActive((v) => (v === stored.isActive ? connection.isActive : v));
    setShowInPortal((v) => (v === stored.showProviderNameInPortal ? connection.showProviderNameInPortal : v));
  }, [connection]);
  const [editingCredentials, setEditingCredentials] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  // What the credential fields open with.
  const [keptValues, setKeptValues] = useState<Record<string, string>>({});
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState<null | "test" | "sync" | "save" | "delete">(null);

  const [confirmingDelete, setConfirmingDelete] = useState(false);

  useUnsavedForm(
    name !== stored.name || isActive !== stored.isActive || showInPortal !== stored.showProviderNameInPortal
      || (editingCredentials && form.fields.some(({ key }) => (values[key] ?? "") !== (keptValues[key] ?? ""))),
  );

  const rotation = editingCredentials ? rotationCredentials(form, values) : null;
  const incompleteCredentials = rotation !== null && "incomplete" in rotation;

  const handleTest = async () => {
    setBusy("test");
    try {
      // The route answers HTTP 200 with {success:false} on a rejected
      // credential; runAction treats that as a failure and toasts it. The modal
      // still opens in BOTH branches — it carries the provider's own message,
      // which a toast alone truncates the context of (PsaConnectionsPage.tsx:235).
      const result = await runAction<BackupProviderTestResult>({
        request: () => fetchWithAuth(`/backup/providers/connections/${connection.id}/test`, { method: "POST" }),
        errorFallback: t("backupProviders.errorTest"),
      });
      onTestResult(result);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: "error", message: t("backupProviders.errorTest") });
      const body = err instanceof ActionError ? (err.body as BackupProviderTestResult | undefined) : undefined;
      onTestResult({ success: false, error: body?.error ?? (err instanceof Error ? err.message : t("backupProviders.errorTest")) });
    } finally {
      // D9: the API persists the outcome (status, possibly reauth_required)
      // right away. Refetch so the badge/reauth banner reflect it immediately
      // instead of only after a page reload.
      onChanged();
      setBusy(null);
    }
  };

  const handleSync = async () => {
    setBusy("sync");
    try {
      await runAction({
        request: () => fetchWithAuth(`/backup/providers/connections/${connection.id}/sync`, { method: "POST" }),
        errorFallback: t("backupProviders.errorSync"),
        successMessage: t("backupProviders.syncQueuedToast"),
      });
      onChanged();
    } catch (err) {
      handleActionError(err, t("backupProviders.errorSync"));
    } finally {
      setBusy(null);
    }
  };

  const handleSave = async () => {
    if (incompleteCredentials) return;
    setBusy("save");
    const body: Record<string, unknown> = { name, isActive, showProviderNameInPortal: showInPortal };
    // Blank means "keep the stored secret" — never send an empty credentials
    // blob, which the API would re-encrypt over a working one.
    if (rotation !== null && "credentials" in rotation) body.credentials = rotation.credentials;
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/backup/providers/connections/${connection.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
        errorFallback: t("backupProviders.errorSave"),
        successMessage: t("backupProviders.savedToast"),
      });
      setStored({ name, isActive, showProviderNameInPortal: showInPortal });
      setEditingCredentials(false);
      setValues((current) => valuesAfterRotation(form, current));
      setKeptValues(valuesAfterRotation(form, values));
      setShowPassword(false);
      onChanged();
    } catch (err) {
      handleActionError(err, t("backupProviders.errorSave"));
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = async () => {
    setConfirmingDelete(false);
    setBusy("delete");
    try {
      await runAction({
        request: () => fetchWithAuth(`/backup/providers/connections/${connection.id}`, { method: "DELETE" }),
        errorFallback: t("backupProviders.errorDelete"),
        successMessage: t("backupProviders.deletedToast"),
      });
      onChanged();
    } catch (err) {
      handleActionError(err, t("backupProviders.errorDelete"));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div data-testid={`backup-connection-${connection.id}`} className="rounded-lg border bg-card p-5 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-foreground">{connection.name}</h3>
          <p data-testid="backup-connection-provider" className="text-sm text-muted-foreground">{t(/* i18n-dynamic */ `backupProviders.${connection.provider}`, { defaultValue: connection.provider })}{form.maturityFeature && <MaturityBadge feature={form.maturityFeature} className="ml-2 align-middle" />}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {connection.lastSyncAt
              ? t("backupProviders.lastSync", { relative: formatRelativeTime(connection.lastSyncAt) })
              : t("backupProviders.neverSynced")}
          </p>
        </div>
        {syncStatusBadge(connection, t)}
      </div>

      {connection.status === "reauth_required" && (
        <div className={`mt-4 rounded-md border p-3 text-sm ${CHIP_TONE.warning}`}>
          <p className="font-medium">{t("backupProviders.reauthRequired")}</p>
          <button
            type="button"
            data-testid="backup-connection-reauth"
            disabled={!mayChange}
            onClick={() => setEditingCredentials(true)}
            className="mt-2 rounded-md border border-warning/40 bg-background px-3 py-1.5 text-xs font-medium text-warning-ink"
          >
            {t("backupProviders.reenterCredentials")}
          </button>
        </div>
      )}

      {connection.lastSyncError && (
        <div data-testid="backup-connection-sync-error" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          <p className="font-medium">{t("backupProviders.syncErrorTitle")}</p>
          <p className="mt-1 break-words">{connection.lastSyncError}</p>
        </div>
      )}

      <dl className={`mt-4 grid grid-cols-2 gap-2 ${isSaas ? "sm:grid-cols-3" : "sm:grid-cols-5"}`}>
        <Counter testId="backup-connection-customers" label={t("backupProviders.customers")} value={connection.lastSyncCustomers} />
        <Counter testId="backup-connection-devices" label={t(/* i18n-dynamic */ isSaas ? "backupProviders.workloads" : "backupProviders.devices")} value={connection.lastSyncDevices} />
        {!isSaas && (<Counter testId="backup-connection-linked" label={t("backupProviders.linked")} value={connection.lastSyncLinkedDevices} />)}
        <Counter testId="backup-connection-unmapped-devices" label={t(/* i18n-dynamic */ isSaas ? "backupProviders.unmappedWorkloads" : "backupProviders.unmappedDevices")} value={connection.lastSyncUnmappedDevices} />
        {!isSaas && (<Counter testId="backup-connection-ambiguous" label={t("backupProviders.ambiguous")} value={connection.lastSyncAmbiguousDevices} />)}
      </dl>

      <PermissionFieldset allowed={mayChange} note={false}>
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          <span className="text-xs text-muted-foreground">{t("common:labels.name")}</span>
          <input
            data-testid="backup-connection-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
          />
        </label>
        <div className="flex flex-col justify-end gap-2">
          <label className="flex items-center gap-2 text-sm">
            <input data-testid="backup-connection-active" type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
            <span>{t("common:states.active")}</span>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input data-testid="backup-connection-portal-toggle" type="checkbox" checked={showInPortal} onChange={(e) => setShowInPortal(e.target.checked)} />
            <span>{t("backupProviders.portalLabelToggle")}</span>
          </label>
          <p className="text-xs text-muted-foreground">{t("backupProviders.portalLabelHelp")}</p>
        </div>
      </div>

      {editingCredentials && (
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          {form.fields.map((field) => (
            <BackupCredentialInput
              key={field.key}
              field={field}
              testIdPrefix="backup-connection"
              value={values[field.key] ?? ""}
              onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
              revealed={showPassword}
              onToggleReveal={() => setShowPassword((v) => !v)}
            />
          ))}
          {form.reentryHelpKey && <p className="text-xs text-muted-foreground sm:col-span-3">{t(/* i18n-dynamic */ form.reentryHelpKey)}</p>}
        </div>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" data-testid="backup-connection-test" disabled={busy !== null} onClick={() => void handleTest()} className="inline-flex items-center gap-2 rounded-md border bg-card px-3 py-1.5 text-sm font-medium disabled:opacity-50">
          {busy === "test" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Activity className="h-4 w-4" />}
          {t("backupProviders.test")}
        </button>
        <button type="button" data-testid="backup-connection-sync" disabled={busy !== null} onClick={() => void handleSync()} className="inline-flex items-center gap-2 rounded-md border bg-card px-3 py-1.5 text-sm font-medium disabled:opacity-50">
          <RefreshCw className="h-4 w-4" /> {t("backupProviders.syncNow")}
        </button>
        {!editingCredentials && connection.status !== "reauth_required" && (
          <button type="button" data-testid="backup-connection-rotate" disabled={busy !== null} onClick={() => setEditingCredentials(true)} className="inline-flex items-center gap-2 rounded-md border bg-card px-3 py-1.5 text-sm font-medium disabled:opacity-50">
            {t("backupProviders.reenterCredentials")}
          </button>
        )}
        {editingCredentials && connection.status !== "reauth_required" && (
          <button type="button" data-testid="backup-connection-rotate-cancel" disabled={busy !== null} onClick={() => { setEditingCredentials(false); setValues({}); setKeptValues({}); setShowPassword(false); }} className="inline-flex items-center gap-2 rounded-md border bg-card px-3 py-1.5 text-sm font-medium disabled:opacity-50">
            {t("common:actions.cancel")}
          </button>
        )}
        <button type="button" data-testid="backup-connection-save" disabled={busy !== null || incompleteCredentials} onClick={() => void handleSave()} className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
          <Save className="h-4 w-4" /> {t("common:actions.save")}
        </button>
        <button type="button" data-testid="backup-connection-delete" disabled={busy !== null} onClick={() => setConfirmingDelete(true)} className="ml-auto inline-flex items-center gap-2 rounded-md border border-destructive/40 px-3 py-1.5 text-sm font-medium text-destructive disabled:opacity-50">
          <Trash2 className="h-4 w-4" /> {t("common:actions.delete")}
        </button>
      </div>
      </PermissionFieldset>

      <ConfirmDialog
        open={confirmingDelete}
        onClose={() => setConfirmingDelete(false)}
        onConfirm={() => void handleDelete()}
        title={t("backupProviders.deleteTitle")}
        message={t(/* i18n-dynamic */ isSaas ? "backupProviders.deleteWorkloadsConfirm" : "backupProviders.deleteConfirm", { name: connection.name })}
        confirmLabel={t("common:actions.delete")}
        confirmTestId="backup-connection-delete-confirm"
        dialogTestId="backup-connection-delete-dialog"
      />
    </div>
  );
}
