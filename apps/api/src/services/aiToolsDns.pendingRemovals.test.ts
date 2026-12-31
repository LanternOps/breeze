/**
 * manage_dns_policy writes the policy's removal record (the list the provider
 * sync removes from) in the same UPDATE that rewrites the domains, so a domain
 * the tool drops is removed upstream at the next sync. The record's SQL is
 * evaluated against real Postgres in dnsPolicyPendingRemovals.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  runAfterDbContextCommit: (_label: string, work: () => unknown) => { void work(); },
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() },
}));
vi.mock('../jobs/dnsSyncJob', () => ({ schedulePolicySync: vi.fn(async () => 'job') }));
vi.mock('./dnsPolicyPendingRemovals', () => ({
  pendingRemovalsAfterEdit: vi.fn((input: unknown) => ({ pendingRemovalsAfterEdit: input })),
}));

import { db } from '../db';
import { registerDnsTools } from './aiToolsDns';
import { pendingRemovalsAfterEdit } from './dnsPolicyPendingRemovals';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';

const INTEGRATION_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';

function handler(): AiTool['handler'] {
  const reg = new Map<string, AiTool>();
  registerDnsTools(reg);
  return reg.get('manage_dns_policy')!.handler;
}

const auth = {
  principal: { kind: 'user_session' },
  user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
  token: {} as never, partnerId: null, orgId: 'org-1', scope: 'organization',
  accessibleOrgIds: ['org-1'], orgCondition: () => undefined, canAccessOrg: () => true,
} as unknown as AuthContext;

function chain(result: unknown): any {
  const p: any = Promise.resolve(result);
  for (const m of ['from', 'where', 'orderBy', 'limit']) p[m] = () => p;
  return p;
}

describe('manage_dns_policy — the removal record', () => {
  let set: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockImplementation(((cols?: unknown) => cols
      ? chain([{ id: INTEGRATION_ID, orgId: 'org-1' }])
      : chain([{ id: POLICY_ID, domains: [{ domain: 'a.example' }, { domain: 'b.example' }] }])) as never);
    set = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    vi.mocked(db.update).mockReturnValue({ set } as never);
  });

  it('a remove action records the dropped domains in the same update as the domains', async () => {
    const parsed = JSON.parse(await handler()(
      { integrationId: INTEGRATION_ID, action: 'remove_block', domains: ['A.example', 'missing.example'] }, auth,
    ));

    expect(parsed.success).toBe(true);
    expect(parsed.removed).toBe(1);
    expect(pendingRemovalsAfterEdit).toHaveBeenCalledWith({ removed: ['a.example'], added: [] });
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledTimes(1);
    const written = set.mock.calls[0]![0];
    expect(written.domains.map((d: { domain: string }) => d.domain)).toEqual(['b.example']);
    expect(written.pendingRemovals).toBe(vi.mocked(pendingRemovalsAfterEdit).mock.results[0]!.value);
  });

  it('an add action takes re-added domains out of the record in the same update', async () => {
    await handler()({ integrationId: INTEGRATION_ID, action: 'add_block', domains: ['c.example', 'a.example'] }, auth);

    expect(pendingRemovalsAfterEdit).toHaveBeenCalledWith({ removed: [], added: ['c.example'] });
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0]![0].pendingRemovals).toBe(vi.mocked(pendingRemovalsAfterEdit).mock.results[0]!.value);
  });
});
