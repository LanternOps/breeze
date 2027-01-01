// A stand-in for `GET /network/assets` and `/network/assets/summary` in tests. It reads a request by
// the shared schema and rules, so a request that the API would refuse is refused here too.
import {
  checkNetworkAssetFilter,
  networkAssetListQuerySchema,
  networkAssetSummaryQuerySchema,
  SNMP_ATTENTION_STATES,
  type FilterCondition,
  type FilterConditionGroup,
  type NetworkAssetFacts,
  type NetworkAssetListRow,
  type NetworkAssetSummary,
} from '@breeze/shared';

export const ORG = '11111111-1111-4111-8111-111111111111';
export const HQ = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
export const BRANCH = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';

const PROFILES: NetworkAssetSummary['profiles'] = [{ id: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee', orgId: ORG, name: 'Office scan', count: 2 }];
const NETWORKS: NetworkAssetSummary['networks'] = [{ cidr: '192.0.2.0/24', orgId: ORG, orgName: 'Contoso' }];

const SNMP = { version: 'v2c', intervalSeconds: 300, lastPolledAt: '2026-12-28T09:00:00Z', isActive: true };

export const facts = (over: Partial<NetworkAssetFacts> = {}): NetworkAssetFacts => ({
  label: null, hostname: null, macAddress: null, nicVendor: null, type: 'switch', approvalStatus: 'approved', linkedDevice: null,
  profile: null, tags: [], webPages: { state: 'unchecked', pages: [] }, firstSeenAt: '2026-12-20T12:00:00Z',
  lastSeenAt: '2026-12-28T09:00:00Z', reachability: null, monitoring: 'active', collection: 'collecting',
  snmp: SNMP, checks: { total: 0, active: 0 }, ...over,
});

/** An asset at HQ; `fact` is what differs in `facts`. */
export const asset = (id: string, fact: Partial<NetworkAssetFacts> = {}, over: Partial<NetworkAssetListRow> = {}): NetworkAssetListRow => ({
  id, name: id, orgId: ORG, orgName: 'Contoso', siteId: HQ, siteName: 'HQ', ipAddress: '10.0.0.1', manufacturer: null, model: null,
  facts: facts(fact), ...over,
});

/** Six assets with every state the tiles count, and one that is not monitored. */
export const FLEET: NetworkAssetListRow[] = [
  asset('ok'),
  asset('cut', { type: 'router', collection: 'partial' }),
  asset('tpl', { type: 'printer', collection: 'no_template' }),
  asset('agent', { type: 'access_point', collection: 'no_agent' }, { siteId: BRANCH, siteName: 'Branch' }),
  asset('off', { type: 'nas', monitoring: 'paused', collection: 'paused', snmp: { ...SNMP, isActive: false } }),
  asset('found', { type: 'router', monitoring: 'none', collection: 'not_configured', snmp: null }),
];

const valueOf = (row: NetworkAssetListRow, field: string): unknown => {
  if (field === 'site') return row.siteId;
  if (field === 'approval') return row.facts!.approvalStatus;
  return row.facts![field as 'type' | 'monitoring' | 'collection'];
};
const holds = (row: NetworkAssetListRow, group: FilterConditionGroup): boolean => {
  const one = (entry: FilterCondition | FilterConditionGroup) =>
    'conditions' in entry ? holds(row, entry) : [entry.value as unknown].flat().includes(valueOf(row, entry.field));
  return group.operator === 'AND' ? group.conditions.every(one) : group.conditions.some(one);
};
const seen = (row: NetworkAssetListRow) => row.facts!.lastSeenAt ?? row.facts!.firstSeenAt;

/** Status and body for one read of either route; null for another path. */
export function answerNetworkAssets(rows: NetworkAssetListRow[], url: string): { status: number; body: unknown } | null {
  const [path, search = ''] = url.split('?');
  const params = Object.fromEntries(new URLSearchParams(search));
  const refused = (error: string) => ({ status: 400, body: { error, code: 'INVALID_LIST_QUERY' } });

  if (path === '/network/assets/summary') {
    const query = networkAssetSummaryQuerySchema.safeParse(params);
    if (!query.success) return refused(query.error.message);
    const { siteId } = query.data;
    const mine = siteId ? rows.filter((row) => row.siteId === siteId) : rows;
    const count = (test: (f: NetworkAssetFacts) => boolean) => mine.filter((row) => test(row.facts!)).length;
    const data: NetworkAssetSummary = {
      total: mine.length,
      approval: {
        pending: count((f) => f.approvalStatus === 'pending'),
        approved: count((f) => f.approvalStatus === 'approved'),
        dismissed: count((f) => f.approvalStatus === 'dismissed'),
      },
      pendingByType: [],
      monitoring: {
        configured: count((f) => f.monitoring !== 'none'),
        active: count((f) => f.monitoring === 'active'),
        paused: count((f) => f.monitoring === 'paused'),
        attention: count((f) => SNMP_ATTENTION_STATES.includes(f.collection)),
      },
      sites: [...new Map(rows.map((row) => [row.siteId, { id: row.siteId, orgId: row.orgId, name: row.siteName!, orgName: row.orgName }])).values()],
      profiles: PROFILES,
      networks: NETWORKS,
    };
    return { status: 200, body: { data } };
  }

  if (path !== '/network/assets') return null;
  const query = networkAssetListQuerySchema.safeParse(params);
  if (!query.success) return refused(query.error.message);
  const { siteId, monitored, search: text, filter, sortBy, sortDir, page, limit, includeTotal } = query.data;
  const problem = filter && checkNetworkAssetFilter(filter, 'api');
  if (problem) return refused(problem.reason);
  const found = rows.filter((row) =>
    (!siteId || row.siteId === siteId)
    && (!monitored || row.facts!.monitoring !== 'none')
    && (!text || [row.name, row.ipAddress].some((value) => value?.toLowerCase().includes(text.toLowerCase())))
    && (!filter || holds(row, filter)));
  const key = sortBy === 'name' ? (row: NetworkAssetListRow) => row.name : seen;
  found.sort((a, b) => key(a).localeCompare(key(b)) * (sortDir === 'asc' ? 1 : -1));
  return { status: 200, body: { data: found.slice((page - 1) * limit, page * limit), page, limit, total: includeTotal ? found.length : null } };
}
