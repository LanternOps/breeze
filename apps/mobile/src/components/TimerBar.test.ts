import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  connected: true,
  appState: [] as ((next: string) => void)[],
  toast: vi.fn(),
  api: { createTimeEntry: vi.fn(), updateTimeEntry: vi.fn(), getRunningTimer: vi.fn(), getTimesheet: vi.fn(), stopTimer: vi.fn() },
  store: null as any,
  clearDrafts: vi.fn(async () => undefined),
}));
vi.mock('react', async (original) => ({
  ...(await original<object>()),
  ...(await import('../screens/tickets/miniReact.testkit')).reactHooks,
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable', Text: 'Text', View: 'View', StyleSheet: { create: (s: unknown) => s },
  AppState: { addEventListener: (_: string, fn: (next: string) => void) => { h.appState.push(fn); return { remove: () => undefined }; } },
}));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('../theme', () => {
  const any: unknown = new Proxy({}, { get: () => any });
  return { palette: any, radii: any, spacing: any, type: new Proxy({}, { get: () => ({}) }) };
});
vi.mock('../services/api', () => ({ coreRequest: vi.fn() }));
vi.mock('../services/timeSuggestions', () => ({ confirmSuggestion: vi.fn(), dismissSuggestion: vi.fn() }));
vi.mock('../services/timeEntries', async (original) => ({ ...(await original<object>()), ...h.api }));
vi.mock('../store', () => ({
  useAppDispatch: () => h.store.dispatch,
  useAppSelector: (select: (state: unknown) => unknown) => select(h.store.getState()),
}));
vi.mock('../lib/useNetworkConnected', () => ({ useNetworkConnected: () => h.connected }));
vi.mock('../lib/errorReporting', () => ({ reportInternalError: vi.fn(), safeReportInternalError: vi.fn() }));
vi.mock('../navigation/navigationRef', () => ({ navigateToTicket: vi.fn() }));
vi.mock('./toast/ToastHost', () => ({ useToast: () => ({ show: h.toast }) }));
vi.mock('../screens/tickets/ticketDrafts', () => ({ clearTicketDrafts: h.clearDrafts }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { configureStore } from '@reduxjs/toolkit';
import timeReducer, { pendingWritesChanged, runningTimerAdopted } from '../store/timeSlice';
import ticketsReducer from '../store/ticketsSlice';
import { enqueue, readQueue } from '../services/timeEntryQueue';
import { button, draw, mount, settle, tap, texts, unmount } from '../screens/tickets/miniReact.testkit';
import { TimerBar } from './TimerBar';

const server = { id: 'B', ticketId: 'k2', startedAt: '2026-08-30T09:00:00.000Z', description: null };
const noNetwork = () => new TypeError('Network request failed');
const closeB = () => enqueue({ kind: 'closeEntry', payload: { id: 'B', endedAt: '2026-08-30T09:40:00.000Z' } });
const waiting = async () => h.store.dispatch(pendingWritesChanged((await readQueue()).length));
const later = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
};

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2026-08-30T10:00:00.000Z') });
  vi.clearAllMocks();
  await AsyncStorage.clear();
  h.connected = true;
  h.appState = [];
  h.api.getRunningTimer.mockResolvedValue(null);
  h.api.updateTimeEntry.mockResolvedValue({});
  h.store = configureStore({
    reducer: { time: timeReducer, tickets: ticketsReducer, auth: () => ({ user: { id: 'u1' } }) },
  });
});
afterEach(() => {
  unmount();
  vi.useRealTimers();
});

describe('TimerBar and what waits on the phone', () => {
  it('sends a stop that was stored while the phone counts as connected', async () => {
    mount(TimerBar);
    await later(0);
    await closeB();
    await waiting();
    draw();
    await later(1);
    expect(h.api.updateTimeEntry).toHaveBeenCalledTimes(1);
    expect(await readQueue()).toEqual([]);
  });

  it('tries again by itself, and "Send now" does not wait for that', async () => {
    h.api.updateTimeEntry.mockRejectedValue(noNetwork());
    await closeB();
    mount(TimerBar);
    await later(1);
    await later(1);
    expect(h.api.updateTimeEntry).toHaveBeenCalledTimes(1);
    await later(5_000);
    expect(h.api.updateTimeEntry).toHaveBeenCalledTimes(2);

    expect(texts()).toContain('1 time entry waiting to sync');
    await tap('Send now');
    expect(h.api.updateTimeEntry).toHaveBeenCalledTimes(3);
    expect(h.toast).toHaveBeenLastCalledWith({ kind: 'error', text: 'Could not be sent. It will be tried again.' });

    h.api.updateTimeEntry.mockResolvedValue({});
    await tap('Send now');
    expect(button('Send now')).toBeUndefined();
  });

  it('does not show a stopped timer as running while its stop is waiting', async () => {
    h.api.updateTimeEntry.mockRejectedValue(noNetwork());
    h.api.getRunningTimer.mockResolvedValue(server);
    await closeB();
    mount(TimerBar);
    await later(5_000);
    expect(h.store.getState().time.running).toBeNull();
    expect(button('Stop')).toBeUndefined();
  });

  it('does not bring it back with an answer from before the stop was sent', async () => {
    let answer: (timer: unknown) => void = () => undefined;
    h.api.getRunningTimer.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await closeB();
    mount(TimerBar);
    await later(1);
    await later(1);
    expect(h.api.updateTimeEntry).not.toHaveBeenCalled();
    answer(server);
    await later(1);
    await later(1);
    expect(h.api.updateTimeEntry).toHaveBeenCalledTimes(1);
    expect(h.store.getState().time.running).toBeNull();
  });

  it('does not let the answer of the cold start replace a timer started since', async () => {
    let answer: (timer: unknown) => void = () => undefined;
    h.api.getRunningTimer.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    mount(TimerBar);
    await later(1);
    h.store.dispatch(runningTimerAdopted({ ...server, id: 'N' } as never));
    draw();
    answer(null);
    await later(1);
    expect(h.store.getState().time.running).toMatchObject({ id: 'N' });
  });

  it('shows a timer that was started somewhere else', async () => {
    h.api.getRunningTimer.mockResolvedValue(server);
    mount(TimerBar);
    await later(1);
    expect(h.store.getState().time.running).toMatchObject({ id: 'B' });
  });

  it('removes the typed texts at a deliberate sign-out only', async () => {
    mount(TimerBar);
    await later(1);
    h.store.dispatch({ type: 'auth/logout/pending', meta: { arg: { deliberate: false } } });
    draw();
    expect(h.clearDrafts).not.toHaveBeenCalled();
    h.store.dispatch({ type: 'auth/logout/pending', meta: { arg: { deliberate: true } } });
    draw();
    expect(h.clearDrafts).toHaveBeenCalledTimes(1);
  });
});
