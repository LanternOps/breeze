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
import { ReadRegion } from "../shared/states/ReadRegion";
import { StateRegion } from "../shared/states/StateRegion";
import { useRead } from "../shared/states/useRead";
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from "../shared/states/loadError";
import "@/lib/i18n";
import { ReadOnlyNote, useMayChange } from "../settings/PermissionFieldset";
import { useUnsavedForm } from "../settings/unsavedForms";
import { CHIP_TONE } from "../shared/chipTones";

const emptyForm = { provider: "cove", name: "", baseUrl: "", showInPortal: false, values: {} as Record<string, string> };

export default function BackupProvidersIntegration() {
  const { t } = useTranslation("integrations");
  const mayChange = useMayChange("organizations", "write", { partnerWide: true });
  // The connection/customer routes are requireScope('partner','system'). Gate on
  // the JWT scope — never on useOrgStore().partners.length, which is empty for
  // real partner users (the known anti-pattern called out in IntegrationsPage).
  const jwt = useJwtClaims();
  const isOrgScoped = jwt.status === "resolved" && jwt.claims.scope === "organization";

  const [customers, setCustomers] = useState<Record<string, BackupProviderCustomer[]>>({});
  const [customerErrors, setCustomerErrors] = useState<Record<string, LoadError | null>>({});
  const [retrying, setRetrying] = useState<Record<string, boolean>>({});
  const [testResult, setTestResult] = useState<(BackupProviderTestResult & { provider: string }) | null>(null);

  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const providerForm = getBackupProviderForm(form.provider);
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const typed =
    adding && (form.provider !== emptyForm.provider || form.name !== "" || (providerForm.baseUrl !== null && form.baseUrl !== "") || form.showInPortal
      || Object.values(form.values).some((value) => value !== ""));
  useUnsavedForm(typed);
  const firstField = useRef<HTMLSelectElement>(null);

  // The next start is an empty form, with its secret hidden.
  const closeAdd = () => {
    setAdding(false);
    setForm(emptyForm);
    setShowPassword(false);
  };

  const pressAdd = () => {
    // Cancel gives up what was typed; this button does not.
    if (typed) firstField.current?.focus();
    else if (adding) closeAdd();
    else setAdding(true);
  };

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

  // A later read keeps the cards mounted, and with them what was typed into them.
  const connections = useRead(
    isOrgScoped ? null : "/backup/providers/connections",
    async (url, signal) => {
      const res = await fetchWithAuth(url, { signal });
      const body = await res.json().catch(() => null);
      // An answer without a list is not "no provider connected".
      if (!res.ok || !Array.isArray(body?.data)) throw loadErrorFromStatus(res.ok ? 500 : res.status, body);
      return body.data as BackupProviderConnection[];
    },
    { keepOnFailure: (rows) => rows.length > 0 },
  );
  const reload = connections.reload;

  // Each connection answers for itself: one that fails keeps its own error.
  useEffect(() => {
    connections.data?.forEach((row) => void loadCustomers(row.id));
  }, [connections.data, loadCustomers]);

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
      closeAdd();
      reload();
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
        {/* Not before the list is known: a provider that is connected already would be added twice. */}
        {mayChange && connections.data && <button
          type="button"
          data-testid="backup-providers-add"
          disabled={submitting}
          onClick={pressAdd}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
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
              <select ref={firstField} data-testid="backup-add-provider" value={form.provider} onChange={(e) => { setForm((f) => ({ ...f, provider: e.target.value, values: {} })); setShowPassword(false); }} className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm">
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
            <button type="button" disabled={submitting} onClick={closeAdd} className="rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50">
              {t("common:actions.cancel")}
            </button>
          </div>
        </div>
      )}

      <ReadRegion
        read={connections}
        label={t("backupProviders.title")}
        errorTitle={t("backupProviders.errorLoad")}
        layout="block"
        testId="backup-providers"
      >
        {(rows) => rows.length === 0 ? (
          <p data-testid="backup-providers-empty" className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
            {t("backupProviders.empty")}
          </p>
        ) : (
          <div className="space-y-6">
            {rows.map((connection) => (
              <div key={connection.id}>
                <BackupProviderConnectionCard connection={connection} onChanged={() => reload()} onTestResult={(result) => setTestResult({ ...result, provider: connection.provider })} />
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
                      onChanged={() => reload()}
                    />
                  ) : null}
                </StateRegion>
              </div>
            ))}
          </div>
        )}
      </ReadRegion>

      {testResult && (
        <Dialog open onClose={() => setTestResult(null)} title={testTitle} labelledBy="backup-test-modal-title" className="p-6">
          <div data-testid="backup-test-modal">
            <h3 id="backup-test-modal-title" className="text-lg font-semibold">{testTitle}</h3>
            {testResult.success ? (
              <div className={`mt-4 rounded-md border p-4 text-sm ${CHIP_TONE.success}`}>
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
