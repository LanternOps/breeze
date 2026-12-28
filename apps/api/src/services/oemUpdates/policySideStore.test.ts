import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OEM_UPDATES_POLICY_DEFAULTS } from '@breeze/shared';

// #11242: the pure half of the policy-side store. The paged refresh against real rows
// and RLS is in __tests__/integration/oemPolicySideRefresh.integration.test.ts.

const h = vi.hoisted(() => ({ open: ['driver'] as string[] }));

vi.mock('../../db', () => ({
  db: {},
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('./toolManifest', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./toolManifest')>()),
  openCategoriesForLane: vi.fn(() => h.open),
}));

vi.mock('../sentry', () => ({ captureException: vi.fn() }));

import { classifyOemDevice, oemOccurrenceMemo, oemOfferedLane, oemPolicySide } from './policySide';
import { computeOemPolicySideRow, oemGatesFingerprint, oemPolicySideMemo, type OemPolicySideFacts } from './policySideStore';
import { pickOemLink, type OemLinkCandidate } from './resolver';

// Third Wednesday of February 2027 is the 17th, and 7 catch-up nights end on the 24th.
const NOW = new Date('2027-03-01T12:00:00.000Z');
const LONG_AGO = new Date('2026-01-01T00:00:00.000Z');

const armedSettings = {
  ...OEM_UPDATES_POLICY_DEFAULTS,
  enabled: true,
  vendors: { dell: { enabled: true, categories: { driver: true }, blockedUpdateIds: [] } },
};

function candidate(overrides: Partial<OemLinkCandidate> = {}): OemLinkCandidate {
  return {
    linkId: 'link-org',
    sourcePolicyId: 'policy-org',
    inlineSettings: armedSettings,
    assignedPolicyId: 'policy-org',
    policyOrgId: 'org-1',
    policyPartnerId: null,
    assignmentLevel: 'organization',
    assignmentTargetId: 'org-1',
    assignmentPriority: 0,
    assignmentCreatedAt: LONG_AGO,
    linkUpdatedAt: LONG_AGO,
    roleFilter: null,
    osFilter: null,
    ...overrides,
  };
}

function facts(overrides: Partial<OemPolicySideFacts> = {}): OemPolicySideFacts {
  return {
    deviceId: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    partnerId: 'partner-1',
    groupIds: [],
    osType: 'windows',
    isVirtual: false,
    deviceRole: 'workstation',
    enrolledAt: LONG_AGO,
    manufacturer: 'Dell Inc.',
    model: 'Latitude 7420',
    siteTimezone: 'UTC',
    orgSettings: {},
    partnerTimezone: null,
    partnerSettings: {},
    ...overrides,
  };
}

const row = (f: OemPolicySideFacts, candidates: OemLinkCandidate[], now = NOW) =>
  computeOemPolicySideRow(f, candidates, now, oemPolicySideMemo(now));

beforeEach(() => {
  h.open = ['driver'];
  vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', 'true');
});

afterEach(() => vi.unstubAllEnvs());

describe('computeOemPolicySideRow', () => {
  it('no offered lane → a row with offeredLane null and linkEnabled false', () => {
    const result = row(facts({ isVirtual: true }), [candidate()]);
    expect(result).toMatchObject({
      deviceId: 'device-1',
      orgId: 'org-1',
      offeredLane: null,
      linkId: null,
      linkEnabled: false,
      rebootMode: null,
      occurrenceKey: null,
      lastNightStart: null,
      pastLastNightAt: null,
      refreshAfter: null,
      managedSince: null,
    });
    expect(result.gatesFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('the flag off offers no lane to anyone', () => {
    vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', 'false');
    expect(row(facts(), [candidate()])).toMatchObject({ offeredLane: null, linkEnabled: false });
  });

  it('an armed link stores its occurrence boundaries and managed-since', () => {
    const result = row(facts(), [candidate()]);
    expect(result).toMatchObject({
      offeredLane: 'dell',
      linkId: 'link-org',
      linkEnabled: true,
      rebootMode: 'overnight',
      occurrenceKey: '2027-02',
      managedSince: LONG_AGO,
    });
    // 2027-02-24 01:00 UTC for the default 4 hours; March's third Wednesday is the 17th.
    expect(result.lastNightStart?.toISOString()).toBe('2027-02-24T01:00:00.000Z');
    expect(result.pastLastNightAt?.toISOString()).toBe('2027-02-24T05:00:00.000Z');
    expect(result.refreshAfter?.toISOString()).toBe('2027-03-17T01:00:00.000Z');
  });

  it('kill switch → linkEnabled false, rebootMode kept', () => {
    vi.stubEnv('BREEZE_OEM_UPDATES_DISABLED_LANES', 'dell');
    expect(row(facts(), [candidate({ inlineSettings: { ...armedSettings, reboot: 'never' } })])).toMatchObject({
      offeredLane: 'dell',
      linkId: 'link-org',
      linkEnabled: false,
      rebootMode: 'never',
      occurrenceKey: null,
      refreshAfter: null,
    });
  });

  // #12265: a Dell blocklist stored before the validator refused it. The scheduler
  // sends nothing, so the device must not turn Overdue and raise an alert per device.
  it('a stored Dell blocklist → linkEnabled false, and the live rule reads it as paused', () => {
    const blocked = { ...armedSettings, vendors: { dell: { ...armedSettings.vendors.dell, blockedUpdateIds: ['X1'] } } };
    expect(row(facts(), [candidate({ inlineSettings: blocked })])).toMatchObject({
      offeredLane: 'dell',
      linkEnabled: false,
      occurrenceKey: null,
    });
    const f = facts();
    const resolved = pickOemLink([candidate({ inlineSettings: blocked })], { id: f.deviceId, orgId: f.orgId, siteId: f.siteId, deviceRole: f.deviceRole, osType: f.osType }, f.partnerId, []);
    expect(resolved?.invalidStoredSettings).toBe(false);
    const live = classifyOemDevice({
      facts: { ...f, statusLane: null, applicability: null, lastOutcome: null, occurrenceKey: null, attempts: null, lastSuccessAt: null, rebootPendingSince: null },
      lane: 'dell',
      link: resolved,
      timezone: 'UTC',
      now: NOW,
      occurrenceOf: oemOccurrenceMemo(NOW),
    });
    expect(live.side).toMatchObject({ linkEnabled: false, paused: true });
    expect(live.state).toBe('not_managed');
  });

  // #14673: under `never` no Dell run is sent at all (every Dell category needs a restart
  // Breeze controls), so the device is not managed rather than Overdue, and not paused:
  // nothing is closed, the policy simply asks for nothing Dell can run.
  it('Dell with reboot never → linkEnabled false, not paused, reads Not managed', () => {
    h.open = ['bios', 'firmware', 'driver', 'application'];
    const never = {
      ...armedSettings,
      reboot: 'never' as const,
      vendors: { dell: { enabled: true, categories: { driver: true, application: true }, blockedUpdateIds: [] } },
    };
    expect(row(facts(), [candidate({ inlineSettings: never })])).toMatchObject({
      offeredLane: 'dell',
      linkEnabled: false,
      rebootMode: 'never',
      occurrenceKey: null,
      refreshAfter: null,
    });
    const f = facts();
    const resolved = pickOemLink([candidate({ inlineSettings: never })], { id: f.deviceId, orgId: f.orgId, siteId: f.siteId, deviceRole: f.deviceRole, osType: f.osType }, f.partnerId, []);
    const live = classifyOemDevice({
      facts: { ...f, statusLane: null, applicability: null, lastOutcome: null, occurrenceKey: null, attempts: null, lastSuccessAt: null, rebootPendingSince: null },
      lane: 'dell',
      link: resolved,
      timezone: 'UTC',
      now: NOW,
      occurrenceOf: oemOccurrenceMemo(NOW),
    });
    expect(live.side).toMatchObject({ linkEnabled: false, paused: false });
    expect(live.state).toBe('not_managed');
  });

  // #14713: a window that cannot hold a Dell run starts none, so nothing is missed.
  it('Dell under a window shorter than 3 hours → linkEnabled false, not paused, reads Not managed', () => {
    h.open = ['bios', 'firmware', 'driver', 'application'];
    const short = { ...armedSettings, schedule: { ...armedSettings.schedule, windowHours: 2 } };
    expect(row(facts(), [candidate({ inlineSettings: short })])).toMatchObject({
      offeredLane: 'dell',
      linkId: 'link-org',
      linkEnabled: false,
      rebootMode: 'overnight',
      occurrenceKey: null,
      refreshAfter: null,
      managedSince: null,
    });
    const enough = { ...armedSettings, schedule: { ...armedSettings.schedule, windowHours: 3 } };
    expect(row(facts(), [candidate({ inlineSettings: enough })])).toMatchObject({ linkEnabled: true, occurrenceKey: '2027-02' });
  });

  it('HP under a 1-hour window is managed as before', () => {
    const short = {
      ...armedSettings,
      schedule: { ...armedSettings.schedule, windowHours: 1 },
      vendors: { hp: { enabled: true, categories: { driver: true }, blockedUpdateIds: [] } },
    };
    expect(row(facts({ manufacturer: 'HP', model: 'HP EliteBook 840 G8' }), [candidate({ inlineSettings: short })]))
      .toMatchObject({ offeredLane: 'hp', linkEnabled: true });
  });

  it('HP with reboot never still sends its drivers → linkEnabled true', () => {
    h.open = ['bios', 'driver'];
    const never = {
      ...armedSettings,
      reboot: 'never' as const,
      vendors: { hp: { enabled: true, categories: { bios: true, driver: true }, blockedUpdateIds: [] } },
    };
    expect(row(facts({ manufacturer: 'HP', model: 'HP EliteBook 840 G8' }), [candidate({ inlineSettings: never })]))
      .toMatchObject({ offeredLane: 'hp', linkEnabled: true, rebootMode: 'never' });
  });

  it('occurrence fields are null when the link is disabled', () => {
    const disabled = candidate({ inlineSettings: { ...armedSettings, enabled: false } });
    expect(row(facts(), [disabled])).toMatchObject({
      linkEnabled: false,
      occurrenceKey: null,
      lastNightStart: null,
      pastLastNightAt: null,
      refreshAfter: null,
      managedSince: null,
    });
    h.open = [];
    expect(row(facts(), [candidate()])).toMatchObject({ linkEnabled: false, occurrenceKey: null, refreshAfter: null });
  });

  it('device-group assignment wins over org assignment', () => {
    const org = candidate();
    const group = candidate({
      linkId: 'link-group',
      sourcePolicyId: 'policy-group',
      assignedPolicyId: 'policy-group',
      assignmentLevel: 'device_group',
      assignmentTargetId: 'group-1',
    });
    expect(row(facts({ groupIds: ['group-1'] }), [org, group]).linkId).toBe('link-group');
    expect(row(facts({ groupIds: [] }), [org, group]).linkId).toBe('link-org');
  });

  it('a partner-only timezone resolves to the partner zone, not UTC', () => {
    // Window opens 01:00 in Sydney: the 2027-02-24 night starts at 14:00 UTC on the 23rd.
    const result = row(facts({ partnerTimezone: 'Australia/Sydney' }), [candidate()]);
    expect(result.lastNightStart?.toISOString()).toBe('2027-02-23T14:00:00.000Z');
    const fromSettings = row(facts({ partnerSettings: { timezone: 'Australia/Sydney' } }), [candidate()]);
    expect(fromSettings.lastNightStart?.toISOString()).toBe('2027-02-23T14:00:00.000Z');
  });

  it('a device that lost its lane gets offeredLane null', () => {
    expect(row(facts(), [candidate()]).offeredLane).toBe('dell');
    expect(row(facts({ manufacturer: 'Acme', model: 'Box' }), [candidate()])).toMatchObject({ offeredLane: null, linkEnabled: false, linkId: null });
  });

  it('managed-since is the latest of link change, assignment and enrolment', () => {
    const armedAt = new Date('2027-02-20T00:00:00.000Z');
    expect(row(facts(), [candidate({ linkUpdatedAt: armedAt })]).managedSince).toEqual(armedAt);
    const enrolled = new Date('2027-02-25T00:00:00.000Z');
    expect(row(facts({ enrolledAt: enrolled }), [candidate({ linkUpdatedAt: armedAt })]).managedSince).toEqual(enrolled);
  });

  it('agrees with classifyOemDevice: the stored row decides the same occurrence the live rule does', () => {
    const f = facts({ partnerTimezone: 'America/New_York' });
    const live = classifyOemDevice({
      facts: { ...f, statusLane: null, applicability: null, lastOutcome: null, occurrenceKey: null, attempts: null, lastSuccessAt: null, rebootPendingSince: null },
      lane: oemOfferedLane(f),
      link: pickOemLink([candidate()], { id: f.deviceId, orgId: f.orgId, siteId: f.siteId, deviceRole: f.deviceRole, osType: f.osType }, f.partnerId, []),
      timezone: 'America/New_York',
      now: NOW,
      occurrenceOf: oemOccurrenceMemo(NOW),
    });
    const stored = row(f, [candidate()]);
    expect(stored.occurrenceKey).toBe(live.side.occurrence?.occurrenceKey);
    expect(stored.linkEnabled).toBe(live.side.linkEnabled);
    expect(stored.managedSince).toEqual(live.side.managedSince);
    expect(stored.lastNightStart).toEqual(live.side.occurrence?.windowStart);
  });

  it('computes one occurrence per link and zone across many devices', () => {
    const memo = oemPolicySideMemo(NOW);
    for (let i = 0; i < 50; i += 1) computeOemPolicySideRow(facts({ deviceId: `device-${i}` }), [candidate()], NOW, memo);
    expect(memo.boundariesComputed()).toBe(1);
    computeOemPolicySideRow(facts({ siteTimezone: 'Europe/Berlin' }), [candidate()], NOW, memo);
    expect(memo.boundariesComputed()).toBe(2);
  });
});

describe('oemGatesFingerprint', () => {
  it('the gates fingerprint changes when a kill switch env var changes', () => {
    const before = oemGatesFingerprint();
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(oemGatesFingerprint()).toBe(before);
    vi.stubEnv('BREEZE_OEM_UPDATES_DISABLED_LANES', 'hp');
    const killed = oemGatesFingerprint();
    expect(killed).not.toBe(before);
    vi.stubEnv('BREEZE_OEM_UPDATES_DISABLED_LANES', ' HP ');
    expect(oemGatesFingerprint()).toBe(killed);
  });

  it('changes with the master flag, the partner allowlist and the lab devices', () => {
    const base = oemGatesFingerprint();
    vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', 'false');
    const off = oemGatesFingerprint();
    expect(off).not.toBe(base);
    vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', 'true');
    vi.stubEnv('BREEZE_OEM_UPDATES_PARTNER_ALLOWLIST', 'partner-1');
    const allow = oemGatesFingerprint();
    expect(new Set([base, off, allow]).size).toBe(3);
    vi.stubEnv('BREEZE_OEM_UPDATES_LAB_DEVICE_IDS', 'device-1');
    expect(oemGatesFingerprint()).not.toBe(allow);
  });

  it('changes with the vendor canary partner list and kill switch', () => {
    const base = oemGatesFingerprint();
    vi.stubEnv('BREEZE_VENDOR_CANARY_PARTNER_IDS', 'aaaaaaaa-0000-4000-8000-000000000001');
    const canary = oemGatesFingerprint();
    expect(canary).not.toBe(base);
    vi.stubEnv('BREEZE_VENDOR_CANARY_DISABLED', 'oem_updates:lenovo');
    expect(oemGatesFingerprint()).not.toBe(canary);
  });
});

// #14713: why a policy that reaches the device sends it no run, for the device page.
describe('oemPolicySide: notRunReason', () => {
  const side = (settings: Record<string, unknown> = {}, vendor: Record<string, unknown> = {}, lane: 'dell' | 'hp' = 'dell') => {
    const f = facts();
    const link = pickOemLink(
      [candidate({
        inlineSettings: {
          ...armedSettings,
          ...settings,
          vendors: { [lane]: { enabled: true, categories: { driver: true }, blockedUpdateIds: [], ...vendor } },
        },
      })],
      { id: f.deviceId, orgId: f.orgId, siteId: f.siteId, deviceRole: f.deviceRole, osType: f.osType },
      f.partnerId,
      [],
    );
    return oemPolicySide({ deviceId: f.deviceId, lane, link, timezone: 'UTC', now: NOW });
  };
  const hours = (windowHours: number) => ({ schedule: { ...armedSettings.schedule, windowHours } });

  it('Never restart, on Dell', () => {
    expect(side({ reboot: 'never' })).toMatchObject({ linkEnabled: false, notRunReason: 'restart_never' });
  });

  it('a window too short, on Dell', () => {
    expect(side(hours(2))).toMatchObject({ linkEnabled: false, paused: false, notRunReason: 'window_too_short' });
  });

  it('Never restart comes first: a longer window alone would change nothing', () => {
    expect(side({ reboot: 'never', ...hours(1) })).toMatchObject({ notRunReason: 'restart_never' });
  });

  it('is given while the categories are still closed: opening one would not start a run', () => {
    h.open = [];
    expect(side({ reboot: 'never' })).toMatchObject({ linkEnabled: false, paused: true, notRunReason: 'restart_never' });
    expect(side(hours(2))).toMatchObject({ linkEnabled: false, paused: true, notRunReason: 'window_too_short' });
  });

  it.each([
    ['a policy that runs', {}, {}],
    ['the policy off', { reboot: 'never', enabled: false }, {}],
    ['the vendor off', { reboot: 'never' }, { enabled: false }],
    ['no category chosen: that is the reason, not the restart choice', { reboot: 'never' }, { categories: {} }],
  ])('none for %s', (_name, settings, vendor) => {
    expect(side(settings, vendor).notRunReason ?? null).toBeNull();
  });

  it('Never restart on HP, when BIOS is all it is asked for: that needs a restart there too', () => {
    expect(side({ reboot: 'never' }, { categories: { bios: true } }, 'hp')).toMatchObject({ linkEnabled: false, notRunReason: 'restart_never' });
  });

  it('none for HP, which runs under both', () => {
    expect(side({ reboot: 'never', ...hours(1) }, {}, 'hp')).toMatchObject({ linkEnabled: true });
    expect(side({ reboot: 'never', ...hours(1) }, {}, 'hp').notRunReason ?? null).toBeNull();
  });
});
