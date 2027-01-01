import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { fetchEdrTenants, mapEdrTenant, type EdrTenantList } from "@/lib/edrProviders";
import { formatDate, formatRelativeTime } from "@/lib/dateTimeFormat";
import { usePermissions } from "@/lib/permissions";
import { handleActionError, mayHaveHappened } from "@/lib/runAction";
import { useOpensRecords } from "@/hooks/useOpensRecords";
import { useSortedPages } from "../settings/useSortedPages";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { EntityLink } from "../shared/EntityLink";
import { ListPager } from "../shared/list/ListPager";
import { SortableTh } from "../shared/SortableTh";
import { showToast } from "../shared/Toast";
import "@/lib/i18n";

export type EdrMappingOrg = { id: string; name: string };

/**
 * `orgId: null` on the wire means two things to the API: a never-decided tenant
 * keeps mapping_source NULL so auto-mapping retries it, while an explicit unmap
 * sets `manual_unmapped`, which auto-mapping must never touch. The empty-string
 * placeholder therefore stays INERT.
 */
const UNMAPPED = "__unmapped__";

/**
 * Copy for `edr_tenants.installer_fetch_error`. Every code in
 * EDR_INSTALLER_FETCH_ERROR_CODES has an entry (the test pins it); a code from a
 * newer API falls back to generic copy instead of showing a raw key.
 */
const INSTALLER_ERROR_COPY: Record<string, string> = {
  packages_api_disabled: "edrProviders.installer.packagesApiDisabled",
  no_package: "edrProviders.installer.noPackage",
  multiple_packages: "edrProviders.installer.multiplePackages",
  malformed_response: "edrProviders.installer.malformedResponse",
  url_rejected: "edrProviders.installer.urlRejected",
  vendor_error: "edrProviders.installer.vendorError",
};

/** The change that was asked for, and the organization that loses the tenant: the answer counts for that one only. */
interface Remap {
  tenantId: string;
  tenant: string;
  fromOrgId: string;
  from: string;
  to: string;
  orgId: string | null;
  /** Another person moved the tenant after the question was first asked. */
  changed?: boolean;
}

type Row = EdrTenantList["rows"][number];
const NONE: Row[] = [];

export default function EdrTenantMapping({
  connectionId,
  orgs,
  canManage: managesProviders,
  onChanged,
}: {
  connectionId: string;
  orgs: EdrMappingOrg[];
  canManage: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation("integrations");
  // PUT /edr/tenants/:id/mapping asks for organizations:write as well.
  const canManage = usePermissions().can("organizations", "write") && managesProviders;
  const opens = useOpensRecords();
  const [data, setData] = useState<EdrTenantList | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState<Record<string, boolean>>({});

  const [remap, setRemap] = useState<Remap | null>(null);
  const openQuestion = useRef(remap);
  openQuestion.current = remap;

  // Reads may overlap: an older answer never replaces a newer one.
  const begun = useRef(0);
  const applied = useRef(0);
  const readTenants = useCallback(async () => {
    const read = ++begun.current;
    const next = await fetchEdrTenants(connectionId);
    if (read > applied.current) {
      applied.current = read;
      setData(next);
    }
    return next;
  }, [connectionId]);

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      await readTenants();
    } catch (err) {
      console.error("[EdrTenantMapping] load:", err);
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [readTenants]);

  useEffect(() => {
    void load();
  }, [load]);

  const orgName = (id: string) => orgs.find((o) => o.id === id)?.name ?? id;

  const targetName = (orgId: string | null) => (orgId ? orgName(orgId) : t("edrProviders.keepUnmapped"));
  const tenantName = (row: Row) => row.vendorTenantName ?? row.vendorTenantId;
  const questionFor = (row: Row, fromOrgId: string, orgId: string | null, changed = false): Remap => ({
    tenantId: row.id,
    tenant: tenantName(row),
    fromOrgId,
    from: row.orgName ?? orgName(fromOrgId),
    to: targetName(orgId),
    orgId,
    changed,
  });

  /** The tenant is no longer where the person saw it: asks anew, or says that there is nothing left to take away. */
  const askAnew = (tenantId: string, tenant: string, row: Row | undefined, orgId: string | null) => {
    // The question of another tenant is not replaced under the person's hand.
    const otherOpen = openQuestion.current !== null && openQuestion.current.tenantId !== tenantId;
    if (!otherOpen && row?.orgId && row.orgId !== orgId) {
      setRemap(questionFor(row, row.orgId, orgId, true));
      return;
    }
    setRemap((open) => (open?.tenantId === tenantId ? null : open));
    showToast({ type: "warning", message: t("edrProviders.tenantRemapChanged", { tenant }) });
  };

  // The list was read again while a question is open.
  useEffect(() => {
    if (!remap || !data || saving[remap.tenantId]) return;
    const row = data.rows.find((r) => r.id === remap.tenantId);
    if (row?.orgId !== remap.fromOrgId) askAnew(remap.tenantId, remap.tenant, row, remap.orgId);
    // Only a new list can contradict the question.
  }, [data]);

  /** `fromOrgId` is where the person saw the tenant: it is sent only while that is still so. */
  const handleMap = async (tenantId: string, tenant: string, fromOrgId: string | null, orgId: string | null) => {
    setSaving((s) => ({ ...s, [tenantId]: true }));
    try {
      let current: EdrTenantList;
      try {
        current = await readTenants();
      } catch (err) {
        console.error("[EdrTenantMapping] read before the change:", err);
        showToast({ type: "error", message: t("edrProviders.errorLoadTenants") });
        return;
      }
      const row = current.rows.find((r) => r.id === tenantId);
      if (!row || row.orgId !== fromOrgId) {
        askAnew(tenantId, tenant, row, orgId);
        return;
      }
      await mapEdrTenant(tenantId, orgId, {
        errorFallback: t("edrProviders.errorMap"),
        successMessage: t("edrProviders.mappedToast"),
        // Another connection of this partner already maps the same vendor tenant (409).
        friendly: (code, _message, body) => {
          const connection = (body as { connectionName?: unknown } | null)?.connectionName;
          return code === "tenant_mapped_elsewhere" && typeof connection === "string"
            ? t("edrProviders.errorMappedElsewhere", { connection })
            : undefined;
        },
      });
      // Another row may have asked its own question meanwhile.
      setRemap((open) => (open?.tenantId === tenantId ? null : open));
      onChanged();
      await load();
    } catch (err) {
      handleActionError(err, t("edrProviders.errorMap"));
      if (mayHaveHappened(err)) {
        // The list says whether it was changed: then the question is answered.
        const now = await readTenants().catch(() => null);
        const row = now?.rows.find((r) => r.id === tenantId);
        if (row?.orgId === orgId) setRemap((open) => (open?.tenantId === tenantId ? null : open));
        else if (row && row.orgId !== fromOrgId) askAnew(tenantId, tenant, row, orgId);
      }
    } finally {
      setSaving((s) => ({ ...s, [tenantId]: false }));
    }
  };

  const onSelect = (row: Row, value: string) => {
    if (value === "") return; // inert placeholder
    const next = value === UNMAPPED ? null : value;
    // Re-mapping an already-mapped tenant is destructive server-side (the old
    // org's endpoints are deleted, detections detached), so ask first. The
    // controlled select stays on its old value until then.
    if (row.orgId && next !== row.orgId) {
      setRemap(questionFor(row, row.orgId, next));
      return;
    }
    void handleMap(row.id, tenantName(row), row.orgId, next);
  };

  const list = useSortedPages({
    rows: data?.rows ?? NONE,
    testId: `edr-tenants-${connectionId}`,
    // Every connection has a list of its own, so the address holds none of them.
    inAddress: false,
    valueOf: {
      tenant: tenantName,
      endpoints: (row) => row.endpointCount ?? 0,
      detections: (row) => row.openDetectionCount ?? 0,
      synced: (row) => (row.lastDetectionSyncAt ? Date.parse(row.lastDetectionSyncAt) : null),
      org: (row) => (row.orgId ? (row.orgName ?? orgName(row.orgId)) : null),
      // Mapped tenants by how they were mapped, then the ones without an organization.
      status: (row) => (row.orgId ? (row.mappingSource ? t(/* i18n-dynamic */ `edrProviders.mappingSource.${row.mappingSource}`) : t("edrProviders.keepUnmapped")) : null),
    },
  });

  return (
    <div data-testid={`edr-mapping-${connectionId}`} className="mt-6 rounded-lg border bg-card p-5 shadow-xs">
      <h4 className="text-sm font-semibold text-foreground">{t("edrProviders.mappingTitle")}</h4>
      <p className="mt-1 text-sm text-muted-foreground">{t("edrProviders.mappingHelp")}</p>

      {loading ? (
        <div className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> {t("common:states.loading")}
        </div>
      ) : loadError || !data ? (
        <div data-testid="edr-mapping-error" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {t("edrProviders.errorLoadTenants")}
        </div>
      ) : (
        <>
          <p data-testid="edr-mapping-summary" className="mt-2 text-xs text-muted-foreground">
            {t("edrProviders.unmappedSummary", {
              tenants: data.summary.unmappedTenants,
              endpoints: data.summary.unmappedEndpointCount,
            })}
          </p>
          {data.rows.length === 0 ? (
            <p data-testid="edr-mapping-empty" className="mt-4 rounded-md border border-dashed p-4 text-sm text-muted-foreground">
              {t("edrProviders.mappingEmpty")}
            </p>
          ) : (
            <>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[820px] text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <SortableTh {...list.column("tenant", t("edrProviders.vendorTenant"))} className="px-0 pb-2 pr-4 pt-0" />
                    <SortableTh {...list.column("endpoints", t("edrProviders.endpoints"))} className="px-0 pb-2 pr-4 pt-0" />
                    <SortableTh {...list.column("detections", t("edrProviders.openDetections"))} className="px-0 pb-2 pr-4 pt-0" />
                    <SortableTh {...list.column("synced", t("edrProviders.lastDetectionSync"))} className="px-0 pb-2 pr-4 pt-0" />
                    <SortableTh {...list.column("org", t("common:labels.organization"))} className="px-0 pb-2 pr-4 pt-0" />
                    <SortableTh {...list.column("status", t("common:labels.status"))} className="px-0 pb-2 pt-0" />
                  </tr>
                </thead>
                <tbody>
                  {list.pageRows.map((row) => {
                    const suggestion = data.suggestions.find((s) => s.tenantId === row.id);
                    const showSuggestion = canManage && !!suggestion && !row.orgId;
                    return (
                      <tr key={row.id} data-testid={`edr-tenant-row-${row.id}`} className="border-b align-top last:border-0">
                        <td className="py-3 pr-4">
                          <div className="font-medium">{row.vendorTenantName ?? row.vendorTenantId}</div>
                          <div className="text-xs text-muted-foreground">{row.vendorTenantId}</div>
                          {row.vendorMissingSince && (
                            <div
                              data-testid={`edr-tenant-missing-${row.id}`}
                              className="mt-1 text-xs text-amber-700"
                            >
                              {t("edrProviders.missingSince", { date: formatDate(row.vendorMissingSince) })}
                            </div>
                          )}
                          {row.installerFetchError ? (
                            <div
                              data-testid={`edr-tenant-installer-status-${row.id}`}
                              className="mt-1 text-xs text-amber-700"
                            >
                              {t(/* i18n-dynamic */ INSTALLER_ERROR_COPY[row.installerFetchError] ?? "edrProviders.installer.unavailable")}
                            </div>
                          ) : row.hasInstallerSecret && row.installerFetchedAt ? (
                            <div
                              data-testid={`edr-tenant-installer-status-${row.id}`}
                              className="mt-1 text-xs text-muted-foreground"
                            >
                              {t("edrProviders.installer.ready", { time: formatRelativeTime(row.installerFetchedAt) })}
                            </div>
                          ) : null}
                        </td>
                        <td className="py-3 pr-4 text-muted-foreground">{row.endpointCount ?? 0}</td>
                        <td className="py-3 pr-4 text-muted-foreground">{row.openDetectionCount ?? 0}</td>
                        <td className="py-3 pr-4 text-muted-foreground">
                          {row.lastDetectionSyncAt ? formatRelativeTime(row.lastDetectionSyncAt) : t("edrProviders.never")}
                        </td>
                        <td className="py-3 pr-4">
                          {canManage ? (
                            <div className="flex flex-col gap-2">
                              <select
                                data-testid={`edr-tenant-select-${row.id}`}
                                aria-label={`${t("common:labels.organization")}: ${tenantName(row)}`}
                                value={row.orgId ?? (row.mappingSource === "manual_unmapped" ? UNMAPPED : "")}
                                onChange={(e) => onSelect(row, e.target.value)}
                                disabled={saving[row.id]}
                                className="h-9 w-full max-w-xs rounded-md border bg-background px-2 text-sm disabled:opacity-50"
                              >
                                <option value="">{t("edrProviders.selectOrganization")}</option>
                                <option value={UNMAPPED}>{t("edrProviders.keepUnmapped")}</option>
                                {row.orgId && !orgs.some((o) => o.id === row.orgId) && (
                                  <option value={row.orgId}>{row.orgName ?? row.orgId}</option>
                                )}
                                {orgs.map((org) => (
                                  <option key={org.id} value={org.id}>
                                    {org.name}
                                  </option>
                                ))}
                              </select>
                              {showSuggestion && suggestion && (
                                <div className="flex flex-wrap items-center gap-2">
                                  <span
                                    data-testid={`edr-tenant-suggestion-${row.id}`}
                                    className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-xs text-sky-700"
                                  >
                                    {t("edrProviders.suggested", { org: orgName(suggestion.orgId) })}
                                  </span>
                                  <button
                                    type="button"
                                    data-testid={`edr-tenant-apply-${row.id}`}
                                    disabled={saving[row.id]}
                                    onClick={() => void handleMap(row.id, tenantName(row), row.orgId, suggestion.orgId)}
                                    className="rounded-md border px-2 py-1 text-xs font-medium disabled:opacity-50"
                                  >
                                    {t("common:actions.apply")}
                                  </button>
                                </div>
                              )}
                            </div>
                          ) : row.orgId ? (
                            <EntityLink kind="org" id={opens.org ? row.orgId : ""} name={row.orgName ?? orgName(row.orgId)} tone="muted" />
                          ) : (
                            <span className="text-muted-foreground">{t("edrProviders.keepUnmapped")}</span>
                          )}
                        </td>
                        <td className="py-3">
                          {saving[row.id] ? (
                            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                          ) : row.orgId ? (
                            <div className="flex items-center gap-1.5">
                              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                              {row.mappingSource && (
                                <span
                                  data-testid={`edr-tenant-source-${row.id}`}
                                  className="text-xs text-muted-foreground"
                                >
                                  {t(/* i18n-dynamic */ `edrProviders.mappingSource.${row.mappingSource}`)}
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">{t("edrProviders.keepUnmapped")}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {list.pager && <ListPager {...list.pager} />}
            </>
          )}
        </>
      )}

      {remap && (
        <ConfirmDialog
          open
          onClose={() => { if (!saving[remap.tenantId]) setRemap(null); }}
          onConfirm={() => void handleMap(remap.tenantId, remap.tenant, remap.fromOrgId, remap.orgId)}
          title={t("edrProviders.tenantRemapTitle", { tenant: remap.tenant })}
          message={remap.orgId
            ? t("edrProviders.tenantRemapConfirm", { tenant: remap.tenant, from: remap.from, to: remap.to })
            : t("edrProviders.tenantUnmapConfirm", { tenant: remap.tenant, from: remap.from })}
          confirmLabel={t("edrProviders.tenantRemapAction")}
          isLoading={saving[remap.tenantId]}
          confirmTestId="edr-tenant-remap-confirm"
        >
          {remap.changed && (
            <p role="alert" className="mt-3 text-sm font-medium text-warning-strong">
              {t("edrProviders.tenantRemapChanged", { tenant: remap.tenant })}
            </p>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
