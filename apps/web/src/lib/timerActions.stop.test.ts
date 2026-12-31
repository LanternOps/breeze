import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a), registerOrgIdProvider: vi.fn() }));
const showToast = vi.fn();
vi.mock('../components/shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));
const navigateTo = vi.fn();
vi.mock('./navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));

import { stopTimerAction } from './timerActions';

const stopped = (startedAt: string, endedAt: string) =>
  fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: { id: 'te-9', startedAt, endedAt } }) } as Response);

describe('the message after a timer was stopped', () => {
  beforeEach(() => { fetchWithAuth.mockReset(); showToast.mockReset(); navigateTo.mockReset(); });

  it('more than 8 hours: says how long it ran and offers a link to that entry', async () => {
    // Sunday 14 June, 23:00 UTC: the timesheet week is that of the start.
    stopped('2026-06-14T23:00:00.000Z', '2026-06-15T08:12:00.000Z');
    await stopTimerAction({ description: 'x' });
    expect(showToast).toHaveBeenCalledTimes(1);
    const toast = showToast.mock.calls[0]![0] as { message: string; duration: number; action: { label: string; onClick: () => void } };
    expect(toast.message).toContain('9h 12m');
    expect(toast.duration).toBe(0);
    expect(toast.action.label).toBe('Open the entry');
    toast.action.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/timesheet#week=2026-06-08&entry=te-9');
    // The request takes no end: nothing about times is sent.
    expect(JSON.parse(fetchWithAuth.mock.calls[0]![1].body)).toEqual({ description: 'x' });
  });

  it('8 hours or less, or an answer without times: the message as before, without a link', async () => {
    stopped('2026-06-15T00:00:00.000Z', '2026-06-15T08:00:00.000Z');
    await stopTimerAction();
    fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) } as Response);
    await stopTimerAction();
    expect(showToast.mock.calls).toEqual([[{ message: 'Time entry saved', type: 'success' }], [{ message: 'Time entry saved', type: 'success' }]]);
  });
});
