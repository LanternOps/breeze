import { drizzle } from 'drizzle-orm/pg-proxy';
import { describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({
  query: vi.fn(async (_statement: string, _params: unknown[], _method: 'all' | 'execute') => ({
    rows: [],
  })),
}));

vi.mock('../../db', () => ({ db: drizzle(query) }));

describe('getAssistRequestsUnread', () => {
  it('reads an empty owner summary and its revision from a single snapshot', async () => {
    const { getAssistRequestsUnread } = await import('./unread');
    const device = { id: 'device-a', agentId: 'agent-a', orgId: 'org-a', ownershipEpoch: 17 };
    const principal = { principalKey: 'win:one', principalKind: 'windows_sid' as const, displayUsername: null };
    expect(await getAssistRequestsUnread(device, principal)).toStrictEqual({ count: 0, open: 0, unread: [] });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![1]).toEqual(expect.arrayContaining([principal.principalKey]));
  });
});
