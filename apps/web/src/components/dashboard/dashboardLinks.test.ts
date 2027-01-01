import { describe, expect, it } from 'vitest';
import { parseAlertsHash } from '../alerts/alertsHash';
import { parseListHash } from '../shared/list/useListHashState';
import { topLevelNav, navSections } from '../layout/Sidebar';
import { canOpenDestination, pickNavGate, type NavViewer } from '../../lib/navVisibility';
import {
  DASHBOARD_METRICS,
  DESTINATION_GATES,
  metricHref,
  visibleMetricHref,
  type MetricDef,
  type MetricKey,
} from './dashboardLinks';
import { PATCHES_TABS, PATCH_LIST_HASH_PREFIX, parsePatchesHash } from '../patches/patchesHash';
import { patchListFilterSupports } from '../patches/patchListFilterQuery';
import type { DeviceStats } from './types';
import { deviceGroupDevicesHref } from '../devices/list/devicesHref';
import { filterOf } from '../security/threats/findingFilters';
import { findingsHref } from '../security/threats/findingLinks';

const stats: DeviceStats = {
  total: 10,
  online: 6,
  offline: 3,
  byStatus: { online: 6, offline: 3, maintenance: 1 },
  migrationRequiredCount: 0,
  logShippingFailingCount: 0,
};

const viewer = (over: Partial<NavViewer> = {}): NavViewer => ({
  isPlatformAdmin: false,
  permissions: [{ resource: '*', action: '*' }],
  getScope: () => 'partner',
  toolSourcesEnabled: false,
  aiForOfficeEnabled: false,
  serviceManagementMode: 'native',
  ...over,
});

const entries = Object.entries(DASHBOARD_METRICS) as Array<[MetricKey, MetricDef]>;
const GROUP_ID = '11111111-1111-4111-8111-111111111111';
const OS = { osType: 'windows', osVersion: '10.0.22631' };
const WEEK = new Date('2026-12-21T00:00:00.000Z');

describe('DASHBOARD_METRICS registry', () => {
  it('every entry has a valid kind', () => {
    for (const [, def] of entries) {
      expect(['count', 'affected', 'section', 'exempt']).toContain(def.kind);
    }
  });

  it('every exempt entry has a non-empty reason', () => {
    for (const [key, def] of entries) {
      if (def.kind === 'exempt') expect(def.reason?.trim(), key).toBeTruthy();
    }
  });

  it('every count/affected/section entry has an href', () => {
    for (const [key, def] of entries) {
      if (def.kind !== 'exempt') expect(typeof def.href, key).toBe('function');
    }
  });

  it('links never carry an org (R3)', () => {
    for (const [key] of entries) {
      const href = metricHref(key, { devices: stats, os: OS, week: WEEK });
      if (href) expect(href, key).not.toMatch(/orgId/i);
    }
  });

  it('security.atRisk is exempt with a reason (Gate B #6)', () => {
    expect(DASHBOARD_METRICS['security.atRisk'].kind).toBe('exempt');
  });
});

describe('devices hrefs', () => {
  const decode = (key: MetricKey) => {
    const href = metricHref(key, { devices: stats })!;
    const hash = href.slice(href.indexOf('#'));
    // The new list's keys (C8); the old ones are not written.
    expect(href).not.toMatch(/filtersV2=|deviceClass=/);
    const parsed = parseListHash(hash);
    return { href, hash, filter: parsed.filter, cls: parsed.cls };
  };

  it('Total devices → agent class, no status filter', () => {
    const { href, filter, cls } = decode('kpi.totalDevices');
    expect(href).toBe('/devices#class=agent');
    expect(filter).toBeNull();
    expect(cls).toBe('agent');
  });

  it('Online tile and legend decode to status equals online + agent', () => {
    for (const key of ['kpi.online', 'fleet.legend.online'] as const) {
      const { href, filter, cls } = decode(key);
      expect(href, key).not.toContain('?status=');
      expect(cls).toBe('agent');
      expect(filter).toEqual({ operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] });
    }
  });

  it('Offline legend and "View N offline" decode to status equals offline + agent', () => {
    for (const key of ['fleet.legend.offline', 'fleet.viewOffline'] as const) {
      const { href, filter, cls } = decode(key);
      expect(href, key).not.toContain('?status=');
      expect(cls).toBe('agent');
      expect(filter?.conditions).toEqual([{ field: 'status', operator: 'equals', value: 'offline' }]);
    }
  });

  it('Other legend is status in the remaining byStatus keys', () => {
    const { filter } = decode('fleet.legend.other');
    expect(filter?.conditions).toEqual([{ field: 'status', operator: 'in', value: ['maintenance'] }]);
  });

  it('Other legend has no href when nothing remains', () => {
    const none = { devices: { ...stats, byStatus: { online: 6, offline: 3 } } };
    expect(metricHref('fleet.legend.other', none)).toBeNull();
  });

  it('card titles are section links', () => {
    expect(DASHBOARD_METRICS['fleet.title'].kind).toBe('section');
    expect(metricHref('fleet.title', { devices: stats })).toBe('/devices#class=agent');
  });
});

// #9791 C: device-grain patch numbers are count links into the filtered
// compliance list; patch-grain numbers stay text with a named affected link.
describe('patch registry (#9791 C)', () => {
  it.each([
    ['kpi.patchCompliance', 'count', '/patches#compliance'],
    ['patch.devicesCompliant', 'count', '/patches#compliance&status=compliant'],
    ['patch.devicesNonCompliant', 'count', '/patches#compliance&status=needs-patches'],
    ['patch.viewPendingDevices', 'affected', '/patches#compliance&status=needs-patches'],
    ['patch.viewFailedDevices', 'affected', '/patches#compliance&status=failed'],
    ['patch.viewCriticalDevices', 'affected', '/patches#compliance&status=critical'],
  ] as const)('%s is %s → %s', (key, kind, href) => {
    expect(DASHBOARD_METRICS[key].kind).toBe(kind);
    expect(metricHref(key)).toBe(href);
  });

  it.each([
    'patch.headline',
    'patch.installed',
    'patch.pending',
    'patch.failed',
    'patch.criticalPending',
    'patch.unratedPending',
    'patch.imagesNotChecked',
  ] as const)('%s stays exempt with a reason', (key) => {
    const def: MetricDef = DASHBOARD_METRICS[key];
    expect(def.kind).toBe('exempt');
    expect(def.reason?.length).toBeGreaterThan(10);
  });

  it('the link beside the unrated patches opens the patches list narrowed to them', () => {
    const url = new URL(metricHref('patch.viewUnratedPatches')!, 'http://x');
    expect(url.pathname).toBe('/patches');
    expect(parsePatchesHash(url.hash).tab).toBe('patches');
    const { filter } = parseListHash(url.hash, { hashPrefix: PATCH_LIST_HASH_PREFIX, knownTabs: PATCHES_TABS });
    expect(filter?.conditions).toEqual([{ field: 'severity', operator: 'equals', value: 'unrated' }]);
    expect(patchListFilterSupports((key) => key)(filter!).ok).toBe(true);
  });

  it('patch links need devices:read (the /patches nav gate)', () => {
    const noDevices = viewer({ permissions: [{ resource: 'alerts', action: 'read' }] });
    for (const key of ['kpi.patchCompliance', 'patch.devicesCompliant', 'patch.viewFailedDevices'] as const) {
      expect(DASHBOARD_METRICS[key].visible?.(noDevices)).toBe(false);
      expect(DASHBOARD_METRICS[key].visible?.(viewer())).toBe(true);
    }
  });
});

// #13139 W2b: a group on the dashboard opens the Devices list for that group,
// through the one link the Device groups page uses.
describe('device groups card registry', () => {
  it('dashboardGroups.count is a count link to the group devices', () => {
    expect(DASHBOARD_METRICS['dashboardGroups.count'].kind).toBe('count');
    expect(metricHref('dashboardGroups.count', { groupId: GROUP_ID })).toBe(deviceGroupDevicesHref(GROUP_ID));
  });

  it('dashboardGroups.count has no link without a group', () => {
    expect(metricHref('dashboardGroups.count')).toBeNull();
  });

  it('dashboardGroups.count is gated by /devices', () => {
    const noDevices = viewer({ permissions: [{ resource: 'alerts', action: 'read' }] });
    expect(DASHBOARD_METRICS['dashboardGroups.count'].visible?.(noDevices)).toBe(false);
    expect(DASHBOARD_METRICS['dashboardGroups.count'].visible?.(viewer())).toBe(true);
  });

  it('dashboardGroups.otherOrgs is exempt with a reason', () => {
    const def: MetricDef = DASHBOARD_METRICS['dashboardGroups.otherOrgs'];
    expect(def.kind).toBe('exempt');
    expect(def.reason?.length).toBeGreaterThan(10);
  });
});

describe('visibility gates (R4)', () => {
  it('devices links need devices:read', () => {
    const v = viewer({ permissions: [{ resource: 'alerts', action: 'read' }] });
    expect(DASHBOARD_METRICS['kpi.online'].visible?.(v)).toBe(false);
    expect(DASHBOARD_METRICS['kpi.online'].visible?.(viewer())).toBe(true);
  });

  it('tickets link hides when service management is off', () => {
    expect(DASHBOARD_METRICS['kpi.tickets'].visible?.(viewer({ serviceManagementMode: 'off' }))).toBe(false);
    expect(DASHBOARD_METRICS['kpi.tickets'].visible?.(viewer())).toBe(true);
  });
});

describe('each metric is gated by its own destination', () => {
  const viewers = [
    viewer(),
    viewer({ permissions: [] }),
    viewer({ permissions: [{ resource: 'tickets', action: 'read' }] }),
    viewer({ permissions: [{ resource: 'alerts', action: 'read' }] }),
    viewer({ permissions: [{ resource: 'devices', action: 'read' }] }),
    viewer({ serviceManagementMode: 'off' }),
  ];
  for (const [key, def] of entries) {
    if (def.kind === 'exempt') continue;
    it(key, () => {
      const href = metricHref(key, { devices: stats, groupId: GROUP_ID, os: OS, week: WEEK })!;
      // A sub-page (`/security/threats`) is gated by its Sidebar section
      // root (`/security`): resolve to the longest registered gate prefix.
      const pathname = new URL(href, 'http://x').pathname;
      const path = ((Object.keys(DESTINATION_GATES) as Array<keyof typeof DESTINATION_GATES>)
        .filter((g) => pathname === g || pathname.startsWith(`${g}/`))
        .sort((a, b) => b.length - a.length)[0] ?? pathname) as keyof typeof DESTINATION_GATES;
      expect(DESTINATION_GATES[path], `no gate for ${path}`).toBeTruthy();
      for (const v of viewers) {
        expect(def.visible?.(v)).toBe(canOpenDestination(DESTINATION_GATES[path], v));
      }
    });
  }
});

describe('gates match the Sidebar item for the same destination', () => {
  const allItems = [...topLevelNav, ...navSections.flatMap((s) => s.items)];
  const sectionGate = (path: string) => {
    for (const s of navSections) {
      if (s.items.some((i) => i.href === path)) return s.requiresModule;
    }
    return undefined;
  };
  for (const [path, gate] of Object.entries(DESTINATION_GATES)) {
    it(path, () => {
      const item = allItems.find((i) => i.href === path);
      expect(item, `no Sidebar item for ${path}`).toBeTruthy();
      const expected = { ...pickNavGate(item!) };
      const mod = sectionGate(path);
      if (mod && !expected.requiresModule) expected.requiresModule = mod;
      expect(gate).toEqual(expected);
    });
  }
});

// #14888: the alert links carry the shared filter bar's key and open what the old keys did.
describe('alert links', () => {
  it.each([
    ['kpi.critical', 'severity=critical'],
    ['kpi.high', 'severity=high'],
    ['alerts.mediumCount', 'severity=medium'],
    ['analytics.lowAlerts', 'severity=low'],
    ['alerts.shownOfTotal', ''],
  ] as const)('%s builds the new keys', (key, severity) => {
    const href = metricHref(key, { devices: stats })!;
    expect(href).toMatch(/^\/alerts#filters=[\w-]+$/);
    expect(parseAlertsHash(href.slice('/alerts'.length))).toEqual(parseAlertsHash(`#status=active,acknowledged${severity && `&${severity}`}`));
  });
});

// #15505: the numbers only the analytics page shows.
describe('analytics links', () => {
  const read = (href: string) => {
    expect(href.startsWith('/devices#')).toBe(true);
    const hash = href.slice(href.indexOf('#'));
    const { cls, filter } = parseListHash(hash);
    return { cls, filter, removed: new URLSearchParams(hash.slice(1)).get('removed') };
  };

  it('an operating system opens its agents of exactly that type and version', () => {
    expect(read(metricHref('analytics.osVersion', { os: { osType: 'linux', osVersion: ' Ubuntu "24.04" & co' } })!)).toEqual({
      cls: 'agent',
      removed: null,
      filter: {
        operator: 'AND',
        conditions: [
          { field: 'osType', operator: 'equals', value: 'linux' },
          { field: 'osVersion', operator: 'equals', value: ' Ubuntu "24.04" & co' },
        ],
      },
    });
  });

  it.each([undefined, null, { osType: 'linux', osVersion: '' }, { osType: 'linux', osVersion: '  ' }, { osType: '', osVersion: '11' }])(
    'an operating system that is not known in full has no link: %j', (os) => {
      expect(metricHref('analytics.osVersion', { os })).toBeNull();
    });

  it('a week opens the devices enrolled from its start to the last microsecond before the next, removed ones included', () => {
    expect(read(metricHref('analytics.weekEnrollments', { week: WEEK })!)).toEqual({
      cls: 'agent',
      removed: '1',
      filter: {
        operator: 'AND',
        conditions: [{
          field: 'enrolledAt',
          operator: 'between',
          value: { from: '2026-12-21T00:00:00.000Z', to: '2026-12-27T23:59:59.999999Z' },
        }],
      },
    });
  });

  it('a week that was not read has no link', () => {
    expect(metricHref('analytics.weekEnrollments')).toBeNull();
    expect(metricHref('analytics.weekEnrollments', { week: null })).toBeNull();
    expect(metricHref('analytics.weekEnrollments', { week: new Date('x') })).toBeNull();
  });

  it('visibleMetricHref gives the link only to a viewer who can open the destination', () => {
    const alertsOnly = viewer({ permissions: [{ resource: 'alerts', action: 'read' }] });
    expect(visibleMetricHref('analytics.osVersion', alertsOnly, { os: OS })).toBeNull();
    expect(visibleMetricHref('kpi.high', alertsOnly)).toBe(metricHref('kpi.high'));
    expect(visibleMetricHref('analytics.osVersion', viewer(), { os: OS })).toBe(metricHref('analytics.osVersion', { os: OS }));
  });
});

describe('the threat number', () => {
  it.each([[12, '/security/threats'], [0, '/security/threats']])('%d open threats of all sources: the list as it opens', (openFindings, href) => {
    expect(metricHref('security.threats', { openFindings })).toBe(href);
  });

  it('a server without that number: the list of what Breeze itself found', () => {
    expect(metricHref('security.threats', {})).toBe(findingsHref(filterOf({ source: ['breeze'] })));
  });

  it('null, for a person without an organization: no link, for the list needs one', () => {
    expect(metricHref('security.threats', { openFindings: null })).toBeNull();
  });
});
