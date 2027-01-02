import { useTranslation } from 'react-i18next';
import type { GraphNode, GraphResponse, PresentationNode } from '@breeze/shared';
import { isDecommissioned } from './topologyPresentation';
import { formatDateTime } from '../../lib/dateTimeFormat';

const when = (value: string | null) => value ? formatDateTime(value) : null;
type GroupMember = NonNullable<PresentationNode['group']>['members'][number];

/** Why a member sits in a card it does not report: a cache mapping (#7816), never "verified". */
function NeighborSeenNote({ member }: { member: GroupMember }) {
  const { t } = useTranslation('topology');
  const neighbor = member.neighbor;
  if (member.placement !== 'neighbor_seen' || !neighbor) return null;
  const qualifier = neighbor.state === 'permanent' ? t('grouped.neighborState.permanent') : neighbor.state === 'unknown' ? t('grouped.neighborState.unknown') : null;
  return <span data-testid="topology-neighbor-seen" className="block text-xs text-muted-foreground">
    {t('grouped.neighborSeenNote', { observer: neighbor.observerLabel, when: when(neighbor.confirmedAt) })}{qualifier ? ` ${qualifier}` : ''}
  </span>;
}

const groupsOf = (graph: GraphResponse, nodeId: string) => graph.presentation.nodes.filter((node) => node.group?.members.some((member) => member.nodeId === nodeId));

/** What the device is, before how we know it: name, type, addresses, vendor, OS, presence, network. */
export function NodeIdentity({ graph, node, onSelectNode, sharedAddressCount = 0 }: { graph: GraphResponse; node: GraphNode; onSelectNode?: (id: string) => void;
  /** Other map tiles reporting this node's address (#7880); the tile shows only a "Shared IP" marker, so the full sentence lives here. */
  sharedAddressCount?: number }) {
  const { t } = useTranslation('topology');
  const inventory = node.inventory!;
  const presence = inventory.presence;
  const presenceText = presence.source === 'agent'
    ? t(/* i18n-dynamic */ `grouped.presence.agent.${presence.state}`)
    : t(/* i18n-dynamic */ `grouped.presence.scan.${presence.state}`);
  const seen = when(presence.lastSeenAt);
  const routes = graph.relationships.filter((edge) => edge.kind === 'default_route' && edge.sourceNodeId === node.id)
    .map((edge) => graph.nodes.find((candidate) => candidate.id === edge.targetNodeId)?.label).filter(Boolean);
  // Rows carry a machine key so behaviour never depends on comparing translated text.
  const rowLabel = { type: t('grouped.type'), addresses: t('grouped.addresses'), mac: t('grouped.mac'), vendor: t('grouped.vendor'), os: t('grouped.os'), gateway: t('grouped.gateway') };
  const rows: [key: 'type' | 'addresses' | 'mac' | 'vendor' | 'os' | 'gateway', value: string | null][] = [
    ['type', inventory.type?.replaceAll('_', ' ') ?? node.kind],
    ['addresses', inventory.addresses.join(', ') || null],
    ['mac', inventory.mac],
    ['vendor', [inventory.vendor, inventory.model].filter(Boolean).join(' ') || null],
    ['os', inventory.os],
    ['gateway', [...new Set(routes)].join(', ') || null],
  ];
  const groups = groupsOf(graph, node.id).filter((group) => group.group!.kind === 'network');
  return <div data-testid="topology-identity" className="space-y-3 text-sm">
    <p className="text-muted-foreground" data-testid="topology-presence">{presenceText}{seen ? ` · ${t('grouped.lastSeen', { when: seen })}` : ''}</p>
    <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1">
      {rows.filter(([, value]) => value).map(([key, value]) => <div key={key} className="contents"><dt className="text-muted-foreground">{rowLabel[key]}</dt><dd className="break-words">{value}
        {key === 'addresses' && sharedAddressCount > 0 && <span data-testid="topology-shared-address" className="block text-xs text-muted-foreground">{t('grouped.sharedAddress', { count: sharedAddressCount })}</span>}</dd></div>)}
    </dl>
    {groups.length > 0 && <div><p className="font-medium">{t('grouped.networks')}</p><ul className="mt-1 space-y-1">{groups.map((group) => {
      const member = group.group!.members.find((m) => m.nodeId === node.id)!;
      return <li key={group.id}><button className="text-left text-primary underline underline-offset-4" onClick={() => onSelectNode?.(group.id)}>{group.label}</button>
        {member.placement === 'address_match' && <span className="block text-xs text-muted-foreground">{t('grouped.addressMatchNote')}</span>}
        <NeighborSeenNote member={member} />
        {member.stale && <span className="block text-xs text-muted-foreground">{t('grouped.staleMembership')}</span>}</li>;
    })}</ul></div>}
  </div>;
}

/** Devices only the observers' neighbour caches know (#7842): text rows, never selectable, because there is no node behind them. */
function CacheOnlyDevices({ cacheOnly }: { cacheOnly: NonNullable<NonNullable<PresentationNode['group']>['cacheOnly']> }) {
  const { t } = useTranslation('topology');
  const limited = cacheOnly.coverage === 'limited';
  return <div data-testid="topology-cache-only"><p className="font-medium">{limited ? t('grouped.cacheOnlyAtLeast', { count: cacheOnly.deviceCount }) : t('grouped.cacheOnly', { count: cacheOnly.deviceCount })}</p>
    <p className="text-xs text-muted-foreground">{t('grouped.cacheOnlyNote')}</p>
    {limited && <p className="text-xs text-muted-foreground">{t('grouped.cacheOnlyLimited')}</p>}
    <ul className="mt-1 max-h-72 space-y-1 overflow-auto">{cacheOnly.rows.map((row) => <li key={row.mac} data-testid="topology-cache-only-row">
      <span className="break-words">{row.addresses.join(', ')}{row.addressCount > row.addresses.length ? ` ${t('grouped.cacheOnlyMoreAddresses', { count: row.addressCount - row.addresses.length })}` : ''} · {row.mac}</span>
      <span className="block text-xs text-muted-foreground">{t('grouped.cacheOnlySeenBy', { observer: row.observerLabel, when: when(row.confirmedAt) })}
        {row.state === 'permanent' ? ` ${t('grouped.neighborState.permanent')}` : row.state === 'unknown' ? ` ${t('grouped.neighborState.unknown')}` : ''}</span></li>)}</ul>
    {cacheOnly.deviceCount > cacheOnly.rows.length && <p className="mt-1 text-xs text-muted-foreground">{t('grouped.cacheOnlyNotListed', { count: cacheOnly.deviceCount - cacheOnly.rows.length })}</p>}
  </div>;
}

/** A grouped card or gateway tile: what it is, how it was grouped, who reported it, and its members. */
export function GroupSummary({ graph, group, onSelectNode, siteName }: { graph: GraphResponse; group: PresentationNode; onSelectNode?: (id: string) => void; siteName?: string }) {
  const { t } = useTranslation('topology');
  const g = group.group!;
  const label = (id: string) => graph.nodes.find((node) => node.id === id)?.label ?? t('outsideProjection');
  const unverified = g.members.filter((member) => member.placement === 'address_match').length;
  const cacheSeen = g.members.filter((member) => member.placement === 'neighbor_seen').length;
  const site = siteName || t('grouped.thisSite');
  const declaration = g.declaration;
  const declarationNote = !declaration ? null : g.basis === 'declared_site_network' ? t('grouped.declaredEmpty', { site })
    : declaration.state === 'undeclared' ? t('grouped.notDeclared', { site })
    : declaration.sources.length > 1 ? t('grouped.declaredBoth') : declaration.sources[0] === 'network_baseline' ? t('grouped.declaredBaseline') : t('grouped.declaredDiscovery');
  const macConflict = g.conflictBasis?.includes('gateway_mac') ?? false;
  const addressConflict = !g.conflictBasis?.length || g.conflictBasis.includes('gateway_address');
  if (g.kind === 'gateway') {
    // Each reporter's own canonical gateway stays selectable, so Diagnose runs from a real device and route.
    // Decommissioned reporters are left out so the list matches the "N devices report" count (#8307).
    const reporters = g.canonicalNodeIds.flatMap((gatewayId) => graph.relationships
      .filter((edge) => edge.kind === 'default_route' && edge.targetNodeId === gatewayId
        && !isDecommissioned(graph.nodes.find((node) => node.id === edge.sourceNodeId) ?? {}))
      .map((edge) => ({ gatewayId, reporter: label(edge.sourceNodeId), freshness: edge.freshness })));
    // Inventory at the same address is a hint, never an identity merge (D:88: binding hardware to a gateway role needs evidence).
    const sameAddress = graph.nodes.filter((node) => g.address && node.inventory?.addresses.includes(g.address));
    return <div data-testid="topology-group-summary" className="space-y-3 text-sm">
      <p>{t('grouped.gatewayExplanation', { address: g.address, count: g.observerCount })}</p>
      {(g.gatewayMacs?.length ?? 0) > 0 && <ul data-testid="topology-gateway-macs" className="space-y-1 text-muted-foreground">{g.gatewayMacs!.map((entry) =>
        <li key={entry.mac}>{t('grouped.gatewayMac', { mac: entry.mac, count: entry.observerCount, when: when(entry.confirmedAt) })}</li>)}</ul>}
      {sameAddress.map((node) => <p key={node.id} data-testid="topology-gateway-address-match" className="text-muted-foreground">{t('grouped.gatewayAddressMatch')}{' '}
        <button data-print="keep" className="text-primary underline underline-offset-4" onClick={() => onSelectNode?.(node.id)}>{[node.inventory?.vendor, node.inventory?.model].filter(Boolean).join(' ') || node.label}</button></p>)}
      <div><p className="font-medium">{t('grouped.reportedBy')}</p><ul className="mt-1 max-h-64 space-y-1 overflow-auto">{reporters.map((item) =>
        <li key={`${item.gatewayId}:${item.reporter}`}><button className="text-left text-primary underline underline-offset-4" onClick={() => onSelectNode?.(item.gatewayId)}>{item.reporter}</button>
          {item.freshness === 'stale' && <span className="ml-2 text-xs text-muted-foreground">{t('grouped.stale')}</span>}</li>)}</ul>
        <p className="mt-1 text-xs text-muted-foreground">{t('grouped.diagnoseHint')}</p></div>
    </div>;
  }
  return <div data-testid="topology-group-summary" className="space-y-3 text-sm">
    <p>{g.kind === 'unidentified' ? t('grouped.unidentifiedExplanation') : t('grouped.networkExplanation', { prefix: g.prefix, count: g.observerCount })}</p>
    {declarationNote && <p data-testid="topology-declaration" className="text-muted-foreground">{declarationNote}</p>}
    {g.kind === 'network' && g.networkClass !== 'lan' && <p className="text-muted-foreground">{t(/* i18n-dynamic */ `grouped.class.${g.networkClass}`)}</p>}
    {g.gatewayAddresses.length > 0 && <p>{t('grouped.via', { gateways: g.gatewayAddresses.join(', ') })}</p>}
    {g.conflict && addressConflict && <p className="text-muted-foreground">{t('grouped.conflict')}</p>}
    {g.conflict && macConflict && <p className="text-muted-foreground">{t('grouped.conflictGatewayMac')}</p>}
    {unverified > 0 && <p className="text-muted-foreground">{t('grouped.addressMatchCount', { count: unverified })}</p>}
    {cacheSeen > 0 && <p className="text-muted-foreground">{t('grouped.neighborSeenCount', { count: cacheSeen })}</p>}
    {g.neighborCoverage === 'limited' && <p className="text-muted-foreground">{t('grouped.neighborCoverageLimited')}</p>}
    <div><p className="font-medium">{t('grouped.devices', { count: group.memberCount })}</p>
      <ul className="mt-1 max-h-72 space-y-1 overflow-auto">{[...g.members].sort((a, b) => label(a.nodeId).localeCompare(label(b.nodeId))).map((member) =>
        <li key={member.nodeId}><button className="text-left text-primary underline underline-offset-4" onClick={() => onSelectNode?.(member.nodeId)}>{label(member.nodeId)}</button>
          {member.placement === 'address_match' && <span className="ml-2 text-xs text-muted-foreground">{t('grouped.unverified')}</span>}
          {member.placement === 'neighbor_seen' && <span className="ml-2 text-xs text-muted-foreground">{t('grouped.neighborSeen')}</span>}
          {member.stale && <span className="ml-2 text-xs text-muted-foreground">{t('grouped.stale')}</span>}</li>)}</ul>
      {group.memberCount > g.members.length && <p className="mt-1 text-xs text-muted-foreground">{t('grouped.moreOutside', { count: group.memberCount - g.members.length })}</p>}
    </div>
    {g.cacheOnly && <CacheOnlyDevices cacheOnly={g.cacheOnly} />}
  </div>;
}
