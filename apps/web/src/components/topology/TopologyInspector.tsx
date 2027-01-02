import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import SiteMoveSuggestion from './SiteMoveSuggestion';
import type { GraphResponse, PresenceVisitor, RelationshipDetailResponse, RelationshipEvidenceResponse, TopologyAiSelection, TopologyView } from '@breeze/shared';
import { isPresentation, selectedTopologyEntity, type TopologySelection, topologyHealthLabel } from './topologyPresentation';
import { topologyApi } from './topologyApi';
import PhysicalEvidencePanel from './PhysicalEvidencePanel';
import RelationshipExclusionAction from './RelationshipExclusionAction';
import LinkHealthPanel from './LinkHealthPanel';
import InterfaceHistoryPanel from './InterfaceHistoryPanel';
import MonitoringPolicyPanel from './MonitoringPolicyPanel';
import InterfaceTelemetrySettings from './InterfaceTelemetrySettings';
import ImpactPanel from './ImpactPanel';
import TopologyExplanationPanel from './TopologyExplanationPanel';
import type { TopologyEvidenceTarget } from './TopologyEvidenceCitation';
import { INFRASTRUCTURE_GLYPHS, topologyGlyph } from './topologyGlyphs';
import { NodeIdentity, GroupSummary } from './TopologyInspectorSections';
import { formatDateTime } from '../../lib/dateTimeFormat';

/** M4 "Explain this" wiring for the inspector (absent when AI is unavailable for the site). */
export type TopologyExplainOptions = {
  canApprove: boolean; investigationId?: string; runId?: string;
  onInvestigation: (sessionId: string | undefined) => void; onRun: (runId: string | undefined) => void;
  onEvidenceSelect: (target: TopologyEvidenceTarget) => void;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** M3 operational capabilities of the site, from its settings (all off unless the server says available). */
export type TopologyOperationsCapabilities = { interfaceHealth: boolean; monitoring: boolean; canConfigure: boolean };

/** Passive read of one relationship's detail and first evidence page. Never mutates. */
function useRelationshipDetail(siteId: string | undefined, relationshipId: string | undefined, refresh: number) {
  const [detail, setDetail] = useState<RelationshipDetailResponse | null>(null);
  const [evidence, setEvidence] = useState<RelationshipEvidenceResponse | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    setDetail(null); setEvidence(null); setError(undefined);
    if (!siteId || !relationshipId) return;
    const abort = new AbortController();
    void topologyApi.relationship(siteId, relationshipId, abort.signal).then((next) => {
      if (abort.signal.aborted) return;
      setDetail(next);
      return topologyApi.evidence(siteId, relationshipId, undefined, abort.signal).then((page) => { if (!abort.signal.aborted) setEvidence(page); });
    }).catch((cause) => { if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : 'error'); });
    return () => abort.abort();
  }, [siteId, relationshipId, refresh]);
  const loadMore = async () => {
    if (!siteId || !relationshipId || !evidence?.cursor) return;
    try {
      const next = await topologyApi.evidence(siteId, relationshipId, evidence.cursor);
      setEvidence({ ...next, observations: [...evidence.observations, ...next.observations], confirmations: evidence.confirmations });
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'error'); }
  };
  return { detail, evidence, error, loadMore };
}

export default function TopologyInspector({ selection, graph, canDiagnose, onDiagnose, onClose, onExpand, onPin, pinned, siteId, view, onChanged, operations, historyInterfaceId, onHistory, onSelectNode, explain, aiNotConfigured, sharedAddressCount, siteName, visitor, canMoveDevices, onPresenceChanged }: {
  selection: TopologySelection; graph: GraphResponse; canDiagnose: boolean; onDiagnose: () => void; onClose: () => void;
  onExpand: (token: string) => void; onPin?: () => void; pinned?: boolean; sharedAddressCount?: number;
  /** With a site, an edge selection also reads its authorized detail/evidence (M2 D11) and offers exclusion (D17). */
  siteId?: string; view?: TopologyView; onChanged?: () => void;
  /** M3 (Task 11): with a site and capabilities, the inspector adds link health, port history, monitoring status, port measurement and impact. */
  operations?: TopologyOperationsCapabilities; historyInterfaceId?: string; onHistory?: (interfaceId: string | undefined) => void; onSelectNode?: (nodeId: string) => void;
  /** M4 Task 5: "Explain this" for a canonical node or connection. */
  explain?: TopologyExplainOptions;
  /** The server has no model provider (`ai_not_configured`): say so where "Explain this" would be. */
  aiNotConfigured?: boolean;
  /** Names the site in a network card's declaration note (site location W1). */ siteName?: string;
  /** The selection is a visitor from another site (site location W2): a presentation-only explanation, no diagnostics or actions. */
  visitor?: PresenceVisitor;
  /** W3: devices:write, for the visitor's "Move to <site>" / "Keep at <site>" suggestion actions. */
  canMoveDevices?: boolean;
  /** W3: refetch presence after a suggestion action. */
  onPresenceChanged?: () => void;
}) {
  const { t } = useTranslation('topology'); const heading = useRef<HTMLHeadingElement>(null);
  const [refresh, setRefresh] = useState(0);
  const inGraph = selectedTopologyEntity(graph, selection);
  const canonicalEdge = selection.kind === 'edge' && (!inGraph || !isPresentation(inGraph));
  const { detail, evidence, error, loadMore } = useRelationshipDetail(siteId && canonicalEdge ? siteId : undefined, canonicalEdge ? selection.id : undefined, refresh);
  // A connection hidden from this view is not in the graph; its authorized detail still is.
  const entity = inGraph ?? detail?.relationship;
  useEffect(() => { heading.current?.focus(); }, [selection.id]);
  if (visitor) return <aside data-testid="topology-inspector" className="min-w-0 space-y-4 border-t bg-card p-4 lg:max-h-[var(--topology-map-height)] lg:w-80 lg:shrink-0 lg:overflow-y-auto lg:border-l lg:border-t-0" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}>
    <div className="flex items-start justify-between gap-3"><h3 ref={heading} tabIndex={-1} className="break-words text-lg font-semibold">{visitor.label}</h3><button data-testid="topology-inspector-close" className="rounded border px-3 py-2" onClick={onClose}>{t('close')}</button></div>
    <p className="text-sm">{(() => {
      const values = { assigned: visitor.assignedSite.name, site: siteName || t('grouped.thisSite'), prefix: visitor.network.prefix, gateway: visitor.network.gatewayAddress };
      return visitor.macCorroborated ? t('grouped.crossSite.visitorExplanationMac', values) : t('grouped.crossSite.visitorExplanation', values);
    })()}</p>
    <SiteMoveSuggestion deviceId={visitor.deviceId} deviceName={visitor.label} assignedSite={visitor.assignedSite} prefix={visitor.network.prefix}
      suggestion={visitor.suggestion} confirmedAt={visitor.siteAssignmentConfirmedAt} canMove={!!canMoveDevices} onChanged={() => onPresenceChanged?.()} />
  </aside>;
  if (!entity) return null;
  const schematic = isPresentation(entity);
  // IDs only; a schematic element or a non-canonical id is never explainable.
  const aiSelection: TopologyAiSelection | null = explain && siteId && view && !schematic && UUID.test(entity.id)
    ? { siteId, subject: { kind: selection.kind === 'edge' ? 'relationship' : 'node', id: entity.id }, view, graphRevision: graph.revisions.graph }
    : null;
  return <aside data-testid="topology-inspector" className="min-w-0 space-y-4 border-t bg-card p-4 lg:max-h-[var(--topology-map-height)] lg:w-80 lg:shrink-0 lg:overflow-y-auto lg:border-l lg:border-t-0" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}>
    <div className="flex items-start justify-between gap-3"><h3 ref={heading} tabIndex={-1} className="break-words text-lg font-semibold">{'label' in entity ? entity.label : entity.meaning}</h3><button data-testid="topology-inspector-close" className="rounded border px-3 py-2" onClick={onClose}>{t('close')}</button></div>
    {schematic && !('group' in entity && entity.group) && <p>{t('schematicExplanation')}</p>}
    {'group' in entity && entity.group && <GroupSummary graph={graph} group={entity} onSelectNode={onSelectNode} siteName={siteName} />}
    {'kind' in entity && !('inventory' in entity && entity.inventory) && <p className="text-sm text-muted-foreground">{entity.kind.replaceAll('_', ' ')}</p>}
    {'inventory' in entity && entity.inventory && <NodeIdentity graph={graph} node={entity} onSelectNode={onSelectNode} sharedAddressCount={sharedAddressCount} />}
    {'evidence' in entity && <details className="rounded border px-3 py-2 text-sm" open={!('inventory' in entity && entity.inventory)}><summary className="cursor-pointer font-medium">{t('grouped.evidenceSection')}</summary><dl className="mt-2 space-y-3 text-sm">
      <div><dt className="font-medium">{t('evidence')}</dt><dd>{entity.evidence.classes.join(', ') || t('none')} · {entity.evidence.methods.join(', ') || t('none')}</dd></div>
      <div><dt className="font-medium">{t('freshness')}</dt><dd>{entity.freshness} · {entity.evidence.lastObservedAt ? formatDateTime(entity.evidence.lastObservedAt) : t('notObserved')}</dd></div>
      {'confidence' in entity && <div><dt className="font-medium">{t('confidence')}</dt><dd>{entity.confidence}</dd></div>}
      <div><dt className="font-medium">{t('health')}</dt><dd>{t(/* i18n-dynamic */ `healthStatus.${entity.health.status}`, { defaultValue: topologyHealthLabel(entity.health.status, entity.health.reasons) })}</dd><dd>{entity.health.coverage} · {entity.health.freshness}</dd></div>
      {entity.health.originNodeId && <div><dt className="font-medium">{t('measuredFrom')}</dt><dd>{graph.nodes.find((n) => n.id === entity.health.originNodeId)?.label ?? t('outsideProjection')}</dd></div>}
    </dl></details>}
    {'health' in entity && entity.health.reasons.map((reason) => <p key={reason.code} className="text-sm">{reason.message}</p>)}
    {'contributingRelationshipIds' in entity && entity.meaning === 'aggregate' && !('group' in entity) && <div><h4 className="font-medium">{t('reportedBy')}</h4><ul className="list-inside list-disc text-sm">{entity.contributingRelationshipIds.map((id) => {
      const relationship = graph.relationships.find((r) => r.id === id);
      return <li key={id}>{graph.nodes.find((n) => n.id === relationship?.sourceNodeId)?.label ?? t('outsideProjection')}</li>;
    })}</ul></div>}
    {'bindings' in entity && entity.bindings.filter((binding) => binding.type !== 'manual_node').map((binding) => <a key={binding.id} className="block text-sm text-primary underline" href={binding.type === 'device' ? `/devices/${binding.referenceId}` : `/devices/network/${binding.referenceId}`}>{t('openInventory')}</a>)}
    {'memberCount' in entity && !('group' in entity && entity.group) && <p className="text-sm">{t('members', { count: entity.memberCount })}</p>}
    {/* A card's token expands its whole group (#7818); a frontier or edge token its own slice. */}
    {'frontierToken' in entity && <button data-testid="topology-expand" className="rounded border px-3 py-2" onClick={() => onExpand(entity.frontierToken)}>{t('expand')}</button>}
    {'kind' in entity && 'directionality' in entity && siteId && <>
      <PhysicalEvidencePanel relationship={detail?.relationship ?? entity} detail={detail} evidence={evidence} onLoadMoreEvidence={() => void loadMore()} />
      {!detail && !error && <p role="status" className="text-sm text-muted-foreground">{t('physicalView.loadingDetail')}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{t('physicalView.detailFailed')}</p>}
      {detail && view && <RelationshipExclusionAction siteId={siteId} relationshipId={entity.id} view={view} canEdit={graph.permissions.canEdit}
        exclusion={detail.exclusions.find((exclusion) => exclusion.view === view)} onChanged={() => { setRefresh((n) => n + 1); onChanged?.(); }} />}
    </>}
    {siteId && operations && !schematic && <OperationsSections siteId={siteId} graph={graph} selection={selection} entityId={entity.id} operations={operations}
      ports={{ source: detail?.endpoints.source.port ?? null, target: detail?.endpoints.target.port ?? null }}
      historyInterfaceId={historyInterfaceId} onHistory={onHistory} onSelectNode={onSelectNode}
      portMeasurement={'kind' in entity && !('directionality' in entity) && INFRASTRUCTURE_GLYPHS.has(topologyGlyph(entity))} />}
    {aiSelection && explain && siteId && <TopologyExplanationPanel siteId={siteId} selection={aiSelection} graph={graph} canApprove={explain.canApprove}
      initialSessionId={explain.investigationId} initialRunId={explain.runId} onInvestigation={explain.onInvestigation} onRun={explain.onRun} onEvidenceSelect={explain.onEvidenceSelect} />}
    {!explain && aiNotConfigured && !schematic && <p data-testid="topology-explain-not-configured" className="text-sm text-muted-foreground">{t('ai.errors.notConfigured')}</p>}
    {!schematic && <button data-testid="topology-diagnose" className="rounded bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50" disabled={!canDiagnose} onClick={onDiagnose}>{t('diagnose')}</button>}
    {!schematic && !canDiagnose && <p className="text-sm text-muted-foreground">{t('diagnosticsUnavailable')}</p>}
    {onPin && !schematic && selection.kind === 'node' && <button data-testid="topology-pin" className="ml-2 rounded border px-3 py-2" aria-pressed={pinned} onClick={onPin}>{pinned ? t('unpin') : t('pin')}</button>}
  </aside>;
}

type PortRef = { interfaceId: string; name: string | null; alias?: string | null; key?: string | null } | null;
/** M3 operational sections of the inspector. Every read is passive; every write is an explicit, human-only action inside its panel. */
function OperationsSections({ siteId, graph, selection, entityId, operations, ports, historyInterfaceId, onHistory, onSelectNode, portMeasurement }: {
  siteId: string; graph: GraphResponse; selection: TopologySelection; entityId: string; operations: TopologyOperationsCapabilities;
  ports: { source: PortRef; target: PortRef }; historyInterfaceId?: string; onHistory?: (interfaceId: string | undefined) => void; onSelectNode?: (nodeId: string) => void;
  /** SNMP port measurement is offered for network infrastructure, not for workstations or phones. */
  portMeasurement: boolean;
}) {
  const { t } = useTranslation('topology');
  const edge = selection.kind === 'edge';
  const portName = (port: PortRef) => port ? port.name ?? port.alias ?? port.key ?? t('operations.link.portNotIdentified') : null;
  const historyLabel = [ports.source, ports.target].find((port) => port?.interfaceId === historyInterfaceId);
  return <>
    {edge && operations.interfaceHealth && <LinkHealthPanel siteId={siteId} relationshipId={entityId} refresh={graph.revisions.health}
      labels={{ source: portName(ports.source), target: portName(ports.target) }} onOpenHistory={(interfaceId) => onHistory?.(interfaceId)} />}
    {operations.interfaceHealth && historyInterfaceId && <InterfaceHistoryPanel key={historyInterfaceId} siteId={siteId} interfaceId={historyInterfaceId}
      label={portName(historyLabel ?? null) ?? t('operations.link.portNotIdentified')} onClose={() => onHistory?.(undefined)} />}
    {operations.monitoring && <MonitoringPolicyPanel siteId={siteId} canConfigure={operations.canConfigure}
      subject={{ kind: edge ? 'relationship' : 'node', id: entityId }} />}
    {!edge && portMeasurement && operations.interfaceHealth && <InterfaceTelemetrySettings siteId={siteId} nodeId={entityId} graph={graph} canConfigure={operations.canConfigure} />}
    <ImpactPanel siteId={siteId} subject={{ kind: edge ? 'relationship' : 'node', id: entityId }} graphRevision={graph.revisions.graph} onSelectNode={onSelectNode} />
  </>;
}
