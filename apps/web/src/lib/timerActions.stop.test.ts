import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

const fetchWithAuth = vi.fn();
vi.mock('../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a), registerOrgIdProvider: vi.fn() }));
const showToast = vi.fn();
vi.mock('../components/shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));
const navigateTo = vi.fn();
vi.mock('./navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));

import { startTimerAction, stopTimerAction } from './timerActions';
import { secondLook } from './outcomeCheck';

// The second look comes at once here; its wait has its own test (lib/outcomeCheck.test.ts).
secondLook.afterMs = 0;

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

describe('time that waits for the approval of the customer', () => {
  beforeEach(() => { fetchWithAuth.mockReset(); showToast.mockReset(); });
  const answer = (over: object) =>
    fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: { id: 'te-9', startedAt: '2026-06-15T00:00:00.000Z', endedAt: '2026-06-15T01:00:00.000Z', ...over } }) } as Response);
  const said = () => (showToast.mock.calls.at(-1)![0] as { message: string }).message;

  it('is said with the message that it was saved', async () => {
    answer({ approvalHold: { requestId: 'r-1', trigger: 'budget' } });
    await stopTimerAction();
    expect(said()).toBe("Time entry saved. It waits for the customer's approval before it can be invoiced.");
    // Not held, and an older API that does not say.
    for (const over of [{ approvalHold: null }, {}]) {
      answer(over);
      await stopTimerAction();
      expect(said()).toBe('Time entry saved');
    }
  });

  it('is said also after a timer that ran long', async () => {
    answer({ endedAt: '2026-06-15T09:12:00.000Z', approvalHold: { requestId: 'r-1', trigger: 'budget' } });
    await stopTimerAction();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(said()).toMatch(/9h 12m.*correct the end\. It waits for the customer's approval/);
  });
});

describe('a timer, in another language', () => {
  // The language changes after the module was loaded, as on a page that is already drawn.
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  beforeEach(() => { fetchWithAuth.mockReset(); showToast.mockReset(); });
  const answer = (status: number, body: unknown = {}) =>
    fetchWithAuth.mockResolvedValue({ ok: status < 400, status, json: async () => body } as Response);
  const said = () => (showToast.mock.calls.at(-1)![0] as { message: string }).message;

  it('says that it started or that the time was saved', async () => {
    answer(200);
    await startTimerAction();
    expect(said()).toBe('Timer gestartet');
    await stopTimerAction();
    expect(said()).toBe('Zeiteintrag gespeichert');
  });

  it('says that it did not start or stop', async () => {
    answer(500);
    // A 500 does not say whether it started: the timer that runs does.
    fetchWithAuth.mockImplementation(async (url: string) => (url === '/time-entries/running'
      ? { ok: true, status: 200, json: async () => ({ data: null }) } : { ok: false, status: 500, json: async () => ({}) }) as Response);
    await expect(startTimerAction()).rejects.toThrow();
    expect(said()).toBe('Der Timer konnte nicht gestartet werden.');
    await expect(stopTimerAction()).rejects.toThrow();
    expect(said()).toBe('Der Timer konnte nicht gestoppt werden');
  });

  it.each([
    ['NO_RUNNING_TIMER', 'Derzeit läuft kein Timer.'],
    ['TICKET_NOT_FOUND', 'Dieses Ticket existiert nicht mehr.'],
    ['APPROVED_IMMUTABLE', 'Genehmigte Einträge können nur von einem Administrator geändert werden.'],
    ['ENTRY_RUNNING', 'Es läuft bereits ein Timer. Stoppen Sie ihn zuerst.'],
    ['TICKET_WRONG_PARTNER', 'Dieses Ticket gehört zu einem anderen Partner.'],
  ])('%s', async (code, text) => {
    answer(409, { error: 'English text of the server', code });
    await expect(stopTimerAction()).rejects.toThrow();
    expect(said()).toBe(text);
  });
});
