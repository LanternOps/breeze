import { useCallback, useMemo } from "react";
import { Info } from "lucide-react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { cn } from "../../lib/utils";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import {
  fetchEdrDetections,
  type EdrDetectionDto,
  type EdrDetectionPage,
  type EdrDetectionQuery,
  type EdrStatusProviderSummary,
  type EdrStatusSummary,
} from "../../lib/edrProviders";
import { edrDetectionToIncident } from "../../lib/incidents";
import HashLink from "../shared/HashLink";
import { EmptyState, NoMatchState } from "../shared/states";
import EdrFindingList from "./edr/EdrFindingList";
import { edrHash } from "./edr/edrFilter";
import { namesIn, When, type Finding } from "./edr/finding";
import { useEdrList, type EdrListRequest } from "./edr/useEdrList";
import { threatCategoryLabel } from "./securityLabels";
import { usePromotion } from "./usePromotion";

/** Without a status the route leaves the closed ones out. The filter let only values through that the route knows. */
const load = ({ severity, status = "open", orgId, provider, limit, offset }: EdrListRequest) =>
  fetchEdrDetections({
    severity: severity ? [severity as EdrDetectionDto["severity"]] : undefined,
    status: status as EdrDetectionQuery["status"],
    orgId, provider, limit, offset,
  });

/** `alone`: the provider has no second connection, so its number is that of the list with the provider chosen. */
function StatusStrip({ p, alone }: { p: EdrStatusProviderSummary; alone: boolean }) {
  const { t } = useTranslation("security");
  const partnerScope = p.connectionStatus !== undefined;
  const tenantCounts: [string, number | undefined][] = [
    ["stale", p.tenantsStale],
    ["failed", p.tenantsFailed],
    ["pending", p.tenantsPending],
    ["unmapped", p.tenantsUnmapped],
  ];
  return (
    <div
      className="rounded-md border bg-background p-3 text-sm"
      data-testid={`other-edr-status-${p.provider}-${p.connectionId ?? "org"}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">{p.label}</span>
        {partnerScope && (
          <span
            className={cn(
              "inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold",
              p.connectionStatus === "connected"
                ? "bg-success/15 text-success-ink border-success/40"
                : "bg-destructive/15 text-destructive-ink border-destructive/30",
            )}
          >
            {t(
              /* i18n-dynamic */ `securityOtherEdr.connectionStatuses.${p.connectionStatus}`,
            )}
          </span>
        )}
      </div>
      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4">
        <div>
          <dt className="text-muted-foreground">
            {t("securityOtherEdr.openDetections")}
          </dt>
          <dd className="font-medium">
            {alone && p.openDetections > 0 ? (
              <HashLink
                hash={edrHash("other-edr", { conditions: [{ field: "provider", operator: "equals", value: p.provider }] })}
                aria-label={t("edrFindings.showOpen", { count: p.openDetections, provider: p.label })}
                data-testid={`other-edr-open-detections-${p.provider}`}
                className="text-primary underline-offset-2 hover:underline"
              >
                {p.openDetections}
              </HashLink>
            ) : p.openDetections}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            {t("securityOtherEdr.endpoints")}
          </dt>
          <dd className="font-medium">{p.endpoints}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            {t("securityOtherEdr.linkedEndpoints")}
          </dt>
          <dd className="font-medium">{p.linkedEndpoints}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            {t("securityOtherEdr.unhealthyEndpoints")}
          </dt>
          <dd className="font-medium">{p.unhealthyEndpoints}</dd>
        </div>
        <div className="col-span-2">
          <dt className="text-muted-foreground">
            {t("securityOtherEdr.lastDetectionSync")}
          </dt>
          <dd className="font-medium">
            {p.lastDetectionSyncAt ? (
              <When value={p.lastDetectionSyncAt} />
            ) : (
              <span>{t("securityOtherEdr.never")}</span>
            )}
          </dd>
        </div>
        {tenantCounts.map(
          ([key, value]) =>
            value !== undefined && (
              <div key={key}>
                <dt className="text-muted-foreground">
                  {t(/* i18n-dynamic */ `securityOtherEdr.tenants.${key}`)}
                </dt>
                <dd className="font-medium">{value}</dd>
              </div>
            ),
        )}
      </dl>
    </div>
  );
}

export default function OtherEdrDetectionList({ status, onRefresh }: { status: EdrStatusSummary; onRefresh?: () => void }) {
  const { t } = useTranslation(["security", "common"]);
  const list = useEdrList<EdrDetectionDto, EdrDetectionPage>({ tab: "other-edr", defaultPageSize: 50, load });
  const promotion = usePromotion("other-edr");
  const providers = useMemo(() => new Map(status.providers.map((p) => [p.provider, p.label])), [status.providers]);
  const coverage = list.read.data?.coverage ?? status.coverage;
  const statusChosen = list.bar.filter?.conditions.some((entry) => "field" in entry && entry.field === "status") ?? false;

  const describe = useCallback((d: EdrDetectionDto): Finding => ({
    id: d.id,
    orgId: d.orgId,
    name: d.threatName || d.title || t("securityOtherEdr.unnamedDetection"),
    deviceId: d.breezeDeviceId,
    deviceLabel: deviceDisplayLabel(d.deviceDisplayName, d.deviceName, d.breezeDeviceId ?? ""),
    hostname: d.deviceName,
    deviceMarker: d.detached && (
      <span data-testid={`other-edr-detached-${d.id}`} className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
        {t("securityOtherEdr.detached")}
      </span>
    ),
    severity: d.severity,
    status: d.status,
    at: d.detectedAt,
    extra: <span className="inline-flex rounded-full border bg-muted px-2.5 py-1 text-xs font-semibold">{d.providerLabel}</span>,
    facts: [
      { label: t("securityOtherEdr.table.provider"), value: d.providerLabel },
      { label: t("edrFindings.title"), value: d.threatName ? d.title : null },
      { label: t("edrFindings.classification"), value: d.category && threatCategoryLabel(d.category, t) },
      { label: t("securityThreatDetail.filePath"), value: d.filePath },
      { label: t("edrFindings.process"), value: d.processName },
      { label: t("edrFindings.techniques"), value: namesIn(d.mitreTechniques) },
      { label: t("edrFindings.resolvedAt"), value: d.resolvedAt && <When value={d.resolvedAt} /> },
      { label: t("edrFindings.providerId"), value: d.vendorDetectionId },
    ],
  }), [t]);

  return (
    <>
      <EdrFindingList
        id="other-edr"
        tab="other-edr"
        list={list}
        title={t("securityOtherEdr.title")}
        count={(count) => t("edrFindings.detectionCount", { count })}
        labels={{
          name: t("securityOtherEdr.table.detection"),
          extra: t("securityOtherEdr.table.provider"),
          at: t("securityOtherEdr.table.detected"),
        }}
        providers={providers}
        describe={describe}
        renderActions={(d) => promotion.renderAction({
          id: d.id,
          incidentId: d.promotedIncidentId,
          request: () => ({
            id: d.id,
            threat: d.threatName ?? d.title,
            device: deviceDisplayLabel(d.deviceDisplayName, d.deviceName, ""),
            input: edrDetectionToIncident(d),
          }),
        })}
        onRefresh={() => {
          list.reload();
          onRefresh?.();
        }}
        notes={
          <>
            {!list.held && !statusChosen && (
              <p className="text-sm text-muted-foreground" data-testid="other-edr-open-only">{t("edrFindings.openOnly")}</p>
            )}
            <div className="grid gap-3 md:grid-cols-2" data-testid="other-edr-status-strip">
              {status.providers.map((p) => (
                <StatusStrip
                  key={`${p.provider}-${p.connectionId ?? "org"}`}
                  p={p}
                  alone={status.providers.filter((other) => other.provider === p.provider).length === 1}
                />
              ))}
            </div>
            {(coverage.partial || coverage.notes.length > 0) && (
              <div
                role="status"
                data-testid="other-edr-coverage-banner"
                className="rounded-md border border-primary/30 bg-primary/10 px-3 py-2 text-sm text-primary-ink"
              >
                <div className="flex items-center gap-2 font-medium">
                  <Info className="h-4 w-4" />
                  {t("securityOtherEdr.coverageHeading")}
                </div>
                {coverage.notes.length > 0 && (
                  <ul className="mt-1 list-disc space-y-0.5 pl-6">
                    {coverage.notes.map((note, i) => <li key={i}>{note}</li>)}
                  </ul>
                )}
              </div>
            )}
          </>
        }
        errorTitle={t("securityOtherEdr.loadFailed")}
        empty={list.filtered ? (
          <>
            <NoMatchState object={t("edrFindings.detections")} onClearFilters={list.bar.clearFilters} testId="other-edr-no-match" />
            {coverage.partial && <p className="mt-2 text-center text-sm text-muted-foreground">{t("securityOtherEdr.emptyPartial")}</p>}
          </>
        ) : (
          <EmptyState title={coverage.partial ? t("securityOtherEdr.emptyPartial") : t("edrFindings.noneOpen")} testId="other-edr-empty" />
        )}
      />
      {promotion.dialog}
    </>
  );
}
