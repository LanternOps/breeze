import { beforeEach, describe, expect, it, vi } from 'vitest';

// "Expires in …" on the approval page follows the server's clock, which the
// reads of the page itself keep up to date.

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn(async () => 'tok') }));
vi.mock('./serverConfig', () => ({ getServerUrl: vi.fn(async () => 'https://api.example.test') }));
vi.mock('./authedFetch', () => ({ fetchWithAuthRefresh: fetchMock }));

import { fetchPendingApprovals } from './approvals';
import { resetServerClock, serverNowMs } from './serverClock';

describe('reading the approvals', () => {
  beforeEach(() => resetServerClock());

  it('takes the time from the answer', async () => {
    const server = Date.now() + 3_600_000;
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ date: new Date(server).toUTCString() }),
      json: async () => ({ approvals: [] }),
    });
    await fetchPendingApprovals();
    expect(serverNowMs().trusted).toBe(true);
    expect(Math.abs(serverNowMs().ms - server)).toBeLessThan(2_000);
  });
});
