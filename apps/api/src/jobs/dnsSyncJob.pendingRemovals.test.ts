/**
 * Policy sync removes from the provider only the domains the server recorded
 * as dropped from this policy (`dns_policies.pending_removals`), never a list
 * carried by the queued job. Provider calls are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const setCalls: Array<Record<string, unknown>> = [];
const mockDb = { select: vi.fn(), insert: vi.fn(), delete: vi.fn(), update: vi.fn() };

vi.mock('../db', () => ({
  db: mockDb,
  withSystemDbAccessContext: <T>(fn: () => T): T => fn(),
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
}));

const createDnsProviderMock = vi.fn();
vi.mock('../services/dnsProviders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/dnsProviders')>();
  return { ...actual, createDnsProvider: createDnsProviderMock };
});
vi.mock('../services/secretCrypto', () => ({
  decryptForColumn: (_t: string, _c: string, v: unknown) => v ?? 'decrypted',
}));
vi.mock('../services/eventOutbox', () => ({ stageEvents: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../services/eventBus', () => ({
  EVENT_TYPES: { DNS_THREAT_BLOCKED: 'dns.threat.blocked' },
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));

const { processPolicySync } = await import('./dnsSyncJob');

function selectReturning(rows: unknown[]) {
  const chain: Record<string, unknown> = {};
  for (const m of ['from', 'where', 'innerJoin']) chain[m] = vi.fn().mockReturnValue(chain);
  chain.limit = vi.fn().mockResolvedValue(rows);
  return chain;
}

const REMOVED_AT = '2026-10-02T00:00:00.000Z';

function setup(domains: string[], pendingRemovals: unknown) {
  mockDb.select.mockReturnValue(
    selectReturning([
      {
        policy: {
          updatedAt: new Date('2027-03-01T00:00:00Z'),
          id: 'pol-1',
          type: 'blocklist',
          domains: domains.map((domain) => ({ domain })),
          lastSynced: null,
          pendingRemovals,
        },
        integration: { id: 'int-1', orgId: 'org-1', provider: 'pihole', apiKey: 'k', apiSecret: 's', config: {} },
      },
    ]),
  );
  const provider = {
    addBlocklistDomain: vi.fn().mockResolvedValue(undefined),
    removeBlocklistDomain: vi.fn().mockResolvedValue(undefined),
    addAllowlistDomain: vi.fn().mockResolvedValue(undefined),
    removeAllowlistDomain: vi.fn().mockResolvedValue(undefined),
  };
  createDnsProviderMock.mockReturnValue(provider);
  return provider;
}

beforeEach(() => {
  vi.clearAllMocks();
  setCalls.length = 0;
  mockDb.update.mockImplementation(() => ({
    set: vi.fn().mockImplementation((p: Record<string, unknown>) => {
      setCalls.push(p);
      // The row was not edited meanwhile, so the guarded update marks it.
      return { where: vi.fn(() => Object.assign(Promise.resolve(undefined), { returning: async () => [{ id: 'policy' }] })) };
    }),
  }));
});

describe('processPolicySync removals come from the server record', () => {
  it('ignores job-listed removals that are not in the server record', async () => {
    const provider = setup(['keep.example'], []);

    const res = await processPolicySync({
      type: 'sync-policy',
      policyId: 'pol-1',
      operations: { add: [], remove: ['other-policy.example', 'manual-entry.example'] },
    });

    expect(provider.removeBlocklistDomain).not.toHaveBeenCalled();
    expect(res.removed).toBe(0);
  });

  it('a job queued with a removal list the server did not record leaves the policy in error naming those domains', async () => {
    const provider = setup(['keep.example'], []);

    await processPolicySync({
      type: 'sync-policy',
      policyId: 'pol-1',
      operations: { add: [], remove: ['dropped-earlier.example', 'keep.example'] },
    });

    expect(provider.removeBlocklistDomain).not.toHaveBeenCalled();
    expect(setCalls.some((p) => p.syncStatus === 'synced')).toBe(false);
    const recorded = setCalls.find((p) => p.syncStatus === 'error');
    expect(recorded).toBeDefined();
    expect(String(recorded?.syncError)).toContain('dropped-earlier.example');
    expect(String(recorded?.syncError)).not.toContain('keep.example');
  });

  it('a job removal list covered by the record or the policy still marks the policy synced', async () => {
    const provider = setup(['back.example'], [{ domain: 'gone.example', removedAt: REMOVED_AT }]);

    await processPolicySync({
      type: 'sync-policy',
      policyId: 'pol-1',
      operations: { add: [], remove: ['back.example', 'GONE.example'] },
    });

    expect(provider.removeBlocklistDomain.mock.calls.map((c) => c[0])).toEqual(['gone.example']);
    expect(setCalls.find((p) => p.syncStatus === 'synced')).toBeDefined();
    expect(setCalls.some((p) => p.syncStatus === 'error')).toBe(false);
  });

  it('removes the recorded domains even when the job lists none', async () => {
    const provider = setup(['keep.example'], [{ domain: 'gone.example', removedAt: REMOVED_AT }]);

    const res = await processPolicySync({ type: 'sync-policy', policyId: 'pol-1' });

    expect(provider.removeBlocklistDomain.mock.calls.map((c) => c[0])).toEqual(['gone.example']);
    expect(res.removed).toBe(1);
  });

  it('never removes a recorded domain that is back in the policy', async () => {
    const provider = setup(['back.example'], [{ domain: 'back.example', removedAt: REMOVED_AT }]);

    await processPolicySync({ type: 'sync-policy', policyId: 'pol-1', operations: { add: [], remove: ['back.example'] } });

    expect(provider.removeBlocklistDomain).not.toHaveBeenCalled();
  });

  it('clears the processed record entries when the sync succeeds', async () => {
    setup([], [{ domain: 'gone.example', removedAt: REMOVED_AT }]);

    await processPolicySync({ type: 'sync-policy', policyId: 'pol-1' });

    const synced = setCalls.find((p) => p.syncStatus === 'synced');
    expect(synced).toBeDefined();
    expect(synced).toHaveProperty('pendingRemovals');
  });

  it('keeps the record when the provider call fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = setup([], [{ domain: 'gone.example', removedAt: REMOVED_AT }]);
    provider.removeBlocklistDomain.mockRejectedValueOnce(new Error('provider down'));

    await expect(processPolicySync({ type: 'sync-policy', policyId: 'pol-1' })).rejects.toThrow();

    expect(setCalls.some((p) => 'pendingRemovals' in p)).toBe(false);
  });

  it('does not report synced when a queued job lists removals the server has no record of', async () => {
    const provider = setup(['keep.example'], [{ domain: 'gone.example', removedAt: REMOVED_AT }]);

    await processPolicySync({
      type: 'sync-policy',
      policyId: 'pol-1',
      operations: { add: [], remove: ['gone.example', 'queued-before-upgrade.example'] },
    });

    // Removal authority still comes only from the record.
    expect(provider.removeBlocklistDomain.mock.calls.map((c) => c[0])).toEqual(['gone.example']);
    expect(setCalls.some((p) => p.syncStatus === 'synced')).toBe(false);
    const flagged = setCalls.find((p) => p.syncStatus === 'error');
    expect(flagged).toBeDefined();
    expect(String(flagged?.syncError)).toContain('queued-before-upgrade.example');
    expect(String(flagged?.syncError)).not.toContain('gone.example');
    // The work this run did is still recorded, so it is not repeated.
    expect(flagged).toHaveProperty('pendingRemovals');
    expect(flagged?.lastSynced).toBeInstanceOf(Date);
  });

  it('reports synced when every job-listed removal is recorded or back in the policy', async () => {
    setup(['back.example'], [{ domain: 'gone.example', removedAt: REMOVED_AT }]);

    await processPolicySync({
      type: 'sync-policy',
      policyId: 'pol-1',
      operations: { add: [], remove: ['GONE.example', 'back.example'] },
    });

    expect(setCalls.some((p) => p.syncStatus === 'synced')).toBe(true);
    expect(setCalls.some((p) => p.syncStatus === 'error')).toBe(false);
  });

  it('bounds the domain list named in the sync error', async () => {
    setup([], []);
    const queued = Array.from({ length: 30 }, (_, i) => `d${i}.example`);

    await processPolicySync({ type: 'sync-policy', policyId: 'pol-1', operations: { add: [], remove: queued } });

    const flagged = setCalls.find((p) => p.syncStatus === 'error');
    expect(String(flagged?.syncError)).toContain('d0.example');
    expect(String(flagged?.syncError)).not.toContain('d29.example');
    expect(String(flagged?.syncError)).toMatch(/and 20 more/);
  });

  it('ignores malformed record entries', async () => {
    const provider = setup([], [{ domain: 42 }, 'bare-string.example', null, { domain: 'ok.example', removedAt: REMOVED_AT }]);

    await processPolicySync({ type: 'sync-policy', policyId: 'pol-1' });

    expect(provider.removeBlocklistDomain.mock.calls.map((c) => c[0])).toEqual(['ok.example']);
  });
});
