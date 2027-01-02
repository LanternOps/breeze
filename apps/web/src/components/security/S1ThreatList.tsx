import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { fetchS1Threats, type S1Threat } from "../../lib/edr";
import { formatNumber } from "../../lib/i18n/format";
import { s1ThreatToIncident } from "../../lib/incidents";
import { usePermissions } from "../../lib/permissions";
import { BulkBar, gateBulkAction, useListSelection, type TickedRow } from "../shared/list";
import type { ObjectAction } from "../shared/list";
import EdrListEmpty from "./EdrListEmpty";
import EdrFindingList from "./edr/EdrFindingList";
import { namesIn, UnsureIncident, When, type Finding } from "./edr/finding";
import { useEdrList, type EdrListRequest, type EdrPage } from "./edr/useEdrList";
import { usePromotedIncidents, type ListedFinding } from "./edr/usePromotedIncidents";
import type { S1Quarantine } from "./edr/useS1Quarantine";
import { S1_ACTIONS, s1ActionName, sendS1ThreatRequest } from "./s1ThreatRequest";
import { ThreatActionDialog, threatActionLabel, type ThreatActionRequest } from "./ThreatActionDialog";
import { hasThreatRequest, s1RequestKey, useThreatRequests } from "./threatRequests";
import { usePromotion } from "./usePromotion";

const load = ({ provider: _none, ...request }: EdrListRequest) => fetchS1Threats(request);
const listed = (threat: S1Threat): ListedFinding => ({
  id: threat.id, orgId: threat.orgId, deviceId: threat.deviceId, ref: threat.s1ThreatId, name: threat.threatName, at: threat.detectedAt,
});
const rowId = (threat: S1Threat) => threat.id;
/** What a request can be sent for: SentinelOne still holds the threat, and Breeze still has its connection. */
const canBeActedOn = (threat: S1Threat) => threat.status === "active" && !threat.integrationDisconnected;

/** `quarantine` belongs to the page: it goes on, and keeps its result, while another tab is open. */
export default function S1ThreatList({ quarantine }: { quarantine: S1Quarantine }) {
  const { t } = useTranslation(["security", "common"]);
  const list = useEdrList<S1Threat, EdrPage<S1Threat>>({ tab: "sentinelone", defaultPageSize: 100, load });
  const { rows, open } = list;
  const promotion = usePromotion("s1");
  const onScreen = useMemo(() => (open?.row && !rows.includes(open.row) ? [...rows, open.row] : rows).map(listed), [rows, open?.row]);
  const { incidentOf, reload: reloadIncidents } = usePromotedIncidents("s1_threat", onScreen);
  // What POST /s1/threat-action asks for.
  const canAct = usePermissions().can("devices", "execute");
  const [question, setQuestion] = useState<ThreatActionRequest | null>(null);
  const inFlight = useThreatRequests();
  // An action can outlast a change of the filters: the read after it takes the ones on screen at that moment.
  const reload = useRef(list.reload);
  reload.current = list.reload;

  const isSelectable = useCallback(
    (threat: S1Threat) => canBeActedOn(threat) || { reason: t("edrFindings.onlyActive") },
    [t],
  );
  const selection = useListSelection<S1Threat>({
    getRowId: rowId,
    isSelectable,
    resetKey: `${list.listKey}/${list.page}/${list.pageSize}`,
  });
  const untick = useRef(selection.untickRows);
  untick.current = selection.untickRows;
  // Once for the list: detaching also closes the question.
  const { attach } = quarantine;
  useEffect(() => attach((requested) => {
    // Only these: others can have been ticked meanwhile, and the refused ones stay for another try.
    untick.current(requested);
    reload.current();
  }), [attach]);
  // Only what is on screen, and as it is now: a tick can be older than the last read.
  const ticked = canAct ? rows.filter((threat) => canBeActedOn(threat) && selection.isSelected(threat.id)) : [];
  const quarantineAction: ObjectAction<S1Threat, unknown> = {
    id: "quarantine",
    label: threatActionLabel(t, "s1Quarantine"),
    surfaces: ["bulk"],
    confirm: "destructive",
    explainIneligible: true,
    appliesTo: (threat) => !inFlight.has(s1RequestKey(threat)) || { reason: t("threatActionDialog.deviceInFlight") },
    run: async () => {
      const targets = ticked.filter((threat) => !hasThreatRequest(s1RequestKey(threat)));
      if (targets.length === 1) setQuestion({ action: "s1Quarantine", targets });
      else if (targets.length > 1) quarantine.ask(targets);
    },
  };

  const describe = useCallback((threat: S1Threat): Finding => ({
    id: threat.id,
    orgId: threat.orgId,
    name: threat.threatName || t("securityS1ThreatList.unknownThreat"),
    marker: threat.integrationDisconnected && (
      <span
        data-testid="s1-threat-disconnected-badge"
        title={t("securityS1ThreatList.disconnectedIntegrationTooltip")}
        className="ml-2 inline-flex rounded-full border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
      >
        {t("securityS1ThreatList.disconnectedIntegration")}
      </span>
    ),
    deviceId: threat.deviceId,
    deviceLabel: deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName, threat.deviceId ?? ""),
    hostname: threat.deviceName,
    severity: threat.severity,
    status: threat.status,
    at: threat.detectedAt,
    facts: [
      { label: t("edrFindings.classification"), value: threat.classification },
      { label: t("securityThreatDetail.filePath"), value: threat.filePath },
      { label: t("edrFindings.process"), value: threat.processName },
      { label: t("edrFindings.techniques"), value: namesIn(threat.mitreTactics) },
      { label: t("edrFindings.resolvedAt"), value: threat.resolvedAt && <When value={threat.resolvedAt} /> },
      { label: t("edrFindings.providerId"), value: threat.s1ThreatId },
    ],
  }), [t]);

  const renderActions = (threat: S1Threat, place: "row" | "details") => {
    const deviceBusy = inFlight.has(s1RequestKey(threat));
    const promoted = incidentOf(threat.id);
    // In the list, Quarantine is for the ticked rows, as on the Threats page.
    const actions = S1_ACTIONS.filter((action) => place === "details" || action !== "s1Quarantine");
    return (
      <div className="flex flex-wrap items-center gap-2">
        {canAct && canBeActedOn(threat) && actions.map((action) => (
          <button
            key={action}
            type="button"
            data-testid={`s1-threat-${s1ActionName(action)}-${threat.id}`}
            onClick={() => {
              if (!hasThreatRequest(s1RequestKey(threat))) setQuestion({ action, targets: [threat] });
            }}
            // Not `disabled`: the question returns the focus to this button.
            aria-disabled={deviceBusy}
            title={deviceBusy ? t("threatActionDialog.deviceInFlight") : undefined}
            className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {deviceBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {threatActionLabel(t, action)}
          </button>
        ))}
        {promoted === "unsure" ? <UnsureIncident testId={`s1-incident-unsure-${threat.id}`} /> : promotion.renderAction({
          id: threat.id,
          incidentId: promoted?.id,
          request: () => ({
            id: threat.id,
            threat: threat.threatName,
            device: deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName, ""),
            input: s1ThreatToIncident(threat),
          }),
        })}
      </div>
    );
  };

  return (
    <>
      <EdrFindingList
        id="s1"
        tab="sentinelone"
        list={list}
        title={t("securityS1ThreatList.sentineloneThreats")}
        count={(count) => t("securityS1ThreatList.threatsMatchYourFilters", { count })}
        labels={{ name: t("securityS1ThreatList.threat"), at: t("securityOtherEdr.table.detected") }}
        search={t("securityS1ThreatList.searchThreats")}
        describe={describe}
        renderActions={renderActions}
        onRefresh={() => {
          list.reload();
          reloadIncidents();
        }}
        selection={canAct ? selection : undefined}
        bulkBar={ticked.length > 0 && (
          <BulkBar
            selectedLabel={t("common:list.selection.announceSelected", { count: ticked.length, formatted: formatNumber(ticked.length) })}
            actions={[quarantineAction]}
            gateFor={(action) => gateBulkAction(action, { mode: "ids", rows: new Map(ticked.map((row): [string, TickedRow<S1Threat>] => [row.id, { row, facts: null }])) })}
            onRun={(action) => action.run({ mode: "ids", ids: ticked.map(rowId), facts: [] })}
            onClear={selection.clear}
            unavailable={quarantine.sending ? t("common:states.processing") : null}
            testId="s1-bulk"
          />
        )}
        errorTitle={t("edrFindings.threatsLoadFailed")}
        empty={
          <EdrListEmpty
            id="s1"
            provider="SentinelOne"
            statusUrl="/s1/status"
            integrationHref="/integrations#sentinelone"
            object={t("common:stateParts.objects.threats")}
            noneText={t("securityS1ThreatList.noSentinelOneThreatsFound")}
            filtered={list.filtered}
            onClearFilters={list.bar.clearFilters}
          />
        }
      />
      {promotion.dialog}
      {question && (
        <ThreatActionDialog
          request={question}
          onClose={() => setQuestion(null)}
          onConfirm={() => {
            setQuestion(null);
            void sendS1ThreatRequest(t, question, async () => {
              selection.untickRows(question.targets as S1Threat[]);
              reload.current();
            });
          }}
        />
      )}
    </>
  );
}
