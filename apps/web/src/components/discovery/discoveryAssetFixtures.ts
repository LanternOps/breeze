// Mocked answers of `GET /network/assets` and `/network/assets/summary` for the tests of Discovery's Assets tab.
import type { NetworkAssetFacts, NetworkAssetListRow, NetworkAssetSummary } from '@breeze/shared';

export const ORG = '99999999-1111-4111-8111-111111111111';
export const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
export const PROFILE = '11111111-2222-4333-8444-555555555555';
export const OTHER_PROFILE = '22222222-2222-4333-8444-555555555555';

const facts = (over: Partial<NetworkAssetFacts> = {}): NetworkAssetFacts => ({
  label: null, hostname: null, macAddress: null, nicVendor: null, type: 'switch', approvalStatus: 'pending', linkedDevice: null,
  profile: null, tags: [], webPages: { state: 'none', pages: [] }, firstSeenAt: '2026-12-20T12:00:00Z',
  lastSeenAt: '2026-12-28T09:00:00Z', reachability: null, monitoring: 'none', collection: 'not_configured',
  snmp: null, checks: { total: 0, active: 0 }, ...over,
});

export const assetRow = (n: number, over: Partial<NetworkAssetFacts> = {}): NetworkAssetListRow => ({
  id: `a${n}`, name: `Asset ${n}`, orgId: ORG, orgName: 'Contoso', siteId: SITE, siteName: 'HQ',
  ipAddress: `10.0.0.${n}`, manufacturer: null, model: null, facts: facts(over),
});

export const assetSummary = (over: Partial<NetworkAssetSummary> = {}): NetworkAssetSummary => ({
  total: 30, approval: { pending: 7, approved: 20, dismissed: 3 },
  pendingByType: [{ type: 'printer', count: 5 }, { type: 'switch', count: 2 }],
  monitoring: { configured: 0, active: 0, paused: 0, attention: 0 },
  sites: [{ id: SITE, orgId: ORG, name: 'HQ', orgName: 'Contoso' }],
  profiles: [{ id: PROFILE, orgId: ORG, name: 'HQ sweep', count: 12 }],
  networks: [{ cidr: '10.0.0.0/24', orgId: ORG, orgName: 'Contoso' }],
  ...over,
});

export const reply = (body: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

/** The page of `rows` that a list URL asks for. */
export function assetPage(url: string, rows: readonly NetworkAssetListRow[]): Response {
  const params = new URLSearchParams(url.split('?')[1]);
  const [page, limit] = [Number(params.get('page') ?? 1), Number(params.get('limit') ?? 50)];
  return reply({ data: rows.slice((page - 1) * limit, page * limit), page, limit, total: rows.length });
}
