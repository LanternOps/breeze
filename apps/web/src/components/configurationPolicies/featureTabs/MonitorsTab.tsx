import { findDuplicateConditions } from "./duplicateConditions";
import { DuplicateConditionNotice } from "./DuplicateConditionNotice";
import { useState, useEffect } from "react";
import { Radar, Trash2 } from "lucide-react";
import ConversionLedger from "../../monitoring/conversion/ConversionLedger";
import NeedsConversionPanel from "../../monitoring/conversion/NeedsConversionPanel";
import type { FeatureLink, FeatureTabProps } from "./types";
import { FEATURE_META } from "./types";
import { useFeatureLink } from "./useFeatureLink";
import FeatureTabShell from "./FeatureTabShell";
import { useChangeForPolicy } from "./useChangeForPolicy";
import { featureEditProps } from "./featureEditAction";
import { useFeatureReadOnly } from "./featureEditing";
import { fetchWithAuth, useAuthStore } from "../../../stores/auth";
import ReadFailed from "../../shared/ReadFailed";
import { MissingValue, StateRegion, loadErrorFromThrown, readBody, type LoadError } from "../../shared/states";
import { usePermissions } from "@/lib/permissions";
import { useSiteLimit } from "@/lib/siteLimit";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { resolvedFormattingLocale } from "@/lib/i18n/format";
import { NumberInput } from "./DraftInputs";

type MonitorCatalogEntry = {
  id: string;
  name: string;
  kind: string;
  severity: string;
  enabled: boolean;
  builtinKey: string | null;
  /** Owning org; null = partner-wide; undefined = not reported. */
  orgId?: string | null;
  condition: Record<string, unknown> | null;
};

// The attachment list this tab edits — mirrors monitorAttachmentItemSchema
// (packages/shared/src/validators/monitors.ts) minus `sortOrder`, which is
// derived from array position at save time rather than tracked per-item here.
type MonitorAttachmentItem = {
  monitorId: string;
  enabled: boolean;
  overrides?: Record<string, unknown>;
};

type InlineSettingsLike = { inlineSettings: Record<string, unknown> | null } | undefined;

type InheritanceMode = "cumulative" | "replace";
function readInheritance(link: InlineSettingsLike): InheritanceMode {
  const raw = (link?.inlineSettings as { inheritance?: unknown } | null | undefined)?.inheritance;
  return raw === "replace" ? "replace" : "cumulative";
}

function seedItems(link: InlineSettingsLike): MonitorAttachmentItem[] {
  const raw = (link?.inlineSettings as { items?: unknown } | null | undefined)?.items;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((it): it is Record<string, unknown> => !!it && typeof it === "object")
    .map((it) => ({
      monitorId: String(it.monitorId ?? ""),
      enabled: it.enabled !== false,
      overrides:
        it.overrides && typeof it.overrides === "object" && !Array.isArray(it.overrides)
          ? { ...(it.overrides as Record<string, unknown>) }
          : undefined,
    }))
    .filter((it) => it.monitorId.length > 0);
}

/** The kinds whose check has a `value` to override; every other kind ignores one. */
const KINDS_WITH_OVERRIDE_VALUE = new Set([
  "bandwidth", "cpu", "disk", "disk_io", "memory", "network_errors", "patch_compliance", "process_resource",
]);
/**
 * The kinds whose check has one whole number under another name than `value`.
 * Limits and standard values of packages/shared/src/validators/monitors.ts.
 */
const KINDS_WITH_OVERRIDE_NUMBER = new Map([
  ["disk_runway", { key: "withinDays", min: 1, max: 365, standard: 30 }],
  ["time_sync", { key: "consecutiveSnapshots", min: 1, max: 10, standard: 2 }],
] as const);
const CHECK_INTERVAL_MIN = 10;
const CHECK_INTERVAL_MAX = 3600;
const CHECK_INTERVAL_DEFAULT = 60;

function readCheckInterval(link: InlineSettingsLike): number | undefined {
  const raw = (link?.inlineSettings as { checkIntervalSeconds?: unknown } | null | undefined)?.checkIntervalSeconds;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}
const SEVERITY_BADGE: Record<string, string> = {
  critical: "border-destructive/40 bg-destructive/15 text-destructive",
  warning: "border-warning/40 bg-warning/15 text-warning",
  info: "border-blue-500/30 bg-blue-500/15 text-blue-700",
};

export default function MonitorsTab({
  policyId,
  existingLink,
  onLinkChanged,
  parentLink,
  allLinks = [],
  orgId,
}: FeatureTabProps) {
  // Explicit null = partner-owned policy (#1724); undefined = unknown, so no filtering.
  const isPartnerPolicy = orgId === null;
  const readOnly = useFeatureReadOnly();
  // What POST /monitor-definitions asks for; the policy itself asks for another permission.
  // A policy for all organizations takes the new monitor only from a person who has all of them.
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  // It refuses a person who is limited to some sites, whatever the policy.
  const siteLimited = useSiteLimit() === "limited";
  const { can } = usePermissions();
  const mayCreateMonitor = can("alerts", "write") && !siteLimited && (!isPartnerPolicy || canManagePartnerWide);
  const { t } = useTranslation("policies");
  const linkOf = (type: string) => allLinks.find((link) => link.featureType === type);
  const inlineRules = (linkOf("alert_rule")?.inlineSettings as { items?: Array<{ name?: string; conditions?: Array<Record<string, unknown>> }> } | undefined)?.items ?? [];
  const watches = (linkOf("monitoring")?.inlineSettings as { watches?: Array<{ watchType?: string; name?: string; enabled?: boolean }> } | undefined)?.watches ?? [];

  const [ledgerRevision, setLedgerRevision] = useState(0);
  // Bumped on conversion so the monitor catalog is re-read; otherwise a freshly
  // converted monitor renders as "Monitor deleted" until reload (#6888).
  const [catalogRevision, setCatalogRevision] = useState(0);
  const refreshLinks = async () => {
    // A policy that does not exist yet (the create page) has nothing to re-read.
    if (!policyId) return;
    setLedgerRevision((n) => n + 1);
    setCatalogRevision((n) => n + 1);
    const res = await fetchWithAuth(`/configuration-policies/${policyId}/features`);
    if (!res.ok) return;
    const json = await res.json();
    const links: FeatureLink[] = Array.isArray(json?.data) ? json.data : [];
    for (const type of ["monitors", "automation"] as const) {
      onLinkChanged(links.find((link) => link.featureType === type) ?? null, type);
    }
  };

  const { save, remove, saving, error, clearError } = useFeatureLink(policyId);
  const isInherited = !!parentLink && !existingLink;
  const change = useChangeForPolicy(isInherited);

  const [items, setItems] = useState<MonitorAttachmentItem[]>(() =>
    seedItems(existingLink ?? parentLink),
  );
  useEffect(() => {
    setItems(seedItems(existingLink ?? parentLink));
  }, [existingLink, parentLink]);

  const meta = FEATURE_META.monitors;
  const [catalog, setCatalog] = useState<MonitorCatalogEntry[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<LoadError | null>(null);

  // Interval inheritance is field-level, independent of attachment inheritance.
  const ownCheckInterval = readCheckInterval(existingLink);
  const parentCheckInterval = readCheckInterval(parentLink);
  const savedCheckInterval = ownCheckInterval ?? parentCheckInterval ?? CHECK_INTERVAL_DEFAULT;
  const [checkInterval, setCheckInterval] = useState<string>(String(savedCheckInterval));
  const [checkIntervalError, setCheckIntervalError] = useState<string>();
  const [checkIntervalEdited, setCheckIntervalEdited] = useState(false);
  const [inheritance, setInheritance] = useState<InheritanceMode>(() => readInheritance(existingLink));
  useEffect(() => { setInheritance(readInheritance(existingLink)); }, [existingLink]);
  const parentItems = seedItems(parentLink);
  useEffect(() => {
    setCheckInterval(String(savedCheckInterval));
    setCheckIntervalEdited(false);
    setCheckIntervalError(undefined);
  }, [savedCheckInterval, policyId, existingLink, parentLink]);
  const isIntervalInherited = !checkIntervalEdited && ownCheckInterval === undefined && parentCheckInterval !== undefined;
  const intervalPayload = () => checkIntervalEdited ? { checkIntervalSeconds: Number(checkInterval) } : {};

  useEffect(() => {
    if (!meta.fetchUrl) {
      setCatalogLoading(false);
      return;
    }
    let cancelled = false;
    setCatalogLoading(true);
    // The effect re-runs after a conversion and on Retry. An error stays until the
    // answer, so that Retry keeps its place, and does not outlive a good refetch.
    // The monitors of the policy's own organization, whichever one the header shows;
    // for a policy of all organizations, every monitor the caller may see.
    fetchWithAuth(meta.fetchUrl, typeof orgId === "string" ? { orgIdOverride: orgId } : { skipOrgIdInjection: true })
      .then(async (res) => {
        const json = await readBody<{ data?: unknown } | null>(res);
        // An answer without the list must not read as "no monitors".
        if (!Array.isArray(json?.data)) throw new Error("monitors: malformed response");
        const rows = json.data;
        if (cancelled) return;
        setCatalogError(null);
        setCatalogLoading(false);
        setCatalog(
          rows.map((r: Record<string, unknown>) => ({
            id: String(r.id),
            name: String(r.name ?? r.id),
            kind: String(r.kind ?? ""),
            severity: String(r.severity ?? ""),
            enabled: Boolean(r.enabled),
            builtinKey: typeof r.builtinKey === "string" ? r.builtinKey : null,
            // Fail closed: only an explicit null counts as partner-wide.
            orgId: r.orgId === null ? null : typeof r.orgId === "string" ? r.orgId : undefined,
            condition: r.condition && typeof r.condition === "object" && !Array.isArray(r.condition)
              ? r.condition as Record<string, unknown>
              : null,
          })),
        );
      })
      .catch((err) => {
        if (cancelled) return;
        const failure = loadErrorFromThrown(err);
        // Null: the session ended and the auth redirect takes over.
        if (!failure) return;
        if (failure.kind === "forbidden") setCatalog([]);
        setCatalogError(failure);
        setCatalogLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [meta.fetchUrl, catalogRevision, orgId]);

  const catalogById = new Map(catalog.map((c) => [c.id, c]));
  const attachedIds = new Set(items.map((it) => it.monitorId));
  // A partner-owned policy can only attach partner-wide monitors (the API
  // refuses org-owned ones with MONITOR_NOT_ATTACHABLE, #8372), and an
  // organization's policy only its own and the partner-wide ones. The full
  // catalog stays available for resolving names of already-attached items.
  const attachable = isPartnerPolicy
    ? catalog.filter((c) => c.orgId === null)
    : catalog.filter((c) => !orgId || typeof c.orgId !== "string" || c.orgId === orgId);
  const availableToAttach = attachable.filter((c) => !attachedIds.has(c.id));

  const builtIns = attachable.filter((c) => Boolean(c.builtinKey));
  const anyBuiltInAttached = items.some((item) => builtIns.some((b) => b.id === item.monitorId));
  const attachBuiltIns = () => setItems((previous) => {
    const attached = new Set(previous.map((item) => item.monitorId));
    return [...previous, ...builtIns.filter((b) => !attached.has(b.id))
      .map((b) => ({ monitorId: b.id, enabled: true }))];
  });

  const handleAttach = (monitorId: string) => {
    if (!monitorId || attachedIds.has(monitorId)) return;
    setItems((prev) => [...prev, { monitorId, enabled: true }]);
  };

  const handleDetach = (monitorId: string) => {
    setItems((prev) => prev.filter((it) => it.monitorId !== monitorId));
  };

  const handleToggleEnabled = (monitorId: string) => {
    setItems((prev) =>
      prev.map((it) => (it.monitorId === monitorId ? { ...it, enabled: !it.enabled } : it)),
    );
  };

  /** `undefined` takes the override away: the monitor's own value applies again. */
  const setOverride = (monitorId: string, key: string, value: number | undefined) => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.monitorId !== monitorId) return it;
        if (value !== undefined) return { ...it, overrides: { ...(it.overrides ?? {}), [key]: value } };
        if (!it.overrides || !(key in it.overrides)) return it;
        const { [key]: _removed, ...rest } = it.overrides;
        return { ...it, overrides: Object.keys(rest).length > 0 ? rest : undefined };
      }),
    );
  };

  const handleOverrideValueChange = (monitorId: string, raw: string) => {
    if (raw.trim() === "") return setOverride(monitorId, "value", undefined);
    const parsed = Number(raw);
    if (!Number.isNaN(parsed)) setOverride(monitorId, "value", parsed);
  };

  const buildPayloadItems = () =>
    items.map((it, idx) => ({
      monitorId: it.monitorId,
      enabled: it.enabled,
      overrides: it.overrides,
      sortOrder: idx,
    }));

  const saveAttachments = async (): Promise<boolean> => {
    // Nothing chosen on a feature that is Not set: no link to write. An
    // inherited feature unlocked with Change for this policy always writes.
    if (!existingLink && !parentLink && items.length === 0 && !checkIntervalEdited && inheritance === "cumulative") return true;
    const result = await save(existingLink?.id ?? null, {
      featureType: "monitors",
      featurePolicyId: null,
      inlineSettings: { items: buildPayloadItems(), inheritance, ...intervalPayload() },
    });
    if (result) {
      setCheckIntervalEdited(false);
      onLinkChanged(result, "monitors");
    }
    return !!result;
  };

  const validateCheckInterval = (): boolean => {
    if (!checkIntervalEdited) return true;
    const parsed = Number(checkInterval);
    const ok = Number.isInteger(parsed) && parsed >= CHECK_INTERVAL_MIN && parsed <= CHECK_INTERVAL_MAX;
    setCheckIntervalError(ok ? undefined : i18n.t("policies:configurationPolicies.featureTabs.monitorsTab.checkIntervalInvalid"));
    return ok;
  };

  const handleSave = async () => {
    clearError();
    if (!validateCheckInterval()) return;
    if (!(await saveAttachments())) return;
  };

  const handleRemove = async () => {
    if (!existingLink) return;
    clearError();
    if (!validateCheckInterval()) return;
    const result = await save(existingLink.id, {
      featureType: "monitors",
      featurePolicyId: null,
      // Remove = stop overriding: an empty `replace` link would block every
      // monitor the parent attaches, so the kept link goes back to cumulative.
      inlineSettings: { items: [], inheritance: "cumulative", ...intervalPayload() },
    }, { successMessage: i18n.t("policies:configurationPolicies.featureTabs.removedDone") });
    if (result) {
      onLinkChanged(result, "monitors");
      setCheckIntervalEdited(false);
      setItems([]);
      setInheritance("cumulative");
    }
  };


  const handleRevert = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id, { toParent: true });
    // D11 retains an empty link when it owns collection settings.
    // Read back the server state so that interval remains visible after revert.
    if (ok) await refreshLinks();
  };

  // Retired links are hidden by the policy API; conversion checks its own sources and hides empty previews.
  const conversion = policyId && (
    <>
      <NeedsConversionPanel key={policyId} policyId={policyId} hasLegacyRows readOnly={readOnly} onChanged={() => void refreshLinks()} />
      <ConversionLedger policyId={policyId} revision={ledgerRevision} readOnly={readOnly} onChanged={() => void refreshLinks()} />
    </>
  );

  return (
    <>
    <FeatureTabShell
      title={meta.label}
      description={meta.description}
      icon={<Radar className="h-5 w-5" />}
      isConfigured={!!existingLink || isInherited}
      saving={saving}
      error={error}
      onSave={handleSave}
      {...featureEditProps(existingLink, parentLink, { remove: handleRemove, reset: handleRevert })}
      isInherited={isInherited}
      {...change.shellProps}
    >
      <DuplicateConditionNotice hits={findDuplicateConditions({ attached: items, catalog, inlineRules, watches })} />
      <div className="space-y-6">
        <p data-testid="monitors-tab-help" className="text-sm text-muted-foreground">
          {t('configurationPolicies.featureTabs.monitorsTab.helpText')}
        </p>
        <div>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <label className="text-sm font-medium" htmlFor="monitors-tab-attach-select">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.monitorsTab.attachMonitor",
            )}
          </label>
          {/* Attaching a new monitor needs the policy's id: not offered on the create page. */}
          {policyId && mayCreateMonitor && (
            <a data-testid="monitors-tab-create"
              href={`/alerts/monitors/new#policy=${encodeURIComponent(policyId)}`}
              className="inline-flex h-9 items-center rounded-md border px-3 text-sm hover:bg-muted">
              {t('configurationPolicies.featureTabs.monitorsTab.createMonitor')}
            </a>
          )}
          </div>
          <select
            id="monitors-tab-attach-select"
            data-testid="monitors-tab-attach-select"
            value=""
            disabled={catalogLoading || availableToAttach.length === 0}
            onChange={(e) => {
              if (e.target.value) handleAttach(e.target.value);
            }}
            className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            <option value="">
              {catalogLoading
                ? i18n.t(
                    "policies:configurationPolicies.featureTabs.monitorsTab.loadingMonitors",
                  )
                : availableToAttach.length === 0 && catalogError
                  ? i18n.t(
                      "policies:configurationPolicies.featureTabs.monitorsTab.failedToLoadMonitors",
                    )
                  : availableToAttach.length === 0
                  ? i18n.t(
                      "policies:configurationPolicies.featureTabs.monitorsTab.noMoreMonitorsToAttach",
                    )
                  : i18n.t(
                      "policies:configurationPolicies.featureTabs.monitorsTab.selectAMonitorToAttach",
                    )}
            </option>
            {availableToAttach.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name} ({m.kind})
              </option>
            ))}
          </select>
          <StateRegion
            label={i18n.t("policies:configurationPolicies.featureTabs.monitorsTab.attachMonitor")}
            className="mt-1"
          >
            {catalogError?.kind === "forbidden" ? (
              <p role="alert" className="text-xs text-muted-foreground" data-testid="monitors-tab-catalog-denied">
                {i18n.t("policies:configurationPolicies.featureTabs.monitorsTab.monitorsUnread")}{" "}
                {i18n.t("common:shared.accessDenied.message")}
              </p>
            ) : catalogError ? (
              <ReadFailed
                message={i18n.t("policies:configurationPolicies.featureTabs.monitorsTab.monitorsUnread")}
                onRetry={() => setCatalogRevision((n) => n + 1)}
                retrying={catalogLoading}
                testId="monitors-tab-catalog-failed"
              />
            ) : null}
          </StateRegion>
        </div>

        {!catalogLoading && !catalogError && builtIns.length > 0 && !anyBuiltInAttached && (
          <div data-testid="monitors-tab-recommended" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-dashed p-3 text-sm">
            <div>
              <p className="font-medium">{t('configurationPolicies.featureTabs.monitorsTab.recommended.title')}</p>
              <p className="text-muted-foreground">{t('configurationPolicies.featureTabs.monitorsTab.recommended.body', {
                names: new Intl.ListFormat(resolvedFormattingLocale(), { style: 'long', type: 'conjunction' }).format(builtIns.map((b) => b.name)),
              })}</p>
            </div>
            <button type="button" data-testid="monitors-tab-recommended-attach"
              className="inline-flex min-h-9 items-center rounded-md bg-primary px-3 text-left text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
              onClick={attachBuiltIns}>
              {t('configurationPolicies.featureTabs.monitorsTab.recommended.action')}
            </button>
          </div>
        )}

        <fieldset className="rounded-md border bg-background p-4" data-testid="monitors-tab-agent-collection">
          <legend className="px-1 text-sm font-medium">
            {i18n.t("policies:configurationPolicies.featureTabs.monitorsTab.agentCollectionTitle")}
          </legend>
          <label className="mt-2 block text-sm" htmlFor="monitors-tab-check-interval">
            {i18n.t("policies:configurationPolicies.featureTabs.monitorsTab.checkIntervalLabel")}
          </label>
          <input
            id="monitors-tab-check-interval"
            data-testid="monitors-tab-check-interval"
            type="number"
            min={CHECK_INTERVAL_MIN}
            max={CHECK_INTERVAL_MAX}
            step={1}
            value={checkInterval}
            disabled={change.locked}
            onChange={(e) => { setCheckInterval(e.target.value); setCheckIntervalEdited(true); setCheckIntervalError(undefined); }}
            className="mt-1 h-9 w-40 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
          {isIntervalInherited && (
            <p className="mt-1 text-xs text-muted-foreground" data-testid="monitors-tab-check-interval-inherited">
              {t("configurationPolicies.featureTabs.monitorsTab.inherited")}
            </p>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            {i18n.t("policies:configurationPolicies.featureTabs.monitorsTab.checkIntervalHint")}
          </p>
          {checkIntervalError && <p className="mt-1 text-xs text-destructive">{checkIntervalError}</p>}
        </fieldset>

        <fieldset className="rounded-md border bg-background p-4" data-testid="monitors-tab-inheritance">
          <legend className="px-1 text-sm font-medium">
            {i18n.t("policies:configurationPolicies.featureTabs.monitorsTab.inheritanceTitle")}
          </legend>
          {(["cumulative", "replace"] as const).map((mode) => (
            <label key={mode} className="mt-2 flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="monitors-tab-inheritance"
                data-testid={`monitors-tab-inheritance-${mode}`}
                checked={inheritance === mode}
                disabled={change.locked}
                onChange={() => setInheritance(mode)}
              />
              <span>
                <span className="font-medium">
                  {i18n.t(/* i18n-dynamic */ `policies:configurationPolicies.featureTabs.monitorsTab.inheritance.${mode}`)}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {i18n.t(/* i18n-dynamic */ `policies:configurationPolicies.featureTabs.monitorsTab.inheritance.${mode}Hint`)}
                </span>
              </span>
            </label>
          ))}
          {inheritance === "replace" && parentItems.length > 0 && (
            <div className="mt-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs" data-testid="monitors-tab-ignored-inherited">
              <p className="font-medium">
                {i18n.t("policies:configurationPolicies.featureTabs.monitorsTab.ignoredInherited", { count: parentItems.length })}
              </p>
              <ul className="mt-1 list-disc pl-4">
                {parentItems.map((it) => (
                  <li key={it.monitorId}>{catalogById.get(it.monitorId)?.name ?? it.monitorId}</li>
                ))}
              </ul>
            </div>
          )}
        </fieldset>

        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.monitorsTab.noMonitorsAttached",
            )}
          </p>
        ) : (
          <ul className="space-y-2">
            {items.map((it) => {
              const monitor = catalogById.get(it.monitorId);
              // #6493: an item can outlive the monitor it points at — the
              // monitor was deleted (its config_policy_monitors row went with
              // it via ON DELETE CASCADE, but a stale copy can still surface
              // here from a link saved before that delete). Once the catalog
              // fetch has actually finished (not still loading, not errored),
              // a missing catalog entry means the monitor is gone, not that
              // the catalog hasn't loaded yet — render that explicitly rather
              // than falling back to a bare, meaningless UUID.
              const isDeleted = !monitor && !catalogLoading && !catalogError;
              const overrideValue =
                typeof it.overrides?.value === "number" ||
                typeof it.overrides?.value === "string"
                  ? String(it.overrides.value)
                  : "";
              const usesOverrideValue = !!monitor && KINDS_WITH_OVERRIDE_VALUE.has(monitor.kind);
              const numberField = KINDS_WITH_OVERRIDE_NUMBER.get(monitor?.kind as "disk_runway" | "time_sync");
              const ownNumber = numberField && monitor?.condition?.[numberField.key];
              const overrideNumber = numberField && it.overrides?.[numberField.key];
              const numberId = `monitors-tab-item-override-number-${it.monitorId}`;
              const hasOverrides = !!it.overrides && Object.keys(it.overrides).length > 0;
              return (
                <li
                  key={it.monitorId}
                  data-testid={`monitors-tab-item-${it.monitorId}`}
                  className={`rounded-md border bg-background px-4 py-3 ${isDeleted ? "border-destructive/40" : ""}`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      {isDeleted ? (
                        <p
                          className="truncate text-sm font-medium text-destructive"
                          data-testid={`monitors-tab-item-deleted-${it.monitorId}`}
                        >
                          {i18n.t(
                            "policies:configurationPolicies.featureTabs.monitorsTab.monitorDeleted",
                          )}
                        </p>
                      ) : (
                        <p className="truncate text-sm font-medium">
                          {monitor && (
                            <a data-testid={`monitors-tab-item-link-${it.monitorId}`}
                              href={`/alerts/monitors/${encodeURIComponent(it.monitorId)}`}
                              className="text-primary hover:underline">
                              {monitor.name}
                            </a>
                          )}
                          {!monitor && catalogError && <MissingValue reason="unknown" />}
                        </p>
                      )}
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        {monitor?.kind && <span>{monitor.kind}</span>}
                        {monitor?.severity && (
                          <span
                            className={`inline-flex items-center rounded-full border px-2 py-0.5 font-medium ${SEVERITY_BADGE[monitor.severity] ?? "border-muted bg-muted text-muted-foreground"}`}
                          >
                            {monitor.severity}
                          </span>
                        )}
                        {isInherited && (
                          <span className="inline-flex items-center rounded-full border border-blue-500/40 bg-blue-500/20 px-2 py-0.5 font-medium text-blue-700">
                            {i18n.t(
                              "policies:configurationPolicies.featureTabs.monitorsTab.inherited",
                            )}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        data-testid={`monitors-tab-item-enabled-${it.monitorId}`}
                        onClick={() => handleToggleEnabled(it.monitorId)}
                        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${it.enabled ? "bg-emerald-500/80" : "bg-muted"}`}
                      >
                        <span
                          className={`inline-block h-5 w-5 rounded-full bg-white transition ${it.enabled ? "translate-x-5" : "translate-x-1"}`}
                        />
                      </button>
                      <button
                        type="button"
                        data-testid={`monitors-tab-item-detach-${it.monitorId}`}
                        onClick={() => handleDetach(it.monitorId)}
                        className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-destructive"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                  {(usesOverrideValue || numberField || hasOverrides) && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {numberField && (
                      <>
                      <label className="text-xs text-muted-foreground" htmlFor={numberId}>
                        {numberField.key === "withinDays"
                          ? i18n.t("monitoring:monitors.fields.disk_runway.withinDays")
                          : i18n.t("monitoring:monitors.fields.time_sync.consecutiveSnapshots")}
                      </label>
                      <NumberInput
                        id={numberId}
                        data-testid={numberId}
                        aria-describedby={`${numberId}-hint`}
                        min={numberField.min}
                        max={numberField.max}
                        step={1}
                        value={typeof overrideNumber === "number" ? overrideNumber : null}
                        onValueChange={(value) => setOverride(it.monitorId, numberField.key, value)}
                        // NumberInput keeps the last number of an emptied field; here empty is a choice.
                        onInput={(e) => {
                          const input = e.currentTarget;
                          if (input.value === "" && !input.validity.badInput) setOverride(it.monitorId, numberField.key, undefined);
                        }}
                        className="h-8 w-24 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      />
                      <p id={`${numberId}-hint`} className="basis-full text-xs text-muted-foreground">
                        {t("configurationPolicies.featureTabs.monitorsTab.overrideOwnHint", {
                          value: typeof ownNumber === "number" ? ownNumber : numberField.standard,
                          min: numberField.min,
                          max: numberField.max,
                        })}
                      </p>
                      </>
                    )}
                    {(usesOverrideValue || overrideValue !== "") && (
                      <>
                      <label
                        className="text-xs text-muted-foreground"
                        htmlFor={`monitors-tab-item-override-${it.monitorId}`}
                      >
                        {i18n.t(
                          "policies:configurationPolicies.featureTabs.monitorsTab.overrideValue",
                        )}
                      </label>
                      <input
                        id={`monitors-tab-item-override-${it.monitorId}`}
                        type="number"
                        data-testid={`monitors-tab-item-override-${it.monitorId}`}
                        value={overrideValue}
                        onChange={(e) => handleOverrideValueChange(it.monitorId, e.target.value)}
                        className="h-8 w-24 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      />
                      </>
                    )}
                    {hasOverrides && (
                      <span className="text-xs text-muted-foreground">
                        {i18n.t(
                          "policies:configurationPolicies.featureTabs.monitorsTab.overridesLabel",
                        )}{" "}
                        {JSON.stringify(it.overrides)}
                      </span>
                    )}
                    {monitor && !usesOverrideValue && overrideValue !== "" && (
                      <p data-testid={`monitors-tab-item-override-ignored-${it.monitorId}`} className="basis-full text-xs text-warning-ink">
                        {t("configurationPolicies.featureTabs.monitorsTab.overrideIgnored")}
                      </p>
                    )}
                  </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {/* Conversion writes its own records and is not part of this form's Save (#12469). */}
        {!readOnly && conversion && <div data-feature-dirty-ignore className="space-y-6">{conversion}</div>}
      </div>
    </FeatureTabShell>
    {/* For reading it stands outside the locked form, where Retry and "more" would do nothing. Both reads ask for alerts:read. */}
    {readOnly && conversion && can("alerts", "read") && (
      <div data-testid="monitors-tab-conversion-reading" className="mt-6 space-y-6 empty:hidden">{conversion}</div>
    )}
    </>
  );
}
