import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Plus, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useJwtClaims } from "../../lib/authScope";
import { useOrgStore } from "../../stores/orgStore";
import { Dialog } from "../shared/Dialog";
import { showToast } from "../shared/Toast";
import {
  createEdrConnection,
  fetchEdrConnections,
  fetchEdrProviders,
  type EdrConnection,
  type EdrConnectionCreateBody,
  type EdrConnectionTestResult,
  type EdrProviderDescriptor,
} from "@/lib/edrProviders";
import { handleActionError } from "@/lib/runAction";
import EdrProviderConnectionCard from "./EdrProviderConnectionCard";
import EdrTenantMapping from "./EdrTenantMapping";
import EdrUnlinkedEndpoints from "./EdrUnlinkedEndpoints";
import MaturityBadge from "../shared/MaturityBadge";
import ReadFailed from "../shared/ReadFailed";
import { LoadErrorState, StateRegion, loadErrorFromThrown, type LoadError } from "../shared/states";
import "@/lib/i18n";
import { useMayChange } from "../settings/PermissionFieldset";
import { useUnsavedForm } from "../settings/unsavedForms";
import { CHIP_TONE } from "../shared/chipTones";

/**
 * Blank = provider default (null); otherwise an integer 5-1440, else undefined (invalid).
 * Matches the edr_connections CHECK in
 * apps/api/migrations/2026-12-16-100000-edr-provider-framework.sql.
 */
function parseInterval(raw: string): number | null | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return n >= 5 && n <= 1440 ? n : undefined;
}

type AddForm = {
  provider: string;
  name: string;
  baseUrl: string;
  creds: Record<string, string>;
  detectionInterval: string;
  inventoryInterval: string;
};

const EMPTY_FORM: AddForm = { provider: "", name: "", baseUrl: "", creds: {}, detectionInterval: "", inventoryInterval: "" };

export default function EdrProvidersIntegration() {
  const { t } = useTranslation("integrations");
  // The EDR routes are partner-scoped. Gate on the JWT scope — never on
  // useOrgStore().partners.length, which is empty for real partner users.
  const jwt = useJwtClaims();
  const isOrgScoped = jwt.status === "resolved" && jwt.claims.scope === "organization";
  // The API 403s connection writes for selected-org-access partner users.
  const canManage = useMayChange("organizations", "write", { partnerWide: true });
  const organizations = useOrgStore((s) => s.organizations);

  const [connections, setConnections] = useState<EdrConnection[]>([]);
  const [providers, setProviders] = useState<EdrProviderDescriptor[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [testResult, setTestResult] = useState<EdrConnectionTestResult | null>(null);

  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState<AddForm>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);

  // Reads may overlap: an older answer never replaces a newer one.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    if (isOrgScoped) return;
    const mine = ++loadSeq.current;
    try {
      const [conns, provs] = await Promise.all([fetchEdrConnections(), fetchEdrProviders()]);
      if (mine !== loadSeq.current) return;
      setConnections(conns);
      setProviders(provs);
      setLoadError(null);
      setLoading(false);
    } catch (err) {
      console.error("[EdrProvidersIntegration] load:", err);
      if (mine !== loadSeq.current) return;
      // Never fall through to the empty state: "no provider connected" and
      // "we could not ask" are different facts, and only one is an all-clear.
      const error = loadErrorFromThrown(err);
      setLoadError(error);
      // None: the session ended, and the redirect to the login page is on its way.
      if (error) setLoading(false);
    }
  }, [isOrgScoped]);

  useEffect(() => {
    void load();
  }, [load]);

  const selected = providers.find((p) => p.key === form.provider) ?? providers[0];
  const typed = adding && (selected?.key !== providers[0]?.key
    || [form.name, form.baseUrl, form.detectionInterval, form.inventoryInterval, ...Object.values(form.creds)].some((value) => value !== ""));
  useUnsavedForm(canManage && typed);
  const firstField = useRef<HTMLSelectElement>(null);
  const fields = selected?.credentialFields ?? [];
  const policy = selected?.baseUrlPolicy ?? null;
  const detection = parseInterval(form.detectionInterval);
  const inventory = parseInterval(form.inventoryInterval);
  const canSubmit =
    !submitting &&
    !!selected &&
    form.name.trim() !== "" &&
    fields.every((f) => !f.required || (form.creds[f.name] ?? "").trim() !== "") &&
    (!policy?.required || form.baseUrl.trim() !== "") &&
    detection !== undefined &&
    inventory !== undefined;

  const openAdd = () => {
    // Cancel gives up what was typed; this button does not.
    if (typed) {
      firstField.current?.focus();
      return;
    }
    setAdding((v) => !v);
    setForm(EMPTY_FORM);
  };

  const handleCreate = async () => {
    if (!selected || detection === undefined || inventory === undefined) return;
    setSubmitting(true);
    const body: EdrConnectionCreateBody = {
      provider: selected.key,
      name: form.name.trim(),
      credentials: Object.fromEntries(
        fields.filter((f) => (form.creds[f.name] ?? "").trim() !== "").map((f) => [f.name, form.creds[f.name]!.trim()]),
      ),
      ...(policy && form.baseUrl.trim() ? { baseUrl: form.baseUrl.trim() } : {}),
      ...(detection !== null ? { detectionIntervalMinutes: detection } : {}),
      ...(inventory !== null ? { inventoryIntervalMinutes: inventory } : {}),
    };
    try {
      // A vendor test failure answers 422 {success:false,error}; runAction
      // toasts it and the form stays open for another attempt.
      const result = await createEdrConnection(body, {
        errorFallback: t("edrProviders.errorCreate"),
        successMessage: t("edrProviders.createdToast"),
      });
      if (result?.syncWarning) showToast({ type: "warning", message: t("edrProviders.syncWarning") });
      setAdding(false);
      setForm(EMPTY_FORM);
      await load();
    } catch (err) {
      handleActionError(err, t("edrProviders.errorCreate"));
    } finally {
      setSubmitting(false);
    }
  };

  if (isOrgScoped) {
    return (
      <p data-testid="edr-providers-org-scope" className="py-12 text-center text-sm text-muted-foreground">
        {t("edrProviders.partnerOnly")}
      </p>
    );
  }

  const testTitle = testResult?.success ? t("edrProviders.testSuccess") : t("edrProviders.testFailed");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-foreground">
            <ShieldCheck className="h-5 w-5" />
            {t("edrProviders.title")}
            <MaturityBadge feature="edr_framework" />
          </h2>
          <p className="text-sm text-muted-foreground">{t("edrProviders.subtitle")}</p>
        </div>
        {/* Only once it is known which connections there are. */}
        {canManage && !loading && !loadError && (
          <button
            type="button"
            data-testid="edr-providers-add"
            disabled={submitting}
            onClick={openAdd}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            <Plus className="h-4 w-4" /> {t("edrProviders.addConnection")}
          </button>
        )}
      </div>

      {!canManage && (
        <div data-testid="edr-providers-readonly" className={`rounded-md border p-3 text-sm ${CHIP_TONE.warning}`}>
          {t("edrProviders.readOnly")}
        </div>
      )}

      {canManage && adding && (
        <div data-testid="edr-add-form" className="rounded-lg border bg-card p-5 shadow-xs">
          {!selected ? (
            <p data-testid="edr-add-no-providers" className="text-sm text-muted-foreground">
              {t("edrProviders.noProviders")}
            </p>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-sm">
                  <span className="text-xs text-muted-foreground">{t("edrProviders.providerLabel")}</span>
                  <select
                    ref={firstField}
                    data-testid="edr-add-provider"
                    value={selected.key}
                    onChange={(e) => setForm({ ...EMPTY_FORM, provider: e.target.value, name: form.name })}
                    className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
                  >
                    {providers.map((p) => (
                      <option key={p.key} value={p.key}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-sm">
                  <span className="text-xs text-muted-foreground">{t("edrProviders.nameLabel")}</span>
                  <input
                    data-testid="edr-add-name"
                    value={form.name}
                    placeholder={t("edrProviders.namePlaceholder")}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
                  />
                </label>
                {fields.map((field) => (
                  <label key={field.name} className="text-sm">
                    <span className="text-xs text-muted-foreground">{field.label}</span>
                    <input
                      data-testid={`edr-add-cred-${field.name}`}
                      type={field.secret ? "password" : "text"}
                      autoComplete={field.secret ? "new-password" : "off"}
                      required={field.required}
                      value={form.creds[field.name] ?? ""}
                      onChange={(e) => setForm((f) => ({ ...f, creds: { ...f.creds, [field.name]: e.target.value } }))}
                      className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
                    />
                  </label>
                ))}
                {policy && (
                  <label className="text-sm sm:col-span-2">
                    <span className="text-xs text-muted-foreground">{t("edrProviders.accessUrlLabel")}</span>
                    <input
                      data-testid="edr-add-base-url"
                      autoComplete="off"
                      required={policy.required}
                      value={form.baseUrl}
                      onChange={(e) => setForm((f) => ({ ...f, baseUrl: e.target.value }))}
                      className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
                    />
                    <span data-testid="edr-add-base-url-hint" className="mt-1 block text-xs text-muted-foreground">
                      {policy.pathPrefix
                        ? t("edrProviders.accessUrlHintPath", { path: policy.pathPrefix })
                        : t("edrProviders.accessUrlHint")}
                    </span>
                  </label>
                )}
                <label className="text-sm">
                  <span className="text-xs text-muted-foreground">{t("edrProviders.detectionIntervalLabel")}</span>
                  <input
                    data-testid="edr-add-detection-interval"
                    inputMode="numeric"
                    value={form.detectionInterval}
                    placeholder={selected.capabilities.defaultIntervals ? String(selected.capabilities.defaultIntervals.detectionsMinutes) : ""}
                    aria-invalid={detection === undefined}
                    onChange={(e) => setForm((f) => ({ ...f, detectionInterval: e.target.value }))}
                    className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
                  />
                </label>
                <label className="text-sm">
                  <span className="text-xs text-muted-foreground">{t("edrProviders.inventoryIntervalLabel")}</span>
                  <input
                    data-testid="edr-add-inventory-interval"
                    inputMode="numeric"
                    value={form.inventoryInterval}
                    placeholder={selected.capabilities.defaultIntervals ? String(selected.capabilities.defaultIntervals.inventoryMinutes) : ""}
                    aria-invalid={inventory === undefined}
                    onChange={(e) => setForm((f) => ({ ...f, inventoryInterval: e.target.value }))}
                    className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
                  />
                </label>
              </div>
              <p className="mt-3 text-xs text-muted-foreground">{t("edrProviders.intervalHelp")}</p>
              {(detection === undefined || inventory === undefined) && (
                <p data-testid="edr-add-interval-error" role="alert" className="mt-1 text-xs text-destructive">
                  {t("edrProviders.intervalInvalid")}
                </p>
              )}
            </>
          )}
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              data-testid="edr-add-submit"
              disabled={!canSubmit}
              onClick={() => void handleCreate()}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {t("common:actions.save")}
            </button>
            <button type="button" data-testid="edr-add-cancel" disabled={submitting} onClick={() => { setAdding(false); setForm(EMPTY_FORM); }} className="rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50">
              {t("common:actions.cancel")}
            </button>
          </div>
        </div>
      )}

      <StateRegion label={t("edrProviders.title")} className="space-y-6">
      {!loading && loadError && connections.length > 0 && (
        <ReadFailed variant="warning" message={t("edrProviders.errorLoad")} onRetry={load} testId="edr-providers-error" />
      )}

      {loading ? (
        <div data-state-loading="" className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> {t("common:states.loading")}
        </div>
      ) : loadError && connections.length === 0 ? (
        <LoadErrorState
          error={loadError}
          title={t("edrProviders.errorLoad")}
          onRetry={() => { setLoading(true); void load(); }}
          testId="edr-providers-error"
        />
      ) : connections.length === 0 ? (
        <p data-testid="edr-providers-empty" className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
          {t("edrProviders.empty")}
        </p>
      ) : (
        connections.map((connection) => (
          <div key={connection.id}>
            <EdrProviderConnectionCard
              connection={connection}
              provider={providers.find((p) => p.key === connection.provider)}
              canManage={canManage}
              onChanged={() => void load()}
              onTestResult={setTestResult}
            />
            <EdrTenantMapping
              connectionId={connection.id}
              orgs={organizations}
              canManage={canManage}
              onChanged={() => void load()}
            />
            <EdrUnlinkedEndpoints connectionId={connection.id} />
          </div>
        ))
      )}
      </StateRegion>

      {testResult && (
        <Dialog open onClose={() => setTestResult(null)} title={testTitle} labelledBy="edr-test-modal-title" className="p-6">
          <div data-testid="edr-test-modal">
            <h3 id="edr-test-modal-title" className="text-lg font-semibold">{testTitle}</h3>
            {testResult.success ? (
              <div className={`mt-4 rounded-md border p-4 text-sm ${CHIP_TONE.success}`}>
                <p>{t("edrProviders.testSignedIn", { name: testResult.rootName ?? "" })}</p>
                <p className="mt-1">{t("edrProviders.testVisible", { value: testResult.tenantCount ?? 0 })}</p>
              </div>
            ) : (
              <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
                <p className="break-words">{testResult.error ?? testResult.message}</p>
                {testResult.reauth && <p data-testid="edr-test-reauth-hint" className="mt-2 text-muted-foreground">{t("edrProviders.reauthRequired")}</p>}
              </div>
            )}
            <div className="mt-6 flex justify-end">
              <button type="button" data-testid="edr-test-modal-close" onClick={() => setTestResult(null)} className="rounded-md border px-3 py-1.5 text-sm font-medium">
                {t("common:actions.close")}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
