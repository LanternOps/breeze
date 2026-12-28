import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { fetchHuntressIncidents, type HuntressIncident } from "../../lib/edr";
import { huntressIncidentToIncident } from "../../lib/incidents";
import { MissingValue } from "../shared/states";
import EdrListEmpty from "./EdrListEmpty";
import EdrFindingList from "./edr/EdrFindingList";
import { When, type Finding } from "./edr/finding";
import { useEdrList, type EdrListRequest } from "./edr/useEdrList";
import { usePromotedIncidents } from "./edr/usePromotedIncidents";
import { threatCategoryLabel } from "./securityLabels";
import { usePromotion } from "./usePromotion";

const load = ({ provider: _provider, start: _start, end: _end, ...request }: EdrListRequest) => fetchHuntressIncidents(request);
const refOf = (incident: HuntressIncident) => incident.huntressIncidentId;
const deviceLabel = (incident: HuntressIncident) =>
  deviceDisplayLabel(incident.deviceDisplayName, incident.deviceHostname, incident.deviceId ?? "");

export default function HuntressIncidentList() {
  const { t } = useTranslation(["security", "common"]);
  const list = useEdrList({ tab: "huntress", defaultPageSize: 100, load, refOf });
  const { rows, open } = list;
  const promotion = usePromotion("huntress");
  const onScreen = useMemo(() => (open?.row && !rows.includes(open.row) ? [...rows, open.row] : rows).map(huntressIncidentToIncident), [rows, open?.row]);
  const { incidentOf, reload: reloadIncidents } = usePromotedIncidents(onScreen);

  const describe = useCallback((incident: HuntressIncident): Finding => ({
    id: incident.id,
    orgId: incident.orgId,
    name: incident.title,
    marker: incident.integrationDisconnected && (
      <span
        data-testid="huntress-incident-disconnected-badge"
        title={t("securityHuntressIncidentList.disconnectedIntegrationTooltip")}
        className="ml-2 inline-flex rounded-full border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
      >
        {t("securityHuntressIncidentList.disconnectedIntegration")}
      </span>
    ),
    deviceId: incident.deviceId,
    deviceLabel: deviceLabel(incident),
    hostname: incident.deviceHostname,
    severity: incident.severity,
    status: incident.status,
    at: incident.reportedAt,
    extra: incident.category ? threatCategoryLabel(incident.category, t) : <MissingValue reason="notReported" />,
    facts: [
      { label: t("securityHuntressIncidentList.category"), value: incident.category && threatCategoryLabel(incident.category, t) },
      { label: t("edrFindings.resolvedAt"), value: incident.resolvedAt && <When value={incident.resolvedAt} /> },
      { label: t("edrFindings.providerId"), value: incident.huntressIncidentId },
    ],
    texts: [
      { label: t("edrFindings.description"), text: incident.description },
      { label: t("edrFindings.recommendation"), text: incident.recommendation },
    ],
  }), [t]);

  return (
    <>
      <EdrFindingList
        id="huntress"
        tab="huntress"
        list={list}
        title={t("securityHuntressIncidentList.huntressIncidents")}
        count={(count) => t("securityHuntressIncidentList.incidentsMatchYourFilters", { count })}
        labels={{
          name: t("securityHuntressIncidentList.title"),
          extra: t("securityHuntressIncidentList.category"),
          at: t("securityHuntressIncidentList.reported"),
        }}
        search={t("securityHuntressIncidentList.searchIncidents")}
        describe={describe}
        renderActions={(incident) => promotion.renderAction({
          id: incident.id,
          incidentId: incidentOf(huntressIncidentToIncident(incident)),
          request: () => ({
            id: incident.id,
            threat: incident.title,
            device: deviceLabel(incident),
            input: huntressIncidentToIncident(incident),
          }),
        })}
        onRefresh={() => {
          list.reload();
          reloadIncidents();
        }}
        errorTitle={t("edrFindings.incidentsLoadFailed")}
        empty={
          <EdrListEmpty
            id="huntress"
            provider="Huntress"
            statusUrl="/huntress/status"
            integrationHref="/integrations#huntress"
            object={t("common:stateParts.objects.incidents")}
            noneText={t("securityHuntressIncidentList.noHuntressIncidentsFound")}
            filtered={list.filtered}
            onClearFilters={list.bar.clearFilters}
          />
        }
      />
      {promotion.dialog}
    </>
  );
}
