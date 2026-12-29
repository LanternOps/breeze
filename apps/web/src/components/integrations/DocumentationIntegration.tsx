import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Loader2, RefreshCw, Save } from "lucide-react";
import { useTranslation } from "react-i18next";
import { fetchWithAuth } from "../../stores/auth";

type WeavestreamConnection = {
  connected?: boolean;
  id?: string;
  base_url?: string;
  is_active?: boolean;
  hasApiKey?: boolean;
  last_sync_at?: string | null;
  last_sync_status?: string | null;
  last_sync_error?: string | null;
};

type WeavestreamCompanyMapping = {
  id: string;
  integration_id: string;
  partner_id: string;
  weavestream_company_id: string;
  weavestream_company_name: string | null;
  org_id: string | null;
  ignored: boolean;
  source: string;
  last_seen_at: string | null;
};

type WeavestreamCompany = {
  id: string;
  name?: string | null;
  slug?: string | null;
};

export function DocumentationIntegration() {
  const { t } = useTranslation("integrations");
  const [connection, setConnection] = useState<WeavestreamConnection | null>(null);
  const [baseUrl, setBaseUrl] = useState("https://docs.dove.services");
  const [apiKey, setApiKey] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [companies, setCompanies] = useState<WeavestreamCompany[]>([]);
  const [mappings, setMappings] = useState<WeavestreamCompanyMapping[]>([]);
  const [creating, setCreating] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createOrgId, setCreateOrgId] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  const loadConnection = useCallback(async () => {
    const res = await fetchWithAuth("/api/v1/weavestream/connection");
    if (!res.ok) return;
    const data = (await res.json()) as WeavestreamConnection;
    setConnection(data);
    if (data.connected) {
      if (data.base_url) setBaseUrl(data.base_url);
      if (typeof data.is_active === "boolean") setIsActive(data.is_active);
    }
  }, []);

  const loadMappings = useCallback(async () => {
    const res = await fetchWithAuth("/api/v1/weavestream/mappings");
    if (!res.ok) return;
    const data = (await res.json()) as { mappings: WeavestreamCompanyMapping[] };
    setMappings(data.mappings ?? []);
  }, []);

  const loadCompanies = useCallback(async () => {
    const res = await fetchWithAuth("/api/v1/weavestream/companies");
    if (!res.ok) return;
    const data = (await res.json()) as { companies: WeavestreamCompany[] };
    setCompanies(data.companies ?? []);
  }, []);

  useEffect(() => {
    void loadConnection();
  }, [loadConnection]);

  useEffect(() => {
    if (!connection?.connected) return;
    void loadMappings();
    void loadCompanies();
  }, [connection?.connected, loadMappings, loadCompanies]);

  const handleSave = async () => {
    setSaving(true);
    setTestResult(null);
    try {
      const body: Record<string, unknown> = { baseUrl, isActive };
      if (apiKey) body.apiKey = apiKey;
      const res = await fetchWithAuth("/api/v1/weavestream/connection", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`Save failed: ${res.status}`);
      setApiKey("");
      await loadConnection();
      await loadMappings();
      await loadCompanies();
    } catch (err) {
      setTestResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetchWithAuth("/api/v1/weavestream/connection/test", { method: "POST" });
      const data = (await res.json()) as { ok?: boolean; companies?: number; error?: string };
      setTestResult({
        ok: Boolean(data.ok),
        message: data.ok
          ? t("documentation.connection.testOk", { count: data.companies ?? 0 })
          : data.error ?? t("documentation.connection.testFailed"),
      });
    } catch (err) {
      setTestResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    setMessage(null);
    try {
      const res = await fetchWithAuth("/api/v1/weavestream/sync", { method: "POST" });
      const data = (await res.json()) as { ok?: boolean; companies?: number; error?: string };
      if (!res.ok) throw new Error(data.error ?? `Sync failed: ${res.status}`);
      setMessage(t("documentation.sync.synced", { count: data.companies ?? 0 }));
      await loadConnection();
      await loadMappings();
      await loadCompanies();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  };

  const handleCreateCompany = async () => {
    if (!createName.trim()) return;
    setCreating(true);
    setMessage(null);
    try {
      const res = await fetchWithAuth("/api/v1/weavestream/companies/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: createName.trim(),
          orgId: createOrgId.trim() || null,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(data.error ?? `Create failed: ${res.status}`);
      setCreateName("");
      setCreateOrgId("");
      await loadMappings();
      await loadCompanies();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const handleMap = async (company: WeavestreamCompany, orgId: string | null) => {
    const res = await fetchWithAuth("/api/v1/weavestream/mappings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        weavestreamCompanyId: company.id,
        weavestreamCompanyName: company.name ?? null,
        orgId,
      }),
    });
    if (!res.ok) throw new Error(`Map failed: ${res.status}`);
    await loadMappings();
  };

  const mappedCompanyIds = new Set(mappings.map((m) => m.weavestream_company_id));
  const unmappedCompanies = companies.filter((c) => !mappedCompanyIds.has(c.id));

  return (
    <div className="space-y-6">
      <section className="rounded-lg border bg-background p-4">
        <h3 className="font-semibold">{t("documentation.connection.title")}</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("documentation.connection.description")}
        </p>
        <div className="mt-4 grid max-w-xl gap-3">
          <label className="grid gap-1 text-sm">
            <span>{t("documentation.connection.baseUrl")}</span>
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              className="h-10 rounded-md border border-border bg-background px-3"
            />
          </label>
          <label className="grid gap-1 text-sm">
            <span>{t("documentation.connection.apiKey")}</span>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={connection?.hasApiKey ? t("documentation.connection.apiKeySaved") : ""}
              className="h-10 rounded-md border border-border bg-background px-3"
            />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
            {t("documentation.connection.active")}
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={saving}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              {t("documentation.connection.save")}
            </button>
            <button
              type="button"
              onClick={() => void handleTest()}
              disabled={testing || !connection?.connected}
              className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm disabled:opacity-50"
            >
              {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
              {t("documentation.connection.test")}
            </button>
            <button
              type="button"
              onClick={() => void handleSync()}
              disabled={syncing || !connection?.connected}
              className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm disabled:opacity-50"
            >
              {syncing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              {t("documentation.sync.syncNow")}
            </button>
          </div>
          {testResult && (
            <p className={testResult.ok ? "text-sm text-green-700" : "text-sm text-red-700"}>
              {testResult.message}
            </p>
          )}
          {connection?.last_sync_at && (
            <p className="text-xs text-muted-foreground">
              {t("documentation.sync.lastSync", { at: connection.last_sync_at })}
              {connection.last_sync_status ? ` · ${connection.last_sync_status}` : ""}
              {connection.last_sync_error ? ` · ${connection.last_sync_error}` : ""}
            </p>
          )}
        </div>
      </section>

      {connection?.connected && (
        <section className="rounded-lg border bg-background p-4">
          <h3 className="font-semibold">{t("documentation.mapper.title")}</h3>
          <p className="mt-1 text-sm text-muted-foreground">{t("documentation.mapper.description")}</p>

          <div className="mt-4 grid max-w-xl gap-3">
            <label className="grid gap-1 text-sm">
              <span>{t("documentation.mapper.createName")}</span>
              <input
                value={createName}
                onChange={(e) => setCreateName(e.target.value)}
                placeholder={t("documentation.mapper.createPlaceholder")}
                className="h-10 rounded-md border border-border bg-background px-3"
              />
            </label>
            <label className="grid gap-1 text-sm">
              <span>{t("documentation.mapper.createOrg")}</span>
              <input
                value={createOrgId}
                onChange={(e) => setCreateOrgId(e.target.value)}
                placeholder={t("documentation.mapper.createOrgPlaceholder")}
                className="h-10 rounded-md border border-border bg-background px-3"
              />
            </label>
            <button
              type="button"
              onClick={() => void handleCreateCompany()}
              disabled={creating || !createName.trim()}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
            >
              {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {t("documentation.mapper.create")}
            </button>
          </div>

          {message && <p className="mt-3 text-sm">{message}</p>}

          {unmappedCompanies.length > 0 && (
            <div className="mt-4 space-y-2">
              <p className="text-sm font-medium">{t("documentation.mapper.unmapped")}</p>
              {unmappedCompanies.map((company) => (
                <div key={company.id} className="flex flex-wrap items-center gap-3 rounded-md border px-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 truncate">{company.name ?? company.id}</span>
                  <button
                    type="button"
                    onClick={() => void handleMap(company, null)}
                    className="rounded-md border border-border px-2 py-1 text-xs"
                  >
                    {t("documentation.mapper.mapToPartner")}
                  </button>
                </div>
              ))}
            </div>
          )}

          {mappings.length > 0 && (
            <div className="mt-4 space-y-2">
              <p className="text-sm font-medium">{t("documentation.mapper.mapped")}</p>
              {mappings.map((mapping) => (
                <div key={mapping.id} className="flex flex-wrap items-center gap-3 rounded-md border px-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 truncate">
                    {mapping.weavestream_company_name ?? mapping.weavestream_company_id}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {mapping.org_id ? t("documentation.mapper.org") : t("documentation.mapper.unassigned")}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <section className="rounded-lg border bg-background p-4">
        <h3 className="font-semibold">{t("documentation.sections.title")}</h3>
        <ul className="mt-3 space-y-2 text-sm">
          <li>{t("documentation.sections.articles")}</li>
          <li>{t("documentation.sections.passwords")}</li>
          <li>{t("documentation.sections.security")}</li>
          <li>{t("documentation.sections.backup")}</li>
          <li>{t("documentation.sections.kbs")}</li>
        </ul>
      </section>
    </div>
  );
}
