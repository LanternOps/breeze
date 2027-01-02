import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import { useSoftwareNameOptions } from './useSoftwareNameOptions';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const names = (...data: string[]) => ({ ok: true, json: async () => ({ data }) }) as unknown as Response;
const refused = { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
/** Types `text` and waits until its request is sent. */
async function type(hook: { current: ReturnType<typeof useSoftwareNameOptions> }, text: string) {
  act(() => hook.current.onSoftwareSearch(text));
  await act(() => vi.advanceTimersByTimeAsync(300));
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useSoftwareNameOptions', () => {
  it('leaves out an answer that comes after the field was cleared', async () => {
    let answer = (_response: Response) => {};
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const { result } = renderHook(() => useSoftwareNameOptions());
    await type(result, 'chro');
    expect(fetchMock).toHaveBeenCalledOnce();
    act(() => result.current.onSoftwareSearch(''));
    expect((fetchMock.mock.calls[0]![1] as RequestInit).signal!.aborted).toBe(true);
    await act(async () => answer(names('Google Chrome')));
    expect(result.current).toMatchObject({ softwareOptions: [], softwareFailed: false });
  });

  it.each([
    ['is refused', () => Promise.resolve(refused)],
    ['does not arrive', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('says so when the read %s, without the names of the former text', async (_name, failing) => {
    fetchMock.mockResolvedValueOnce(names('Google Chrome'));
    const { result } = renderHook(() => useSoftwareNameOptions());
    await type(result, 'chro');
    expect(result.current).toMatchObject({ softwareOptions: ['Google Chrome'], softwareFailed: false });
    fetchMock.mockImplementationOnce(failing);
    await type(result, 'fire');
    expect(result.current).toMatchObject({ softwareOptions: [], softwareFailed: true });
    fetchMock.mockResolvedValueOnce(names('Firefox'));
    await type(result, 'firef');
    expect(result.current).toMatchObject({ softwareOptions: ['Firefox'], softwareFailed: false });
  });

  it('forgets the failure when the field is cleared', async () => {
    fetchMock.mockResolvedValueOnce(refused);
    const { result } = renderHook(() => useSoftwareNameOptions());
    await type(result, 'fire');
    expect(result.current.softwareFailed).toBe(true);
    act(() => result.current.onSoftwareSearch(''));
    expect(result.current.softwareFailed).toBe(false);
  });
});
