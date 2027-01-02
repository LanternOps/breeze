import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Activity, Maximize2, Minimize2, RefreshCw, Settings2 } from 'lucide-react';
import type { GraphNode, GraphResponse, PresenceVisitor, TopologyView } from '@breeze/shared';
import { useHashState } from '../../lib/useHashState';
import { ActionError, handleActionError } from '../../lib/runAction';
import { TopologyLayoutController } from './layoutController';
import { TopologyLayoutDraft, saveTopologyLayout } from './layoutPersistence';
import { LAYOUT_VERSION, type LayoutBox, type LayoutPosition } from './layoutTypes';
import { useTopologyGraph } from './useTopologyGraph';
import { useTopologyPresence } from './useTopologyPresence';
import { compileTopologyRender, nodeIdsByDevice, renderLayoutKey, type RenderNode, type RenderText } from './renderProjection';
import { memberRank, sectionIndex } from './cardSections';
import { parseTopologyHash, writeTopologyHash, type TopologyNavigation } from './topologyHash';
import { isPresentation, selectedTopologyEntity, type TopologySelection } from './topologyPresentation';
import { topologyApi, topologyRead, topologyNodeListSchema, type HiddenConnection, type TopologySettings } from './topologyApi';
import PhysicalCoveragePanel from './PhysicalCoveragePanel';
import { restoreTopologyRelationship } from './RelationshipExclusionAction';
import TopologyCanvas from './TopologyCanvas';
import TopologyList from './TopologyList';
import TopologySiteRoster from './TopologySiteRoster';
import TopologySiteNotes from './TopologySiteNotes';
import TopologyInspector from './TopologyInspector';
import TopologyDiagnosticsPanel from './TopologyDiagnosticsPanel';
import TopologyConfiguration from './TopologyConfiguration';
import MonitoringPolicyPanel from './MonitoringPolicyPanel';
import RecentChangesPanel from './RecentChangesPanel';
import { randomUuid } from '@/lib/randomUuid';
import { formatNumber } from '@/lib/i18n/format';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { friendlyFetchError } from '@/lib/utils';

const sameBoxes = (a: LayoutBox[], b: LayoutBox[]) => a.length === b.length && a.every((box, index) => {
  const other = b[index]!;
  return box.id === other.id && box.role === other.role && box.width === other.width && box.height === other.height && box.groupId === other.groupId
    && box.section === other.section && box.rank === other.rank && box.address === other.address && box.name === other.name;
});
/** `of` names the search these rows answer. */
type Found = { nodes: GraphNode[]; total: number; of?: string };
const NOTHING_FOUND: Found = { nodes: [], total: 0 };
/** The server's name for the devices that did not fit in this read (graph.ts). The other ways on keep the name it gives them. */
const MORE_DEVICES = 'More devices';
type GraphCounts = GraphResponse['counts'];
const isCard = (node: RenderNode) => node.kind === 'group' || node.kind === 'unidentified';
/** Tiles drawn inside a card: always packed by the card grid, whatever their saved pin says (revised Q3, #7880). */
const cardMemberIds = (boxes: LayoutBox[]) => {
  const cards = new Set(boxes.filter((box) => box.role === 'group' || box.role === 'unidentified').map((box) => box.id));
  return new Set(boxes.filter((box) => box.groupId && cards.has(box.groupId)).map((box) => box.id));
};

const ICON_BUTTON = 'inline-flex h-9 w-9 items-center justify-center text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary aria-pressed:bg-muted aria-pressed:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground';
const LAYOUT_BUTTON = 'h-8 rounded-md border bg-background px-2.5 text-xs font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';

/** Renders `node` into `target` when there is one, in place otherwise. */
const portalInto = (target: HTMLElement | undefined, node: ReactNode) => (target ? createPortal(node, target) : node);
/**
 * `toolbarSlot`: the entry's own toolbar row, which already holds the site select. The toolbar renders
 * into it through a portal so the select keeps one stable place (and keyboard focus) across site changes.
 * `onToggleMaximized`: the entry can fill the window with the map (TopologyEntry); without it there is no toggle.
 */
export default function TopologyExplorer({ siteId, siteName, focusNodeId, settings, toolbarSlot, maximized = false, onToggleMaximized }: {
  siteId: string; siteName?: string; focusNodeId?: string; settings: TopologySettings; toolbarSlot?: HTMLElement; maximized?: boolean; onToggleMaximized?: () => void;
}) {
  const { t } = useTranslation('topology');
  const [navigation, setNavigation] = useHashState<TopologyNavigation>({ siteId, view: 'overview', search: '' }, (hash) => {
    const value = parseTopologyHash(hash); return value && (!value.siteId || value.siteId === siteId) ? value : undefined;
  });
  const [searchFocus, setSearchFocus] = useState<string>(), [found, setFound] = useState<Found>(NOTHING_FOUND), [searchFailure, setSearchFailure] = useState<unknown>();
  const searchError = searchFailure === undefined ? undefined : friendlyFetchError(searchFailure, t('loadFailed'));
  const [showAllNetworks, setShowAllNetworks] = useState(false);
  const [fullSite, setFullSite] = useState(false), [list, setList] = useState(false), [diagnostic, setDiagnostic] = useState<TopologySelection>(), [configuration, setConfiguration] = useState(false);
  const view = navigation.view === 'physical' && !settings.capabilities.physical.available ? 'overview' : navigation.view;
  const { graph, loading, error, refreshGraph, expand, collapse, expansion } = useTopologyGraph({ siteId }, { view, focusNodeId: searchFocus ?? (fullSite ? undefined : focusNodeId) }, settings.capabilities.ui.available);
  // Every read of a further part counts only what itself leaves out, so the total of the first part goes along with its token.
  // `wayBack`: the first part is the site's, which is where the way back leads; the parts of one group have none to their own first.
  const parts = useRef(new Map<string, { total: number | undefined; wayBack: boolean }>());
  // The part that is drawn. On the way back to the first one that is the old part until the first is read, and stays so
  // when its read fails. A change of health keeps the counts, so they tell one read from the next.
  const drawn = useRef<{ counts: GraphCounts; expansion: string | null } | undefined>(undefined);
  if (drawn.current?.counts !== graph?.counts) drawn.current = graph ? { counts: graph.counts, expansion } : undefined;
  const drawnPart = drawn.current?.expansion ?? null;
  const part = drawnPart !== null ? parts.current.get(drawnPart) : undefined;
  // The button that was pressed goes with the part it stood for: the focus stays in the bar, unless the person has gone on.
  // It names the part that is awaited (null: the first). When that read fails the button stays, and the focus moves once a later read ends the part.
  const refocus = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const awaited = refocus.current;
    refocus.current = undefined;
    if (awaited !== drawnPart || !graph) return;
    const focused = document.activeElement;
    if (!focused || focused === document.body || layoutBar.current?.contains(focused)) layoutBar.current?.querySelector('button')?.focus();
  }, [drawnPart]);
  // Cross-site presence is optional enrichment (site location W2): the map renders without it, and only ever with the site it describes.
  const [presenceReload, setPresenceReload] = useState(0);
  const reloadPresence = useCallback(() => setPresenceReload((n) => n + 1), []);
  const presenceRead = useTopologyPresence(siteId, settings.capabilities.ui.available, presenceReload);
  const presence = presenceRead && presenceRead.siteId === siteId ? presenceRead : null;
  const controller = useMemo(() => new TopologyLayoutController(), [siteId, view]);
  const draft = useMemo(() => new TopologyLayoutDraft(), [siteId, view]);
  const [positions, setPositions] = useState<LayoutPosition[]>([]), [boxes, setBoxes] = useState<LayoutBox[]>([]);
  const [warning, setWarning] = useState<string>(), [announcement, setAnnouncement] = useState(''), [saving, setSaving] = useState(false), [conflict, setConflict] = useState(false);
  // The floating layout toolbar covers the map's top edge; Fit map keeps that strip clear.
  const layoutBar = useRef<HTMLDivElement>(null), [fitInsetTop, setFitInsetTop] = useState(0);
  // The inspector beside the map stops at the map's bottom and scrolls inside (2026-10-25), so it never pushes the page past the fold.
  const [mapHeight, setMapHeight] = useState<number>();
  useEffect(() => {
    const bar = layoutBar.current;
    if (!bar) return;
    const update = () => setFitInsetTop(getComputedStyle(bar).position === 'absolute' ? bar.offsetHeight + 8 : 0);
    update();
    const observer = new ResizeObserver(update); observer.observe(bar);
    return () => observer.disconnect();
  });
  const measured = useRef<HTMLDivElement>(null), fitRef = useRef<(() => void) | null>(null), listToggle = useRef<HTMLButtonElement>(null);
  const navigate = useCallback((next: TopologyNavigation) => { const value = { ...next, siteId }; setNavigation(value); writeTopologyHash(value); }, [siteId]);
  const selection = navigation.selection;
  const showOtherNetworks = !!navigation.showOtherNetworks;
  const selected = graph ? selectedTopologyEntity(graph, selection) : undefined;
  const visitorSelected = selection?.kind === 'node' ? presence?.visitors.find((visitor) => visitor.id === selection.id) : undefined;
  const deviceNodeIds = useMemo(() => graph ? nodeIdsByDevice(graph) : new Map<string, string>(), [graph]);
  const siteLabel = siteName || t('grouped.thisSite');
  const rosterNodes = useMemo(() => new Map((graph?.nodes ?? []).map((node) => [node.id, node])), [graph]);
  // D17: connections hidden from this view, listed (and restorable) from the accessible list.
  const [hidden, setHidden] = useState<HiddenConnection[]>([]), [hiddenError, setHiddenError] = useState<string>(), [hiddenRefresh, setHiddenRefresh] = useState(0);
  const hiddenIds = useMemo(() => new Set(hidden.map((item) => item.relationshipId)), [hidden]);
  const hiddenSelected = selection?.kind === 'edge' && hiddenIds.has(selection.id);
  useEffect(() => {
    if (!list || !graph) return;
    const abort = new AbortController(); setHiddenError(undefined);
    void topologyApi.exclusions(siteId, view, undefined, abort.signal).then((result) => { if (!abort.signal.aborted) setHidden(result.items); })
      .catch(() => { if (!abort.signal.aborted) { setHidden([]); setHiddenError(t('exclusions.hiddenLoadFailed')); } });
    return () => abort.abort();
  }, [list, siteId, view, graph?.revisions.graph, hiddenRefresh]);
  const changed = () => { refreshGraph(); setHiddenRefresh((n) => n + 1); };
  const restore = async (item: HiddenConnection) => {
    try {
      await restoreTopologyRelationship({ siteId, relationshipId: item.relationshipId, exclusionId: item.id, errorFallback: t('exclusions.restoreFailed'), successMessage: t('exclusions.restored') });
      changed();
    } catch (cause) { handleActionError(cause, t('exclusions.restoreFailed')); }
  };
  // A bounded expansion can change the visible projection without changing the
  // site's structural revision. Health-only updates keep this key unchanged.
  const renderText = useMemo<RenderText>(() => ({ devices: (count) => t('grouped.devices', { count }), gatewayFor: (count) => t('grouped.gatewayFor', { count }),
    via: (gateways) => t('grouped.cardVia', { gateways }), gatewaysDiffer: t('grouped.gatewaysDiffer'), agentOffline: t('grouped.presence.agent.offline'),
    sharedEdge: (count) => t('grouped.sharedEdge', { count }), linkVia: (name) => t('grouped.linkVia', { name }),
    visiting: (count) => t('grouped.crossSite.visiting', { count }), assignedTo: (site) => t('grouped.crossSite.assignedTo', { site }),
    visitorAlt: (site) => t('grouped.crossSite.visitorAlt', { site }), visitingCard: (prefix) => t('grouped.crossSite.visitingCard', { prefix }) }), [t]);
  const render = useMemo(() => graph ? compileTopologyRender(graph, { showAllNetworks, showOtherNetworks, text: renderText, sharedAddress: (count) => t('grouped.sharedAddress', { count }) }, presence) : undefined, [graph, showAllNetworks, showOtherNetworks, t, renderText, presence]);
  // Layout and measurement are keyed on ids, labels and cards (visitors included), never on presence timestamps (renderLayoutKey).
  const measurementKey = render ? renderLayoutKey(render.nodes) : '[]';
  const nodes = useMemo(() => render?.nodes ?? [], [measurementKey, graph?.view]);
  useEffect(() => {
    if (!navigation.search.trim()) { setFound(NOTHING_FOUND); setSearchFailure(undefined); return; }
    const abort = new AbortController(); setSearchFailure(undefined);
    const timer = setTimeout(() => {
      const query = new URLSearchParams({ q: navigation.search, limit: '200' });
      void topologyRead(`/topology/sites/${siteId}/nodes?${query}`, topologyNodeListSchema, abort.signal).then((result) => {
        if (!abort.signal.aborted) setFound({ nodes: result.nodes, total: result.total, of: navigation.search });
      }).catch((cause) => { if (!abort.signal.aborted) { setFound(NOTHING_FOUND); setSearchFailure(cause); } });
    }, 200);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [navigation.search, siteId]);
  useEffect(() => () => controller.cancel(), [controller]);
  useEffect(() => {
    setPositions([]); setBoxes([]); setConflict(false); setWarning(undefined); setDiagnostic(undefined);
  }, [siteId, view]);
  useEffect(() => {
    if (graph && selection && !selected && !hiddenSelected && !visitorSelected) { navigate({ ...navigation, selection: undefined }); setAnnouncement(t('selectionRemoved')); }
  }, [graph?.revisions.graph]);
  useEffect(() => {
    if (!graph) return;
    draft.load(graph.revisions.layout, graph.layout.positions);
    let alive = true, last: LayoutBox[] | undefined;
    const measure = () => {
      if (!alive || !measured.current) return;
      // One pass over the measurement cards, not a scan per node (O(n²) at V1000).
      const elements = new Map([...measured.current.children].map((child) => [child.getAttribute('data-node-id'), child]));
      // Tiles have a fixed width (labels ellipsize); cards are sized by the layout from their members.
      const next: LayoutBox[] = nodes.map((node) => {
        if (isCard(node)) return { id: node.id, role: node.kind, width: 0, height: 0 };
        const rect = elements.get(node.id)?.getBoundingClientRect();
        const width = node.kind === 'gateway' || node.kind === 'internet' ? 236 : 208;
        return { id: node.id, role: node.kind, width, height: Math.min(96, Math.max(60, rect?.height || 60)),
          ...(node.parent ? { groupId: node.parent, section: sectionIndex(node.glyph), rank: memberRank(node), ...(node.address ? { address: node.address } : {}), name: node.label } : {}) };
      });
      // Within one run of this effect, a repeat measurement with unchanged sizes
      // (fonts.ready plus the ResizeObserver's initial callback) is dropped. A new
      // `boxes` identity re-runs `arrange`, which terminates the in-flight worker
      // and starts over. The first measurement of every run still sets a fresh
      // array, so a new layout revision always re-arranges: `arrange` is also
      // what moves freshly loaded draft positions onto the canvas.
      if (last && sameBoxes(last, next)) return;
      last = next; setBoxes(next);
    };
    void (document.fonts?.ready ?? Promise.resolve()).then(measure);
    const observer = new ResizeObserver(measure); if (measured.current) observer.observe(measured.current);
    return () => { alive = false; observer.disconnect(); };
  }, [nodes, graph?.revisions.layout, draft]);
  /** `userAction`: Arrange, Reflow, Use grouped layout or a drag. Only those make the draft an unsaved change (#7880). */
  const arrange = useCallback(async (mode: 'incremental' | 'reflow', userAction: boolean) => {
    if (!graph || !boxes.length) return;
    const result = await controller.run({ requestId: randomUuid(), graphRevision: graph.revisions.graph, layoutRevision: draft.revision,
      measurementRevision: JSON.stringify(boxes), algorithmVersion: LAYOUT_VERSION, nodes: boxes,
      edges: (render?.edges ?? []).map((edge) => {
        const canonical = graph.relationships.find((relationship) => relationship.id === edge.id);
        return { id: edge.id, source: edge.layoutSource, target: edge.layoutTarget,
          ...(canonical?.sourceInterfaceId && edge.layoutSource === canonical.sourceNodeId ? { sourcePort: canonical.sourceInterfaceId } : {}),
          ...(canonical?.targetInterfaceId && edge.layoutTarget === canonical.targetNodeId ? { targetPort: canonical.targetInterfaceId } : {}) };
      }),
      positions: [...draft.positions.values()], mode });
    if (!result) return;
    draft.applyLayout(result.positions, { cardMembers: cardMemberIds(boxes), userAction });
    setPositions(result.positions); setWarning(result.warning); setAnnouncement(t('arranged'));
  }, [graph?.revisions.graph, boxes, controller, draft, t, render]);
  /** Discards saved and pinned coordinates in this draft and lays the map out fresh; nothing persists until Save. */
  const useGroupedLayout = () => {
    for (const [nodeId, point] of draft.positions) draft.positions.set(nodeId, { ...point, pinned: false });
    void arrange('reflow', true);
  };
  const hasPins = [...draft.positions.values()].some((point) => point.pinned);
  // Automatic: placing the map on load or after a resize is not a change the user made (#7880).
  useEffect(() => { if (boxes.length) void arrange('incremental', false); }, [boxes, controller]);
  const changePositions = (moved: LayoutPosition[]) => {
    if (!graph?.permissions.canEdit || !moved.length) return;
    for (const position of moved) draft.positions.set(position.nodeId, position);
    draft.dirty = true;
    // A card member is never drawn at its pin: the pin re-anchors its card, and the card re-packs (revised Q3).
    const members = cardMemberIds(boxes);
    if (moved.some((position) => members.has(position.nodeId))) { void arrange('incremental', true); return; }
    setPositions((current) => { const next = new Map(current.map((point) => [point.nodeId, point])); for (const position of moved) next.set(position.nodeId, position); return [...next.values()]; });
  };
  const save = async () => {
    if (!graph?.permissions.canEdit || conflict) return;
    setSaving(true);
    try {
      const ids = new Set(graph.nodes.map((node) => node.id));
      const result = await saveTopologyLayout({ siteId }, view, draft.revision, [...draft.positions.values()].filter((p) => ids.has(p.nodeId)).map(({ nodeId, x, y, pinned }) => ({ nodeId, x, y, pinned })));
      // The canvas keeps what it draws: the draft holds saved pins, which are not where card members are drawn (revised Q3).
      draft.accept(result); setAnnouncement(t('saved'));
    } catch (cause) { if (cause instanceof ActionError && cause.status === 409) setConflict(true); handleActionError(cause, t('loadFailed'));  }
    finally { setSaving(false); }
  };
  const select = (next: TopologySelection) => { if (navigation.search) setSearchFocus(next.id); navigate({ ...navigation, selection: next, search: '', interfaceId: undefined }); setAnnouncement(t('selected')); };
  const closeInspector = () => { navigate({ ...navigation, selection: undefined, interfaceId: undefined }); listToggle.current?.focus(); };
  // The site settings read carries execute/configure + MFA authority; the graph projection reports neither.
  const canDiagnose = settings.permissions?.canDiagnose ?? !!graph?.permissions.canDiagnose;
  const canConfigureMonitoring = settings.permissions?.canConfigureMonitoring ?? !!graph?.permissions.canConfigureMonitoring;
  // M4 Task 5: "Explain this" is offered only when the server reports AI available for the site (M4-D4).
  const explain = settings.capabilities.ai?.available ? {
    canApprove: canDiagnose && settings.capabilities.diagnostics.available,
    investigationId: navigation.investigationId, runId: navigation.aiRunId,
    onInvestigation: (investigationId: string | undefined) => { const current = parseTopologyHash(window.location.hash) ?? navigation; navigate({ ...current, investigationId, ...(investigationId ? {} : { aiRunId: undefined }) }); },
    onRun: (aiRunId: string | undefined) => { const current = parseTopologyHash(window.location.hash) ?? navigation; navigate({ ...current, aiRunId }); },
    onEvidenceSelect: (target: { kind: 'node' | 'relationship'; id: string }) => select({ kind: target.kind === 'relationship' ? 'edge' : 'node', id: target.id }),
  } : undefined;
  const aiNotConfigured = settings.capabilities.ai?.reason === 'ai_not_configured';
  const operations = { interfaceHealth: !!settings.capabilities.interfaceHealth?.available, monitoring: !!settings.capabilities.recurringMonitoring?.available, canConfigure: canConfigureMonitoring };
  const overview = view === 'overview';
  const rest = graph?.frontier.find((frontier) => frontier.label === MORE_DEVICES)?.memberCount ?? 0;
  // All devices that were read, also those a switch keeps off the map: the size of the site does not change with it.
  const devicesRead = graph?.nodes.filter((node) => node.kind === 'endpoint' || node.kind === 'manual').length ?? 0;
  // An older server does not count the devices: then the number of everything left out is added, networks and gateways too.
  const counted = graph?.counts.totalDevices;
  const totalDevices = counted === undefined ? part?.total ?? (rest ? devicesRead + rest : undefined)
    : part || counted > devicesRead ? counted : undefined;
  const expandFrontier = (frontier: { token: string; label: string }) => {
    // The further connections of a part are still that part.
    if (part || frontier.label === MORE_DEVICES) parts.current.set(frontier.token, { total: totalDevices, wayBack: part?.wayBack ?? drawnPart === null });
    refocus.current = frontier.token;
    void expand(frontier.token);
  };
  // One part holds as many as this one does: more than that does not come with one press.
  const frontierLabel = ({ label, memberCount }: { label: string; memberCount: number }) => label !== MORE_DEVICES ? `${label} (${memberCount})`
    : memberCount > (graph?.counts.visibleNodes ?? 0) ? t('showMoreOthers', { others: formatNumber(memberCount) }) : t('showOthers', { others: formatNumber(memberCount) });
  const nodeLabel = (id: string | null) => render?.nodes.find((node) => node.id === id)?.label ?? '';
  /** The site's notes (TopologySiteNotes): what the map cannot draw, and what would make it more precise. */
  const notes = !graph || !render ? [] : [
    ...(overview && render.grouped ? render.site.unlinked.map((id) => <li key={`unlinked:${id}`} data-testid="topology-unlinked-note">{t('grouped.noObservedLink', { network: nodeLabel(id), primary: nodeLabel(render.site.primary) })}</li>) : []),
    ...(overview && render.grouped && !render.siteHasDeclarations && render.nodes.some((node) => node.kind === 'group' || node.kind === 'network') ? [<li key="declare" data-testid="topology-declare-hint">
      {t('grouped.declareHint', { site: siteLabel })} <a className="text-primary underline underline-offset-4" href="/discovery#profiles" onClick={(event) => claimSamePageHashClick(event)}>{t('grouped.declareHintLink')}</a></li>] : []),
    ...(overview && presence && presence.ignoredDeclarations > 0 ? [<li key="ignored" data-testid="topology-ignored-declarations">{t('grouped.crossSite.ignoredDeclarations', { count: presence.ignoredDeclarations })}</li>] : []),
  ];
  // `data-layout-applied`: a layout result reached the canvas. Browser gates wait on it; the unsaved
  // indicator is no signal since an automatic arrangement is not an unsaved change (#7880).
  return <section data-testid="topology-explorer" data-layout-applied={positions.length ? 'true' : undefined} className="min-w-0 space-y-3">
    {/* Off-screen helpers first, so nothing follows the map but the diagnostics panel it opens. */}
    <div aria-live="polite" className="sr-only">{announcement}</div>
    <div ref={measured} aria-hidden="true" className="pointer-events-none fixed -left-[10000px] top-0 w-52 opacity-0">{nodes.filter((node) => !isCard(node)).map((node) => <div data-node-id={node.id} key={node.id} className="w-52 rounded border py-3 pl-[54px] pr-[14px] text-xs leading-[1.35]"><div className="truncate">{node.label}</div>{node.detail && <div className="truncate">{node.detail}</div>}</div>)}</div>
    {/* One toolbar row (2026-10-03): site, search, view, list; refresh/configuration/operations as a compact icon group. */}
    {portalInto(toolbarSlot, <div data-testid="topology-toolbar" className={toolbarSlot ? 'contents' : 'flex flex-wrap items-center gap-2'}>
      <label className="min-w-48 flex-1"><span className="sr-only">{t('search')}</span>
        <input data-testid="topology-search" type="search" placeholder={t('search')} className="h-9 w-full rounded-md border bg-background px-3 text-sm" value={navigation.search} maxLength={200} onChange={(event) => navigate({ ...navigation, search: event.target.value })} /></label>
      <label className="flex items-center gap-2 text-sm text-muted-foreground">{t('view')}<select data-testid="topology-view" className="h-9 rounded-md border bg-background px-2 text-sm text-foreground" value={view} onChange={(event) => navigate({ ...navigation, view: event.target.value as TopologyView, selection: undefined })}><option value="overview">{t('overview')}</option><option value="logical">{t('logical')}</option><option value="physical" disabled={!settings.capabilities.physical.available}>{t('physical')}</option></select></label>
      <button ref={listToggle} data-testid="topology-list-toggle" className="h-9 rounded-md border px-3 text-sm" aria-pressed={list} onClick={() => setList(!list)}>{list ? t('showMap') : t('showList')}</button>
      <div role="group" aria-label={t('moreActions')} className="flex items-center rounded-md border">
        <button data-testid="topology-refresh" className={ICON_BUTTON} aria-label={t('refresh')} title={t('refresh')} onClick={refreshGraph}><RefreshCw className="h-4 w-4" aria-hidden="true" /></button>
        <button data-testid="topology-configure" className={`${ICON_BUTTON} border-l`} aria-label={t('configuration')} title={t('configuration')} aria-expanded={configuration} onClick={() => setConfiguration(!configuration)}><Settings2 className="h-4 w-4" aria-hidden="true" /></button>
        <button data-testid="topology-operations-toggle" className={`${ICON_BUTTON} border-l`} aria-label={t('operations.toggle')} title={t('operations.toggle')} aria-pressed={!!navigation.operations} onClick={() => navigate({ ...navigation, operations: !navigation.operations })}><Activity className="h-4 w-4" aria-hidden="true" /></button>
        {onToggleMaximized && <button data-testid="topology-maximize" className={`${ICON_BUTTON} border-l`} aria-label={t('maximizeMap')} title={maximized ? t('maximizeMapExit') : t('maximizeMap')} aria-pressed={maximized} onClick={onToggleMaximized}>
          {maximized ? <Minimize2 className="h-4 w-4" aria-hidden="true" /> : <Maximize2 className="h-4 w-4" aria-hidden="true" />}</button>}
      </div>
    </div>)}
    {configuration && <TopologyConfiguration siteId={siteId} />}
    {navigation.operations && <section data-testid="topology-operations" aria-label={t('operations.heading')} className="space-y-2 rounded border bg-card p-4">
      {operations.monitoring && <MonitoringPolicyPanel siteId={siteId} canConfigure={canConfigureMonitoring} />}
      <RecentChangesPanel siteId={siteId} />
    </section>}
    {loading && <p role="status">{t('loading')}</p>}
    {searchError && <p role="alert">{searchError}</p>}
    {error && <p role="alert" className="text-destructive">{error} <button className="underline" onClick={refreshGraph}>{t('retry')}</button></p>}
    {graph && <>
      {/* One status row (2026-10-25): "Show full site" on a focused map, the site and its networks, its notes and off-site devices (each a popover over the map),
          then collection coverage (reasons behind a disclosure), health and counts. Nothing else stacks above the map. */}
      <div data-testid="topology-status" className="relative flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-muted-foreground">
        {/* A map focused on one device or search hit (the device pages) widens to the whole site from here. */}
        {(focusNodeId || searchFocus) && !fullSite && <button type="button" data-testid="topology-full-site" onClick={() => { setFullSite(true); setSearchFocus(undefined); }}
          className="rounded font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{t('fullSite')}</button>}
        {overview && render?.grouped && <SiteHeader render={render} totalDevices={totalDevices} siteName={siteName} observedElsewhere={presence?.counts.observedElsewhere ?? 0}
          suggestedVisitors={presence?.visitors.filter((visitor) => visitor.suggestion) ?? []} onReview={(id) => select({ kind: 'node', id })} />}
        <TopologySiteNotes notes={notes} />
        {overview && render && <TopologySiteRoster siteName={siteLabel} roster={render.roster} nodesById={rosterNodes} onSelect={select} presence={presence} deviceNodeIds={deviceNodeIds}
          canMoveDevices={!!graph?.permissions.canMoveDevices} onPresenceChanged={() => { reloadPresence(); refreshGraph(); }} />}
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:ml-auto">
          <PhysicalCoveragePanel coverage={graph.coverage} />
          <span data-testid="topology-health-internet">{graph.nodes.some((node) => node.kind === 'internet' && node.health.status !== 'unknown') ? graph.nodes.filter((node) => node.kind === 'internet').map((node) => `${node.label}: ${t(/* i18n-dynamic */ `healthStatus.${node.health.status}`)}`).join(' · ') : t('notMeasured')}</span>
          <span data-testid="topology-counts">{t('counts', { nodes: t('nodeCount', { count: graph.counts.visibleNodes }), edges: t('connectionCount', { count: graph.counts.visibleRelationships }) })}</span>
          {graph.counts.omittedNodes + graph.counts.omittedRelationships > 0 && <span>{t('omitted', { nodes: t('nodeCount', { count: graph.counts.omittedNodes }), edges: t('connectionCount', { count: graph.counts.omittedRelationships }) })}</span>}
        </span>
      </div>
      {conflict && <div data-testid="topology-layout-conflict" role="alert" className="rounded border p-3"><p>{t('layoutConflict')}</p><button className="mt-2 underline" onClick={() => { draft.dirty = false; setConflict(false); refreshGraph(); }}>{t('reloadLayout')}</button></div>}
      {warning && <p data-testid="topology-layout-warning" role="status">{t(/* i18n-dynamic */ warning)}</p>}
      {!nodes.length ? (view === 'physical'
        ? <div data-testid="topology-physical-empty" className="py-12 text-center text-muted-foreground"><p>{t('physicalView.empty')}</p>
          <button data-testid="topology-view-overview" className="mt-3 rounded border px-3 py-2" onClick={() => navigate({ ...navigation, view: 'overview', selection: undefined })}>{t('physicalView.viewOverview')}</button></div>
        : <p className="py-12 text-center text-muted-foreground">{t('empty')}</p>) : <div data-testid="topology-map-region" className="flex flex-col overflow-hidden rounded-lg border lg:flex-row"
        style={mapHeight && !list && !navigation.search ? { '--topology-map-height': `${mapHeight}px` } as CSSProperties : undefined}>
        <div className="relative min-w-0 flex-1">
        {/* Layout actions float over the map's top-left on wide screens (a row above it on narrow ones), so the map starts higher. */}
        <div ref={layoutBar} data-testid="topology-layout-actions" role="toolbar" aria-label={t('layoutActions')}
          className={`flex flex-wrap items-center gap-1.5 border-b bg-card/95 p-2 ${list || navigation.search ? '' : 'lg:absolute lg:left-2 lg:top-2 lg:z-10 lg:max-w-[calc(100%-12rem)] lg:rounded-lg lg:border lg:shadow-sm'}`}>
        {drawnPart !== null && <button data-testid="topology-collapse" className={LAYOUT_BUTTON} onClick={() => { refocus.current = null; collapse(); }}>{part?.wayBack ? t('backToFirstPart') : t('collapse')}</button>}
        {graph.frontier.map((frontier) => <button key={frontier.label} data-print="keep" data-testid="topology-frontier" className={LAYOUT_BUTTON} onClick={() => expandFrontier(frontier)}>{frontierLabel(frontier)}</button>)}
        <button data-testid="topology-fit" className={LAYOUT_BUTTON} onClick={() => fitRef.current?.()}>{t('fit')}</button>
        <button data-testid="topology-arrange" className={LAYOUT_BUTTON} onClick={() => void arrange('incremental', true)}>{t('arrange')}</button>
        <button data-testid="topology-reflow" className={LAYOUT_BUTTON} onClick={() => void arrange('reflow', true)}>{t('reflow')}</button>
        {graph.permissions.canEdit && <button data-testid="topology-layout-save" className="h-8 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground disabled:opacity-50" disabled={!draft.dirty || saving || conflict} onClick={() => void save()}>{saving ? t('saving') : t('saveLayout')}</button>}
        {render?.grouped && (hasPins || warning === 'pinned_overlap') && <button data-testid="topology-grouped-layout" className={LAYOUT_BUTTON} onClick={useGroupedLayout}>{t('grouped.useLayout')}</button>}
        {render && (render.hiddenNetworkCount > 0 || showAllNetworks) && <label className="flex items-center gap-1.5 px-1 text-xs"><input data-testid="topology-show-all-networks" type="checkbox" checked={showAllNetworks} onChange={(event) => setShowAllNetworks(event.target.checked)} />{t('grouped.showAllNetworks', { count: render.hiddenNetworkCount })}</label>}
        {render?.siteHasDeclarations && <label className="flex items-center gap-1.5 px-1 text-xs"><input data-testid="topology-show-other-networks" type="checkbox" checked={showOtherNetworks} onChange={(event) => navigate({ ...navigation, showOtherNetworks: event.target.checked })} />{t('grouped.showOtherNetworks')}</label>}
        {render && render.hiddenDeviceCount > 0 && <span data-testid="topology-hidden-devices" className="px-1 text-xs text-muted-foreground">{t('grouped.hiddenDevices', { count: render.hiddenDeviceCount })}</span>}
        {draft.dirty && <span data-testid="topology-unsaved-layout" className="px-1 text-xs text-muted-foreground">{graph.permissions.canEdit ? t('unsaved') : t('localLayout')}</span>}
        </div>
        {navigation.search && <p role="status" data-testid="topology-search-count" className="px-3 py-2 text-sm text-muted-foreground empty:hidden">
          {found.total > found.nodes.length ? t('searchMore', { shown: formatNumber(found.nodes.length), total: formatNumber(found.total) })
            : found.total === 0 && found.of === navigation.search && !searchError && t('searchNone')}</p>}
        {list || navigation.search ? <TopologyList graph={navigation.search ? { ...graph, nodes: found.nodes, relationships: [], presentation: { nodes: [], edges: [] } } : graph} onSelect={select}
          visitors={navigation.search ? undefined : presence?.visitors}
          hidden={navigation.search ? undefined : { items: hidden, canEdit: graph.permissions.canEdit, onRestore: (item) => void restore(item), ...(hiddenError ? { error: hiddenError } : {}) }} /> : <>
          <TopologyCanvas render={render!} positions={positions} boxes={boxes} selection={selection} editable={graph.permissions.canEdit} onSelect={select} onMove={changePositions} fitRef={fitRef} fitInsetTop={fitInsetTop} fitKey={`${view}:${showAllNetworks}:${showOtherNetworks}:${render?.grouped}:${drawnPart ?? ''}`} placement={maximized ? 'expanded' : 'page'} onHeight={setMapHeight} />
          {/* The legend sits on the map (bottom left), closed by default; it no longer takes a row under the map. */}
          <details data-testid="topology-legend" className="absolute bottom-2 left-2 z-10 max-w-[min(32rem,calc(100%-1rem))] rounded-md border bg-card/95 text-xs text-muted-foreground shadow-sm">
            <summary className="cursor-pointer select-none rounded-md px-2.5 py-1.5 font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{t('legendToggle')}</summary>
            <div className="space-y-1 border-t px-2.5 py-2">
              {overview && render?.grouped && <p data-testid="topology-site-intro">{t('grouped.siteIntro', { site: siteLabel })}</p>}
              <p>{t('legend')}</p>
            </div>
          </details>
        </>}</div>
        {selection && (selected || hiddenSelected || visitorSelected) && <TopologyInspector graph={graph} visitor={visitorSelected} canMoveDevices={!!graph.permissions.canMoveDevices} onPresenceChanged={() => { reloadPresence(); refreshGraph(); }} selection={selection} siteId={siteId} view={view} onChanged={changed} canDiagnose={!!selected && !isPresentation(selected) && canDiagnose && settings.capabilities.diagnostics.available} onDiagnose={() => setDiagnostic(selection)} onClose={closeInspector} onExpand={(token) => void expand(token)} operations={operations}
          historyInterfaceId={navigation.interfaceId} onHistory={(interfaceId) => navigate({ ...navigation, interfaceId })} onSelectNode={(id) => select({ kind: 'node', id })} explain={explain} aiNotConfigured={aiNotConfigured} siteName={siteName} sharedAddressCount={render?.nodes.find((node) => node.id === selection.id)?.sharedWith} pinned={draft.positions.get(selection.id)?.pinned} onPin={graph.permissions.canEdit && !visitorSelected ? () => { const point = draft.positions.get(selection.id); if (point) changePositions([{ ...point, pinned: !point.pinned }]); } : undefined} />}
      </div>}
      {diagnostic && <TopologyDiagnosticsPanel siteId={siteId} graphRevision={graph.revisions.graph} subject={{ kind: diagnostic.kind === 'edge' ? 'relationship' : 'node', id: diagnostic.id }} onClose={() => setDiagnostic(undefined)} />}
    </>}
  </section>;
}

/**
 * The site at a glance above the overview (2026-10-03): the cards below are networks within one
 * site. Names the site and counts networks and devices. A secondary network with no observed link to
 * the primary one is said plainly in the site's notes (spec C:14), rather than drawn as a connection nobody saw.
 */
function SiteHeader({ render, totalDevices, siteName, observedElsewhere, suggestedVisitors = [], onReview }: {
  render: NonNullable<ReturnType<typeof compileTopologyRender>>; siteName?: string;
  /** Given when the map holds only a part of the devices. */
  totalDevices?: number; observedElsewhere: number;
  /** W3: visitors carrying a suggestion for this site; the API only sends ones the viewer may see. */
  suggestedVisitors?: PresenceVisitor[]; onReview?: (visitorId: string) => void;
}) {
  const { t } = useTranslation('topology');
  return <div data-testid="topology-site-header" className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
    {siteName && <h3 className="text-base font-semibold tracking-[-0.01em]">{siteName}</h3>}
    <span className="text-sm text-muted-foreground">{[t('grouped.siteNetworks', { count: render.site.networks }), totalDevices === undefined ? t('grouped.devices', { count: render.site.devices })
      : t('grouped.devicesOf', { count: totalDevices, shown: formatNumber(render.site.devices), total: formatNumber(totalDevices) })].join(' · ')}</span>
    {observedElsewhere > 0 && <span data-testid="topology-observed-elsewhere" className="text-sm text-muted-foreground">· {t('grouped.crossSite.observedChip', { count: observedElsewhere })}</span>}
    {suggestedVisitors.length > 0 && <span data-testid="topology-suggested-visitors" className="text-sm text-muted-foreground">
      · {t('grouped.crossSite.headerSuggested', { count: suggestedVisitors.length })} · <button type="button" data-testid="topology-suggested-review"
        className="rounded text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        onClick={() => onReview?.(suggestedVisitors[0]!.id)}>{t('grouped.crossSite.review')}</button></span>}
  </div>;
}
