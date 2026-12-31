import { describe, expect, it } from 'vitest';
import {
  countPatchJobResults, listedPatchJobResults, matchesPatchJobResult, sortPatchJobResults, type PatchJobResultFacts,
} from './patchJobResultRows';

const DONE = new Date('2026-09-01T10:00:00.000Z');
const after = (minutes: number) => new Date(DONE.getTime() + minutes * 60_000);
const row = (id: string, over: Partial<PatchJobResultFacts> = {}): PatchJobResultFacts => ({
  id, deviceId: `dev-${id}`, deviceHostname: `HOST-${id}`, deviceDisplayName: null, patchId: `patch-${id}`, patchTitle: `Update ${id}`, status: 'completed',
  startedAt: null, completedAt: DONE, createdAt: DONE, hasError: false, rebootRequired: false, rebootedAt: null, restartedAt: null, restartHoldReason: null, ...over,
});
const states = (rows: PatchJobResultFacts[]) => listedPatchJobResults(rows).map(({ id, state }) => [id, state]);

describe('what a result of a patch job says', () => {
  it.each([
    [{ rebootRequired: true }, 'restartNeeded'],
    [{ rebootRequired: true, restartedAt: after(20) }, 'completed'],
    // An update that was never installed does not wait for a restart.
    [{ rebootRequired: true, status: 'failed' }, 'failed'],
    [{ rebootRequired: true, status: 'skipped' }, 'skipped'],
    [{ status: 'queued' }, 'queued'],
    [{ status: 'later_status' }, 'other'],
  ] as [Partial<PatchJobResultFacts>, string][])('%o reads %s', (over, state) => {
    expect(states([row('a', over)])).toEqual([['a', state]]);
  });

  it('a summary row is a result of its own when it says more than the held restart', () => {
    const summary = { deviceId: 'dev-a', patchId: null, restartHoldReason: 'bitlocker_suspend_failed' };
    expect(states([row('a'), row('hold', summary)])).toEqual([['a', 'completed']]);
    expect(states([row('a'), row('hold', { ...summary, hasError: true })])).toEqual([['a', 'completed'], ['hold', 'completed']]);
    expect(states([row('hold', summary)])).toEqual([['hold', 'restartHeld']]);
  });

  it('each count is what its filter finds', () => {
    const listed = listedPatchJobResults([row('a', { status: 'failed' }), row('h', { deviceId: 'dev-a', patchId: null, restartHoldReason: 'x' }), row('b')]);
    const counts = countPatchJobResults(listed);
    expect(counts).toMatchObject({ total: 2, failed: 1, restartHeld: 1, completed: 1 });
    for (const state of ['failed', 'restartHeld', 'completed', 'skipped'] as const) {
      expect(listed.filter((r) => matchesPatchJobResult(r, { states: [state] }))).toHaveLength(counts[state]);
    }
  });
});

describe('the order of the results', () => {
  const listed = listedPatchJobResults([
    row('10', { completedAt: null }), row('9', { completedAt: after(1) }), row('x', { deviceDisplayName: 'alpha', status: 'failed', completedAt: after(2) }),
  ]);
  const order = (...args: ['device' | 'status' | 'completed', 'asc' | 'desc']) => sortPatchJobResults(listed, ...args).map((r) => r.id);

  it('is by the name shown, with numbers as numbers', () => {
    expect(order('device', 'asc')).toEqual(['x', '9', '10']);
    expect(order('device', 'desc')).toEqual(['10', '9', 'x']);
  });
  it('puts the failed ones first by status, and equal ones as they came', () => expect(order('status', 'asc')).toEqual(['x', '10', '9']));
  it('leaves a result without the time last in both directions', () => {
    expect(order('completed', 'asc')).toEqual(['9', 'x', '10']);
    expect(order('completed', 'desc')).toEqual(['x', '9', '10']);
  });
});
