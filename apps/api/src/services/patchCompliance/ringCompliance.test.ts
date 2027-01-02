import { describe, expect, it } from 'vitest';
import { deviceRingStanding, summarizeRingCompliance, type DeviceRingFacts, type GroupStanding } from './ringCompliance';

let next = 0;
const facts = (os: GroupStanding, thirdParty: GroupStanding, over: Partial<DeviceRingFacts> = {}): DeviceRingFacts => ({
  deviceId: `device-${next++}`, pendingReboot: false, judged: true, ringId: 'ring', os, thirdParty,
  osDueAt: null, thirdPartyDueAt: null, osAwaiting: 0, thirdPartyAwaiting: 0, exceptions: { os: {}, third_party: {} },
  ...over,
});
/** A device without a row: the join gives nulls, and the CASE its ELSE. */
const notJudged = () => facts('up-to-date', 'up-to-date', {
  judged: false, ringId: null, osAwaiting: null, thirdPartyAwaiting: null, exceptions: null,
});
const noRing = () => facts('not-covered', 'not-covered', { ringId: null });

describe('deviceRingStanding', () => {
  it.each<[GroupStanding, GroupStanding, string]>([
    ['up-to-date', 'up-to-date', 'up-to-date'],
    ['up-to-date', 'within-deadline', 'within-deadline'],
    ['overdue', 'within-deadline', 'overdue'],
    ['overdue', 'no-recent-data', 'no-recent-data'],
    ['not-covered', 'overdue', 'overdue'],
    ['up-to-date', 'never-scanned', 'up-to-date'],
  ])('%s and %s: %s, the worst of the measured groups', (os, thirdParty, state) => {
    expect(deviceRingStanding(facts(os, thirdParty))).toMatchObject({ state, notMeasuredReason: null });
  });

  it('is not measured with one reason: no ring, then no covered group, then no scan', () => {
    expect(deviceRingStanding(noRing())).toMatchObject({ state: 'not-measured', notMeasuredReason: 'noUsableRing' });
    expect(deviceRingStanding(facts('not-covered', 'not-covered'))).toMatchObject({ state: 'not-measured', notMeasuredReason: 'notCovered' });
    // The default policy covers the OS only: what this device lacks is a scan.
    expect(deviceRingStanding(facts('never-scanned', 'not-covered'))).toMatchObject({ state: 'not-measured', notMeasuredReason: 'neverScanned' });
  });

  it('is being calculated until it is judged', () => {
    expect(deviceRingStanding(notJudged())).toEqual({ state: 'calculating', notMeasuredReason: null, dueAt: null, awaiting: 0 });
  });

  it('gives the earliest due date of both groups and adds up what awaits a decision', () => {
    const [early, late] = [new Date('2026-01-01T00:00:00Z'), new Date('2026-02-01T00:00:00Z')];
    expect(deviceRingStanding(facts('overdue', 'overdue', { osDueAt: late, thirdPartyDueAt: early, osAwaiting: 2, thirdPartyAwaiting: 3 })))
      .toMatchObject({ dueAt: early, awaiting: 5 });
    expect(deviceRingStanding(facts('overdue', 'up-to-date', { osDueAt: late })).dueAt).toEqual(late);
  });
});

describe('summarizeRingCompliance', () => {
  it('counts each device once and measures over the measured ones', () => {
    const summary = summarizeRingCompliance([
      facts('up-to-date', 'not-covered', { pendingReboot: true }),
      facts('within-deadline', 'up-to-date', { osAwaiting: 2, exceptions: { os: { held_by_deferral: 1 }, third_party: { held_by_deferral: 2 } } }),
      facts('up-to-date', 'overdue', { thirdPartyAwaiting: 1, exceptions: { os: {}, third_party: { explicitly_declined: 1 } } }),
      facts('no-recent-data', 'never-scanned'),
      facts('never-scanned', 'not-covered'),
      noRing(),
      notJudged(),
    ]);
    expect(summary).toEqual({
      devices: { total: 7, upToDate: 1, withinDeadline: 1, overdue: 1, noRecentData: 1, notMeasured: 2, calculating: 1 },
      notMeasuredReasons: { noUsableRing: 1, notCovered: 0, neverScanned: 1 },
      percent: 50,
      os: { percent: 75, measured: 4, notMeasured: 2 },
      thirdParty: { percent: 50, measured: 2, notMeasured: 4 },
      awaitingDecision: { patches: 3, devices: 2 },
      exceptions: { held_by_deferral: 3, explicitly_declined: 1 },
      pendingReboot: 1,
    });
  });

  it('rounds down: 100 is every measured device', () => {
    const rows = [...Array.from({ length: 299 }, () => facts('up-to-date', 'not-covered')), facts('overdue', 'not-covered')];
    expect(summarizeRingCompliance(rows)).toMatchObject({ percent: 99, os: { percent: 99 } });
    expect(summarizeRingCompliance(rows.slice(0, 299)).percent).toBe(100);
  });

  it('has no percentage without a measured device', () => {
    expect(summarizeRingCompliance([noRing(), notJudged()])).toMatchObject({
      percent: null, os: { percent: null, measured: 0, notMeasured: 1 }, thirdParty: { percent: null },
    });
    expect(summarizeRingCompliance([])).toMatchObject({ devices: { total: 0 }, percent: null });
  });
});
