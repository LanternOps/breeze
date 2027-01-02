import { useCallback, useEffect, useRef, useState } from "react";
import { HardDrive, Loader2, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useJwtClaims } from "../../lib/authScope";
import { fetchWithAuth } from "../../stores/auth";
import { handleActionError, runAction } from "@/lib/runAction";
import BackupProviderConnectionCard, {
  BackupCredentialInput,
  type BackupProviderConnection,
  type BackupProviderTestResult,
} from "./BackupProviderConnectionCard";
import BackupProviderCustomerMapping, { type BackupProviderCustomer } from "./BackupProviderCustomerMapping";
import { BACKUP_PROVIDER_FORMS, canSubmitCreate, createCredentials, getBackupProviderForm } from "./backupProviderForms";
import { Dialog } from "../shared/Dialog";
import { ErrorState } from "../shared/states/ErrorState";
import { StateRegion } from "../shared/states/StateRegion";
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from "../shared/states/loadError";
import "@/lib/i18n";
import { ReadOnlyNote, useMayChange } from "../settings/PermissionFieldset";

const emptyForm = { provider: "cove", name: "", baseUrl: "", showInPortal: false, values: {} as Record<string, string> };

export default function BackupProvidersIntegration() {
  const { t } = useTranslation("integrations");
  const mayChange = useMayChange("organizations", "write", { partnerWide: true });
  // The connection/customer routes are requireScope('partner','system'). Gate on
  // the JWT scope — never on useOrgStore().partners.length, which is empty for
  // real partner users (the known anti-pattern called out in IntegrationsPage).
  const jwt = useJwtClaims();
  const isOrgScoped = jwt.status === "resolved" && jwt.claims.scope === "organization";

  const [connections, setConnections] = useState<BackupProviderConnection[]>([]);
  const [customers, setCustomers] = useState<Record<string, BackupProviderCustomer[]>>({});
  const [customerErrors, setCustomerErrors] = useState<Record<string, LoadError | null>>({});
  const [retrying, setRetrying] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<(BackupProviderTestResult & { provider: string }) | null>(null);

  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const providerForm = getBackupProviderForm(form.provider);
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const loadSeq = useRef(0);
  const customerSeq = useRef<Record<string, number>>({});

  // A failed read is never an empty list: an empty grid reads as "nothing to
  // map", a false all-clear.
  const loadCustomers = useCallback(async (connectionId: string) => {
    const seq = (customerSeq.current[connectionId] ?? 0) + 1;
    customerSeq.current[connectionId] = seq;
    const isNewest = () => customerSeq.current[connectionId] === seq;
    setRetrying((r) => ({ ...r, [connectionId]: true }));
    let error: LoadError | null = null;
    try {
      const res = await fetchWithAuth(`/backup/providers/connections/${connectionId}/customers`);
      const body = await res.json().catch(() => null);
      if (!isNewest()) return;
      if (res.ok && Array.isArray(body?.data)) {
        setCustomers((c) => ({ ...c, [connectionId]: body.data }));
      } else {
        error = loadErrorFromStatus(res.ok ? 500 : res.status, body);
      }
    } catch (err) {
      console.error("[BackupProvidersIntegration] customers:", err);
      error = loadErrorFromThrown(err);
    }
    if (!isNewest()) return;
    setCustomerErrors((e) => ({ ...e, [connectionId]: error }));
    setRetrying((r) => ({ ...r, [connectionId]: false }));
  }, []);

  // The spinner is for the first read only (`loading` starts true): a later one
  // keeps the cards mounted, and with them what was typed into them.
  const load = useCallback(async () => {
    if (isOrgScoped) return;
    const seq = ++loadSeq.current;
    try {
      const response = await fetchWithAuth("/backup/providers/connections");
      if (!response.ok) throw new Error(`${response.status}`);
      const payload = await response.json();
      if (seq !== loadSeq.current) return;
      const rows: BackupProviderConnection[] = Array.isArray(payload?.data) ? payload.data : [];
      setConnections(rows);
      setLoadError(null);

      // Each connection answers for itself: one that fails keeps its own error.
      await Promise.all(rows.map((row) => loadCustomers(row.id)));
    } catch (err) {
      if (seq !== loadSeq.current) return;
      console.error("[BackupProvidersIntegration] load:", err);
      // Never fall through to the empty state: "no provider connected" and
      // "we could not ask" are different facts, and only one of them is an
      // all-clear.
      setLoadError(t("backupProviders.errorLoad"));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [isOrgScoped, loadCustomers, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async () => {
    setSubmitting(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth("/backup/providers/connections", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              provider: form.provider,
              ...(providerForm.baseUrl ? { baseUrl: form.baseUrl.trim() } : {}),
              name: form.name.trim(),
              showProviderNameInPortal: form.showInPortal,
              credentials: createCredentials(providerForm, form.values),
            }),
          }),
        errorFallback: t("backupProviders.errorSave"),
        successMessage: t("backupProviders.savedToast"),
      });
      setAdding(false);
      setForm(emptyForm);
      await load();
    } catch (err) {
      handleActionError(err, t("backupProviders.errorSave"));
    } finally {
      setSubmitting(false);
    }
  };

  if (isOrgScoped) {
    return (
      <p data-testid="backup-providers-org-scope" className="py-12 text-center text-sm text-muted-foreground">
        {t("backupProviders.partnerOnly")}
      </p>
    );
  }

  const testTitle = testResult?.success ? t("backupProviders.testSuccess") : t("backupProviders.testFailed");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-foreground">
            <HardDrive className="h-5 w-5" />
            {t("backupProviders.title")}
          </h2>
          <p className="text-sm text-muted-foreground">{t("backupProviders.subtitle")}</p>
        </div>
        {mayChange && <button
          type="button"
          data-testid="backup-providers-add"
          onClick={() => setAdding((v) => !v)}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground"
        >
          <Plus className="h-4 w-4" /> {t("backupProviders.addConnection")}
        </button>}
      </div>
      <ReadOnlyNote allowed={mayChange} className="" />

      {adding && (
        <div className="rounded-lg border bg-card p-5 shadow-xs">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm">
              <span className="text-xs text-muted-foreground">{t("backupProviders.providerLabel")}</span>
              <select data-testid="backup-add-provider" value={form.provider} onChange={(e) => setForm((f) => ({ ...f, provider: e.target.value, values: {} }))} className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm">
                {BACKUP_PROVIDER_FORMS.map((option) => (
                  <option key={option.provider} value={option.provider}>{t(/* i18n-dynamic */ option.labelKey)}</option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="text-xs text-muted-foreground">{t("backupProviders.nameLabel")}</span>
              <input
                data-testid="backup-add-name"
                value={form.name}
                placeholder={t(/* i18n-dynamic */ providerForm.namePlaceholderKey)}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
              />
            </label>
            {providerForm.fields.map((field) => (
              <BackupCredentialInput
                key={field.key}
                field={field}
                testIdPrefix="backup-add"
                value={form.values[field.key] ?? ""}
                onChange={(value) => setForm((f) => ({ ...f, values: { ...f.values, [field.key]: value } }))}
                // The Cove token has never carried the attribute; only plain masked secrets do.
                required={field.input === "secret" && field.requiredOnCreate}
                revealed={showPassword}
                onToggleReveal={() => setShowPassword((v) => !v)}
              />
            ))}
            {providerForm.baseUrl && (
              <label className="text-sm sm:col-span-2">
                <span className="text-xs text-muted-foreground">{t("backupProviders.baseUrlLabel")}</span>
                <input data-testid="backup-add-base-url" type="text" required placeholder={providerForm.baseUrl.placeholder} aria-describedby="backup-add-base-url-help" value={form.baseUrl} onChange={(e) => setForm((f) => ({ ...f, baseUrl: e.target.value }))} className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm" />
                <span id="backup-add-base-url-help" className="mt-1 block text-xs text-muted-foreground">{t(/* i18n-dynamic */ providerForm.baseUrl.helpKey)}</span>
              </label>
            )}
            <label className="flex items-end gap-2 text-sm">
              <input
                data-testid="backup-add-portal-toggle"
                type="checkbox"
                checked={form.showInPortal}
                onChange={(e) => setForm((f) => ({ ...f, showInPortal: e.target.checked }))}
              />
              <span>{t("backupProviders.portalLabelToggle")}</span>
            </label>
          </div>
          <p data-testid="backup-add-help" className="mt-3 rounded-md border border-dashed p-3 text-xs text-muted-foreground">
            {t(/* i18n-dynamic */ providerForm.helpKey)}
          </p>
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              data-testid="backup-add-submit"
              disabled={submitting || !form.name.trim() || !canSubmitCreate(providerForm, form.values) || (providerForm.baseUrl !== null && !form.baseUrl.trim())}
              onClick={() => void handleCreate()}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {t("common:actions.save")}
            </button>
            <button type="button" onClick={() => setAdding(false)} className="rounded-md border px-3 py-1.5 text-sm font-medium">
              {t("common:actions.cancel")}
            </button>
          </div>
        </div>
      )}

      {loadError && (
        <div data-testid="backup-providers-error" className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {loadError}
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> {t("common:states.loading")}
        </div>
      ) : !loadError && connections.length === 0 ? (
        <p data-testid="backup-providers-empty" className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
          {t("backupProviders.empty")}
        </p>
      ) : (
        connections.map((connection) => (
          <div key={connection.id}>
            <BackupProviderConnectionCard connection={connection} onChanged={() => void load()} onTestResult={(result) => setTestResult({ ...result, provider: connection.provider })} />
            <StateRegion label={connection.name}>
              {customerErrors[connection.id] ? (
                <ErrorState
                  size="sm"
                  testId={`backup-customers-error-${connection.id}`}
                  title={t("backupProviders.errorLoadCustomers")}
                  message={customerErrors[connection.id]?.message}
                  busy={retrying[connection.id]}
                  onRetry={customerErrors[connection.id]?.retryable ? () => void loadCustomers(connection.id) : undefined}
                />
              ) : customers[connection.id] ? (
                <BackupProviderCustomerMapping
                  connectionId={connection.id}
                  provider={connection.provider}
                  customers={customers[connection.id] ?? []}
                  onChanged={() => void load()}
                />
              ) : null}
            </StateRegion>
          </div>
        ))
      )}

      {testResult && (
        <Dialog open onClose={() => setTestResult(null)} title={testTitle} labelledBy="backup-test-modal-title" className="p-6">
          <div data-testid="backup-test-modal">
            <h3 id="backup-test-modal-title" className="text-lg font-semibold">{testTitle}</h3>
            {testResult.success ? (
              <div className="mt-4 rounded-md border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800">
                <p>{t("backupProviders.testSignedIn", { name: testResult.rootName ?? "" })}</p>
                <p className="mt-1">{t("backupProviders.testVisible", { value: testResult.customerCount ?? 0 })}</p>
              </div>
            ) : (
              <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
                <p className="break-words">{testResult.error ?? testResult.message}</p>
                <p className="mt-2 text-muted-foreground">{t(/* i18n-dynamic */ getBackupProviderForm(testResult.provider).helpKey)}</p>
              </div>
            )}
            <div className="mt-6 flex justify-end">
              <button type="button" onClick={() => setTestResult(null)} className="rounded-md border px-3 py-1.5 text-sm font-medium">
                {t("common:actions.close")}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
