import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceFactsAnswer } from '@breeze/shared';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { json } from '../list/deviceListTestKit';
import { FACTS_WAIT_MS, forgetDeviceFacts, readFactsAnswer, useDeviceFacts } from './useDeviceFacts';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const ANSWER: DeviceFactsAnswer = {
  families: { security: { list: true, group: false } },
  searchAlso: [],
  limits: { projections: 3, exportProjectionColumns: 24, classAllSort: false },
};
const NOTHING = { waiting: false, asking: false, answer: null };
const STILL_ASKING = { waiting: false, asking: true, answer: null };
const signIn = (id: string) => act(() => useAuthStore.setState({ user: { id } } as never));
const goTo = (path: string) => window.history.replaceState(null, '', path);

beforeEach(() => {
  fetchMock.mockReset();
  forgetDeviceFacts();
  goTo('/devices');
  signIn('u1');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useDeviceFacts', () => {
  it.each<[string, () => Promise<Response>]>([
    ['404', async () => json({ error: 'not found' }, 404)],
    ['500', async () => json({ error: 'broken' }, 500)],
    ['a network error', async () => { throw new TypeError('Failed to fetch'); }],
    ['a body that is no JSON', async () => new Response('<html>', { status: 200 })],
    ['another body', async () => json({ data: [] })],
    ['a body without limits', async () => json({ families: ANSWER.families, searchAlso: [] })],
    ['limits of another shape', async () => json({ ...ANSWER, limits: { ...ANSWER.limits, projections: '3' } })],
  ])('%s means no facts', async (_name, answer) => {
    fetchMock.mockImplementation(answer);
    const { result } = renderHook(() => useDeviceFacts());
    expect(result.current).toEqual({ waiting: true, asking: true, answer: null });
    await waitFor(() => expect(result.current).toEqual(NOTHING));
  });

  it('keeps the families it knows, and only a true yes', () => {
    expect(readFactsAnswer({ ...ANSWER, families: { security: { list: true }, onedrive: { list: 'yes', group: true }, printers: { list: true, group: true }, time: null } }))
      .toEqual({ ...ANSWER, families: { security: { list: true, group: false }, onedrive: { list: false, group: true } } });
  });

  it('one request per signed-in user and page load, shared by lists', async () => {
    fetchMock.mockImplementation(async () => json(ANSWER));
    const first = renderHook(() => useDeviceFacts());
    const second = renderHook(() => useDeviceFacts());
    await waitFor(() => expect(first.result.current).toEqual({ waiting: false, asking: false, answer: ANSWER }));
    expect(second.result.current).toBe(first.result.current);
    first.unmount();
    goTo('/organizations/1');
    expect(renderHook(() => useDeviceFacts()).result.current.answer).toEqual(ANSWER);
    expect(fetchMock.mock.calls).toEqual([['/devices/query/fields', { skipOrgIdInjection: true }]]);

    // Another person's answer is another one; the last one's is not shown meanwhile.
    fetchMock.mockImplementation(async () => json({ ...ANSWER, families: {} }));
    signIn('u2');
    expect(second.result.current).toEqual({ waiting: true, asking: true, answer: null });
    await waitFor(() => expect(second.result.current.answer).toEqual({ ...ANSWER, families: {} }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('an answer for the person who signed out is dropped', async () => {
    let answerFirst!: (res: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }));
    fetchMock.mockImplementationOnce(async () => json({}, 404));
    const { result } = renderHook(() => useDeviceFacts());
    signIn('u2');
    await waitFor(() => expect(result.current).toEqual(NOTHING));
    await act(async () => answerFirst(json(ANSWER)));
    expect(result.current).toEqual(NOTHING);
  });

  it('is waited for only so long, and still counts when it comes later', async () => {
    vi.useFakeTimers();
    let answer!: (res: Response) => void;
    fetchMock.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const { result } = renderHook(() => useDeviceFacts());
    act(() => { vi.advanceTimersByTime(FACTS_WAIT_MS - 1); });
    expect(result.current.waiting).toBe(true);
    act(() => { vi.advanceTimersByTime(1); });
    expect(result.current).toEqual(STILL_ASKING);
    // A list mounted meanwhile neither asks again nor waits.
    expect(renderHook(() => useDeviceFacts()).result.current).toEqual(STILL_ASKING);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => answer(json(ANSWER)));
    expect(result.current).toEqual({ waiting: false, asking: false, answer: ANSWER });
  });

  it('a read that brought nothing is tried again on another page, without waiting', async () => {
    fetchMock.mockImplementation(async () => json({}, 500));
    const first = renderHook(() => useDeviceFacts());
    await waitFor(() => expect(first.result.current).toEqual(NOTHING));
    first.unmount();
    renderHook(() => useDeviceFacts()).unmount();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    goTo('/security/firewall');
    fetchMock.mockImplementation(async () => json(ANSWER));
    const next = renderHook(() => useDeviceFacts());
    expect(next.result.current).toEqual(STILL_ASKING);
    await waitFor(() => expect(next.result.current.answer).toEqual(ANSWER));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([['at once', 0], ['after the wait ran out', FACTS_WAIT_MS + 100]])('a first read that brings nothing after the page changed is tried again there, once: %s', async (_name, wait) => {
    vi.useFakeTimers();
    const answers: Array<(res: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    renderHook(() => useDeviceFacts()).unmount();
    goTo('/security/firewall');
    // Two lists on the new page share the second try.
    const lists = [renderHook(() => useDeviceFacts()), renderHook(() => useDeviceFacts())];
    act(() => { vi.advanceTimersByTime(wait); });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => answers[0]!(json({}, 500)));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Under way, and nobody waits for it.
    for (const { result } of lists) expect(result.current).toEqual(STILL_ASKING);

    await act(async () => answers[1]!(json({}, 500)));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const { result } of lists) expect(result.current).toEqual(NOTHING);
  });

  it('the second try after a change of page brings the facts to the list', async () => {
    const answers: Array<(res: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    renderHook(() => useDeviceFacts()).unmount();
    goTo('/security/firewall');
    const { result } = renderHook(() => useDeviceFacts());
    await act(async () => answers[0]!(json({}, 404)));
    await act(async () => answers[1]?.(json(ANSWER)));
    expect(result.current).toEqual({ waiting: false, asking: false, answer: ANSWER });
  });

  it('a list that offers no facts asks nothing', () => {
    expect(renderHook(() => useDeviceFacts(false)).result.current).toEqual(NOTHING);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
