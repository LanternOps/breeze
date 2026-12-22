/**
 * The shared incident narrowing (services/incidentAccess.ts): what of an
 * admitted incident's timeline a restricted caller receives, and the shape of
 * the read predicates. The database side is covered on real Postgres in
 * incidentContentScope.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn(() => { throw new Error('no database read expected'); }) },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('./ticketService', () => ({ assertAssigneeEligible: vi.fn(), TicketServiceError: class extends Error {} }));

import { PgDialect } from 'drizzle-orm/pg-core';
import { and, type SQL } from 'drizzle-orm';
import { db } from '../db';
import type { AuthContext } from '../middleware/auth';
import type { IncidentTimelineEntry } from '../db/schema';
import {
  OUTSIDE_ACCESS_SUMMARY,
  incidentAccessConditions,
  incidentActionReachCondition,
  incidentDeviceReachCondition,
  incidentFirstReachableDeviceId,
  incidentReferenceError,
  narrowTimeline,
  scopeIncidentsForCaller,
  type TimelineReferenceIndex,
} from './incidentAccess';

const render = (fragment: SQL | undefined) => new PgDialect().sqlToQuery(fragment!);
const siteCaller = { allowedSiteIds: ['site-1'] } as unknown as AuthContext;
const deviceBound = { allowedDeviceIds: ['dev-1'] } as unknown as AuthContext;
const unrestricted = {} as unknown as AuthContext;

// Each test queues the reads it expects; one left unread does not leak into the next.
beforeEach(() => { vi.mocked(db.select).mockReset(); });

const entry = (n: number, metadata?: Record<string, unknown>): IncidentTimelineEntry => ({
  at: `2026-11-01T00:0${n}:00.000Z`, type: 'containment_executed', actor: 'brain', summary: `entry ${n} on dev-2`,
  ...(metadata ? { metadata } : {}),
});

const INDEX: TimelineReferenceIndex = {
  incidentId: 'inc-1',
  actions: new Map([
    ['act-in', { incidentId: 'inc-1', visible: true }],
    ['act-out', { incidentId: 'inc-1', visible: false }],
    ['act-other-incident', { incidentId: 'inc-2', visible: true }],
  ]),
  actionByCommand: new Map([['cmd-in', 'act-in'], ['cmd-out', 'act-out']]),
  episodes: new Map([
    ['iso-out', { actionId: 'act-out', deviceInReach: false }],
    ['iso-in', { actionId: 'act-in', deviceInReach: true }],
    ['iso-unlinked-in', { actionId: null, deviceInReach: true }],
  ]),
};

describe('narrowTimeline', () => {
  it('keeps entries that name nothing device-bound, and entries about an action the caller sees', () => {
    const entries = [entry(0), entry(1, { evidenceType: 'log' }), entry(2, { actionId: 'act-in', commandId: 'cmd-in' })];
    expect(narrowTimeline(entries, INDEX)).toEqual(entries);
  });

  it('reduces an entry about an action the caller does not see to a line with no device and no agent text', () => {
    const out = entry(3, { actionId: 'act-out', commandId: 'cmd-out', error: 'C:\\HOST2\\x.exe' });
    const [reduced] = narrowTimeline([out], INDEX);
    expect(reduced).toEqual({
      at: out.at, type: out.type, actor: out.actor, summary: OUTSIDE_ACCESS_SUMMARY, metadata: { outsideAccess: true },
    });
  });

  it('resolves an isolation entry through its episode, and a command-only entry through its action', () => {
    const kept = [entry(1, { isolationId: 'iso-in' }), entry(2, { isolationId: 'iso-unlinked-in' }), entry(3, { commandId: 'cmd-in' })];
    expect(narrowTimeline(kept, INDEX)).toEqual(kept);
    const reduced = narrowTimeline([entry(4, { isolationId: 'iso-out' }), entry(5, { commandId: 'cmd-out' })], INDEX);
    expect(reduced.map((e) => e.summary)).toEqual([OUTSIDE_ACCESS_SUMMARY, OUTSIDE_ACCESS_SUMMARY]);
  });

  it('reduces an entry whose action, episode or command cannot be found, or belongs to another incident', () => {
    const entries = [
      entry(1, { actionId: 'gone' }), entry(2, { isolationId: 'gone' }), entry(3, { commandId: 'gone' }),
      entry(4, { actionId: 'act-other-incident' }),
    ];
    expect(narrowTimeline(entries, INDEX).every((e) => e.summary === OUTSIDE_ACCESS_SUMMARY)).toBe(true);
  });
});

describe('scopeIncidentsForCaller', () => {
  it('returns the rows untouched, with no read, for a caller restricted on neither axis', async () => {
    const rows = [{ id: 'inc-1', orgId: 'org-1', affectedDevices: ['dev-2'], timeline: [entry(1, { actionId: 'act-out' })] }];
    expect(await scopeIncidentsForCaller(unrestricted, rows)).toBe(rows);
  });

  it('keeps only the related alerts a restricted caller may see, in one read', async () => {
    const ALERT_IN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const ALERT_OUT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const ALERT_OTHER_ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    let where: SQL | undefined;
    const capture = (w: SQL) => { where = w; return Promise.resolve([{ id: ALERT_IN, orgId: 'org-1' }, { id: ALERT_OTHER_ORG, orgId: 'org-2' }]); };
    vi.mocked(db.select).mockImplementationOnce((() => ({
      from: () => ({ where: capture, leftJoin: () => ({ where: capture }) }),
    })) as never);
    const rows = [
      { id: 'inc-1', orgId: 'org-1', affectedDevices: [], timeline: [], relatedAlerts: [ALERT_IN.toUpperCase(), ALERT_OUT, ALERT_OTHER_ORG, 'not-a-uuid'] },
      { id: 'inc-2', orgId: 'org-1', affectedDevices: [], timeline: [], relatedAlerts: [] },
    ];
    const scoped = await scopeIncidentsForCaller(siteCaller, rows);
    expect(scoped.map((row) => row.relatedAlerts)).toEqual([[ALERT_IN.toUpperCase()], []]);
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
    const q = render(where);
    expect(q.params).toContain('site-1');
    expect(q.params).not.toContain('not-a-uuid');
  });

  it('leaves a row with no related alerts field as it is', async () => {
    vi.mocked(db.select).mockClear();
    const rows = [{ id: 'inc-1', orgId: 'org-1', affectedDevices: [], timeline: [] }];
    const [scoped] = await scopeIncidentsForCaller(siteCaller, rows);
    expect(scoped).not.toHaveProperty('relatedAlerts');
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });

  it('keeps only the related alerts the caller may reach', async () => {
    const IN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const OUT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    let where: SQL | undefined;
    vi.mocked(db.select).mockImplementationOnce((() => ({
      from: () => ({ leftJoin: () => ({ where: (w: SQL) => { where = w; return Promise.resolve([{ id: IN, orgId: 'org-1' }]); } }) }),
    })) as never);
    const rows = [{
      id: 'inc-1', orgId: 'org-1', affectedDevices: ['dev-1'], timeline: [],
      relatedAlerts: [IN.toUpperCase(), OUT, 'not-an-id'],
    }];
    const [scoped] = await scopeIncidentsForCaller(deviceBound, rows);
    expect(scoped?.relatedAlerts).toEqual([IN.toUpperCase()]);
    // The alert is placed by its device, which must be on the caller's list
    // (a topology alert is out of reach of a device-bound caller); ids are
    // compared on the key column, lowercased.
    const q = render(where);
    expect(q.params).toEqual(expect.arrayContaining(['dev-1']));
    expect(q.sql).toContain('"alerts"."topology_site_id" is null');
    // Every named alert of the page is bound as ONE uuid[] parameter, so a
    // full page of incidents cannot run past the bind-parameter limit.
    expect(q.sql).toMatch(/"alerts"\."id" = any\(\$\d+::uuid\[\]\)/);
    const idParams = q.params.filter((p) => typeof p === 'string' && p.startsWith('{'));
    expect(idParams).toEqual([`{${IN},${OUT}}`]);
    expect(q.params).not.toContain(IN);
    expect(JSON.stringify(q.params)).not.toContain('not-an-id');
  });
});

describe('incidentReferenceError related alerts', () => {
  const ALERT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const captureAlertCheck = (result: unknown[]) => {
    const seen: { where?: SQL } = {};
    const capture = (w: SQL) => { seen.where = w; return Promise.resolve(result); };
    vi.mocked(db.select).mockImplementationOnce((() => ({
      from: () => ({ where: capture, leftJoin: () => ({ where: capture }) }),
    })) as never);
    return seen;
  };

  it('a site-restricted caller may relate only alerts inside its sites', async () => {
    const seen = captureAlertCheck([]);
    const error = await incidentReferenceError('org-1', siteCaller, { relatedAlerts: [ALERT] });
    expect(error).toMatch(/relatedAlerts/);
    const q = render(seen.where);
    expect(q.params).toEqual(expect.arrayContaining(['org-1', ALERT, 'site-1']));
  });

  it('a device-bound caller may relate only alerts on its devices', async () => {
    const seen = captureAlertCheck([]);
    await incidentReferenceError('org-1', deviceBound, { relatedAlerts: [ALERT] });
    expect(render(seen.where).params).toEqual(expect.arrayContaining(['org-1', ALERT, 'dev-1']));
  });

  it('an unrestricted caller is checked against the organization only', async () => {
    const seen = captureAlertCheck([{ id: ALERT }]);
    expect(await incidentReferenceError('org-1', unrestricted, { relatedAlerts: [ALERT] })).toBeNull();
    expect(render(seen.where).params).toEqual(['org-1', ALERT]);
  });
});

describe('read predicates', () => {
  it('an incident naming no device of its organization is shown to a site-restricted caller on the REST doors', () => {
    const q = render(incidentDeviceReachCondition(siteCaller));
    expect(q.sql).toMatch(/not exists/i);
    expect(q.params).toContain('site-1');
  });

  it('is not shown where the caller asks for device-bound incidents only, nor to a device-bound run', () => {
    for (const q of [
      render(incidentDeviceReachCondition(siteCaller, { deviceLess: 'hidden' })),
      render(incidentDeviceReachCondition(deviceBound)),
    ]) {
      expect(q.sql).not.toMatch(/not exists/i);
      expect(q.sql).not.toContain(`'[]'`);
    }
  });

  it('an older action with no stored device whose command is gone is not placed by the incident device list', () => {
    // The incident's affected devices do not bound where containment ran: an
    // action can target any device of the incident's organization. With
    // neither a stored device nor a command row, the action is unplaced and
    // shown to organization-wide readers only.
    for (const auth of [siteCaller, deviceBound]) {
      const q = render(incidentActionReachCondition(auth));
      expect(q.sql).not.toMatch(/jsonb_array_elements_text/i);
      expect(q.sql).not.toContain('"incidents"');
    }
  });

  it('on create, a related alert must be one a site-restricted caller may reach', async () => {
    let where: SQL | undefined;
    vi.mocked(db.select).mockImplementationOnce((() => ({
      from: () => ({ leftJoin: () => ({ where: (w: SQL) => { where = w; return Promise.resolve([]); } }) }),
    })) as never);
    const error = await incidentReferenceError('org-1', siteCaller, { relatedAlerts: ['ALERT-2'] });
    expect(error).toMatch(/relatedAlerts/);
    const q = render(where);
    expect(q.params).toEqual(expect.arrayContaining(['org-1', 'alert-2', 'site-1']));
  });

  it('an action is placed by the device and site stored with it before any command lookup', () => {
    const q = render(incidentActionReachCondition(siteCaller));
    expect(q.sql).toContain(`->>'siteId'`);
    expect(q.sql).toContain(`->>'deviceId'`);
    expect(q.params).toContain('site-1');
    const bound = render(incidentActionReachCondition(deviceBound));
    expect(bound.params).toContain('dev-1');
  });
});

describe('a caller bound to an exact list of devices', () => {
  // A device row is in reach only when its id is on the list: a device of the
  // caller's site that is not on the list is out of reach, as one of another
  // site is.
  const DEVICE_ROW_ON_LIST = /"devices"\."id" in \(\$\d+\)/g;
  const onList = (q: { sql: string }) => q.sql.match(DEVICE_ROW_ON_LIST)?.length ?? 0;
  const runOnOneDevice = { allowedSiteIds: ['site-1'], allowedDeviceIds: ['dev-1'] } as unknown as AuthContext;

  it('an incident is admitted only through a named device on the list', () => {
    for (const auth of [deviceBound, runOnOneDevice]) {
      const q = render(incidentDeviceReachCondition(auth));
      expect(onList(q)).toBe(1);
      expect(q.params).toContain('dev-1');
    }
    const byId = render(and(...incidentAccessConditions('inc-1', { ...deviceBound, orgCondition: () => undefined } as unknown as AuthContext)));
    expect(onList(byId)).toBe(1);
    expect(byId.params).toContain('dev-1');
  });

  it('the feed names the first named device on the list', () => {
    const q = new PgDialect().sqlToQuery(incidentFirstReachableDeviceId(deviceBound));
    expect(onList(q)).toBe(1);
    expect(q.params).toContain('dev-1');
  });

  it('an action placed through its command is shown only for devices on the list', () => {
    // Stored placement compares the stored device id with the list; the
    // command lookup reads a device row.
    const q = render(incidentActionReachCondition(deviceBound));
    expect(q.sql).toContain(`->>'deviceId'`);
    expect(onList(q)).toBe(1);
  });

  it('on create, a named device must be on the list', async () => {
    let where: SQL | undefined;
    vi.mocked(db.select).mockImplementationOnce((() => ({
      from: () => ({ where: (w: SQL) => { where = w; return Promise.resolve([]); } }),
    })) as never);
    const error = await incidentReferenceError('org-1', deviceBound, { affectedDevices: ['DEV-2'] });
    expect(error).toMatch(/affectedDevices/);
    const q = render(where);
    expect(onList(q)).toBe(2); // the named ids, and the caller's list
    expect(q.params).toEqual(expect.arrayContaining(['org-1', 'dev-2', 'dev-1']));
  });
});

describe('related alerts follow the caller\'s reach', () => {
  const A_IN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const A_OUT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  it('on create, a related alert must be one the caller can reach, not only one of the organization', async () => {
    let where: SQL | undefined;
    vi.mocked(db.select).mockImplementationOnce((() => ({
      from: () => ({ leftJoin: () => ({ where: (w: SQL) => { where = w; return Promise.resolve([]); } }) }),
    })) as never);
    const error = await incidentReferenceError('org-1', siteCaller, { relatedAlerts: [A_OUT.toUpperCase()] });
    expect(error).toMatch(/relatedAlerts/);
    const q = render(where);
    expect(q.params).toEqual(expect.arrayContaining(['org-1', A_OUT, 'site-1']));
  });

  it('a restricted reader receives only the related alert ids in reach', async () => {
    let where: SQL | undefined;
    // The read is not bound to one organization: each returned alert counts
    // only for an incident of its own organization (A_OUT is in reach, but in
    // another organization).
    vi.mocked(db.select).mockImplementationOnce((() => ({
      from: () => ({ leftJoin: () => ({ where: (w: SQL) => { where = w; return Promise.resolve([{ id: A_IN, orgId: 'org-1' }, { id: A_OUT, orgId: 'org-2' }]); } }) }),
    })) as never);
    const rows = [{ id: 'inc-1', orgId: 'org-1', affectedDevices: [], timeline: [], relatedAlerts: [A_IN, A_OUT.toUpperCase()] }];
    const [scoped] = await scopeIncidentsForCaller(siteCaller, rows);
    expect(scoped!.relatedAlerts).toEqual([A_IN]);
    const q = render(where);
    expect(q.params).toEqual(expect.arrayContaining([`{${A_IN},${A_OUT}}`, 'site-1']));
  });

  it('an unrestricted reader receives the stored ids with no read', async () => {
    const rows = [{ id: 'inc-1', orgId: 'org-1', affectedDevices: [], timeline: [], relatedAlerts: [A_IN, A_OUT] }];
    expect(await scopeIncidentsForCaller(unrestricted, rows)).toBe(rows);
  });
});
