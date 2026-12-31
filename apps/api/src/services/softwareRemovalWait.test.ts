import { describe, expect, it } from 'vitest';
import type { SoftwarePolicyViolation } from '../db/schema';
import { cameDueSince, dueForRemoval, earliestWaitStart, forceAfterPass, removalDueAt } from './softwareRemovalWait';

const NOW = new Date('2027-03-10T12:00:00.000Z');
const HOUR = 3_600_000;
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR);

type Times = { detected?: string; since?: string; waitsSince?: string; rule?: boolean };
function finding(name: string, { detected = hoursAgo(100).toISOString(), since, waitsSince, rule = true }: Times = {}): SoftwarePolicyViolation {
  return {
    type: 'unauthorized',
    severity: 'critical',
    software: { name, version: '1.0', vendor: null, catalogId: null },
    ...(rule ? { rule: { name, list: 'software' as const, ...(since === undefined ? {} : { since }) } } : {}),
    detectedAt: detected,
    ...(waitsSince === undefined ? {} : { waitsSince }),
  };
}
const dueAfter = (start: Date, hours = 24) => new Date(start.getTime() + hours * HOUR);
const wait = (inForceSince: Date | null = null, gracePeriodHours = 24) => ({ gracePeriodHours, inForceSince });

describe('removalDueAt: the latest start counts', () => {
  it('the start of the rule', () => {
    expect(removalDueAt(finding('App', { since: hoursAgo(5).toISOString() }), wait(hoursAgo(50)), NOW)).toEqual(dueAfter(hoursAgo(5)));
  });

  it('the finding', () => {
    const app = finding('App', { detected: hoursAgo(3).toISOString(), since: hoursAgo(50).toISOString() });
    expect(removalDueAt(app, wait(hoursAgo(90)), NOW)).toEqual(dueAfter(hoursAgo(3)));
  });

  it('the moment the policy came into force', () => {
    expect(removalDueAt(finding('App', { since: hoursAgo(50).toISOString() }), wait(hoursAgo(2)), NOW)).toEqual(dueAfter(hoursAgo(2)));
  });

  it('the start of a newer denial that was taken away', () => {
    const app = finding('App', { since: hoursAgo(50).toISOString(), waitsSince: hoursAgo(4).toISOString() });
    expect(removalDueAt(app, wait(hoursAgo(90)), NOW)).toEqual(dueAfter(hoursAgo(4)));
  });

  it('a rule without since is not counted', () => {
    expect(removalDueAt(finding('App'), wait(hoursAgo(30)), NOW)).toEqual(dueAfter(hoursAgo(30)));
  });

  it('a finding without a rule waits from the other two', () => {
    expect(removalDueAt(finding('App', { rule: false }), wait(hoursAgo(30)), NOW)).toEqual(dueAfter(hoursAgo(30)));
    expect(removalDueAt(finding('App', { rule: false }), wait(), NOW)).toEqual(dueAfter(hoursAgo(100)));
  });

  it('inForceSince null is not counted', () => {
    expect(removalDueAt(finding('App'), wait(null), NOW)).toEqual(dueAfter(hoursAgo(100)));
  });

  it.each<[string, Times]>([
    ['since', { since: 'soon' }],
    ['detectedAt', { detected: 'never' }],
    ['waitsSince', { waitsSince: '???' }],
  ])('a damaged time counts as now: %s', (_what, times) => {
    expect(removalDueAt(finding('App', times), wait(), NOW)).toEqual(dueAfter(NOW));
  });

  it('a missing or damaged finding time and a damaged force time count as now', () => {
    const app = { ...finding('App'), detectedAt: undefined as unknown as string };
    expect(removalDueAt(app, wait(), NOW)).toEqual(dueAfter(NOW));
    expect(removalDueAt(finding('App'), wait(new Date('x')), NOW)).toEqual(dueAfter(NOW));
  });

  it('a time ahead of this server\'s clock counts as now', () => {
    expect(removalDueAt(finding('App', { since: hoursAgo(-1).toISOString() }), wait(), NOW)).toEqual(dueAfter(NOW));
  });
});

describe('dueForRemoval', () => {
  it('returns only the titles whose own wait is over, in their order', () => {
    const titles = [
      finding('Old denial', { since: hoursAgo(30).toISOString() }),
      finding('New denial', { since: hoursAgo(1).toISOString() }),
      finding('Unnamed', { rule: false }),
    ];
    expect(dueForRemoval(titles, wait(), NOW).map((title) => title.software!.name)).toEqual(['Old denial', 'Unnamed']);
  });

  it('is due at the end of the wait, not a moment before', () => {
    const app = finding('App', { since: hoursAgo(24).toISOString() });
    expect(dueForRemoval([app], wait(), NOW)).toEqual([app]);
    expect(dueForRemoval([app], wait(), new Date(NOW.getTime() - 1))).toEqual([]);
  });

  it('with no waiting time everything is due, also a finding of this very moment', () => {
    const titles = [
      finding('Found while the pass ran', { detected: new Date(NOW.getTime() + 5).toISOString() }),
      finding('Damaged', { since: 'soon' }),
    ];
    expect(dueForRemoval(titles, wait(new Date(NOW.getTime() + 5), 0), NOW)).toEqual(titles);
  });

  it('is never earlier than the rule from before: the wait counted from the finding', () => {
    const starts = [undefined, 'damaged', ...[-2, 0, 1, 23, 24, 25, 400].map((hours) => hoursAgo(hours).toISOString())];
    for (const grace of [0, 1, 24]) {
      for (const detected of [0, 1, 23, 24, 25, 400]) {
        for (const since of starts) for (const force of [null, hoursAgo(1), hoursAgo(24), hoursAgo(400)]) {
          const app = finding('App', { detected: hoursAgo(detected).toISOString(), since });
          if (dueForRemoval([app], wait(force, grace), NOW).length > 0) expect(detected).toBeGreaterThanOrEqual(grace);
        }
      }
    }
  });
});

describe('earliestWaitStart', () => {
  it('is the start of the earliest wait among the titles, each counted from its latest start', () => {
    const titles = [
      finding('New denial', { since: hoursAgo(1).toISOString() }),
      finding('Old denial', { since: hoursAgo(30).toISOString() }),
    ];
    expect(earliestWaitStart(titles, null, NOW)).toEqual(hoursAgo(30));
    expect(earliestWaitStart(titles, hoursAgo(5), NOW)).toEqual(hoursAgo(5));
    expect(earliestWaitStart([], hoursAgo(5), NOW)).toBeNull();
  });
});

describe('forceAfterPass', () => {
  const decidedAt = hoursAgo(1);
  it('a device without a row comes into force with this pass', () => {
    expect(forceAfterPass(undefined, decidedAt)).toEqual({ inForce: true, since: decidedAt });
  });
  it('one in force keeps its start, also one that is not known', () => {
    expect(forceAfterPass({ inForceSince: hoursAgo(9), outOfForceAt: null }, decidedAt)).toEqual({ inForce: true, since: hoursAgo(9) });
    expect(forceAfterPass({ inForceSince: null, outOfForceAt: null }, decidedAt)).toEqual({ inForce: true, since: null });
  });
  it('one that was out of force starts again', () => {
    expect(forceAfterPass({ inForceSince: hoursAgo(9), outOfForceAt: hoursAgo(2) }, decidedAt)).toEqual({ inForce: true, since: decidedAt });
  });
  it('a mark as new as the pass, or newer, stands', () => {
    for (const outOfForceAt of [decidedAt, NOW]) {
      expect(forceAfterPass({ inForceSince: hoursAgo(9), outOfForceAt }, decidedAt).inForce).toBe(false);
    }
  });
});

describe('cameDueSince', () => {
  const app = finding('App', { since: hoursAgo(30).toISOString() }); // due 6 hours ago
  it('is true for a title that came due after the last attempt', () => {
    expect(cameDueSince([app], wait(), hoursAgo(7), 100, NOW)).toBe(true);
    expect(cameDueSince([finding('Old'), app], wait(), hoursAgo(7), 100, NOW)).toBe(true);
  });
  it('is false for one that was due then, that came due too long ago, or without an attempt or a waiting time', () => {
    expect(cameDueSince([app], wait(), hoursAgo(6), 100, NOW)).toBe(false);
    expect(cameDueSince([app], wait(), hoursAgo(7), 5, NOW)).toBe(false);
    expect(cameDueSince([app], wait(), null, 100, NOW)).toBe(false);
    expect(cameDueSince([app], wait(null, 0), hoursAgo(31), 100, NOW)).toBe(false);
    expect(cameDueSince([], wait(), hoursAgo(7), 100, NOW)).toBe(false);
  });
});
