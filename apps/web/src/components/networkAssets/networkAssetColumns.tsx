// The columns of Discovery, Monitoring and Printers. A cell reads the row of
// `GET /network/assets`; Printers fills `row.printer` and has no `row.facts`.
import { Fragment, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import {
  SNMP_ATTENTION_STATES,
  type NetworkAssetApproval,
  type NetworkAssetFacts,
  type NetworkAssetListRow,
  type NetworkAssetMonitoring,
  type NetworkAssetReachability,
  type SnmpCollectionState,
} from '@breeze/shared';
import { formatDateTime, formatRelativeTime } from '@/lib/dateTimeFormat';
import { i18n } from '@/lib/i18n';
import { formatInterval } from '@/lib/timeFormat';
import { CHIP_TONE } from '../shared/chipTones';
import { EntityLink } from '../shared/EntityLink';
import type { ListColumn } from '../shared/list/types';
import { MissingValue } from '../shared/states';
import { typeConfig } from './assetTypes';
import { networkAssetPrinterColumns } from './networkAssetPrinterColumns';

export type NetworkAssetPage = 'discovery' | 'monitoring' | 'printers';

type AssetColumn = ListColumn<NetworkAssetListRow>;

export const DEFAULT_ASSET_COLUMNS: Record<NetworkAssetPage, string[]> = {
  discovery: ['name', 'organization', 'site', 'type', 'approval', 'reachability', 'lastSeen'],
  monitoring: ['name', 'organization', 'site', 'type', 'ip', 'monitoring', 'collection', 'reachability', 'snmp', 'checks'],
  printers: ['name', 'organization', 'site', 'supplies', 'lowest', 'runsOut', 'pages', 'lastReading'],
};

const APPROVAL_KEYS: Record<NetworkAssetApproval, string> = {
  pending: 'networkAssets:approval.pending',
  approved: 'networkAssets:approval.approved',
  dismissed: 'networkAssets:approval.dismissed',
};
const MONITORING_KEYS: Record<NetworkAssetMonitoring, string> = {
  active: 'networkAssets:monitoring.active',
  paused: 'networkAssets:monitoring.paused',
  none: 'networkAssets:monitoring.none',
};
const COLLECTION_KEYS: Record<SnmpCollectionState, string> = {
  failing: 'networkAssets:collection.failing',
  no_agent: 'networkAssets:collection.no_agent',
  no_template: 'networkAssets:collection.no_template',
  partial: 'networkAssets:collection.partial',
  never_polled: 'networkAssets:collection.never_polled',
  paused: 'networkAssets:collection.paused',
  collecting: 'networkAssets:collection.collecting',
  not_configured: 'networkAssets:collection.not_configured',
};
const REACHABILITY_KEYS: Record<NetworkAssetReachability['state'], string> = {
  responding: 'networkAssets:reachability.responding',
  not_responding: 'networkAssets:reachability.not_responding',
  unverified: 'networkAssets:reachability.unverified',
};
const SOURCE_KEYS: Record<string, string> = {
  network_check: 'networkAssets:reachability.sources.network_check',
  probe: 'networkAssets:reachability.sources.probe',
  scan: 'networkAssets:reachability.sources.scan',
  unifi: 'networkAssets:reachability.sources.unifi',
  snmp: 'networkAssets:reachability.sources.snmp',
};

const text = (value: string | null) => (value ? <span className="break-words">{value}</span> : <MissingValue reason="notReported" />);

const chip = (tone: keyof typeof CHIP_TONE, words: string) => (
  <span className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${CHIP_TONE[tone]}`}>{words}</span>
);

const ORG_MARK = '\uE000';
const SITE_MARK = '\uE001';

/**
 * The cell of Organization or of Site. A card has one line below its title, that
 * of whichever of the two stands first, so on a phone each also shows the other;
 * in the table each has its own column.
 */
function orgSiteCell(t: TFunction, row: NetworkAssetListRow, own: 'organization' | 'site', allOrgs: boolean): ReactNode {
  const org = <EntityLink kind="org" id={row.orgId} name={row.orgName} tone="muted" />;
  const site = row.siteName ? <EntityLink kind="site" id={row.siteId} name={row.siteName} tone="muted" /> : null;
  const withOrg = own === 'organization' || allOrgs;
  if (!site) {
    if (own === 'organization') return org;
    const missing = <MissingValue reason="notReported" />;
    return withOrg ? <span><span className="sm:hidden">{org}</span><span className="hidden sm:inline">{missing}</span></span> : missing;
  }
  if (!withOrg) return site;
  const pieces = t('networkAssets:cells.orgAndSite', { organization: ORG_MARK, site: SITE_MARK }).split(new RegExp(`(${ORG_MARK}|${SITE_MARK})`));
  const ownMark = own === 'organization' ? ORG_MARK : SITE_MARK;
  return (
    <span>
      {pieces.filter(Boolean).map((piece) => {
        const part = piece === ORG_MARK ? org : piece === SITE_MARK ? site : piece;
        return piece === ownMark ? <Fragment key={piece}>{part}</Fragment> : <span key={piece} className="sm:hidden">{part}</span>;
      })}
    </span>
  );
}

function reachabilityCell(t: TFunction, reachability: NetworkAssetReachability | null): ReactNode {
  if (!reachability) return <MissingValue reason="notReported" />;
  const line = (state: NetworkAssetReachability['state'], source: string | null, at: string | null) => {
    const words = t(/* i18n-dynamic */ REACHABILITY_KEYS[state] ?? REACHABILITY_KEYS.unverified);
    const sourceKey = source ? SOURCE_KEYS[source] : undefined;
    if (!sourceKey || !at) return <div title={at ? formatDateTime(at) : undefined}>{words}</div>;
    return (
      <div title={formatDateTime(at)}>
        {t('networkAssets:cells.reachabilityLine', { state: words, source: t(/* i18n-dynamic */ sourceKey), when: formatRelativeTime(at) })}
      </div>
    );
  };
  const { state, source, observedAt, lastKnown } = reachability;
  return (
    <>
      {line(state, source, observedAt)}
      {lastKnown && <div className="text-xs text-muted-foreground">{line(lastKnown.state, lastKnown.source, lastKnown.observedAt)}</div>}
    </>
  );
}

function snmpCell(t: TFunction, snmp: NetworkAssetFacts['snmp']): ReactNode {
  if (!snmp) return <MissingValue reason="none" />;
  const missing = t('common:stateParts.missing.notReported');
  return (
    <>
      <div>
        {t('networkAssets:cells.snmpLine', {
          version: snmp.version ?? missing,
          interval: snmp.intervalSeconds === null ? missing : formatInterval(snmp.intervalSeconds),
        })}
      </div>
      {!snmp.isActive && <div className="text-xs text-muted-foreground">{t('networkAssets:monitoring.paused')}</div>}
      <div className="text-xs text-muted-foreground" title={snmp.lastPolledAt ? formatDateTime(snmp.lastPolledAt) : undefined}>
        {snmp.lastPolledAt
          ? t('networkAssets:cells.lastPoll', { when: formatRelativeTime(snmp.lastPolledAt) })
          : t('networkAssets:collection.never_polled')}
      </div>
    </>
  );
}

function lastSeenCell(t: TFunction, facts: NetworkAssetFacts): ReactNode {
  if (facts.lastSeenAt) return <span title={formatDateTime(facts.lastSeenAt)}>{formatRelativeTime(facts.lastSeenAt)}</span>;
  return (
    <span className="text-muted-foreground" title={formatDateTime(facts.firstSeenAt)}>
      {t('networkAssets:cells.neverSeen', { when: formatRelativeTime(facts.firstSeenAt) })}
    </span>
  );
}

const attention: ReadonlySet<string> = new Set(SNMP_ATTENTION_STATES);

function collectionCell(t: TFunction, state: SnmpCollectionState): ReactNode {
  const key = COLLECTION_KEYS[state];
  if (!key) return <MissingValue reason="unknown" />;
  const words = t(/* i18n-dynamic */ key);
  return attention.has(state) ? chip(state === 'failing' ? 'danger' : 'warning', words) : words;
}

/** What every page shows. Printers sorts in the browser, so each has a value to sort by. */
function commonColumns(t: TFunction, allOrgs: boolean): Record<'name' | 'organization' | 'site' | 'ip' | 'manufacturer' | 'model', AssetColumn> {
  return {
    name: {
      id: 'name', label: t('networkAssets:columns.name'), sortKey: 'name', locked: true, card: 'title', exportValue: (row) => row.name,
      cell: (row) => (
        <div className="min-w-0">
          <EntityLink kind="networkDevice" id={row.id} name={row.name} className="font-medium" />
          {row.ipAddress && row.ipAddress !== row.name && <div className="text-xs text-muted-foreground">{row.ipAddress}</div>}
        </div>
      ),
    },
    organization: {
      id: 'organization', label: t('networkAssets:columns.organization'), sortKey: 'organization', card: 'subtitle',
      available: (ctx) => ctx.scope === 'all', exportValue: (row) => row.orgName, cell: (row) => orgSiteCell(t, row, 'organization', allOrgs),
    },
    site: {
      id: 'site', label: t('networkAssets:columns.site'), sortKey: 'site', card: 'subtitle',
      exportValue: (row) => row.siteName, cell: (row) => orgSiteCell(t, row, 'site', allOrgs),
    },
    ip: {
      id: 'ip', label: t('networkAssets:columns.ip'), sortKey: 'ip',
      exportValue: (row) => row.ipAddress, cell: (row) => text(row.ipAddress),
    },
    manufacturer: {
      id: 'manufacturer', label: t('networkAssets:columns.manufacturer'), sortKey: 'manufacturer',
      exportValue: (row) => row.manufacturer || null, cell: (row) => text(row.manufacturer),
    },
    model: {
      id: 'model', label: t('networkAssets:columns.model'), sortKey: 'model',
      exportValue: (row) => row.model || null, cell: (row) => text(row.model),
    },
  };
}

/** `allOrgs`: the list shows several customers, so a card names the customer also when Site stands before Organization. */
export function networkAssetColumns(t: TFunction, page: NetworkAssetPage, o: { supplyHistoryMissing?: boolean; allOrgs?: boolean } = {}): AssetColumn[] {
  const { name, organization, site, ip, manufacturer, model } = commonColumns(t, o.allOrgs === true);
  if (page === 'printers') {
    return [name, organization, site, ip, manufacturer, model, ...networkAssetPrinterColumns(t, o)];
  }

  /** A column over `row.facts`: only a row of Printers has none. */
  const fact = (cell: (facts: NetworkAssetFacts) => ReactNode): AssetColumn['cell'] =>
    (row) => (row.facts ? cell(row.facts) : <MissingValue reason="notApplicable" />);

  return [
    name, organization, site,
    {
      id: 'type', label: t('networkAssets:columns.type'), sortKey: 'type',
      cell: fact((f) => t(/* i18n-dynamic */ (typeConfig[f.type] ?? typeConfig.unknown).labelKey)),
    },
    ip,
    {
      id: 'mac', label: t('networkAssets:columns.mac'), sortKey: 'mac',
      cell: fact((f) => (f.macAddress ? <span className="whitespace-nowrap font-mono text-xs">{f.macAddress}</span> : <MissingValue reason="notReported" />)),
    },
    manufacturer, model,
    {
      id: 'approval', label: t('networkAssets:columns.approval'), sortKey: 'approval',
      cell: fact((f) => {
        const key = APPROVAL_KEYS[f.approvalStatus];
        if (!key) return <MissingValue reason="unknown" />;
        const words = t(/* i18n-dynamic */ key);
        return f.approvalStatus === 'pending' ? chip('warning', words) : words;
      }),
    },
    {
      id: 'monitoring', label: t('networkAssets:columns.monitoring'), sortKey: 'monitoring',
      cell: fact((f) => {
        const key = MONITORING_KEYS[f.monitoring];
        return key ? t(/* i18n-dynamic */ key) : <MissingValue reason="unknown" />;
      }),
    },
    { id: 'collection', label: t('networkAssets:columns.collection'), sortKey: 'collection', cell: fact((f) => collectionCell(t, f.collection)) },
    {
      id: 'reachability', label: t('networkAssets:columns.reachability'), sortDisabledReason: t('networkAssets:cells.reachabilityNoSort'),
      cell: fact((f) => reachabilityCell(t, f.reachability)),
    },
    { id: 'snmp', label: t('networkAssets:columns.snmp'), sortKey: 'snmp', cell: fact((f) => snmpCell(t, f.snmp)) },
    {
      id: 'checks', label: t('networkAssets:columns.checks'), sortKey: 'checks',
      cell: fact((f) => (f.checks.total === 0 ? <MissingValue reason="none" /> : t('networkAssets:cells.checksOf', f.checks))),
    },
    { id: 'lastSeen', label: t('networkAssets:columns.lastSeen'), sortKey: 'lastSeen', cell: fact((f) => lastSeenCell(t, f)) },
    {
      id: 'linkedDevice', label: t('networkAssets:columns.linkedDevice'), sortKey: 'linkedDevice',
      cell: fact((f) => (f.linkedDevice
        ? <EntityLink kind="device" id={f.linkedDevice.id} name={f.linkedDevice.name} tone="muted" />
        : <MissingValue reason="none" />)),
    },
    {
      id: 'profile', label: t('networkAssets:columns.profile'), sortKey: 'profile',
      cell: fact((f) => (f.profile ? <span className="break-words">{f.profile.name}</span> : <MissingValue reason="none" />)),
    },
    {
      id: 'tags', label: t('networkAssets:columns.tags'),
      cell: fact((f) => (f.tags.length === 0 ? <MissingValue reason="none" /> : (
        <span className="flex flex-wrap gap-1">
          {f.tags.map((tag) => <span key={tag} className="rounded bg-muted px-1.5 py-0.5 text-xs">{tag}</span>)}
        </span>
      ))),
    },
  ];
}

/** What the list calls the row to a screen reader. Private addresses repeat between customers. */
export function assetRowLabel(row: NetworkAssetListRow, allOrgs: boolean): string {
  return allOrgs ? i18n.t('networkAssets:cells.nameInOrg', { name: row.name, organization: row.orgName }) : row.name;
}
