/** The decisions that read no database. The start is softwareDeploymentPolicyWindowStart.integration.test.ts. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const context = vi.hoisted(() => ({ open: undefined as unknown }));
vi.mock('../db', () => ({ db: {}, getCurrentDbAccessContext: () => context.open, withSystemDbAccessContext: vi.fn() }));
vi.mock('./deviceWindows', () => ({ readDeviceWindows: vi.fn() }));
vi.mock('./softwareDeployment', () => ({ buildAndDispatchSoftwareInstalls: vi.fn() }));

import { withSystemDbAccessContext } from '../db';
import { findingOf, startDueDevices, windowDeadline, windowReasonOf } from './policyWindowStart';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const now = new Date('2026-03-10T12:00:00.000Z');
const at = (minutes: number) => new Date(now.getTime() + minutes * MINUTE);
const part = (from: number, to: number) => ({ opensAt: at(from), closesAt: at(to) });
const zone = { timezone: 'UTC', suppressPatching: false };

beforeEach(() => { context.open = undefined; });

describe('findingOf', () => {
  it.each([
    ['no policy', null, { found: 'none' }],
    ['open with 15 minutes left', { open: part(-60, 15), next: part(600, 700), ...zone }, { found: 'open', ...part(-60, 15) }],
    ['open with less', { open: part(-60, 14.99), next: part(600, 700), ...zone }, { found: 'later', ...part(600, 700) }],
    ['closed', { open: null, next: part(600, 700), ...zone }, { found: 'later', ...part(600, 700) }],
    ['no opening in reach', { open: null, next: null, ...zone }, { found: 'out_of_reach' }],
    ['nearly over, and the last one', { open: part(-60, 5), next: null, ...zone }, { found: 'out_of_reach' }],
  ])('%s', (_name, window, found) => {
    expect(findingOf(window, now)).toEqual(found);
  });
});

it('the deadline is 5 minutes before the end, and never after the end of the wait', () => {
  expect(windowDeadline(at(60), at(600))).toEqual(at(55));
  expect(windowDeadline(at(60), at(30))).toEqual(at(30));
});

describe('windowReasonOf', () => {
  const row = {
    status: 'pending', deviceCommandId: null, windowNextCheckAt: at(5), windowWaitUntil: new Date(now.getTime() + 30 * DAY),
    windowOpensAt: null as Date | null, windowClosesAt: null as Date | null,
  };
  const sent = { status: 'failed', executedAt: at(-1), deliverBy: null, result: { status: 'timeout', timedOutBy: 'operator' } };
  const linked = { ...row, deviceCommandId: 'c', windowOpensAt: at(-5), windowClosesAt: at(60) };
  it.each([
    ['not looked up', row, null, null],
    ['no window', { ...row, windowClosesAt: at(-1) }, null, 'none'],
    ['the next one is in reach', { ...row, windowOpensAt: at(60), windowClosesAt: at(90) }, null, null],
    ['opens after the wait', { ...row, windowOpensAt: new Date(now.getTime() + 31 * DAY), windowClosesAt: null }, null, 'opens_too_late'],
    ['open, and the last install may still run', linked, sent, 'earlier_install_may_run'],
    ['a moment before the end of the window', { ...linked, windowClosesAt: at(0.01) }, sent, 'earlier_install_may_run'],
    ['the window has just ended, and the last install may still run', { ...linked, windowClosesAt: now }, sent, null],
    ['the window is over, and the last install may still run', { ...linked, windowOpensAt: at(-60), windowClosesAt: at(-5) }, sent, null],
    ['not open yet, so the window is the reason', { ...linked, windowOpensAt: at(5) }, sent, null],
    ['the last install was answered', linked, { ...sent, result: { status: 'failed', exitCode: 1 } }, null],
    ['on its way', { ...linked, windowNextCheckAt: null }, sent, null],
    ['ended', { ...linked, status: 'failed' }, sent, null],
    ['another schedule', { ...row, windowWaitUntil: null }, null, null],
  ])('%s', (_name, given, command, reason) => {
    expect(windowReasonOf(given, command, now)).toBe(reason);
  });

  // The wait ended five minutes ago. One case for each way a row can end, see `endOfWait` and the sweep.
  const over = { ...row, windowNextCheckAt: null, windowWaitUntil: at(-5), dispatchedAt: null as Date | null, completedAt: at(-4) as Date | null };
  const failed = { ...over, status: 'failed' };
  const late = { windowOpensAt: at(600), windowClosesAt: at(700) };
  it.each([
    ['no window at the last check', { ...failed, windowClosesAt: at(-10) }, 'none'],
    ['never looked up', failed, 'none'],
    ['opens after the wait', { ...failed, ...late }, 'opens_too_late'],
    ['opens after the wait, and no opening in reach', { ...failed, windowOpensAt: at(1435) }, 'opens_too_late'],
    ['an install was queued once', { ...failed, ...late, dispatchedAt: at(-900) }, null],
    ['a window was there and not used', { ...failed, windowOpensAt: at(-60), windowClosesAt: at(-30) }, null],
    ['moved, decommissioned or cancelled', { ...over, status: 'cancelled', windowClosesAt: at(-10) }, null],
    ['the package changed or the start was refused, before the wait was over', { ...failed, windowClosesAt: at(-10), completedAt: at(-6) }, null],
    ['the sweep closed it a day later: the outcome is unknown', { ...failed, windowWaitUntil: at(-1446), windowClosesAt: at(-1500), completedAt: at(-4) }, null],
    ['done', { ...over, status: 'completed', windowClosesAt: at(-10) }, null],
    ['another schedule', { ...failed, windowWaitUntil: null }, null],
    ['retried, not looked up yet', { ...row, dispatchedAt: null, completedAt: null }, null],
  ])('a row that ended: %s', (_name, given, reason) => {
    expect(windowReasonOf(given, null, now)).toBe(reason);
  });
});

it('a start refuses to run inside another transaction: the push would go out before that one commits', async () => {
  context.open = { scope: 'system' };
  await expect(startDueDevices('deployment', [])).rejects.toThrow('no ambient database context');
  expect(withSystemDbAccessContext).not.toHaveBeenCalled();
});
