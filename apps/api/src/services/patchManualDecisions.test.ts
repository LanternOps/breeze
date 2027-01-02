import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: {} }));
vi.mock('../db/schema', () => ({ patchApprovals: {} }));

import { endedDeferrals, listedApprovals, resolveLatestManualDecisions, type ManualDecisionRow } from './patchManualDecisions';

const P = 'patch-1';
const RING = 'ring-a';
const OTHER = 'ring-b';
const row = (status: string, ringId: string | null, day: number | null): ManualDecisionRow => ({
  patchId: P,
  status,
  ringId,
  updatedAt: day === null ? null : new Date(Date.UTC(2026, 9, day)),
});

describe('resolveLatestManualDecisions', () => {
  it('a blanket approval alone approves', () => {
    const r = resolveLatestManualDecisions([row('approved', null, 1)], 'any');
    expect([...r.approved]).toEqual([P]);
    expect(r.declined.size).toBe(0);
  });

  it('a newer ring decline beats an older blanket approval (ring-agnostic)', () => {
    const r = resolveLatestManualDecisions([row('approved', null, 1), row('rejected', RING, 2)], 'any');
    expect(r.approved.size).toBe(0);
    expect([...r.declined]).toEqual([P]);
  });

  it('a newer approval re-approves over an older decline', () => {
    const r = resolveLatestManualDecisions([row('rejected', RING, 1), row('approved', null, 2)], 'any');
    expect([...r.approved]).toEqual([P]);
  });

  it('a tie resolves to the decline, as does a missing timestamp', () => {
    expect(resolveLatestManualDecisions([row('approved', null, 1), row('rejected', RING, 1)], 'any').declined.has(P)).toBe(true);
    expect(resolveLatestManualDecisions([row('approved', null, null), row('rejected', RING, null)], 'any').declined.has(P)).toBe(true);
  });

  it("'any' is latest-wins across rings: a newer approval supersedes an older ring decline", () => {
    const r = resolveLatestManualDecisions([row('rejected', RING, 1), row('approved', OTHER, 2)], 'any');
    expect(r.approved.has(P)).toBe(true);
  });

  it('a ring scope ignores other rings but keeps partner-wide rows', () => {
    const rows = [row('approved', null, 1), row('rejected', OTHER, 2)];
    expect(resolveLatestManualDecisions(rows, { ringId: RING }).approved.has(P)).toBe(true);
    expect(resolveLatestManualDecisions(rows, { ringId: OTHER }).declined.has(P)).toBe(true);
  });

  describe('deferrals', () => {
    const NOW = new Date(Date.UTC(2026, 9, 10));
    const later = new Date(Date.UTC(2026, 9, 20));
    const past = new Date(Date.UTC(2026, 9, 9));
    const deferred = (ringId: string | null, day: number, deferUntil: Date | string | null): ManualDecisionRow =>
      ({ ...row('deferred', ringId, day), deferUntil });

    it('a deferral of the ring waits until its date and beats an older partner-wide approval', () => {
      const r = resolveLatestManualDecisions([row('approved', null, 1), deferred(RING, 2, later)], { ringId: RING }, NOW);
      expect(r.approved.size + r.declined.size).toBe(0);
      expect(r.deferred.get(P)).toEqual(later);
    });

    it('a partner-wide deferral applies to every ring; another ring keeps its own', () => {
      expect(resolveLatestManualDecisions([deferred(null, 2, later)], { ringId: RING }, NOW).deferred.has(P)).toBe(true);
      expect(resolveLatestManualDecisions([deferred(OTHER, 2, later)], { ringId: RING }, NOW).deferred.has(P)).toBe(false);
    });

    it('counts for nothing once its date has come: the decision before it stands again', () => {
      const gone = resolveLatestManualDecisions([deferred(RING, 2, past)], { ringId: RING }, NOW);
      expect(gone.approved.size + gone.declined.size + gone.deferred.size).toBe(0);
      expect(resolveLatestManualDecisions([deferred(RING, 2, NOW)], { ringId: RING }, NOW).deferred.size).toBe(0);
      expect(resolveLatestManualDecisions([row('rejected', null, 1), deferred(RING, 2, past)], { ringId: RING }, NOW).declined.has(P)).toBe(true);
    });

    it('without a date (older rows) it waits until somebody decides', () => {
      const r = resolveLatestManualDecisions([deferred(RING, 2, null)], { ringId: RING }, NOW);
      expect(r.deferred.has(P)).toBe(true);
      expect(r.deferred.get(P)).toBeNull();
    });

    it('a newer approval or decline replaces it; a tie goes to the decline, then the deferral', () => {
      expect(resolveLatestManualDecisions([deferred(RING, 2, later), row('approved', null, 3)], { ringId: RING }, NOW).approved.has(P)).toBe(true);
      expect(resolveLatestManualDecisions([deferred(RING, 2, later), row('rejected', null, 3)], { ringId: RING }, NOW).declined.has(P)).toBe(true);
      expect(resolveLatestManualDecisions([deferred(RING, 2, later), row('approved', null, 2)], { ringId: RING }, NOW).deferred.has(P)).toBe(true);
      expect(resolveLatestManualDecisions([deferred(RING, 2, later), row('rejected', null, 2)], { ringId: RING }, NOW).declined.has(P)).toBe(true);
    });

    it("a technician's install ('any') still needs an approval and is not stopped by a deferral", () => {
      expect(resolveLatestManualDecisions([deferred(null, 2, later)], 'any', NOW).approved.size).toBe(0);
      const r = resolveLatestManualDecisions([row('approved', OTHER, 1), deferred(RING, 2, later)], 'any', NOW);
      expect(r.approved.has(P)).toBe(true);
      expect(r.deferred.size).toBe(0);
    });
  });

  it('ignores statuses other than approved/rejected/deferred', () => {
    const r = resolveLatestManualDecisions([row('pending', null, 5)], 'any');
    expect(r.approved.size + r.declined.size).toBe(0);
  });
});

describe('listedApprovals', () => {
  const NOW = new Date(Date.UTC(2026, 9, 10));
  const deferred = (ringId: string | null, day: number, until: number | null): ManualDecisionRow => ({
    ...row('deferred', ringId, day), deferUntil: until === null ? null : new Date(Date.UTC(2026, 9, until)),
  });
  const shown = (rows: ManualDecisionRow[]) => listedApprovals(rows, NOW).get(P);

  it("a ring's deferral does not stand for all rings beside another decision", () => {
    expect(shown([row('approved', null, 1), deferred(RING, 2, 20)])).toEqual({ status: 'approved', deferUntil: null });
    expect(shown([deferred(RING, 2, 20), row('rejected', OTHER, 1)])).toEqual({ status: 'rejected', deferUntil: null });
  });

  it('a deferral for all rings does, and a ring deferral does when nothing else was decided', () => {
    const until = new Date(Date.UTC(2026, 9, 20)).toISOString();
    expect(shown([row('approved', RING, 1), deferred(null, 2, 20)])).toEqual({ status: 'deferred', deferUntil: until });
    expect(shown([deferred(RING, 2, 20)])).toEqual({ status: 'deferred', deferUntil: until });
  });

  it('a tie goes to the decline, then the deferral, whatever the order of the rows', () => {
    const [no, wait, yes] = [row('rejected', null, 2), deferred(null, 2, 20), row('approved', null, 2)];
    for (const rows of [[no, wait, yes], [yes, wait, no]]) expect(shown(rows)?.status).toBe('rejected');
    for (const rows of [[wait, yes], [yes, wait]]) expect(shown(rows)?.status).toBe('deferred');
  });
});

describe('endedDeferrals', () => {
  const now = new Date('2026-06-30T00:00:00Z');
  const day = (n: number) => new Date(Date.UTC(2026, 5, n));
  const at = (status: string, updatedAt: Date, deferUntil: Date | null = null, ringId: string | null = null): ManualDecisionRow =>
    ({ patchId: 'p', status, ringId, updatedAt, deferUntil });
  const end = (...rows: ManualDecisionRow[]) => endedDeferrals(rows, 'ring', now).get('p');

  it('is the chosen date once it has come', () => {
    expect(end(at('deferred', day(1), day(10)))).toEqual(day(10));
    expect(end(at('deferred', day(1), new Date('2026-07-10T00:00:00Z')))).toBeUndefined();
    expect(end(at('deferred', day(1)))).toBeUndefined();
  });

  it('is the date that an approval kept when it replaced the deferral', () => {
    expect(end(at('approved', day(5), day(5)))).toEqual(day(5));
    expect(end(at('approved', day(5)))).toBeUndefined();
    expect(end(at('rejected', day(5), day(5)))).toBeUndefined();
  });

  it('is the approval of the other scope when that came before the date, or when there is none', () => {
    expect(end(at('deferred', day(1), day(20), 'ring'), at('approved', day(8)))).toEqual(day(8));
    expect(end(at('deferred', day(1), null, 'ring'), at('approved', day(8)))).toEqual(day(8));
    // Later than the date, or older than the deferral: the date stands.
    expect(end(at('deferred', day(1), day(5), 'ring'), at('approved', day(8)))).toEqual(day(5));
    expect(end(at('deferred', day(4), day(20), 'ring'), at('approved', day(2)))).toEqual(day(20));
  });

  it('is the latest one, and never another ring\'s', () => {
    expect(end(at('deferred', day(1), day(5), 'ring'), at('deferred', day(1), day(9)))).toEqual(day(9));
    expect(end(at('deferred', day(1), day(9), 'other'))).toBeUndefined();
  });
});
