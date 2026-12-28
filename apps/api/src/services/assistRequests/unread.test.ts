import { drizzle } from 'drizzle-orm/pg-proxy';
import { describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({
  query: vi.fn(async (_statement: string, _params: unknown[], _method: 'all' | 'execute') => ({
    rows: [] as unknown[][],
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

  it('flags a never-read technician-started request, and not a read one', async () => {
    const { getAssistRequestsUnread } = await import('./unread');
    const device = { id: 'device-a', agentId: 'agent-a', orgId: 'org-a', ownershipEpoch: 17 };
    const principal = { principalKey: 'win:one', principalKind: 'windows_sid' as const, displayUsername: null };
    const unread = [
      { id: 'new', activitySeq: '5', started: true },
      { id: 'read-before', activitySeq: '4' },
      { id: 'form', activitySeq: '3' },
    ];
    query.mockResolvedValueOnce({ rows: [['revision', 3, 3, unread]] });
    const result = await getAssistRequestsUnread(device, principal);
    expect(result.unread).toStrictEqual(unread);
    const statement = query.mock.calls.at(-1)![0].replaceAll('"', '').replace(/\s+/g, ' ');
    expect(statement).toMatch(/jsonb_strip_nulls\(jsonb_build_object\([^)]*'started', case when (?:owned_requests\.)?entry_point = 'technician' and (?:owned_requests\.)?read_seq = 0 then true end\)\)/i);
  });
});
