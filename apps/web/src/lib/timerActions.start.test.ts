import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchWithAuth = vi.fn();
vi.mock('../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a), registerOrgIdProvider: vi.fn() }));
const showToast = vi.fn();
vi.mock('../components/shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

import { startTimerAction, TIMER_CHANGED_EVENT } from './timerActions';
import { secondLook } from './outcomeCheck';

// The second look comes at once here; its wait has its own test (lib/outcomeCheck.test.ts).
secondLook.afterMs = 0;

// "Start timer" whose answer is lost: the timer that runs says what happened.

const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as Response;
const running = (ticketId: string | null, id = 'te-1') =>
  json(200, { data: { id, ticketId, startedAt: '2026-06-15T08:00:00.000Z', description: null, isBillable: true, ticketNumber: 'T-1', ticketSubject: 'Printer' } });
const lost = () => Promise.reject(new TypeError('Failed to fetch'));

let start: () => Promise<Response>;
let read: () => Promise<Response>;
const changed = vi.fn();
window.addEventListener(TIMER_CHANGED_EVENT, changed);

const toasts = () => showToast.mock.calls.map(([t]) => t as { type: string; message: string; duration?: number; clock?: { onEnd(cb: () => void): void }; action?: { label: string; onClick(): void } });
const reads = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/time-entries/running').length;
const starts = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/time-entries/start').length;
const NOT_KNOWN = 'No answer came back, so it is not known whether the timer was started.';

beforeEach(() => {
  showToast.mockReset();
  changed.mockReset();
  fetchWithAuth.mockReset().mockImplementation((url: string) => (url === '/time-entries/start' ? start() : read()));
  start = lost;
  read = async () => running('tk-1');
});

describe('starting a timer', () => {
  it.each([
    ['no answer', lost],
    ['a gateway page', async () => json(504, null)],
    ['a page with status 200 that is not from the API', async () => json(200, null)],
  ])('%s, and the timer of this ticket runs: started', async (_name, answer) => {
    start = answer;
    await startTimerAction({ ticketId: 'tk-1' });
    expect(toasts()).toEqual([{ type: 'success', message: 'Timer started' }]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(starts()).toBe(1);
  });

  it.each([
    ['no timer', async () => json(200, { data: null })],
    ['the timer of another ticket', async () => running('tk-2')],
  ])('no answer, and %s runs: it did not start', async (_name, answer) => {
    read = answer;
    await expect(startTimerAction({ ticketId: 'tk-1' })).rejects.toMatchObject({ status: 0 });
    expect(toasts()).toEqual([{ type: 'error', message: 'Failed to start timer.' }]);
  });

  it('a refusal is said as before, and nothing is read', async () => {
    start = async () => json(409, { error: 'x', code: 'ENTRY_RUNNING' });
    await expect(startTimerAction({ ticketId: 'tk-1' })).rejects.toMatchObject({ status: 409 });
    expect(toasts()).toEqual([{ type: 'error', message: 'A timer is already running — stop it first.' }]);
    expect(reads()).toBe(0);
  });

  it('a slow answer says nothing until it is there', async () => {
    let answer!: (res: Response) => void;
    start = () => new Promise((resolve) => { answer = resolve; });
    const done = startTimerAction({ ticketId: 'tk-1' });
    await Promise.resolve();
    expect(toasts()).toEqual([]);
    answer(running('tk-1'));
    await done;
    expect(toasts()).toEqual([{ type: 'success', message: 'Timer started' }]);
    expect(reads()).toBe(0);
  });

  it('the read fails too: said once with Retry, read again when online, and the old message goes', async () => {
    read = lost;
    const done = startTimerAction({ ticketId: 'tk-1' });
    await vi.waitFor(() => expect(toasts()).toHaveLength(1));
    const [warning] = toasts();
    expect(warning).toMatchObject({ type: 'warning', message: NOT_KNOWN, action: { label: 'Retry' } });
    const gone = vi.fn();
    warning!.clock!.onEnd(gone);
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(reads()).toBe(2));
    await Promise.resolve();
    // The same words are not said a second time.
    expect(toasts()).toHaveLength(1);
    read = async () => running('tk-1');
    warning!.action!.onClick();
    await done;
    expect(gone).toHaveBeenCalled();
    expect(toasts().at(-1)).toEqual({ type: 'success', message: 'Timer started' });
  });

  it('the message was closed: the next failed read says it again', async () => {
    read = lost;
    const done = startTimerAction({ ticketId: 'tk-1' });
    await vi.waitFor(() => expect(toasts()).toHaveLength(1));
    (toasts()[0]!.clock as unknown as { finish(): void }).finish();
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(toasts()).toHaveLength(2));
    read = async () => running('tk-1');
    window.dispatchEvent(new Event('online'));
    await done;
  });

  it('a person who may not read the timer hears that it is not known, and decides', async () => {
    read = async () => json(403, { error: 'no' });
    await expect(startTimerAction({ ticketId: 'tk-1' })).rejects.toMatchObject({ status: 0 });
    expect(toasts()).toEqual([{ type: 'warning', message: NOT_KNOWN }]);
  });

  it('a request that was never sent is no lost answer', async () => {
    start = () => Promise.reject(Object.assign(new Error('x'), { name: 'AuthThrottledError' }));
    await expect(startTimerAction({ ticketId: 'tk-1' })).rejects.toMatchObject({ status: 0 });
    expect(reads()).toBe(0);
    expect(toasts()).toEqual([{ type: 'error', message: 'Failed to start timer.' }]);
  });
});
