// Count parity (R2): a dashboard `count` link must make its destination show
// exactly the entities the number counts. "Parity" is same predicate + same
// scope, not same instant (RF3), so this harness never compares live counts.
// For every devices-destination `count` entry in DASHBOARD_METRICS it mounts the
// real DevicesPage (and the real new list, DeviceListView + ObjectList) at the
// link's hash and asserts:
//   (a) the filter control shows the filter the link encoded;
//   (b) every POST /devices/query carries that filter, class 'agent' and the
//       tile's org scope (scope.orgIds = the org /devices/stats is called with;
//       fleet view = not narrowed), and never a siteId narrowing;
//   (c) the rows the list renders equal the tile's number computed from the
//       same fixture (parked and removed devices absent, spec §4.5).
// The fake server answers /devices/query with the fixture predicate, so the
// request body is the only thing that decides which rows appear.
// Each case repeats under a site-allowlisted session (RF1) and with no org
// selected (RF2). The old list (#list=classic) is out of scope here.
import '@/lib/i18n';

import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery, FilterCondition, FilterConditionGroup } from '@breeze/shared';

import DevicesPage from '../../devices/DevicesPage';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { fetchAllDevices } from '../../../lib/devicesFetch';
import { parseListHash } from '../../shared/list/useListHashState';
import { json, summary } from '../../devices/list/deviceListTestKit';
import { siteDevicesHref } from '../../contracts/deviceCoverageLinks';
import { DASHBOARD_METRICS, metricHref, type MetricKey } from '../dashboardLinks';
import { ALERTS_PARITY, THREATS_PARITY, VULNS_PARITY } from './parityFixtures.alertsVulns';
import { PATCHES_PARITY } from './parityFixtures.patches';
import {
  DEVICES_PARITY,
  ORG_A,
  ORG_B,
  OTHER_FAMILIES,
  PARKED_ID,
  SITE_A,
  FIXTURE_DEVICES,
  hashOf,
  listFor,
  previewIds,
  siteCountFor,
  statsFor,
  type Session,
} from './parityFixtures';

vi.mock('@/lib/featureFlags', () => ({
  ENABLE_NETWORK_DEVICES_IN_LIST: false,
  ENABLE_ENDPOINT_AV_FEATURES: false,
  ENABLE_ENDPOINT_MESSAGING: true,
}));
vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('../../../lib/devicesFetch', () => ({
  fetchAllDevices: vi.fn(),
  fetchAllNetworkDevices: vi.fn(async () => ({ data: [], total: 0, pagesWalked: 1 })),
  fetchAllManualAssets: vi.fn(async () => ({ data: [], total: 0, pagesWalked: 1 })),
}));
vi.mock('../../../hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
vi.mock('../../../services/deviceActions', () => ({
  sendDeviceCommand: vi.fn(),
  sendBulkCommand: vi.fn(),
  executeScript: vi.fn(),
  toggleMaintenanceMode: vi.fn(),
  decommissionDevice: vi.fn(),
  bulkDecommissionDevices: vi.fn(),
  sendWakeCommand: vi.fn(),
  summarizeBulkWakeFailures: vi.fn(() => ''),
  summarizeBulkCommandFailures: vi.fn(() => ''),
  watchWakeOutcome: vi.fn(),
  WakeCommandError: class WakeCommandError extends Error { code = 'x'; },
  wakeFriendlyErrorMessage: vi.fn(() => null),
  linkDevicesMultiboot: vi.fn(),
  linkDevicesVmHost: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

const orgStoreState = vi.hoisted(() => ({
  currentOrgId: null as string | null,
  currentPartnerId: null as string | null,
  allOrgs: true,
  lastOrgId: null as string | null,
  organizations: [] as Array<{ id: string; name: string }>,
  organizationsLoaded: true,
  error: null as string | null,
  selectOrganization: vi.fn<(id: string) => void>(),
}));
vi.mock('../../../stores/orgStore', () => ({
  useOrgStore: Object.assign(
    (selector?: (s: typeof orgStoreState) => unknown) => (selector ? selector(orgStoreState) : orgStoreState),
    { getState: () => orgStoreState },
  ),
}));

// Everything except the filter control and the list is out of scope. The new
// list (DeviceListView / ObjectList) is NOT mocked: its request is the real one.
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../devices/deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../devices/deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
vi.mock('../../devices/DeviceCard', () => ({ default: () => null }));
vi.mock('../../devices/ScriptPickerModal', () => ({ default: () => null }));
vi.mock('../../devices/AddDeviceModal', () => ({ default: () => null }));
vi.mock('../../devices/AddNetworkAssetModal', () => ({ default: () => null }));
vi.mock('../../devices/LinkVmHostModal', () => ({ default: () => null }));
vi.mock('../../shared/ProgressBar', () => ({ default: () => null }));
vi.mock('../../devices/DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({ value }: { value: unknown }) => (
    <div data-testid="toolbar-stub" data-filter={JSON.stringify(value ?? null)} />
  ),
}));

// ---------------------------------------------------------------------------
// Fake server + fetch layer. `allowed` is the session's server-side site
// allowlist. The new list scopes by `scope.orgIds` in the request body (it
// skips the ambient org injection), so the fake derives the org from the body;
// the tile's own source (/devices/stats) is called through the same
// org-injecting fetch the real one uses (?orgId=<currentOrgId>, absent in
// fleet view).
// ---------------------------------------------------------------------------
let allowed: string[] | null = null;
const calls: Array<{ url: string; body?: unknown }> = [];
const queries: DeviceListQuery[] = [];

const session = (): Session => ({ orgId: orgStoreState.currentOrgId, allowedSiteIds: allowed });
const inject = (url: string): string =>
  orgStoreState.currentOrgId && !url.includes('orgId=')
    ? `${url}${url.includes('?') ? '&' : '?'}orgId=${orgStoreState.currentOrgId}`
    : url;
const orgParam = (url: string): string | null => new URL(url, 'http://x').searchParams.get('orgId');

/** What POST /devices/query returns: the fixture predicate under the body's own scope. */
function answerQuery(q: DeviceListQuery): Response {
  queries.push(q);
  const s: Session = { orgId: q.scope?.orgIds?.[0] ?? null, allowedSiteIds: allowed };
  const hit = new Set(
    q.filter ? previewIds(q.filter as FilterConditionGroup, s) : listFor(s).map((d) => d.id),
  );
  const rows = listFor(s)
    .filter((d) => hit.has(d.id))
    .filter((d) => q.includeDecommissioned === true || d.status !== 'decommissioned')
    .filter((d) => q.class === 'agent')
    .map((d, i) =>
      summary(i + 1, {
        id: d.id, rowId: `agent:${d.id}`, hostname: d.hostname, status: d.status as never,
        orgId: d.orgId, siteId: d.siteId,
      }),
    );
  return json({
    data: rows,
    pagination: { page: q.page, pageSize: q.pageSize, total: rows.length },
    appliedSort: null,
    evaluatedAt: new Date(0).toISOString(),
  });
}

function installFakeServer() {
  calls.length = 0;
  queries.length = 0;
  vi.mocked(fetchAllDevices).mockImplementation((async () => ({ data: [] })) as never);
  vi.mocked(fetchWithAuth).mockImplementation((async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url === '/devices/query') return answerQuery(body as DeviceListQuery);
    const injected = inject(url);
    calls.push({ url: injected, body });
    const s = session();
    if (url.startsWith('/devices/stats')) return json({ data: statsFor(s) });
    const site = url.match(/^\/orgs\/sites\/([^/?]+)/);
    if (site) return json({ id: site[1], orgId: ORG_A, deviceCount: siteCountFor(site[1]!, s) });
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
  orgStoreState.currentOrgId = sc.orgId;
  orgStoreState.allOrgs = sc.orgId === null;
  orgStoreState.selectOrganization = vi.fn((id: string) => {
    orgStoreState.currentOrgId = id;
    orgStoreState.allOrgs = false;
  });
}

const ROW = /^devices-list-v2-table-row-/;

/** Mount the destination at `href` and wait until the list has rendered its page. */
async function arrive(href: string) {
  history.replaceState(null, '', `/devices${hashOf(href)}`);
  render(<DevicesPage />);
  await screen.findByTestId('devices-list-v2-table');
  await waitFor(() => expect(queries.length).toBeGreaterThan(0));
  await waitFor(() => expect(screen.getByTestId('devices-list-v2-table')).toBeInTheDocument());
}

/** Fixture ids of the rows the list renders (row ids are `agent:<id>`). */
const visibleIds = (): string[] =>
  screen.queryAllByTestId(ROW).map((el) => el.getAttribute('data-testid')!.replace(/^.*-row-agent:/, ''));

/** The tile's own source call, through the same org-injecting fetch. */
async function tileSource(path: string): Promise<{ url: string; payload: any }> {
  const before = calls.length;
  const res = await vi.mocked(fetchWithAuth)(path);
  return { url: calls[before]!.url, payload: await res.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  installFakeServer();
});
afterEach(() => {
  history.replaceState(null, '', '/');
});

// Set to a wrong href to prove the harness goes red (see the PR's red proof).
const HREF_OVERRIDE: Partial<Record<MetricKey, string>> = {};

describe('registry coverage', () => {
  it('every count metric is covered by a family: devices harness or an explained exemption', () => {
    const counts = (Object.keys(DASHBOARD_METRICS) as MetricKey[]).filter(
      (k) => DASHBOARD_METRICS[k].kind === 'count',
    );
    // Alerts / vulnerabilities / threats are mounted in countParity.alertsVulns.test.tsx.
    const inOtherFile = (k: string) => k in ALERTS_PARITY || k in VULNS_PARITY || k in THREATS_PARITY || k in PATCHES_PARITY;
    const uncovered = counts.filter((k) => !(k in DEVICES_PARITY) && !(k in OTHER_FAMILIES) && !inOtherFile(k));
    expect(uncovered).toEqual([]);
    for (const k of Object.keys(DEVICES_PARITY)) expect(counts).toContain(k);
    for (const reason of Object.values(OTHER_FAMILIES)) expect(reason.length).toBeGreaterThan(10);
  });
});

describe('devices destinations: link ⇒ filter ⇒ rows equal the tile', () => {
  for (const sc of SCENARIOS) {
    describe(sc.name, () => {
      for (const [key, expectation] of Object.entries(DEVICES_PARITY)) {
        it(key, async () => {
          applyScenario(sc);
          const stats = statsFor(session()); // the tile's data (same scope as /devices/stats)
          const href = HREF_OVERRIDE[key as MetricKey] ?? metricHref(key as MetricKey, { devices: stats })!;
          expect(href, 'link renders').toBeTruthy();
          // R3: a dashboard link never carries an org.
          expect(href).not.toMatch(/orgId/i);
          // Every devices link names the agent class.
          expect(parseListHash(hashOf(href)).cls).toBe('agent');

          const conditions =
            typeof expectation.conditions === 'function' ? expectation.conditions(stats) : expectation.conditions;
          await arrive(href);

          // (a) the filter control shows the filter.
          const shown = JSON.parse(screen.getByTestId('toolbar-stub').getAttribute('data-filter')!);
          const wanted = conditions ? { operator: 'AND', conditions } : null;
          expect(shown).toEqual(wanted);
          expect(parseListHash(hashOf(href)).filter).toEqual(wanted);

          // (b) the predicate on the wire, under the tile's org scope.
          const tile = await tileSource('/devices/stats');
          expect(queries.length).toBeGreaterThan(0);
          for (const q of queries) {
            if (wanted) expect(q.filter).toEqual(wanted);
            else expect(q.filter).toBeUndefined();
            expect(q.class).toBe('agent');
            // Same org as the tile's own source (/devices/stats); fleet view is not narrowed.
            expect(q.scope?.orgIds).toEqual(orgParam(tile.url) ? [orgParam(tile.url)] : undefined);
            expect(q.scope?.orgIds).toEqual(sc.orgId ? [sc.orgId] : undefined);
            expect(q.scope?.siteIds).toBeUndefined();
            expect(q.includeDecommissioned).toBeFalsy();
          }

          // (c) rows shown == the tile's number; parked and removed absent,
          // other orgs' devices absent unless in fleet view (the tile has the
          // same scope).
          const ids = visibleIds();
          expect(ids.length).toBeGreaterThan(0);
          expect(ids.length).toBe(expectation.tileCount(tile.payload.data));
          expect(ids).not.toContain(PARKED_ID);
          const byId = new Map(FIXTURE_DEVICES.map((d) => [d.id, d]));
          for (const id of ids) {
            const d = byId.get(id)!;
            expect(d.status).not.toBe('decommissioned');
            if (sc.orgId) expect(d.orgId).toBe(sc.orgId);
            if (sc.allowedSiteIds) expect(sc.allowedSiteIds).toContain(d.siteId);
          }
        });
      }
    });
  }

  it('fleet view really spans orgs (the RF2 scenario is not vacuous)', () => {
    expect(new Set(listFor({ orgId: null, allowedSiteIds: null }).map((d) => d.orgId))).toEqual(
      new Set([ORG_A, ORG_B]),
    );
  });
});

describe('site detail: "View all" ⇒ rows equal the site count', () => {
  for (const sc of SCENARIOS) {
    it(sc.name, async () => {
      applyScenario(sc);
      const href = siteDevicesHref(ORG_A, SITE_A)!;
      expect(href).toBeTruthy();
      expect(parseListHash(hashOf(href)).cls).toBe('agent');

      await arrive(href);

      // The site link is the one documented exception to R3: it pins the org.
      const wanted = {
        operator: 'AND',
        conditions: [{ field: 'siteId', operator: 'equals', value: SITE_A }],
      };
      expect(JSON.parse(screen.getByTestId('toolbar-stub').getAttribute('data-filter')!)).toEqual(wanted);
      expect(parseListHash(hashOf(href)).filter).toEqual(wanted);
      expect(queries.length).toBeGreaterThan(0);
      for (const q of queries) {
        expect(q.filter).toEqual(wanted);
        expect(q.class).toBe('agent');
        // Same org as the site page's own source: GET /orgs/sites/:id for the site's org.
        expect(q.scope?.orgIds).toEqual([ORG_A]);
      }

      const tile = await tileSource(`/orgs/sites/${SITE_A}`);
      const ids = visibleIds();
      expect(ids.length).toBe(tile.payload.deviceCount);
      expect(ids.length).toBeGreaterThan(0);
      expect(ids).not.toContain(PARKED_ID);
      const byId = new Map(FIXTURE_DEVICES.map((d) => [d.id, d]));
      for (const id of ids) {
        expect(byId.get(id)!.status).not.toBe('decommissioned');
        expect(byId.get(id)!.siteId).toBe(SITE_A);
      }
    });
  }
});
