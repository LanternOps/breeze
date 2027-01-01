import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime as formatUserDateTime } from "@/lib/dateTimeFormat";
import { errorKindOf } from "@/lib/httpError";
import {
  edrProviderLabel,
  fetchEdrEndpoints,
  type EdrEndpoint,
} from "@/lib/edrProviders";
import EdrActionButtons from "./EdrActionButtons";
import EdrActionHistory from "./EdrActionHistory";
import "@/lib/i18n";

function fmt(value: string | null, timezone?: string): string {
  if (!value) return "-";
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? "-"
    : formatUserDateTime(d, timezone ? { timeZone: timezone } : undefined);
}

type Props = {
  deviceId: string;
  orgId: string;
  timezone?: string;
  /** Counts the actions that the tab's threat list sent: the action history is read again after each. */
  threatActionsSent?: number;
};

export default function DeviceEdrGenericSection({ deviceId, orgId, timezone, threatActionsSent = 0 }: Props) {
  const { t } = useTranslation("devices");
  const [loading, setLoading] = useState(true);
  const [endpoints, setEndpoints] = useState<EdrEndpoint[]>([]);
  const [failed, setFailed] = useState(false);
  const [actionTick, setActionTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFailed(false);
    fetchEdrEndpoints({ deviceId, orgId, state: "linked" })
      .then((rows) => {
        if (!cancelled) setEndpoints(rows);
      })
      .catch((err) => {
        if (cancelled) return;
        setEndpoints([]);
        setFailed(errorKindOf(err) !== "denied");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [deviceId, orgId]);

  // After a request, re-read the endpoints quietly (no loading flash) so each
  // button's availability reflects the new in-flight row (#12789).
  useEffect(() => {
    if (actionTick === 0) return;
    let cancelled = false;
    fetchEdrEndpoints({ deviceId, orgId, state: "linked" })
      .then((rows) => {
        if (!cancelled) setEndpoints(rows);
      })
      .catch((err) => {
        // Keep the previous list; dispatch still refuses a duplicate (409).
        console.warn("[DeviceEdrGenericSection] endpoint refresh failed", err);
      });
    return () => {
      cancelled = true;
    };
  }, [actionTick, deviceId]);

  if (loading || (!failed && endpoints.length === 0)) return null;

  const providerName = (key: string) => edrProviderLabel(key) ?? key;
  const connectionsByProvider = new Map<string, Set<string>>();
  for (const e of endpoints) {
    const set = connectionsByProvider.get(e.provider) ?? new Set<string>();
    set.add(e.connectionId);
    connectionsByProvider.set(e.provider, set);
  }
  const duplicateProviders = [...connectionsByProvider.entries()]
    .filter(([, conns]) => conns.size > 1)
    .map(([provider]) => provider);

  return (
    <div className="mt-6 border-t pt-4" data-testid="device-edr-generic-section">
      <h4 className="mb-3 text-sm font-semibold">{t("deviceEdrGenericSection.title")}</h4>

      {failed && (
        <p className="mb-3 text-xs text-muted-foreground" data-testid="device-edr-generic-error">
          {t("deviceEdrGenericSection.loadError")}
        </p>
      )}

      {duplicateProviders.map((provider) => (
        <div
          key={provider}
          data-testid={`device-edr-duplicate-${provider}`}
          className="mb-3 rounded-md border border-yellow-500/40 bg-yellow-500/10 p-3 text-sm text-yellow-800"
        >
          {t("deviceEdrGenericSection.duplicateNotice", { provider: providerName(provider) })}
        </div>
      ))}

      <div className="space-y-3">
        {endpoints.map((e) => {
          return (
            <div key={e.id} data-testid={`device-edr-endpoint-${e.id}`} className="rounded-md border p-3">
              <div className="mb-2 flex flex-wrap items-baseline gap-2">
                <span className="text-sm font-semibold">{providerName(e.provider)}</span>
                {e.tenantName && <span className="text-xs text-muted-foreground">{e.tenantName}</span>}
              </div>
              <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
                {/* #12825: health / online are as of the last details read; past the server's
                    freshness bound they are not verified, never shown as healthy or online. */}
                <div className="flex gap-2">
                  <dt className="text-muted-foreground">{t("deviceEdrGenericSection.fields.health")}</dt>
                  <dd>
                    <span data-testid={`device-edr-health-${e.id}`}>
                      {e.stateStale
                        ? t("deviceEdrGenericSection.healthStale")
                        : t(/* i18n-dynamic */ `deviceEdrGenericSection.health.${e.health}`)}
                    </span>
                    {e.vendorDetailSyncedAt && !Number.isNaN(new Date(e.vendorDetailSyncedAt).getTime()) && (
                      <span data-testid={`device-edr-state-as-of-${e.id}`} className="ml-2 text-xs text-muted-foreground">
                        {t("deviceEdrGenericSection.stateAsOf", { time: fmt(e.vendorDetailSyncedAt, timezone) })}
                      </span>
                    )}
                  </dd>
                </div>
                <div className="flex gap-2">
                  <dt className="text-muted-foreground">{t("deviceEdrGenericSection.fields.status")}</dt>
                  <dd data-testid={`device-edr-status-${e.id}`}>
                    {e.online === null || e.stateStale
                      ? t("deviceEdrGenericSection.online.unknown")
                      : e.online
                        ? t("deviceEdrGenericSection.online.online")
                        : t("deviceEdrGenericSection.online.offline")}
                  </dd>
                </div>
                <div className="flex gap-2">
                  <dt className="text-muted-foreground">{t("deviceEdrGenericSection.fields.isolation")}</dt>
                  <dd>{t(/* i18n-dynamic */ `deviceEdrGenericSection.isolation.${e.isolationState}`)}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="text-muted-foreground">{t("deviceEdrGenericSection.fields.agentVersion")}</dt>
                  <dd>{e.agentVersion ?? "-"}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="text-muted-foreground">{t("deviceEdrGenericSection.fields.lastSeen")}</dt>
                  {/* Null means the provider gave no usable time, not "never seen" (#12821). */}
                  <dd data-testid={`device-edr-last-seen-${e.id}`}>
                    {e.lastSeenAt && !Number.isNaN(new Date(e.lastSeenAt).getTime())
                      ? fmt(e.lastSeenAt, timezone)
                      : t("deviceEdrGenericSection.lastSeenUnknown")}
                  </dd>
                </div>
              </dl>
              <EdrActionButtons
                endpoint={e}
                deviceName={e.hostname ?? e.fqdn ?? deviceId}
                onActionTaken={() => setActionTick((n) => n + 1)}
              />
            </div>
          );
        })}
      </div>

      {endpoints.length > 0 && <EdrActionHistory deviceId={deviceId} refreshKey={actionTick + threatActionsSent} />}
    </div>
  );
}
