import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { commandAcceptsAgentResult } from './commandResultAcceptance';
import {
  attemptOf, closedAfterSending, effectOfAnswer, isPolicyWindowInstall, policyWindowRowOf, returnRowToWaiting,
  rowOfCommandCondition, wasSentOnce, type LockedInstallRow,
} from './softwareDeploymentWaiting';

const NOW = new Date('2027-01-10T02:00:00Z');
const LATER = new Date('2027-02-10T02:00:00Z');
const DEPLOYMENT = '11111111-1111-4111-8111-111111111111';
const row = (over: Partial<LockedInstallRow> = {}): LockedInstallRow => ({
  id: 'row', status: 'pending', retryCount: 2, deviceCommandId: 'command-3', windowNextCheckAt: null,
  windowWaitUntil: LATER, cancelRequestedAt: null, ...over,
});

describe('effectOfAnswer', () => {
  const current = { id: 'command-3', attempt: 2 };
  const earlier = { id: 'command-2', attempt: 1 };
  const waiting = { windowNextCheckAt: NOW };

  it.each([
    // success: this attempt or an earlier one, whatever the row is, unless it is completed
    ['success', current, {}, 'complete'],
    ['success', current, waiting, 'complete'],
    ['success', current, { status: 'failed' }, 'complete'],
    ['success', current, { status: 'cancelled' }, 'complete'],
    ['success', current, { status: 'completed' }, 'none'],
    ['success', earlier, {}, 'complete'],
    ['success', earlier, waiting, 'complete'],
    ['success', earlier, { status: 'failed' }, 'complete'],
    ['success', earlier, { status: 'cancelled' }, 'complete'],
    ['success', earlier, { status: 'completed' }, 'none'],
    ['success', { id: 'command-4', attempt: 3 }, {}, 'none'],
    // the rest: only this attempt, while it is open
    ['failure', current, {}, 'fail'],
    ['window_passed', current, {}, 'return'],
    ...(['failure', 'window_passed'] as const).flatMap((answer) => [
      [answer, current, waiting, 'none'],
      [answer, current, { status: 'failed' }, 'none'],
      [answer, current, { status: 'cancelled' }, 'none'],
      [answer, current, { status: 'completed' }, 'none'],
      [answer, earlier, {}, 'none'],
      [answer, earlier, waiting, 'none'],
      // The number fits, the command does not, and the other way round.
      [answer, { id: 'command-2', attempt: 2 }, {}, 'none'],
      [answer, { id: 'command-3', attempt: 1 }, {}, 'none'],
      [answer, current, { deviceCommandId: null }, 'none'],
    ] as const),
  ] as const)('%s of %o, the row %o: %s', (answer, command, over, effect) => {
    expect(effectOfAnswer(row(over), command, answer)).toBe(effect);
  });
});

describe('returnRowToWaiting', () => {
  function writer(written: unknown[]) {
    const set = vi.fn(() => ({ where: () => ({ returning: async () => written }) }));
    return { set, tx: { update: () => ({ set }), select: vi.fn() } as never };
  }

  it.each([
    ['another schedule', { windowWaitUntil: null }, 'command-3'],
    ['a row that waits', { windowNextCheckAt: NOW }, 'command-3'],
    ['a row that has ended', { status: 'failed' }, 'command-3'],
    ['another command', {}, 'command-2'],
  ])('%s: not_current, nothing is written', async (_name, over, commandId) => {
    const { tx, set } = writer([{ id: 'row' }]);
    expect(await returnRowToWaiting(tx, { row: row(over), commandId, now: NOW })).toBe('not_current');
    expect(set).not.toHaveBeenCalled();
  });

  it('says not_current when the guarded write finds no row', async () => {
    expect(await returnRowToWaiting(writer([]).tx, { row: row(), commandId: 'command-3', now: NOW })).toBe('not_current');
  });

  it('writes only the next check and the attempt number', async () => {
    const { tx, set } = writer([{ id: 'row' }]);
    expect(await returnRowToWaiting(tx, { row: row(), commandId: 'command-3', now: NOW })).toBe('waiting');
    expect(set).toHaveBeenCalledWith({ windowNextCheckAt: NOW, retryCount: 3 });
  });
});

describe('the row a command may end', () => {
  const sqlOf = (type: string, payload: unknown) => new PgDialect().sqlToQuery(rowOfCommandCondition({ id: DEPLOYMENT, type, payload }));

  it('asks for the attempt and for "not waiting" in a policy window row only', () => {
    const { sql, params } = sqlOf('software_install', { deploymentId: DEPLOYMENT, retryCount: 4 });
    expect(sql).toContain('"window_wait_until" is null or');
    expect(sql).toContain('"window_next_check_at" is null and');
    expect(params).toEqual([DEPLOYMENT, 'pending', 4]);
  });

  it('is the condition of today for every other command', () => {
    for (const [type, payload] of [['script', { deploymentId: DEPLOYMENT }], ['software_install', null], ['software_install', { deploymentId: 'x' }]] as const) {
      const { sql, params } = sqlOf(type, payload);
      expect(sql).not.toContain('window_');
      expect(params).toEqual([DEPLOYMENT, 'pending']);
    }
  });

  it('reads nothing for a command that cannot belong to a deployment', async () => {
    const select = vi.fn();
    expect(await isPolicyWindowInstall({ select } as never, { id: 'c', type: 'script', payload: { deploymentId: DEPLOYMENT } })).toBe(false);
    expect(select).not.toHaveBeenCalled();
  });
});

describe('small rules', () => {
  it('a payload without a number is the first attempt', () => {
    expect([null, {}, { retryCount: '2' }, { retryCount: 2 }].map(attemptOf)).toEqual([0, 0, 0, 2]);
  });
  it('only a locked row with an end of the wait is a policy window row', () => {
    expect(policyWindowRowOf(undefined)).toBeNull();
    expect(policyWindowRowOf({ kind: 'none' })).toBeNull();
    expect(policyWindowRowOf({ kind: 'busy' })).toBeNull();
    expect(policyWindowRowOf({ kind: 'locked', row: row({ windowWaitUntil: null }) })).toBeNull();
    expect(policyWindowRowOf({ kind: 'locked', row: row() })).toEqual(row());
  });
  it('an install that was sent once is closed so that a late answer is accepted', () => {
    expect([null, {}, { sentOnce: 'true' }, { sentOnce: true }].map(wasSentOnce)).toEqual([false, false, false, true]);
    const closed = closedAfterSending({ status: 'cancelled', reason: 'why', cancelledBy: 'who' });
    expect(closed.result).toMatchObject({ reason: 'why', cancelledBy: 'who', error: expect.any(String) });
    expect(commandAcceptsAgentResult(closed.status, closed.result, 'software_install')).toBe(true);
    expect(closedAfterSending({ error: 'own text' }).result.error).toBe('own text');
  });
});
