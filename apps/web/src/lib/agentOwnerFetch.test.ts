import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '@/stores/auth';
import { fetchFromAgentOwner, parseSlotUrl } from './agentOwnerFetch';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
const other = (slotUrl: unknown) => json(409, { error: 'x', code: 'AGENT_ON_OTHER_SLOT', retryable: true, slotUrl });

describe('parseSlotUrl', () => {
  it('accepts /i/<slot> only', () => {
    expect(parseSlotUrl('/i/api-2')).toBe('/i/api-2');
    expect(parseSlotUrl('/i/a')).toBe('/i/a');
  });
  it.each([
    '//evil.example', 'https://evil.example', '/i/a/b', '/i/API', '/i/../x', '/i/', '/i/-a', '/i/a-', '',
    `/i/${'a'.repeat(33)}`, 5, null, undefined, {},
  ])('rejects %j', (v) => {
    expect(parseSlotUrl(v)).toBe('');
  });
});

describe('fetchFromAgentOwner', () => {
  beforeEach(() => fetchMock.mockReset());

  it('issues one call with the same arguments when the answer is not 409', async () => {
    const res = json(200, { ok: true });
    fetchMock.mockResolvedValueOnce(res);
    const opts = { method: 'POST', body: '{}' };
    expect(await fetchFromAgentOwner('/tunnels', opts)).toBe(res);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toEqual(['/tunnels', opts]);
    expect(fetchMock.mock.calls[0][1]).toBe(opts);
  });

  it('calls with one argument when options is undefined', async () => {
    fetchMock.mockResolvedValueOnce(json(200, {}));
    await fetchFromAgentOwner('/devices/d/sessions/live');
    expect(fetchMock.mock.calls[0]).toHaveLength(1);
  });

  it('follows AGENT_ON_OTHER_SLOT once, with the same options', async () => {
    const final = json(200, { id: 't' });
    fetchMock.mockResolvedValueOnce(other('/i/api-2')).mockResolvedValueOnce(final);
    const opts = { method: 'POST', body: '{}' };
    expect(await fetchFromAgentOwner('/tunnels', opts)).toBe(final);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]).toEqual(['/i/api-2/api/v1/tunnels', opts]);
  });

  it('returns a second 409 as is and does not repeat again', async () => {
    const second = other('/i/api-3');
    fetchMock.mockResolvedValueOnce(other('/i/api-2')).mockResolvedValueOnce(second);
    expect(await fetchFromAgentOwner('/tunnels', { method: 'POST' })).toBe(second);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns other 409 bodies unread and does not repeat', async () => {
    const res = json(409, { error: 'conflict', code: 'SOMETHING_ELSE', slotUrl: '/i/api-2' });
    fetchMock.mockResolvedValueOnce(res);
    expect(await fetchFromAgentOwner('/tunnels')).toBe(res);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.bodyUsed).toBe(false);
  });

  it('returns a non-JSON 409 with its body unread', async () => {
    const res = new Response('<html>conflict</html>', { status: 409 });
    fetchMock.mockResolvedValueOnce(res);
    expect(await fetchFromAgentOwner('/tunnels')).toBe(res);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.bodyUsed).toBe(false);
  });

  it.each(['//evil.example', 'https://evil.example', '/i/a/b', '/i/API', '/i/../x', undefined, 7])(
    'does not follow slotUrl %j',
    async (slotUrl) => {
      const res = other(slotUrl);
      fetchMock.mockResolvedValueOnce(res);
      expect(await fetchFromAgentOwner('/tunnels', { method: 'POST' })).toBe(res);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});
