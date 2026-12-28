import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubjectEvidence } from '../../alertConditions/types';

const mocks = vi.hoisted(() => ({
  openRows: [] as Array<{ id: string; subjectKey: string | null; context: unknown }>,
  updates: [] as Array<{ set: Record<string, unknown> }>,
  updatedIds: [] as string[],
}));

vi.mock('../../../db', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => mocks.openRows }) }),
    update: () => ({
      set: (set: Record<string, unknown>) => {
        mocks.updates.push({ set });
        return { where: () => ({ returning: async () => mocks.updatedIds.map((id) => ({ id })) }) };
      },
    }),
  },
}));
vi.mock('../../alertService', () => ({ RESOLVABLE_ALERT_STATUSES: ['active', 'acknowledged', 'suppressed'] }));

import { diskRunwayMessageRefresh, refreshOpenDiskRunwayAlertMessages } from './messageRefresh';

const TEMPLATE =
  '{{ruleName}}: as of {{computedFor}}, {{mountPoint}} on {{deviceName}} is projected to fill around {{projectedFullOn}} (alert window {{withinDays}} days)';

/** What the alert's context recorded when it opened on 2027-03-01. */
const OPENED = {
  source: 'disk_runway', subjectKey: 'd:', mountPoint: 'D:', deviceName: 'SRV-FILE01', ruleName: 'Disk runway',
  withinDays: 30, computedFor: '2027-03-01', projectedFullOn: '2027-03-22', daysUntilFull: 21,
  _subjectDispatch: { eventId: 'staged' },
};

function subject(status: SubjectEvidence['status'], forecast: { computedFor: string | null; projectedFullOn: string | null }): SubjectEvidence {
  return {
    subjectKey: 'd:', status, description: 'x',
    context: { source: 'disk_runway', subjectKey: 'd:', mountPoint: 'D:', withinDays: 30, ...forecast },
  };
}

const MOVED = { computedFor: '2027-03-08', projectedFullOn: '2027-03-25' };

describe('diskRunwayMessageRefresh (#13177)', () => {
  it('a firing volume whose forecast moved refreshes to the stored values', () => {
    expect(diskRunwayMessageRefresh(subject('breaching', MOVED), OPENED)).toEqual(MOVED);
  });

  it('a holding volume with a projected date refreshes', () => {
    expect(diskRunwayMessageRefresh(subject('unknown', MOVED), OPENED)).toEqual(MOVED);
  });

  it('only the computed day moved: still a refresh', () => {
    const moved = { computedFor: '2027-03-02', projectedFullOn: OPENED.projectedFullOn };
    expect(diskRunwayMessageRefresh(subject('breaching', moved), OPENED)).toEqual(moved);
  });

  it('only the projected date moved: still a refresh', () => {
    const moved = { computedFor: OPENED.computedFor, projectedFullOn: '2027-03-20' };
    expect(diskRunwayMessageRefresh(subject('unknown', moved), OPENED)).toEqual(moved);
  });

  it('an unchanged forecast writes nothing', () => {
    const same = { computedFor: OPENED.computedFor, projectedFullOn: OPENED.projectedFullOn };
    expect(diskRunwayMessageRefresh(subject('breaching', same), OPENED)).toBeNull();
    expect(diskRunwayMessageRefresh(subject('unknown', same), OPENED)).toBeNull();
  });

  it('a holding volume with no projected date leaves the text alone', () => {
    expect(diskRunwayMessageRefresh(subject('unknown', { computedFor: '2027-03-08', projectedFullOn: null }), OPENED)).toBeNull();
  });

  it('a recovered volume leaves the text alone (recovery owns it)', () => {
    expect(diskRunwayMessageRefresh(subject('recovered', MOVED), OPENED)).toBeNull();
  });

  it('an alert that is not a disk_runway alert, or has no context, is left alone', () => {
    expect(diskRunwayMessageRefresh(subject('breaching', MOVED), { ...OPENED, source: 'hardware_health' })).toBeNull();
    expect(diskRunwayMessageRefresh(subject('breaching', MOVED), null)).toBeNull();
  });
});

describe('refreshOpenDiskRunwayAlertMessages (#13177)', () => {
  beforeEach(() => {
    mocks.openRows = [];
    mocks.updates = [];
    mocks.updatedIds = [];
  });

  const run = (subjects: SubjectEvidence[]) =>
    refreshOpenDiskRunwayAlertMessages({ ruleId: 'rule-1', deviceId: 'device-1', messageTemplate: TEMPLATE, subjects });

  it('rewrites the message of an open alert whose forecast moved, from the template and the alert context', async () => {
    mocks.openRows = [{ id: 'alert-1', subjectKey: 'd:', context: OPENED }];
    mocks.updatedIds = ['alert-1'];

    expect(await run([subject('breaching', MOVED)])).toEqual(['alert-1']);
    expect(mocks.updates).toHaveLength(1);
    const set = mocks.updates[0]!.set;
    expect(set.message).toBe('Disk runway: as of 2027-03-08, D: on SRV-FILE01 is projected to fill around 2027-03-25 (alert window 30 days)');
    // Text only: the context is merged in SQL (never rewritten whole), and nothing else is set.
    expect(Object.keys(set).sort()).toEqual(['context', 'message']);
  });

  it('writes nothing when the forecast is unchanged', async () => {
    mocks.openRows = [{ id: 'alert-1', subjectKey: 'd:', context: OPENED }];
    const same = { computedFor: OPENED.computedFor, projectedFullOn: OPENED.projectedFullOn };
    expect(await run([subject('breaching', same)])).toEqual([]);
    expect(mocks.updates).toEqual([]);
  });

  it('writes nothing for a volume with no subject this pass, or one that holds without a date', async () => {
    mocks.openRows = [
      { id: 'alert-1', subjectKey: 'd:', context: OPENED },
      { id: 'alert-2', subjectKey: 'e:', context: { ...OPENED, subjectKey: 'e:' } },
    ];
    expect(await run([subject('unknown', { computedFor: '2027-03-08', projectedFullOn: null })])).toEqual([]);
    expect(mocks.updates).toEqual([]);
  });

  it('reads nothing when no subject could refresh', async () => {
    mocks.openRows = [{ id: 'alert-1', subjectKey: 'd:', context: OPENED }];
    expect(await run([subject('recovered', MOVED)])).toEqual([]);
    expect(mocks.updates).toEqual([]);
  });

  it('a lost compare (the row changed under it) reports no refresh', async () => {
    mocks.openRows = [{ id: 'alert-1', subjectKey: 'd:', context: OPENED }];
    mocks.updatedIds = [];
    expect(await run([subject('breaching', MOVED)])).toEqual([]);
    expect(mocks.updates).toHaveLength(1);
  });
});
