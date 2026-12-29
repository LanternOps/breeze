// Count parity (R2) for the patch-compliance family (dashboard wave C, #9791).
// Sibling of countParity.test.tsx (devices) and countParity.alertsVulns.test.tsx,
// kept in its own file because PatchesPage needs its own module mocks. Same
// rules: parity is same predicate + same scope, never the same instant (RF3).
// The harness mounts the real PatchesPage at the link's hash. The Compliance tab
// is the shared device list (PatchComplianceDeviceList, DeviceListView with the
// `patch` projection); a `#compliance&status=…` link becomes the list's own
// quick filter, so the list's request body is what is compared:
//
//   kpi.patchCompliance      : the summary strip's device % (GET /patches/compliance,
//                              no status) == the tile's devicePercent; the list is unfiltered.
//   patch.devicesCompliant   : POST /devices/query filter patch.compliant = true; the
//                              rendered rows == compliantDevices.
//   patch.devicesNonCompliant: filter patch.compliant = false; rows == scanned − compliant.
//   patch.devicesNotScanned  : filter patch.compliant is null; rows == notScannedDevices.
//
// The fake POST /devices/query applies the request's filter to the fixture
// (parityFixtures.patches.ts), so the body alone decides which rows appear. The
// tile's own source stays GET /patches/compliance through an org-injecting fetch,
// exactly as the real fetchWithAuth does. Each case repeats under a
// site-allowlisted session (RF1) and with no org selected (RF2). Affected links
// are checked for their landing filter only.
import '@/lib/i18n';

import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery, FilterCondition } from '@breeze/shared';

import PatchesPage from '../../patches/PatchesPage';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { json, summary, uuid } from '../../devices/list/deviceListTestKit';
import { DASHBOARD_METRICS, metricHref, type MetricKey } from '../dashboardLinks';
import { ORG_A, ORG_B, SITE_A, hashOf, type Session } from './parityFixtures';
import {
  PATCHES_AFFECTED,
  PATCHES_PARITY,
  compliantOf,
  patchComplianceFor,
  patchDevicesFor,
  type FixturePatchDevice,
} from './parityFixtures.patches';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
vi.mock('../../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});

let allowed: string[] | null = null;
const calls: string[] = [];
const queries: DeviceListQuery[] = [];
const currentOrgId = (): string | null => useOrgStore.getState().currentOrgId;
const session = (): Session => ({ orgId: currentOrgId(), allowedSiteIds: allowed });
const inject = (url: string): string =>
  currentOrgId() && !url.includes('orgId=')
    ? `${url}${url.includes('?') ? '&' : '?'}orgId=${currentOrgId()}`
    : url;
const queryOf = (url: string): Record<string, string> => Object.fromEntries(new URL(url, 'http://x').searchParams);
const isComplianceSummary = (url: string) =>
  url.startsWith('/patches/compliance') && !url.startsWith('/patches/compliance/report');

// The filters each link must land on, written out (not imported from the app) so
// a changed mapping fails here.
const FILTER: Record<string, FilterCondition> = {
  compliant: { field: 'patch.compliant', operator: 'equals', value: true },
  'needs-patches': { field: 'patch.compliant', operator: 'equals', value: false },
  'not-scanned': { field: 'patch.compliant', operator: 'isNull', value: '' },
  failed: { field: 'patch.failed', operator: 'greaterThan', value: 0 },
  critical: { field: 'patch.critical', operator: 'greaterThan', value: 0 },
};

/** The fixture predicate of one filter condition, per the API's patch projection fields. */
function matches(d: FixturePatchDevice, c: FilterCondition): boolean {
  const value: Record<string, number | boolean | null> = {
    'patch.compliant': compliantOf(d),
    'patch.failed': d.failedMissing,
    'patch.critical': d.criticalMissing,
    'patch.thirdParty': d.thirdPartyMissing,
    'system.rebootRequired': d.pendingReboot,
  };
  const v = value[c.field];
  if (v === undefined) throw new Error(`fake server: unknown filter field ${c.field}`);
  if (c.operator === 'equals') return v === c.value;
  if (c.operator === 'isNull') return v === null;
  if (c.operator === 'greaterThan') return (v as number) > (c.value as number);
  throw new Error(`fake server: unknown operator ${c.operator}`);
}

/** POST /devices/query: the fixture under the body's own scope and filter. */
function answerQuery(q: DeviceListQuery): Response {
  queries.push(q);
  const s: Session = { orgId: q.scope?.orgIds?.[0] ?? null, allowedSiteIds: allowed };
  const conditions = ((q.filter as { conditions?: FilterCondition[] } | undefined)?.conditions ?? []);
  const rows = patchDevicesFor(s)
    .filter((d) => conditions.every((c) => matches(d, c)))
    .map((d) =>
      summary(Number(d.id.slice(1)), {
        id: uuid(Number(d.id.slice(1))), rowId: `agent:${uuid(Number(d.id.slice(1)))}`, hostname: `host-${d.id}`,
        orgId: d.orgId, siteId: d.siteId, pendingReboot: d.pendingReboot,
        projections: {
          patch: {
            pending: d.pendingPatches, approved: 0, awaitingApproval: d.pendingPatches, failed: d.failedMissing,
            critical: d.criticalMissing, important: 0, os: d.pendingPatches - d.thirdPartyMissing,
            thirdParty: d.thirdPartyMissing, staleImages: 0, compliant: compliantOf(d),
            lastInstalledAt: null, lastScannedAt: null, lastActivity: null,
          },
        },
      }),
    );
  return json({
    data: rows,
    pagination: { page: q.page, pageSize: q.pageSize, total: rows.length },
    appliedSort: q.sort ?? null,
    evaluatedAt: new Date(0).toISOString(),
  });
}

function installFakeServer() {
  calls.length = 0;
  queries.length = 0;
  vi.mocked(fetchWithAuth).mockImplementation((async (url: string, init?: RequestInit) => {
    if (url === '/devices/query') return answerQuery(JSON.parse(String(init!.body)) as DeviceListQuery);
    calls.push(inject(url));
    if (isComplianceSummary(url)) return json(patchComplianceFor(session(), null));
    return json({ data: [] });
  }) as never);
}

const SCENARIOS: Array<{ name: string; orgId: string | null; allowedSiteIds: string[] | null }> = [
  { name: 'org selected', orgId: ORG_A, allowedSiteIds: null },
  { name: 'RF1 site-allowlisted session', orgId: ORG_A, allowedSiteIds: [SITE_A] },
  { name: 'RF2 fleet view (no org selected)', orgId: null, allowedSiteIds: null },
];

function applyScenario(sc: (typeof SCENARIOS)[number]) {
  allowed = sc.allowedSiteIds;
  useOrgStore.setState({
    currentOrgId: sc.orgId,
    allOrgs: sc.orgId === null,
    organizations: [
      { id: ORG_A, name: 'A' },
      { id: ORG_B, name: 'B' },
    ],
  } as never);
}

/** The tile's own source call (the dashboard reads /patches/compliance with no status). */
async function tileSource(): Promise<{ url: string; payload: ReturnType<typeof patchComplianceFor> }> {
  const before = calls.length;
  const res = await vi.mocked(fetchWithAuth)('/patches/compliance');
  return { url: calls[before]!, payload: await res.json() };
}

// Set to a wrong href to prove the harness goes red (see the PR's red proof).
const HREF_OVERRIDE: Partial<Record<MetricKey, string>> = {};
const hrefFor = (key: string): string => {
  const href = HREF_OVERRIDE[key as MetricKey] ?? metricHref(key as MetricKey);
  expect(href, `${key} renders a link`).toBeTruthy();
  // R3: a dashboard link never carries an org.
  expect(href).not.toMatch(/orgId/i);
  return href!;
};

const TABLE = 'patch-compliance-list-table';
const ROW = new RegExp(`^${TABLE}-row-agent:`);
const renderedIds = (): string[] =>
  screen.queryAllByTestId(ROW).map((el) => el.getAttribute('data-testid')!.replace(/^.*-row-agent:/, '')).sort();
const lastQuery = (): DeviceListQuery => queries[queries.length - 1]!;

/** Mount the destination at the link's hash and wait for the list's first answer. */
async function arrive(href: string): Promise<void> {
  expect(href.startsWith('/patches#')).toBe(true);
  history.replaceState(null, '', `/patches${hashOf(href)}`);
  render(<PatchesPage />);
  await screen.findByTestId(TABLE);
  await waitFor(() => expect(calls.some(isComplianceSummary)).toBe(true));
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  installFakeServer();
});
afterEach(() => {
  history.replaceState(null, '', '/');
});

describe('registry: patch links are count or affected, never a bare section', () => {
  it('each family key is registered with the kind its grain demands', () => {
    for (const k of Object.keys(PATCHES_PARITY)) expect(DASHBOARD_METRICS[k as MetricKey].kind).toBe('count');
    for (const k of Object.keys(PATCHES_AFFECTED)) expect(DASHBOARD_METRICS[k as MetricKey].kind).toBe('affected');
  });

  it('every patch count entry has a parity case', () => {
    const patchCounts = (Object.keys(DASHBOARD_METRICS) as MetricKey[]).filter(
      (k) => DASHBOARD_METRICS[k].kind === 'count' && (k.startsWith('patch.') || k === 'kpi.patchCompliance'),
    );
    expect(new Set(patchCounts)).toEqual(new Set(Object.keys(PATCHES_PARITY)));
  });
});

describe('patches destination: link ⇒ filter ⇒ rows / headline equal the tile', () => {
  for (const sc of SCENARIOS) {
    describe(sc.name, () => {
      for (const [key, expectation] of Object.entries(PATCHES_PARITY)) {
        it(key, async () => {
          applyScenario(sc);
          await arrive(hrefFor(key));

          // (a)+(b) the list's settled request carries the link's predicate,
          // the agent class, the patch projection and the tile's org scope.
          const want = expectation.status ? { operator: 'AND', conditions: [FILTER[expectation.status]] } : undefined;
          await waitFor(() => expect(queries.length).toBeGreaterThan(0));
          expect(queries[0]!.filter).toEqual(want); // the very first request is already filtered
          await waitFor(() => expect(lastQuery().filter).toEqual(want));
          expect(lastQuery()).toMatchObject({ class: 'agent', include: [{ name: 'patch', args: {} }] });
          expect(lastQuery().scope?.orgIds ?? null).toEqual(sc.orgId ? [sc.orgId] : null);
          expect(lastQuery().scope).not.toHaveProperty('siteIds');

          // The tile reads the status-less summary with the same org injection
          // the strip's request gets (the strip adds only limit=1).
          const strip = calls.filter(isComplianceSummary).pop()!;
          const tile = await tileSource();
          const { orgId: stripOrg, limit, ...stripQuery } = queryOf(strip);
          const { orgId: tileOrg, ...tileQuery } = queryOf(tile.url);
          expect(limit).toBe('1');
          expect(stripQuery).toEqual({});
          expect(tileQuery).toEqual({});
          expect(stripOrg ?? null).toBe(tileOrg ?? null);
          expect(stripOrg ?? null).toBe(sc.orgId);

          // (c) what the destination renders equals the tile's number.
          const n = expectation.tileCount(tile.payload);
          if (n === null) throw new Error('the tile has no number to compare');
          if (expectation.grain === 'headline') {
            await waitFor(() =>
              expect(screen.getByTestId('patch-compliance-device-percent')).toHaveTextContent(`${n}%`),
            );
            // the item % never leaks into either side
            expect(n).not.toBe(tile.payload.data.compliancePercent);
          } else {
            await waitFor(() => expect(renderedIds()).toHaveLength(n));
            expect(n).toBeGreaterThan(0); // the case is not vacuous in any scope
            // and they are the right devices, not just the right number
            const ids = patchDevicesFor(session())
              .filter((d) => compliantOf(d) === { compliant: true, 'needs-patches': false, 'not-scanned': null }[expectation.status!])
              .map((d) => uuid(Number(d.id.slice(1))))
              .sort();
            expect(renderedIds()).toEqual(ids);
          }
        });
      }
    });
  }

  it('the scenarios really differ (RF1 narrows, RF2 spans orgs)', () => {
    const pct = (s: Session) => patchComplianceFor(s, null).data.devicePercent;
    const values = [
      pct({ orgId: ORG_A, allowedSiteIds: null }),
      pct({ orgId: ORG_A, allowedSiteIds: [SITE_A] }),
      pct({ orgId: null, allowedSiteIds: null }),
    ];
    expect(new Set(values).size).toBe(3);
    const fleet = patchComplianceFor({ orgId: null, allowedSiteIds: null }, 'all').data.devices;
    expect(new Set(fleet.map((d) => d.orgId))).toEqual(new Set([ORG_A, ORG_B]));
  });
});

describe('affected patch links land on their filter', () => {
  for (const sc of SCENARIOS) {
    describe(sc.name, () => {
      for (const [key, status] of Object.entries(PATCHES_AFFECTED)) {
        it(key, async () => {
          applyScenario(sc);
          await arrive(hrefFor(key));
          const want = { operator: 'AND', conditions: [FILTER[status]] };
          await waitFor(() => expect(lastQuery().filter).toEqual(want));
          expect(queries[0]!.filter).toEqual(want);
          expect(lastQuery().scope?.orgIds ?? null).toEqual(sc.orgId ? [sc.orgId] : null);
          // the landing list is not empty in any scope
          await waitFor(() => expect(renderedIds().length).toBeGreaterThan(0));
          expect(patchComplianceFor(session(), status).data.devicesPage.total).toBeGreaterThan(0);
        });
      }
    });
  }
});
