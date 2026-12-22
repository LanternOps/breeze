import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../components/shared/Toast', () => ({ showToast }));

import {
  DASHBOARD_GROUPS_PATH,
  removeFromDashboard,
  showOnDashboard,
  useDashboardGroups,
} from './dashboardGroups';
import { ActionError } from './runAction';
import './i18n';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const group = (id: string) => ({ id });
const ids = (n: number) => Array.from({ length: n }, (_, i) => `g${i}`);

/** Routes GET to a read answer and PUT/DELETE to a write answer. */
function route(read: Response, write?: Response) {
  fetchWithAuth.mockImplementation(async (_url: string, init?: { method?: string }) => {
    const method = init?.method ?? 'GET';
    return method === 'GET' ? read.clone() : (write ?? json(200, { data: { groupIds: [] } })).clone();
  });
}
const getCalls = () =>
  fetchWithAuth.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === 'GET');

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
});

describe('showOnDashboard / removeFromDashboard', () => {
  it('PUTs the encoded id and resolves the stored ids', async () => {
    fetchWithAuth.mockResolvedValue(json(200, { data: { groupIds: ['a', 'b'] } }));
    await expect(showOnDashboard('a/b')).resolves.toEqual(['a', 'b']);
    const [url, init] = fetchWithAuth.mock.calls[0]!;
    expect(url).toBe(`${DASHBOARD_GROUPS_PATH}/a%2Fb`);
    expect(init.method).toBe('PUT');
  });

  it('goes through runAction: a 500 toasts and throws ActionError', async () => {
    fetchWithAuth.mockResolvedValue(json(500, { error: 'boom' }));
    await expect(showOnDashboard('a')).rejects.toBeInstanceOf(ActionError);
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('DELETEs and resolves the stored ids', async () => {
    fetchWithAuth.mockResolvedValue(json(200, { data: { groupIds: [] } }));
    await expect(removeFromDashboard('a')).resolves.toEqual([]);
    expect(fetchWithAuth.mock.calls[0]![1].method).toBe('DELETE');
  });

  it('a 409 limit answer toasts once and rejects with status 409', async () => {
    fetchWithAuth.mockResolvedValue(json(409, { error: 'limit', code: 'DASHBOARD_GROUPS_LIMIT' }));
    const err = await showOnDashboard('a').catch((e) => e);
    expect(err).toBeInstanceOf(ActionError);
    expect(err.status).toBe(409);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0]![0].type).toBe('error');
  });

  it('the 409 toast names the limit, not the server text', async () => {
    fetchWithAuth.mockResolvedValue(json(409, { error: 'server words', code: 'DASHBOARD_GROUPS_LIMIT' }));
    await showOnDashboard('a').catch(() => undefined);
    expect(showToast.mock.calls[0]![0].message).toMatch(/up to 8 device groups/);
  });

  it('throws on a malformed success body', async () => {
    fetchWithAuth.mockResolvedValue(json(200, { data: { groupIds: 'nope' } }));
    await expect(showOnDashboard('a')).rejects.toBeInstanceOf(ActionError);
  });
});

describe('useDashboardGroups', () => {
  it('reads on mount, then a toggle adopts the PUT answer without re-reading', async () => {
    route(json(200, { data: [group('a')] }), json(200, { data: { groupIds: ['a', 'b'] } }));
    const { result } = renderHook(() => useDashboardGroups());
    await waitFor(() => expect(result.current.groupIds).toEqual(['a']));
    await act(() => result.current.toggle('b'));
    expect(result.current.groupIds).toEqual(['a', 'b']);
    expect(result.current.pendingId).toBeNull();
    expect(getCalls()).toHaveLength(1);
  });

  it('toggle on a shown id sends DELETE', async () => {
    route(json(200, { data: [group('a')] }), json(200, { data: { groupIds: [] } }));
    const { result } = renderHook(() => useDashboardGroups());
    await waitFor(() => expect(result.current.isShown('a')).toBe(true));
    await act(() => result.current.toggle('a'));
    expect(fetchWithAuth.mock.calls.some(([, i]) => i?.method === 'DELETE')).toBe(true);
    expect(result.current.groupIds).toEqual([]);
  });

  it('a 403 read is unavailable with null ids', async () => {
    route(json(403, { error: 'no' }));
    const { result } = renderHook(() => useDashboardGroups());
    await waitFor(() => expect(result.current.unavailable).toBe(true));
    expect(result.current.groupIds).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('atLimit is true with 8 ids', async () => {
    route(json(200, { data: ids(8).map(group) }));
    const { result } = renderHook(() => useDashboardGroups());
    await waitFor(() => expect(result.current.atLimit).toBe(true));
  });

  it('re-reads once after a 409 on add', async () => {
    route(
      json(200, { data: [group('a')] }),
      json(409, { error: 'limit', code: 'DASHBOARD_GROUPS_LIMIT' }),
    );
    const { result } = renderHook(() => useDashboardGroups());
    await waitFor(() => expect(result.current.groupIds).toEqual(['a']));
    await act(() => result.current.toggle('b'));
    expect(getCalls()).toHaveLength(2);
  });

  it('a failed re-read keeps the ids already read', async () => {
    let reads = 0;
    fetchWithAuth.mockImplementation(async (_url: string, init?: { method?: string }) => {
      if ((init?.method ?? 'GET') !== 'GET') return json(409, { error: 'limit', code: 'DASHBOARD_GROUPS_LIMIT' });
      reads += 1;
      return reads === 1 ? json(200, { data: [group('a')] }) : json(500, { error: 'down' });
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = renderHook(() => useDashboardGroups());
    await waitFor(() => expect(result.current.groupIds).toEqual(['a']));
    await act(() => result.current.toggle('b'));
    expect(reads).toBe(2);
    expect(result.current.groupIds).toEqual(['a']);
    errorSpy.mockRestore();
  });
});
