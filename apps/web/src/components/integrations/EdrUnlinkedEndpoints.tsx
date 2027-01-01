import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { DeviceOptionPicker } from "../filters/DeviceOptionPicker";
import { useSortedPages } from "../settings/useSortedPages";
import { Dialog } from "../shared/Dialog";
import { ListPager } from "../shared/list/ListPager";
import { SortableTh } from "../shared/SortableTh";
import { useDeviceOptions } from "../../hooks/useDeviceOptions";
import { fetchEdrEndpoints, linkEdrEndpoint, type EdrEndpoint } from "@/lib/edrProviders";
import { formatRelativeTime } from "@/lib/dateTimeFormat";
import { usePermissions } from "@/lib/permissions";
import { handleActionError } from "@/lib/runAction";
import "@/lib/i18n";

type EndpointFilter = "unlinked" | "ambiguous";

export default function EdrUnlinkedEndpoints({ connectionId }: { connectionId: string }) {
  const { t } = useTranslation("integrations");
  // What PUT /edr/endpoints/:id/link asks for. The endpoints are the organization's own, so
  // the management of the whole partner, which the connection asks for, is not needed here.
  const canLink = usePermissions().can("devices", "write");
  const [filter, setFilter] = useState<EndpointFilter>("unlinked");
  const [rows, setRows] = useState<EdrEndpoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [linking, setLinking] = useState<EdrEndpoint | null>(null);

  // An older answer, also one for the former filter, never replaces a newer one.
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setLoadError(false);
    try {
      const next = await fetchEdrEndpoints({ connectionId, state: filter });
      if (mine === seq.current) setRows(next);
    } catch (err) {
      if (mine !== seq.current) return;
      console.error("[EdrUnlinkedEndpoints] load:", err);
      setLoadError(true);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [connectionId, filter]);

  // For a save that ends after the filter changed: it reads what is on screen then.
  const latestLoad = useRef(load);
  useEffect(() => {
    latestLoad.current = load;
    setLoading(true);
    void load();
  }, [load]);

  const healthLabel = (row: EdrEndpoint): string => (row.stateStale
    ? t("edrProviders.healthStale")
    : t(/* i18n-dynamic */ `edrProviders.healthValue.${row.health}`));
  const list = useSortedPages({
    rows,
    testId: `edr-endpoints-${connectionId}`,
    // Every connection has a list of its own, so the address holds none of them.
    inAddress: false,
    valueOf: {
      hostname: (row) => row.hostname ?? row.vendorEndpointId,
      tenant: (row) => row.tenantName,
      os: (row) => row.osName,
      seen: (row) => (row.lastSeenAt ? Date.parse(row.lastSeenAt) : null),
      health: healthLabel,
    },
  });

  return (
    <div data-testid={`edr-endpoints-${connectionId}`} className="mt-6 rounded-lg border bg-card p-5 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h4 className="text-sm font-semibold text-foreground">{t("edrProviders.endpointsTitle")}</h4>
          <p className="mt-1 text-sm text-muted-foreground">{t("edrProviders.endpointsHelp")}</p>
        </div>
        <select
          data-testid="edr-endpoints-state"
          aria-label={t("edrProviders.endpointsFilter")}
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value as EndpointFilter);
            list.resetPage();
          }}
          className="h-9 rounded-md border bg-background px-2 text-sm"
        >
          <option value="unlinked">{t("edrProviders.filterUnlinked")}</option>
          <option value="ambiguous">{t("edrProviders.filterAmbiguous")}</option>
        </select>
      </div>

      {loading ? (
        <div className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> {t("common:states.loading")}
        </div>
      ) : loadError ? (
        <div data-testid="edr-endpoints-error" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {t("edrProviders.errorLoadEndpoints")}
        </div>
      ) : rows.length === 0 ? (
        <p data-testid="edr-endpoints-empty" className="mt-4 rounded-md border border-dashed p-4 text-sm text-muted-foreground">
          {t("edrProviders.endpointsEmpty")}
        </p>
      ) : (
        <>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[820px] text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <SortableTh {...list.column("hostname", t("edrProviders.hostname"))} className="px-0 pb-2 pr-4 pt-0" />
                <SortableTh {...list.column("tenant", t("edrProviders.vendorTenant"))} className="px-0 pb-2 pr-4 pt-0" />
                <SortableTh {...list.column("os", t("edrProviders.os"))} className="px-0 pb-2 pr-4 pt-0" />
                <SortableTh {...list.column("seen", t("edrProviders.lastSeen"))} className="px-0 pb-2 pr-4 pt-0" />
                <SortableTh {...list.column("health", t("edrProviders.health"))} className="px-0 pb-2 pr-4 pt-0" />
                {canLink && <th className="sticky right-0 bg-card pb-2 pl-2 font-medium">{t("edrProviders.device")}</th>}
              </tr>
            </thead>
            <tbody>
              {list.pageRows.map((row) => {
                return (
                  <tr key={row.id} data-testid={`edr-endpoint-row-${row.id}`} className="border-b align-top last:border-0">
                    <td className="py-3 pr-4 font-medium">{row.hostname ?? row.vendorEndpointId}</td>
                    <td className="py-3 pr-4 text-muted-foreground">{row.tenantName ?? "--"}</td>
                    <td className="py-3 pr-4 text-muted-foreground">{row.osName ?? "--"}</td>
                    <td data-testid={`edr-endpoint-last-seen-${row.id}`} className="py-3 pr-4 text-muted-foreground">
                      {/* Null means the provider gave no usable time, not "never seen" (#12821). */}
                      {row.lastSeenAt ? formatRelativeTime(row.lastSeenAt) : t("edrProviders.lastSeenUnknown")}
                    </td>
                    {/* #12825: as of the last details read; past the freshness bound, not verified. */}
                    <td className="py-3 pr-4 text-muted-foreground">
                      <div data-testid={`edr-endpoint-health-${row.id}`}>
                        {healthLabel(row)}
                      </div>
                      {row.vendorDetailSyncedAt && (
                        <div data-testid={`edr-endpoint-state-as-of-${row.id}`} className="text-xs">
                          {t("edrProviders.stateAsOf", { time: formatRelativeTime(row.vendorDetailSyncedAt) })}
                        </div>
                      )}
                    </td>
                    {canLink && (
                      <td className="sticky right-0 bg-card py-3 pl-2">
                        <button
                          type="button"
                          data-testid={`edr-endpoint-link-${row.id}`}
                          onClick={() => setLinking(row)}
                          className="rounded-md border px-3 py-1.5 text-xs font-medium"
                        >
                          {t("edrProviders.linkDevice")}
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {list.pager && <ListPager {...list.pager} />}
        </>
      )}
      {linking && (
        <LinkDeviceDialog
          endpoint={linking}
          onClose={() => setLinking(null)}
          onLinked={() => {
            setLinking(null);
            void latestLoad.current();
          }}
        />
      )}
    </div>
  );
}

/** Picks one device of the endpoint's own organization; the server does the search, over all of them. */
function LinkDeviceDialog({
  endpoint,
  onClose,
  onLinked,
}: {
  endpoint: EdrEndpoint;
  onClose: () => void;
  onLinked: () => void;
}) {
  const { t } = useTranslation("integrations");
  const titleId = useId();
  const [search, setSearch] = useState("");
  const [deviceId, setDeviceId] = useState("");
  const [saving, setSaving] = useState(false);
  const devices = useDeviceOptions({
    search,
    orgId: endpoint.orgId,
    includeIds: deviceId ? [deviceId] : [],
  });

  const handleLink = async () => {
    setSaving(true);
    try {
      await linkEdrEndpoint(endpoint.id, deviceId, {
        errorFallback: t("edrProviders.errorLink"),
        successMessage: t("edrProviders.linkedToast"),
      });
      onLinked();
    } catch (err) {
      handleActionError(err, t("edrProviders.errorLink"));
      setSaving(false);
    }
  };

  // Once it is sent, the question stays until the answer is known.
  const close = () => { if (!saving) onClose(); };

  return (
    <Dialog open onClose={close} title={t("edrProviders.linkDevice")} labelledBy={titleId} className="p-6">
      <h2 id={titleId} className="text-lg font-semibold">
        {t("edrProviders.linkEndpointTitle", { name: endpoint.hostname ?? endpoint.vendorEndpointId })}
      </h2>
      <DeviceOptionPicker
        className="mt-4"
        result={devices}
        selectedIds={deviceId ? [deviceId] : []}
        onSelectedIdsChange={(ids) => setDeviceId(ids[0] ?? "")}
        search={search}
        onSearchChange={setSearch}
        selectionMode="single"
        disabled={saving}
      />
      <div className="mt-6 flex justify-end gap-2">
        <button type="button" disabled={saving} onClick={close} className="rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50">
          {t("common:actions.cancel")}
        </button>
        <button
          type="button"
          data-testid="edr-endpoint-link-confirm"
          disabled={saving || !deviceId || !devices.canSubmit}
          onClick={() => void handleLink()}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {t("edrProviders.link")}
        </button>
      </div>
    </Dialog>
  );
}
