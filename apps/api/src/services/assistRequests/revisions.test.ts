import { drizzle } from 'drizzle-orm/pg-proxy';
import { describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({
  query: vi.fn(async (_statement: string, _params: unknown[], _method: 'all' | 'execute') => ({
    rows: [['win:one', 'revision-one'], ['win:two', 'revision-two']],
  })),
}));

vi.mock('../../db', () => ({ db: drizzle(query) }));

describe('deviceAssistRevisions', () => {
  it('reads every included owner in one grouped statement bound to the current install', async () => {
    const { deviceAssistRevisions } = await import('./revisions');
    const device = { id: 'device-a', agentId: 'agent-a', orgId: 'org-a', ownershipEpoch: 17 };
    expect(await deviceAssistRevisions(device)).toEqual([
      { ownerKey: 'win:one', revision: 'revision-one' },
      { ownerKey: 'win:two', revision: 'revision-two' },
    ]);
    expect(query).toHaveBeenCalledTimes(1);
    const [statement, params] = query.mock.calls[0]!;
    expect(statement).toMatch(/group by/i);
    expect(params).toEqual(expect.arrayContaining([device.id, device.agentId, device.orgId, device.ownershipEpoch]));
  });
});
