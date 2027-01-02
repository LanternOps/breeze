import '@/lib/i18n';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
const showToast = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { useAlertActions, type ActionableAlert } from './useAlertActions';

const A: ActionableAlert = { id: 'a-1', title: 'CPU high', status: 'active' };
const B: ActionableAlert = { id: 'b-1', title: 'Disk full', status: 'active' };
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function setup() {
  const host = { refresh: vi.fn(), patchAlert: vi.fn(), onSettled: vi.fn(), onConflict: vi.fn() };
  const hook = renderHook(() => useAlertActions<ActionableAlert>(host));
  return { host, hook };
}
const bodyOf = (call: number) => JSON.parse(((fetchWithAuth.mock.calls[call]?.[1] as RequestInit).body as string) ?? 'null');

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('useAlertActions: suppress waits for the server', () => {
  it('changes nothing until the server accepted, then patches the status and the end time', async () => {
    const answer = deferred<unknown>();
    fetchWithAuth.mockReturnValue(answer.promise);
    const { host, hook } = setup();
    const until = new Date('2030-01-01T00:00:00.000Z');

    act(() => void hook.result.current.confirmSuppress(A, until));
    expect(host.patchAlert).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    expect(hook.result.current.submittingIds.has('a-1')).toBe(true);

    await act(async () => { answer.resolve(json({ id: 'a-1', status: 'suppressed' })); });
    expect(host.patchAlert).toHaveBeenCalledWith('a-1', { status: 'suppressed', suppressedUntil: until.toISOString() });
    expect(host.onSettled).toHaveBeenCalledWith('suppress', A);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'undo' }));
    expect(hook.result.current.submittingIds.size).toBe(0);
  });

  // 400 (a status that no longer allows it) and 409 both say that the alert changed.
  it.each([[403, 0], [400, 1], [409, 1], [500, 0]])('a %i leaves the alert as it was, says what the server said, and re-reads %i times', async (status, reads) => {
    fetchWithAuth.mockResolvedValue(json({ error: 'Refused by the server' }, status));
    const { host, hook } = setup();
    await act(async () => { await hook.result.current.confirmSuppress(A, null); });
    expect(host.patchAlert).not.toHaveBeenCalled();
    expect(host.onSettled).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Refused by the server' }));
    expect(host.onConflict).toHaveBeenCalledTimes(reads);
    expect(host.refresh).toHaveBeenCalledTimes(reads);
  });

  it('a request that never arrived leaves the alert as it was', async () => {
    fetchWithAuth.mockRejectedValue(new TypeError('offline'));
    const { host, hook } = setup();
    await act(async () => { await hook.result.current.confirmSuppress(A, null); });
    expect(host.patchAlert).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('Undo sends the status from before', async () => {
    fetchWithAuth.mockResolvedValue(json({ status: 'suppressed' }));
    const { hook } = setup();
    await act(async () => { await hook.result.current.confirmSuppress({ ...A, status: 'acknowledged' }, null); });
    fetchWithAuth.mockResolvedValue(json({ status: 'acknowledged' }));
    await act(async () => { showToast.mock.calls[0]![0].onUndo(); });
    expect(fetchWithAuth.mock.calls[1]![0]).toBe('/alerts/a-1/unsuppress');
    expect(bodyOf(1)).toEqual({ restoreStatus: 'acknowledged' });
  });

  // A change of a suppression is not undone by ending it.
  it.each([
    ['with an end', '2999-01-01T00:00:00.000Z', { until: '2999-01-01T00:00:00.000Z' }],
    ['without an end', null, {}],
  ])('Undo of a changed suppression puts back the one before, %s', async (_name, suppressedUntil, body) => {
    fetchWithAuth.mockResolvedValue(json({ status: 'suppressed' }));
    const { hook } = setup();
    await act(async () => { await hook.result.current.confirmSuppress({ ...A, status: 'suppressed', suppressedUntil }, new Date('2998-01-01T00:00:00Z')); });
    await act(async () => { showToast.mock.calls[0]![0].onUndo(); });
    expect(fetchWithAuth.mock.calls[1]![0]).toBe('/alerts/a-1/suppress');
    expect(bodyOf(1)).toEqual(body);
  });

  it('a changed suppression whose former end is over offers no Undo', async () => {
    fetchWithAuth.mockResolvedValue(json({ status: 'suppressed' }));
    const { hook } = setup();
    await act(async () => { await hook.result.current.confirmSuppress({ ...A, status: 'suppressed', suppressedUntil: '2020-01-01T00:00:00Z' }, null); });
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });
});

it('an answer goes to the callbacks of the page as it is now, not as it was at the press', async () => {
  const answer = deferred<unknown>();
  fetchWithAuth.mockReturnValue(answer.promise);
  const make = () => ({ refresh: vi.fn(), patchAlert: vi.fn(), onSettled: vi.fn() });
  const [before, now] = [make(), make()];
  const hook = renderHook((host: ReturnType<typeof make>) => useAlertActions<ActionableAlert>(host), { initialProps: before });
  act(() => void hook.result.current.acknowledge(A));
  hook.rerender(now);
  await act(async () => { answer.resolve(json({ status: 'acknowledged' })); });
  expect(now.refresh).toHaveBeenCalledTimes(1);
  expect(now.patchAlert).toHaveBeenCalledWith('a-1', expect.objectContaining({ status: 'acknowledged' }));
  expect(before.refresh).not.toHaveBeenCalled();
  expect(before.patchAlert).not.toHaveBeenCalled();
});

describe('useAlertActions: end a suppression', () => {
  it('sends no status, and shows the one the server restored', async () => {
    fetchWithAuth.mockResolvedValue(json({ id: 'a-1', status: 'acknowledged', suppressedUntil: null }));
    const { host, hook } = setup();
    await act(async () => { await hook.result.current.unsuppress({ ...A, status: 'suppressed' }); });
    expect(fetchWithAuth).toHaveBeenCalledWith('/alerts/a-1/unsuppress', expect.objectContaining({ method: 'POST' }));
    expect(bodyOf(0)).toEqual({});
    expect(host.patchAlert).toHaveBeenCalledWith('a-1', { status: 'acknowledged', suppressedUntil: null });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '“CPU high” is no longer suppressed. Status: Acknowledged' }));
  });

  it.each([
    ['no answer', () => fetchWithAuth.mockRejectedValue(new TypeError('offline'))],
    ['an answer without a reason', () => fetchWithAuth.mockResolvedValue({ ok: false, status: 502, json: async () => { throw new SyntaxError('html'); } })],
  ])('Undo with %s does not claim that the alert is still suppressed, and reads it again', async (_what, fail) => {
    fetchWithAuth.mockResolvedValue(json({ status: 'suppressed' }));
    const { host, hook } = setup();
    await act(async () => { await hook.result.current.confirmSuppress(A, null); });
    fail();
    host.refresh.mockClear();
    await act(async () => { showToast.mock.calls[0]![0].onUndo(); });
    const said = showToast.mock.calls.at(-1)![0];
    expect(said).toEqual(expect.objectContaining({ type: 'error', message: expect.stringContaining('not known') }));
    expect(said.message).not.toMatch(/it is still suppressed/i);
    expect(host.refresh).toHaveBeenCalledTimes(1);
    expect(host.onConflict).toHaveBeenCalledWith(A);
  });

  it('a 409 shows no new status and reads the list again', async () => {
    fetchWithAuth.mockResolvedValue(json({ error: 'Alert is no longer suppressed' }, 409));
    const { host, hook } = setup();
    await act(async () => { await hook.result.current.unsuppress({ ...A, status: 'suppressed' }); });
    expect(host.patchAlert).not.toHaveBeenCalled();
    expect(host.refresh).toHaveBeenCalledTimes(1);
  });
});

describe('useAlertActions: dismiss', () => {
  it('asks first; nothing is sent until the answer', async () => {
    fetchWithAuth.mockResolvedValue(json({ status: 'dismissed' }));
    const { host, hook } = setup();
    act(() => hook.result.current.requestDismiss(A));
    expect(hook.result.current.dismissTarget).toEqual(A);
    expect(fetchWithAuth).not.toHaveBeenCalled();
    await act(async () => { await hook.result.current.confirmDismiss(A); });
    expect(fetchWithAuth).toHaveBeenCalledWith('/alerts/a-1/dismiss', expect.objectContaining({ method: 'POST' }));
    expect(host.patchAlert).toHaveBeenCalledWith('a-1', { status: 'dismissed' });
    expect(hook.result.current.dismissTarget).toBeNull();
  });
});

describe('useAlertActions: one press, one request', () => {
  it.each([
    ['acknowledge', (h: ReturnType<typeof useAlertActions<ActionableAlert>>) => h.acknowledge(A)],
    ['resolve', (h: ReturnType<typeof useAlertActions<ActionableAlert>>) => h.resolve(A)],
    ['suppress', (h: ReturnType<typeof useAlertActions<ActionableAlert>>) => h.confirmSuppress(A, null)],
    ['unsuppress', (h: ReturnType<typeof useAlertActions<ActionableAlert>>) => h.unsuppress(A)],
    ['dismiss', (h: ReturnType<typeof useAlertActions<ActionableAlert>>) => h.confirmDismiss(A)],
  ])('two quick presses of %s send one request', async (_name, press) => {
    const answer = deferred<unknown>();
    fetchWithAuth.mockReturnValue(answer.promise);
    const { hook } = setup();
    act(() => { void press(hook.result.current); void press(hook.result.current); });
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    await act(async () => { answer.resolve(json({ status: 'active' })); });
  });

  it('two alerts can be in flight at once, and each keeps its own busy state', async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    fetchWithAuth.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { host, hook } = setup();
    act(() => { void hook.result.current.resolve(A); void hook.result.current.resolve(B); });
    await act(async () => { first.resolve(json({})); });
    await waitFor(() => expect(hook.result.current.submittingIds.has('a-1')).toBe(false));
    expect(hook.result.current.submittingIds.has('b-1')).toBe(true);
    expect(host.patchAlert).toHaveBeenCalledTimes(1);
    await act(async () => { second.resolve(json({})); });
    expect(host.patchAlert).toHaveBeenLastCalledWith('b-1', expect.objectContaining({ status: 'resolved' }));
  });

  it('an alert that is gone (404) is read again, and its question closes', async () => {
    fetchWithAuth.mockResolvedValue(json({ error: 'Alert not found' }, 404));
    const { host, hook } = setup();
    act(() => hook.result.current.requestResolve(A));
    await act(async () => { await hook.result.current.resolve(A, 'note'); });
    expect(host.refresh).toHaveBeenCalledTimes(1);
    expect(hook.result.current.resolveTarget).toBeNull();
  });

  it('another action that finishes does not close the Resolve question', async () => {
    const answer = deferred<unknown>();
    fetchWithAuth.mockReturnValue(answer.promise);
    const { hook } = setup();
    act(() => { void hook.result.current.acknowledge(A); hook.result.current.requestResolve(A); });
    await act(async () => { answer.resolve(json({ status: 'acknowledged' })); });
    expect(hook.result.current.resolveTarget).toEqual(A);
  });

  it('resolve sends an empty note unless one was given', async () => {
    fetchWithAuth.mockResolvedValue(json({}));
    const { hook } = setup();
    await act(async () => { await hook.result.current.resolve(A); });
    await act(async () => { await hook.result.current.resolve(B, 'replaced the fan'); });
    expect(bodyOf(0)).toEqual({ note: '' });
    expect(bodyOf(1)).toEqual({ note: 'replaced the fan' });
  });
});
