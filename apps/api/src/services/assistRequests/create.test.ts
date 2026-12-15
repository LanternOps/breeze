import { describe, expect, it, vi } from 'vitest';
import { createAssistRequest } from './create';

vi.mock('../../db', async load => ({
  ...await load<typeof import('../../db')>(),
  db: { select: () => { throw new Error('database access outside helper preflight'); } },
}));

describe('Assist create DB contexts', () => {
  it('enters the short helper preflight before reading any ownership rows', async () => {
    const failedPreflight = new Error('helper preflight failed');
    const inHelper = vi.fn(async () => { throw failedPreflight; });
    await expect(createAssistRequest(
      { id: 'device', orgId: 'org', agentId: 'agent', ownershipEpoch: 7 },
      { principalKey: 'win:S-1-5-21-101', principalKind: 'windows_sid', displayUsername: null },
      { entryPoint: 'form', blocking: false, wantsPerson: false, clientNonce: 'nonce', text: 'Printer' },
      inHelper,
    )).rejects.toBe(failedPreflight);
    expect(inHelper).toHaveBeenCalledTimes(1);
  });
});
