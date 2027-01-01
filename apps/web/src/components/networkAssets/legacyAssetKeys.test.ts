import { describe, expect, it } from 'vitest';
import {
  checkNetworkAssetFilter,
  NETWORK_ASSET_APPROVALS,
  NETWORK_ASSET_TYPES,
  networkAssetMonitoring,
  snmpCollectionState,
  type FilterCondition,
  type FilterConditionGroup,
} from '@breeze/shared';
import { DISCOVERY_TABS } from '../discovery/discoveryHash';
import { ipInSubnet, parseCidr, parseProfileSubnets } from '../discovery/topologySubnets';
import { translateLegacyFilterKeys, type LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import { parseListHash } from '../shared/list/useListHashState';
import {
  DISCOVERY_LEGACY_KEYS,
  DISCOVERY_LEGACY_SORTS,
  MONITORING_LEGACY_KEYS,
  MONITORING_LEGACY_SORTS,
} from './legacyAssetKeys';

const [P1, P2, GONE] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '99999999-9999-4999-8999-999999999999'];
const is = (field: string, value: unknown) => ({ field, operator: 'equals', value });
const anyOf = (field: string, value: unknown[]) => ({ field, operator: 'in', value });
const ATTENTION = ['failing', 'no_agent', 'no_template', 'partial'];

// Every old key with every value it had, and what it means now.
const DISCOVERY: Array<[string, string, object | undefined]> = [
  ...NETWORK_ASSET_APPROVALS.map((v): [string, string, object] => ['assets.status', v, is('approval', v)]),
  ['assets.status', 'all', undefined],
  ...NETWORK_ASSET_TYPES.map((v): [string, string, object] => ['assets.type', v, is('type', v)]),
  ['assets.type', 'all', undefined],
  ['assets.profile', P1!, is('profile', P1)],
  ['assets.profile', GONE!, is('profile', GONE)],
  ['assets.profile', 'all', undefined],
  ['assets.subnet', '10.0.0.0/24', is('network', '10.0.0.0/24')],
  ['assets.subnet', '10.0.5.7/32', is('network', '10.0.5.7/32')],
  ['assets.subnet', 'other', is('network', 'outside')],
  ['assets.subnet', 'none', is('network', 'none')],
  ['assets.subnet', 'all', undefined],
];
const MONITORING: Array<[string, string, object | undefined]> = [
  ['state', 'active', is('monitoring', 'active')],
  ['state', 'paused', is('monitoring', 'paused')],
  ['state', 'unconfigured', is('monitoring', 'none')],
  ['state', 'configured', anyOf('monitoring', ['active', 'paused'])],
  ['state', 'attention', anyOf('collection', ATTENTION)],
  ['state', 'all', undefined],
  ...NETWORK_ASSET_TYPES.map((v): [string, string, object] => ['type', v, is('type', v)]),
  ['type', 'all', undefined],
];

describe('old keys', () => {
  it.each([...DISCOVERY.map((c) => [DISCOVERY_LEGACY_KEYS, ...c] as const), ...MONITORING.map((c) => [MONITORING_LEGACY_KEYS, ...c] as const)])(
    '%# $1=$2',
    (keys: LegacyFilterKeys, key, value, expected) => {
      const now = keys[key]!([value]);
      expect(now).toEqual(expected);
      if (now) expect(checkNetworkAssetFilter({ operator: 'AND', conditions: [now as FilterCondition] }, 'api')).toBeNull();
    },
  );

  it('are these and no others', () => {
    expect(Object.keys(DISCOVERY_LEGACY_KEYS)).toEqual(['assets.status', 'assets.type', 'assets.profile', 'assets.subnet']);
    expect(Object.keys(MONITORING_LEGACY_KEYS)).toEqual(['state', 'type']);
  });

  it.each([
    [DISCOVERY_LEGACY_KEYS, 'assets.status', 'bogus'],
    [DISCOVERY_LEGACY_KEYS, 'assets.type', 'bogus'],
    [DISCOVERY_LEGACY_KEYS, 'assets.type', 'toString'],
    [DISCOVERY_LEGACY_KEYS, 'assets.subnet', 'bogus'],
    [DISCOVERY_LEGACY_KEYS, 'assets.subnet', '10.0.0.0/99'],
    // A word of the new field was never one of the old key.
    [DISCOVERY_LEGACY_KEYS, 'assets.subnet', 'outside'],
    [MONITORING_LEGACY_KEYS, 'state', 'bogus'],
    [MONITORING_LEGACY_KEYS, 'state', 'constructor'],
    [MONITORING_LEGACY_KEYS, 'type', 'bogus'],
  ])('%# $1=$2 cannot be read, so the list holds', (keys: LegacyFilterKeys, key, value) => {
    expect(keys[key]!([value])).toBeNull();
  });

  it('two values in one key were never written: they hold the list, not one of them', () => {
    expect(DISCOVERY_LEGACY_KEYS['assets.status']!(['pending', 'approved'])).toBeNull();
    expect(MONITORING_LEGACY_KEYS.state!(['active', 'paused'])).toBeNull();
  });

  it('a key with no value narrows nothing', () => {
    for (const key of Object.values({ ...DISCOVERY_LEGACY_KEYS, ...MONITORING_LEGACY_KEYS })) {
      expect(key([])).toBeUndefined();
      expect(key([''])).toBeUndefined();
    }
  });

  it('a profile that is no id holds the list, as every value that cannot be read', () => {
    expect(DISCOVERY_LEGACY_KEYS['assets.profile']!(['office'])).toBeNull();
  });
});

describe('an old address', () => {
  const discovery = (hash: string) => translateLegacyFilterKeys(hash, { hashPrefix: 'assets', knownTabs: DISCOVERY_TABS, legacyKeys: DISCOVERY_LEGACY_KEYS });
  const read = (hash: string) => parseListHash(hash, { hashPrefix: 'assets', knownTabs: DISCOVERY_TABS });

  it('keeps its first segment, with the site in it, and what is not a filter', () => {
    const next = discovery(`#assets/site/${P1}&assets.status=pending&assets.q=core&jobs.status=failed`);
    expect(next.startsWith(`#assets/site/${P1}&`)).toBe(true);
    expect(next).toContain('jobs.status=failed');
    expect(next).not.toContain('assets.status');
    expect(read(next)).toMatchObject({ search: 'core', filter: { operator: 'AND', conditions: [is('approval', 'pending')] } });
  });

  it('joins several keys with AND', () => {
    expect(read(discovery(`#assets&assets.subnet=other&assets.profile=${P1}`)).filter).toEqual({
      operator: 'AND', conditions: [is('network', 'outside'), is('profile', P1)],
    });
  });

  it('an encoded range is read', () => {
    expect(read(discovery('#assets&assets.subnet=10.0.0.0%2F24')).filter!.conditions).toEqual([is('network', '10.0.0.0/24')]);
  });

  it('one that cannot be read holds the list, also beside one that can', () => {
    const next = read(discovery('#assets&assets.status=pending&assets.type=bogus'));
    expect(next.filter).toBeNull();
    expect(next.unreadableFilter).toBeTruthy();
  });

  it('Monitoring: the site, the switch and the search stay', () => {
    const next = translateLegacyFilterKeys(`#assets&site=${P1}&all=1&state=configured&type=nas&q=a`, { knownTabs: ['assets'], legacyKeys: MONITORING_LEGACY_KEYS });
    expect(next).toMatch(new RegExp(`^#assets&site=${P1}&all=1&q=a&filters=`));
    expect(parseListHash(next, { knownTabs: ['assets'] }).filter!.conditions).toEqual([anyOf('monitoring', ['active', 'paused']), is('type', 'nas')]);
  });
});

describe('old sorts', () => {
  it('Discovery', () => expect(DISCOVERY_LEGACY_SORTS).toEqual({ host: 'name', type: 'type', approval: 'approval', lastSeen: 'lastSeen' }));
  it('Monitoring', () => expect(MONITORING_LEGACY_SORTS).toEqual({ asset: 'name', ip: 'ip', type: 'type', overall: 'monitoring', collection: 'collection' }));
  it('an unknown one is absent', () => {
    expect(DISCOVERY_LEGACY_SORTS.bogus).toBeUndefined();
    expect(MONITORING_LEGACY_SORTS.host).toBeUndefined();
  });
});

// ---- the same assets as before ----
// The rules of the two old tables, copied here because the pages lose them.

type Snmp = { isActive: boolean; lastPolledAt: string | null; lastStatus: string | null } | null;
interface Sample {
  id: string; ip: string | null; type: string; approval: string; profileId: string | null; profileSubnets: string[];
  snmp: Snmp; checksTotal: number; checksActive: number;
}
const sample = (id: string, over: Partial<Sample> = {}): Sample => ({
  id, ip: '10.0.0.5', type: 'nas', approval: 'pending', profileId: P1!, profileSubnets: ['10.0.0.0/24'], snmp: null, checksTotal: 0, checksActive: 0, ...over,
});
const polled = (lastStatus: string | null, lastPolledAt: string | null = '2026-12-01T00:00:00Z', isActive = true): Snmp => ({ isActive, lastPolledAt, lastStatus });
const ASSETS: Sample[] = [
  ...NETWORK_ASSET_TYPES.map((type) => sample(`type-${type}`, { type })),
  ...NETWORK_ASSET_APPROVALS.map((approval) => sample(`approval-${approval}`, { approval, type: 'router' })),
  sample('no-address', { ip: null }),
  sample('no-profile', { profileId: null, profileSubnets: [], ip: '192.168.9.9' }),
  sample('found-by-2', { profileId: P2!, profileSubnets: ['10.0.5.0/24', 'broken', '10.0.5.7'], ip: '10.0.5.7' }),
  sample('found-by-1-in-2', { ip: '10.0.5.9' }),
  sample('outside-2', { profileId: P2!, profileSubnets: ['10.0.5.0/24'], ip: '172.16.9.9' }),
  sample('outside-both', { ip: '172.16.0.1' }),
  sample('snmp-online', { snmp: polled('online') }),
  sample('snmp-partial', { snmp: polled('warning') }),
  sample('snmp-warning-never', { snmp: polled('warning', null) }),
  sample('snmp-offline', { snmp: polled('offline') }),
  sample('snmp-no-template', { snmp: polled('no_template') }),
  sample('snmp-no-agent', { snmp: polled('no_agent_in_site') }),
  sample('snmp-never', { snmp: polled(null, null) }),
  sample('snmp-paused', { snmp: polled('offline', null, false) }),
  sample('snmp-paused-check-on', { snmp: polled('online', null, false), checksTotal: 2, checksActive: 1 }),
  sample('checks-on', { checksTotal: 1, checksActive: 1 }),
  sample('checks-off', { checksTotal: 1 }),
];

function oldDiscovery(assets: Sample[], f: Record<string, string>): Sample[] {
  const profile = f['assets.profile'];
  const base = profile ? assets.filter((a) => a.profileId === profile) : assets;
  const scanned = parseProfileSubnets(base.flatMap((a) => a.profileSubnets));
  const keysOf = (a: Sample): string[] => {
    if (a.ip === null) return ['none'];
    const holding = scanned.filter((s) => ipInSubnet(a.ip!, s)).map((s) => s.label);
    return holding.length > 0 ? holding : scanned.length > 0 ? ['other'] : [];
  };
  return assets.filter((a) =>
    (!f['assets.status'] || a.approval === f['assets.status'])
    && (!f['assets.type'] || a.type === f['assets.type'])
    && (!profile || a.profileId === profile)
    && (!f['assets.subnet'] || keysOf(a).includes(f['assets.subnet'])));
}

function oldMonitoring(assets: Sample[], f: Record<string, string>): Sample[] {
  const FAILED = new Set(['offline', 'warning', 'asset_missing', 'asset_no_site']);
  const collectionOf = (s: Snmp) => {
    if (!s) return 'not_configured';
    if (!s.isActive) return 'paused';
    if (s.lastStatus === 'no_template') return 'no_template';
    if (s.lastStatus === 'no_agent_in_site') return 'no_agent';
    if (!s.lastPolledAt && !(s.lastStatus && FAILED.has(s.lastStatus))) return 'never_polled';
    if (s.lastStatus === 'online') return 'collecting';
    if (s.lastStatus === 'warning' && s.lastPolledAt) return 'partial';
    return 'failing';
  };
  const configured = (a: Sample) => a.snmp !== null || a.checksTotal > 0;
  const active = (a: Sample) => a.snmp?.isActive === true || a.checksActive > 0;
  const STATES: Record<string, (a: Sample) => boolean> = {
    configured, active,
    paused: (a) => configured(a) && !active(a),
    attention: (a) => new Set(['partial', 'no_template', 'no_agent', 'failing']).has(collectionOf(a.snmp)),
    unconfigured: (a) => !configured(a),
  };
  return assets.filter((a) => (!f.state || STATES[f.state]!(a)) && (!f.type || a.type === f.type));
}

/** What the API answers for the conditions, by the contract. */
function now(assets: Sample[], filter: FilterConditionGroup | null): Sample[] {
  const conditions = (filter?.conditions ?? []) as FilterCondition[];
  const profile = conditions.find((c) => c.field === 'profile')?.value;
  const scanned = parseProfileSubnets(assets.filter((a) => !profile || a.profileId === profile).flatMap((a) => a.profileSubnets));
  const inNetwork = (a: Sample, value: string) => {
    if (value === 'none') return a.ip === null;
    if (value === 'outside') return a.ip !== null && scanned.length > 0 && !scanned.some((s) => ipInSubnet(a.ip!, s));
    return a.ip !== null && ipInSubnet(a.ip, parseCidr(value)!);
  };
  return assets.filter((a) => conditions.every((c) => {
    const values = [c.value].flat() as string[];
    if (c.field === 'network') return values.some((v) => inNetwork(a, v));
    const held: Record<string, string | null> = {
      type: a.type, approval: a.approval, profile: a.profileId, collection: snmpCollectionState(a.snmp),
      monitoring: networkAssetMonitoring({ snmpActive: a.snmp?.isActive ?? null, checksTotal: a.checksTotal, checksActive: a.checksActive }),
    };
    return values.includes(held[c.field]!);
  }));
}

describe('finds the assets it found before', () => {
  const ids = (assets: Sample[]) => assets.map((a) => a.id);
  const filterOf = (keys: LegacyFilterKeys, old: Record<string, string>): FilterConditionGroup => ({
    operator: 'AND', conditions: Object.entries(old).flatMap(([k, v]) => (keys[k]!([v]) as FilterCondition | undefined) ?? []),
  });
  const single = (cases: typeof DISCOVERY) => cases.filter(([, v]) => v !== 'all').map(([k, v]) => ({ [k]: v }));

  it.each([
    ...single(DISCOVERY),
    { 'assets.subnet': 'other', 'assets.profile': P1! },
    { 'assets.subnet': 'other', 'assets.profile': P2! },
    { 'assets.subnet': 'other', 'assets.profile': GONE! },
    { 'assets.status': 'pending', 'assets.type': 'nas', 'assets.subnet': '10.0.5.0/24' },
  ])('Discovery %o', (old: Record<string, string>) => {
    const found = ids(oldDiscovery(ASSETS, old));
    // Only a profile that is gone finds nothing, as before.
    expect(found.length > 0).toBe(old['assets.profile'] !== GONE);
    expect(ids(now(ASSETS, filterOf(DISCOVERY_LEGACY_KEYS, old)))).toEqual(found);
  });

  it.each([...single(MONITORING), { state: 'attention', type: 'nas' }])('Monitoring %o', (old) => {
    const found = ids(oldMonitoring(ASSETS, old));
    expect(found.length).toBeGreaterThan(0);
    expect(ids(now(ASSETS, filterOf(MONITORING_LEGACY_KEYS, old)))).toEqual(found);
  });

  it('the samples tell the networks apart', () => {
    const outside = (old: Record<string, string>) => ids(oldDiscovery(ASSETS, { 'assets.subnet': 'other', ...old }));
    expect(outside({})).toEqual(['no-profile', 'outside-2', 'outside-both']);
    expect(outside({ 'assets.profile': P1! })).toEqual(['found-by-1-in-2', 'outside-both']);
  });
});
