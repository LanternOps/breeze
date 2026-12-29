import { useCallback, useEffect, useState } from "react";
import { BookOpen, Loader2, Lock } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useJwtClaims } from "../../lib/authScope";
import { fetchWithAuth } from "../../stores/auth";
import { handleActionError, runAction } from "@/lib/runAction";
import "@/lib/i18n";

export type DocumentationSectionId = "files" | "security" | "backup" | "passwords" | "kbs";

export const DOCUMENTATION_SECTIONS: { id: DocumentationSectionId; labelKey: string }[] = [
  { id: "files", labelKey: "integrationsPage.documentationFiles" },
  { id: "security", labelKey: "integrationsPage.documentationSecurity" },
  { id: "backup", labelKey: "integrationsPage.documentationBackup" },
  { id: "passwords", labelKey: "integrationsPage.documentationPasswords" },
  { id: "kbs", labelKey: "integrationsPage.documentationKbs" },
];

interface ConnectionState {
  connected: boolean;
  baseUrl?: string;
  isActive?: boolean;
  hasApiKey?: boolean;
  lastTestedAt?: string | null;
  lastTestStatus?: string | null;
  lastTestError?: string | null;
}

interface Mapping {
  id: string;
  weavestreamCompanyId: string;
  weavestreamCompanyName: string | null;
  orgId: string | null;
  ignored: boolean;
}

interface BrowseItem {
  id?: string;
  title?: string;
  name?: string;
  [key: string]: unknown;
}

function itemTitle(item: BrowseItem): string {
  if (typeof item.title === "string" && item.title) return item.title;
  if (typeof item.name === "string" && item.name) return item.name;
  if (typeof item.label === "string" && item.label) return item.label;
  return "Untitled";
}

export default function DocumentationIntegration({ activeSection }: { activeSection: DocumentationSectionId }) {
  const { t } = useTranslation("integrations");
  const jwt = useJwtClaims();
  const isOrgScoped = jwt.status === "resolved" && jwt.claims.scope === "organization";

  const [connection, setConnection] = useState<ConnectionState | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const [mappings, setMappings] = useState<Mapping[]>([]);
  const [orgs, setOrgs] = useState<{ id: string; name: string }[]>([]);
  const [discovered, setDiscovered] = useState<BrowseItem[]>([]);
  const [mappingOrgId, setMappingOrgId] = useState("");
  const [mappingCompanyId, setMappingCompanyId] = useState("");
  const [mappingCompanyName, setMappingCompanyName] = useState("");
  const [savingMapping, setSavingMapping] = useState(false);

  const [browseOrgId, setBrowseOrgId] = useState("");
  const [items, setItems] = useState<BrowseItem[] | null>(null);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);

  const loadConnection = useCallback(async () => {
    try {
      const res = await fetchWithAuth("/documentation/connection");
      if (!res.ok) throw new Error(`${res.status}`);
      const body = (await res.json()) as ConnectionState;
      setConnection(body);
      if (body.baseUrl) setBaseUrl(body.baseUrl);
    } catch (err) {
      console.error("[DocumentationIntegration] connection:", err);
    }
  }, []);

  const loadMappings = useCallback(async () => {
    try {
      const res = await fetchWithAuth("/documentation/companies");
      if (!res.ok) throw new Error(`${res.status}`);
      const body = (await res.json()) as { mappings: Mapping[]; orgs: { id: string; name: string }[] };
      setMappings(body.mappings ?? []);
      setOrgs(body.orgs ?? []);
    } catch (err) {
      console.error("[DocumentationIntegration] companies:", err);
    }
  }, []);

  const loadDiscovered = useCallback(async () => {
    try {
      const res = await fetchWithAuth("/documentation/companies/discover");
      if (!res.ok) return; // connection not saved yet — mapping stays manual
      const body = (await res.json()) as { companies?: BrowseItem[] };
      setDiscovered(Array.isArray(body.companies) ? body.companies : []);
    } catch (err) {
      console.error("[DocumentationIntegration] discover:", err);
    }
  }, []);

  useEffect(() => {
    if (isOrgScoped) return;
    void loadConnection();
    void loadMappings();
    void loadDiscovered();
  }, [isOrgScoped, loadConnection, loadMappings, loadDiscovered]);

  const mappedOrgs = mappings.filter((m) => m.orgId && !m.ignored);
  useEffect(() => {
    if (!browseOrgId && mappedOrgs.length > 0) setBrowseOrgId(mappedOrgs[0].orgId!);
  }, [mappedOrgs, browseOrgId]);

  const loadBrowse = useCallback(async () => {
    if (!browseOrgId) return;
    setBrowseLoading(true);
    setBrowseError(null);
    try {
      const res = await fetchWithAuth(`/documentation/browse/${activeSection}?orgId=${encodeURIComponent(browseOrgId)}`);
      const body = (await res.json().catch(() => null)) as { items?: BrowseItem[]; error?: string } | null;
      if (!res.ok) throw new Error(body?.error ?? `${res.status}`);
      setItems(Array.isArray(body?.items) ? body.items : []);
    } catch (err) {
      setItems(null);
      setBrowseError(err instanceof Error ? err.message : String(err));
    } finally {
      setBrowseLoading(false);
    }
  }, [activeSection, browseOrgId]);

  useEffect(() => {
    if (browseOrgId) void loadBrowse();
  }, [loadBrowse, browseOrgId]);

  const saveConnection = async () => {
    setSaving(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth("/documentation/connection", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
              ...(apiKey ? { apiKey } : {}),
              isActive: true,
            }),
          }),
        errorFallback: t("documentationIntegration.errorSave"),
        successMessage: t("documentationIntegration.savedToast"),
      });
      setApiKey("");
      await loadConnection();
      await loadDiscovered();
    } catch (err) {
      handleActionError(err, t("documentationIntegration.errorSave"));
    } finally {
      setSaving(false);
    }
  };

  const testConnection = async () => {
    setTesting(true);
    try {
      await runAction({
        request: () => fetchWithAuth("/documentation/connection/test", { method: "POST" }),
        errorFallback: t("documentationIntegration.errorTest"),
        successMessage: t("documentationIntegration.testSuccess"),
      });
      await loadConnection();
    } catch (err) {
      handleActionError(err, t("documentationIntegration.errorTest"));
    } finally {
      setTesting(false);
    }
  };

  const saveMapping = async () => {
    if (!mappingOrgId || !mappingCompanyId) return;
    setSavingMapping(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth("/documentation/mappings", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              weavestreamCompanyId: mappingCompanyId,
              ...(mappingCompanyName.trim() ? { weavestreamCompanyName: mappingCompanyName.trim() } : {}),
              orgId: mappingOrgId,
              ignored: false,
            }),
          }),
        errorFallback: t("documentationIntegration.errorSaveMapping"),
        successMessage: t("documentationIntegration.mappingSavedToast"),
      });
      await loadMappings();
    } catch (err) {
      handleActionError(err, t("documentationIntegration.errorSaveMapping"));
    } finally {
      setSavingMapping(false);
    }
  };

  if (isOrgScoped) {
    return (
      <p data-testid="documentation-org-scope" className="py-12 text-center text-sm text-muted-foreground">
        {t("documentationIntegration.partnerOnly")}
      </p>
    );
  }

  const sectionLabel = DOCUMENTATION_SECTIONS.find((s) => s.id === activeSection)?.labelKey ?? "";
  const orgNameById = new Map(orgs.map((o) => [o.id, o.name]));
  const companyLabel = (id: string) => {
    const found = discovered.find(
      (d) => String(d.id ?? d.companyId ?? d.weavestreamCompanyId ?? "") === id,
    );
    const name = found?.name ?? found?.title;
    return typeof name === "string" && name ? `${name} (${id})` : id;
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-semibold text-foreground">
          <BookOpen className="h-5 w-5" />
          {t("documentationIntegration.title")}
        </h2>
        <p className="text-sm text-muted-foreground">{t("documentationIntegration.subtitle")}</p>
      </div>

      {/* Phase 1: connection card */}
      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <h3 className="text-sm font-semibold">{t("documentationIntegration.connectionTitle")}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{t("documentationIntegration.connectionHelp")}</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="text-sm sm:col-span-1">
            <span className="text-xs text-muted-foreground">{t("documentationIntegration.baseUrlLabel")}</span>
            <input
              data-testid="documentation-base-url"
              type="text"
              placeholder="https://docs.example.com"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
            />
          </label>
          <label className="text-sm sm:col-span-1">
            <span className="text-xs text-muted-foreground">{t("documentationIntegration.apiKeyLabel")}</span>
            <input
              data-testid="documentation-api-key"
              type="password"
              autoComplete="off"
              placeholder={connection?.hasApiKey ? t("documentationIntegration.apiKeySaved") : ""}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
            />
          </label>
        </div>
        {connection?.connected && connection.lastTestStatus && (
          <p data-testid="documentation-connection-status" className="mt-3 text-xs text-muted-foreground">
            {connection.lastTestStatus === "ok"
              ? t("documentationIntegration.lastTestOk", { when: connection.lastTestedAt ?? "" })
              : `${t("documentationIntegration.lastTestFailed")}${connection.lastTestError ? `: ${connection.lastTestError}` : ""}`}
          </p>
        )}
        <div className="mt-4 flex gap-2">
          <button
            type="button"
            data-testid="documentation-save"
            disabled={saving || !baseUrl.trim() || (!apiKey && !connection?.hasApiKey)}
            onClick={() => void saveConnection()}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {t("common:actions.save")}
          </button>
          <button
            type="button"
            data-testid="documentation-test"
            disabled={testing || !connection?.connected}
            onClick={() => void testConnection()}
            className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50"
          >
            {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {t("documentationIntegration.testConnection")}
          </button>
        </div>
      </div>

      {/* Phase 1: client mapping */}
      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <h3 className="text-sm font-semibold">{t("documentationIntegration.mappingTitle")}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{t("documentationIntegration.mappingHelp")}</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="text-sm">
            <span className="text-xs text-muted-foreground">{t("documentationIntegration.orgLabel")}</span>
            <select
              data-testid="documentation-mapping-org"
              value={mappingOrgId}
              onChange={(e) => setMappingOrgId(e.target.value)}
              className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
            >
              <option value="">{t("documentationIntegration.selectOrg")}</option>
              {orgs.map((org) => (
                <option key={org.id} value={org.id}>{org.name}</option>
              ))}
            </select>
          </label>
          <label className="text-sm">
            <span className="text-xs text-muted-foreground">{t("documentationIntegration.companyLabel")}</span>
            <select
              data-testid="documentation-mapping-company"
              value={mappingCompanyId}
              onChange={(e) => setMappingCompanyId(e.target.value)}
              className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
            >
              <option value="">{t("documentationIntegration.selectCompany")}</option>
              {discovered.map((company) => {
                const id = String(company.id ?? company.companyId ?? company.weavestreamCompanyId ?? "");
                return id ? <option key={id} value={id}>{companyLabel(id)}</option> : null;
              })}
            </select>
          </label>
          <label className="text-sm sm:col-span-2">
            <span className="text-xs text-muted-foreground">{t("documentationIntegration.companyIdLabel")}</span>
            <input
              data-testid="documentation-mapping-company-id"
              type="text"
              placeholder={t("documentationIntegration.companyIdPlaceholder")}
              value={mappingCompanyId}
              onChange={(e) => setMappingCompanyId(e.target.value)}
              className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
            />
          </label>
          <label className="text-sm sm:col-span-2">
            <span className="text-xs text-muted-foreground">{t("documentationIntegration.companyNameLabel")}</span>
            <input
              data-testid="documentation-mapping-company-name"
              type="text"
              value={mappingCompanyName}
              onChange={(e) => setMappingCompanyName(e.target.value)}
              className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
            />
          </label>
        </div>
        <div className="mt-4">
          <button
            type="button"
            data-testid="documentation-save-mapping"
            disabled={savingMapping || !mappingOrgId || !mappingCompanyId}
            onClick={() => void saveMapping()}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {savingMapping ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {t("documentationIntegration.saveMapping")}
          </button>
        </div>
        {mappings.length > 0 && (
          <ul data-testid="documentation-mappings" className="mt-4 space-y-1 text-sm">
            {mappings.map((m) => (
              <li key={m.id} className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
                <span>
                  {m.orgId ? orgNameById.get(m.orgId) ?? m.orgId : t("documentationIntegration.unmapped")}
                  {" → "}
                  {m.weavestreamCompanyName ?? m.weavestreamCompanyId}
                  {m.ignored ? ` (${t("documentationIntegration.ignored")})` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Phase 2: read-only browse */}
      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold">{t("documentationIntegration.browseTitle", { section: t(sectionLabel) })}</h3>
            <p className="mt-1 text-xs text-muted-foreground">{t("documentationIntegration.browseHelp")}</p>
          </div>
          {mappedOrgs.length > 0 && (
            <label className="text-sm">
              <span className="text-xs text-muted-foreground">{t("documentationIntegration.orgLabel")}</span>
              <select
                data-testid="documentation-browse-org"
                value={browseOrgId}
                onChange={(e) => setBrowseOrgId(e.target.value)}
                className="mt-1 h-9 min-w-56 rounded-md border bg-background px-2 text-sm"
              >
                {mappedOrgs.map((m) => (
                  <option key={m.id} value={m.orgId!}>
                    {orgNameById.get(m.orgId!) ?? m.orgId}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {activeSection === "passwords" && (
          <p data-testid="documentation-passwords-note" className="mt-3 flex items-start gap-2 rounded-md border border-dashed p-3 text-xs text-muted-foreground">
            <Lock className="mt-0.5 h-4 w-4 shrink-0" />
            {t("documentationIntegration.passwordsNote")}
          </p>
        )}

        {browseLoading ? (
          <div className="mt-4 flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> {t("common:states.loading")}
          </div>
        ) : browseError ? (
          <p data-testid="documentation-browse-error" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            {browseError}
          </p>
        ) : !browseOrgId ? (
          <p data-testid="documentation-browse-empty" className="mt-4 rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
            {t("documentationIntegration.noMappedClient")}
          </p>
        ) : items && items.length === 0 ? (
          <p data-testid="documentation-browse-empty" className="mt-4 rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
            {t("documentationIntegration.emptySection")}
          </p>
        ) : (
          <ul data-testid="documentation-browse-items" className="mt-4 divide-y rounded-md border">
            {items?.map((item, index) => (
              <li key={String(item.id ?? `${activeSection}-${index}`)} className="px-3 py-2 text-sm">
                {itemTitle(item)}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
