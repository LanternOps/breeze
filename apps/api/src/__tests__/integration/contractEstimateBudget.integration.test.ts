/**
 * What the contract estimates may spend on rule-based device groups: one time
 * budget for all of them, each group once per request, and no rule value in the
 * log. Real Postgres, as breeze_app. Date.now is moved to make the budget run out.
 */
import './setup';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const engine = vi.hoisted(() => ({ bounded: vi.fn(), single: vi.fn(), afterCall: (_n: number) => {} }));
vi.mock('../../services/filterEngine', async (original) => {
  const actual = await original<typeof import('../../services/filterEngine')>();
  return {
    ...actual,
    withFilterStatementTimeout: async (...args: Parameters<typeof actual.withFilterStatementTimeout>) => {
      engine.bounded(args[1]);
      try { return await actual.withFilterStatementTimeout(...args); } finally { engine.afterCall(engine.bounded.mock.calls.length); }
    },
    evaluateFilter: (...args: Parameters<typeof actual.evaluateFilter>) => { engine.single(); return actual.evaluateFilter(...args); },
  };
});

import { getContractTotals } from '../../services/contractListQuery';
import { listContracts } from '../../services/contractService';
import { addContract, addDevice, addGroup, seedEveryLineType, seedTenant, type Tenant } from './billingListFixtures';

const rule = (field: string, operator: string, value: string) => ({ operator: 'AND', conditions: [{ field, operator, value }] });
const SERVERS = rule('deviceRole', 'equals', 'server');
const BAD_PATTERN = rule('hostname', 'matches', '(');
const groupId = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

/** One contract of 10.00 per server for each rule, in the order of the group ids. */
async function seedGroups(t: Tenant, rules: object[]) {
  await addDevice(t, 'server');
  for (const [i, filterConditions] of rules.entries()) {
    const g = await addGroup(t, { id: groupId(i), type: 'dynamic', filterConditions: filterConditions as never });
    await addContract(t, { name: `C${i}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) },
      [{ lineType: 'per_device_group', deviceGroupId: g.id, deviceGroupName: g.name }]);
  }
}

describe('contract estimates: rule-based device groups', () => {
  let shift = 0;
  beforeEach(() => {
    shift = 0;
    engine.bounded.mockClear();
    engine.single.mockClear();
    engine.afterCall = () => {};
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => now() + shift);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('evaluates every group while the budget lasts', async () => {
    const t = await seedTenant();
    await seedGroups(t, Array(30).fill(SERVERS));
    const totals = await t.asPartner(() => getContractTotals({}, t.partnerActor));
    expect(totals).toMatchObject({ activeCount: 30, excludedCount: 0, monthlyRecurring: [{ currencyCode: 'USD', amount: '300.00' }] });
    expect(engine.bounded).toHaveBeenCalledTimes(2);
  });

  it('counts the groups left over as "no estimate" when the budget runs out', async () => {
    const t = await seedTenant();
    await seedGroups(t, Array(30).fill(SERVERS));
    engine.afterCall = () => { shift = 60_000; };
    const totals = await t.asPartner(() => getContractTotals({}, t.partnerActor));
    expect(totals).toMatchObject({ activeCount: 30, excludedCount: 5, monthlyRecurring: [{ currencyCode: 'USD', amount: '250.00' }] });
    expect(engine.bounded).toHaveBeenCalledTimes(1);
  });

  it('gives a statement no more than what is left of the budget', async () => {
    const t = await seedTenant();
    await seedGroups(t, Array(30).fill(SERVERS));
    engine.afterCall = () => { shift = 2_800; };
    await t.asPartner(() => getContractTotals({}, t.partnerActor));
    expect(engine.bounded).toHaveBeenCalledTimes(2);
    expect(engine.bounded.mock.calls[1]![0]?.timeoutMs).toBeLessThanOrEqual(200);
  });

  it('spends the budget on every batch before it takes a failed one apart', async () => {
    const t = await seedTenant();
    await seedGroups(t, [BAD_PATTERN, ...Array(25).fill(SERVERS)]);
    engine.afterCall = (n) => { if (n === 2) shift = 60_000; };
    const totals = await t.asPartner(() => getContractTotals({}, t.partnerActor));
    // The batch of 25 failed; the last group had a batch of its own.
    expect(totals).toMatchObject({ activeCount: 26, excludedCount: 25, monthlyRecurring: [{ amount: '10.00' }] });
    expect(engine.bounded).toHaveBeenCalledTimes(2);
  });

  it('logs a failed batch without its statement and without the values of its rules', async () => {
    const t = await seedTenant();
    await seedGroups(t, [BAD_PATTERN, rule('hostname', 'equals', 'zebra-value'), SERVERS]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const totals = await t.asPartner(() => getContractTotals({}, t.partnerActor));
    expect(totals).toMatchObject({ activeCount: 3, excludedCount: 1 });
    const logged = inspect(warn.mock.calls, { depth: 10, maxStringLength: null });
    expect(logged).toContain('2201B');
    expect(logged).not.toContain('zebra-value');
    expect(logged).not.toMatch(/select/i);
  });

  it('evaluates each group once for a page sorted by estimate, the first and a further one', async () => {
    const t = await seedTenant();
    await seedGroups(t, Array(6).fill(SERVERS));
    const query = { limit: 4, sort: 'estimate', dir: 'desc' } as const;
    const first = await t.asPartner(() => listContracts(query, t.partnerActor));
    expect(first.map((r) => r.estimatedPeriodValue)).toEqual(Array(4).fill('10.00'));
    expect([engine.bounded.mock.calls.length, engine.single.mock.calls.length]).toEqual([1, 0]);
    engine.bounded.mockClear();
    const second = await t.asPartner(() => listContracts({ ...query, cursor: first.at(-1)!.id }, t.partnerActor));
    expect(new Set([...first, ...second].map((r) => r.id)).size).toBe(6);
    expect([engine.bounded.mock.calls.length, engine.single.mock.calls.length]).toEqual([1, 0]);
  });

  it('shows the same rows sorted by estimate as in the default order, for every line type', async () => {
    const t = await seedTenant();
    await seedEveryLineType(t);
    for (const [run, actor] of [[t.asPartner, t.partnerActor], [t.asOrgA, t.siteActor]] as const) {
      const [plain, sorted] = await run(async () => [
        await listContracts({ limit: 100 }, actor), await listContracts({ limit: 100, sort: 'estimate' }, actor),
      ] as const);
      const byName = (rows: typeof plain) => [...rows].sort((a, b) => (a.name < b.name ? -1 : 1));
      expect(plain.length).toBeGreaterThan(0);
      expect(byName(sorted)).toEqual(byName(plain));
    }
  });
});
