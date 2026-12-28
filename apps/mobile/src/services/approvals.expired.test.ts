import { beforeEach, describe, expect, it, vi } from 'vitest';

// A 410 on a decision means the request can no longer be decided. When the
// server names `reason: 'target_removed'` (what the request was for was
// removed) the service reports TARGET_REMOVED so the screen can say why; an
// ordinary expiry stays EXPIRED.

const { fetchWithAuthRefreshMock } = vi.hoisted(() => ({
  fetchWithAuthRefreshMock: vi.fn(),
}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => 'tok'),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined),
}));
vi.mock('./serverConfig', () => ({ getServerUrl: vi.fn(async () => 'https://api.example.test') }));
vi.mock('./authedFetch', () => ({ fetchWithAuthRefresh: fetchWithAuthRefreshMock }));

import { approveRequest, denyRequest } from './approvals';

function goneResponse(payload: unknown): Response {
  return { ok: false, status: 410, json: vi.fn().mockResolvedValue(payload) } as unknown as Response;
}

function conflictResponse(payload: unknown): Response {
  return { ok: false, status: 409, json: vi.fn().mockResolvedValue(payload) } as unknown as Response;
}

function unreadableGoneResponse(): Response {
  return { ok: false, status: 410, json: vi.fn().mockRejectedValue(new SyntaxError('bad json')) } as unknown as Response;
}

const decide = {
  approve: (id: string) => approveRequest(id),
  deny: (id: string) => denyRequest(id),
};

describe.each(['approve', 'deny'] as const)('%s: a 410 answer', (action) => {
  beforeEach(() => {
    fetchWithAuthRefreshMock.mockReset();
  });

  it('naming target_removed throws TARGET_REMOVED', async () => {
    fetchWithAuthRefreshMock.mockResolvedValue(
      goneResponse({ error: 'Expired', finalStatus: 'expired', reason: 'target_removed' }),
    );
    await expect(decide[action]('a1')).rejects.toThrow('TARGET_REMOVED');
  });

  it('for an ordinary expiry still throws EXPIRED', async () => {
    fetchWithAuthRefreshMock.mockResolvedValue(goneResponse({ error: 'Expired', finalStatus: 'expired' }));
    await expect(decide[action]('a1')).rejects.toThrow(/^EXPIRED$/);
  });

  it('with an unreadable body still throws EXPIRED', async () => {
    fetchWithAuthRefreshMock.mockResolvedValue(unreadableGoneResponse());
    await expect(decide[action]('a1')).rejects.toThrow(/^EXPIRED$/);
  });
});

// #12894: once the expiry reaper has closed the request the same decision
// answers 409 Already expired. It still names target_removed when that is why.
describe.each(['approve', 'deny'] as const)('%s: a 409 answer', (action) => {
  beforeEach(() => {
    fetchWithAuthRefreshMock.mockReset();
  });

  it('naming target_removed throws TARGET_REMOVED', async () => {
    fetchWithAuthRefreshMock.mockResolvedValue(
      conflictResponse({ error: 'Already expired', finalStatus: 'expired', reason: 'target_removed' }),
    );
    await expect(decide[action]('a1')).rejects.toThrow('TARGET_REMOVED');
  });

  it('for an ordinary already-expired request still throws ALREADY_DECIDED', async () => {
    fetchWithAuthRefreshMock.mockResolvedValue(conflictResponse({ error: 'Already expired', finalStatus: 'expired' }));
    await expect(decide[action]('a1')).rejects.toThrow(/^ALREADY_DECIDED$/);
  });

  it('for another decision still throws ALREADY_DECIDED', async () => {
    fetchWithAuthRefreshMock.mockResolvedValue(conflictResponse({ error: 'Already approved', finalStatus: 'approved' }));
    await expect(decide[action]('a1')).rejects.toThrow(/^ALREADY_DECIDED$/);
  });

  it('with an unreadable body still throws ALREADY_DECIDED', async () => {
    fetchWithAuthRefreshMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: vi.fn().mockRejectedValue(new SyntaxError('bad json')),
    } as unknown as Response);
    await expect(decide[action]('a1')).rejects.toThrow(/^ALREADY_DECIDED$/);
  });
});
