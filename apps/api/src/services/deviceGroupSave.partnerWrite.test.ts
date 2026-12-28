import { beforeEach, describe, expect, it, vi } from 'vitest';

const writes = vi.hoisted(() => ({ insert: vi.fn(), update: vi.fn() }));

vi.mock('../db', () => ({
  db: {
    insert: (...args: unknown[]) => { writes.insert(...args); throw new Error('no write expected'); },
    update: (...args: unknown[]) => { writes.update(...args); throw new Error('no write expected'); },
    select: () => { throw new Error('no read expected'); },
  },
  withDbTransactionIfHeld: (fn: () => unknown) => fn(),
}));
vi.mock('../jobs/partnerGroupEvaluationJobs', () => ({ requestPartnerGroupEvaluationAfterCommit: vi.fn() }));
vi.mock('../jobs/peripheralJobs', () => ({ schedulePeripheralPolicyDevice: vi.fn() }));

import { createPartnerDeviceGroup, updatePartnerDeviceGroup, type DeviceGroupRow } from './deviceGroupSave';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from './partnerWideAccess';
import type { AuthContext } from '../middleware/auth';

const PARTNER_ID = '11111111-1111-4111-8111-111111111111';
const RULE = { operator: 'AND' as const, conditions: [{ field: 'osType', operator: 'equals' as const, value: 'windows' }] };
const GROUP = {
  id: '22222222-2222-4222-8222-222222222222', orgId: null, partnerId: PARTNER_ID, siteId: null, name: 'Partner wide',
  type: 'dynamic', filterConditions: RULE, filterFieldsUsed: ['osType'], filterRevision: 1,
} as unknown as DeviceGroupRow;

const auth = (overrides: Partial<AuthContext>) => ({ scope: 'partner', partnerId: PARTNER_ID, ...overrides }) as AuthContext;

describe('partner-owned device group saves check the partner-wide write capability', () => {
  beforeEach(() => { writes.insert.mockClear(); writes.update.mockClear(); });

  for (const [label, caller] of [
    ['a partner user with selected organization access', auth({ partnerOrgAccess: 'selected' } as Partial<AuthContext>)],
    ['an organization-scoped caller', auth({ scope: 'organization', orgId: '33333333-3333-4333-8333-333333333333' } as Partial<AuthContext>)],
  ] as const) {
    it(`refuses a create by ${label}, and writes nothing`, async () => {
      const saved = await createPartnerDeviceGroup(caller, { name: 'Partner wide', filterConditions: RULE, createdBy: null });
      expect(saved).toEqual({ ok: false, refusal: { status: 403, body: { error: PARTNER_WIDE_WRITE_DENIED_MESSAGE } } });
      expect(writes.insert).not.toHaveBeenCalled();
    });

    it(`refuses an update by ${label}, and writes nothing`, async () => {
      const saved = await updatePartnerDeviceGroup(caller, GROUP, { name: 'Renamed' });
      expect(saved).toEqual({ ok: false, refusal: { status: 403, body: { error: PARTNER_WIDE_WRITE_DENIED_MESSAGE } } });
      expect(writes.update).not.toHaveBeenCalled();
    });
  }

  it('refuses a create for a partner other than the caller\'s', async () => {
    const saved = await createPartnerDeviceGroup(auth({ partnerOrgAccess: 'all', partnerId: null } as Partial<AuthContext>), { name: 'P', filterConditions: RULE, createdBy: null });
    expect(saved.ok).toBe(false);
    expect(writes.insert).not.toHaveBeenCalled();
  });
});

describe('a partner group rule sent back unchanged (#14387)', () => {
  const STORED = { operator: 'AND' as const, conditions: [
    { field: 'osType', operator: 'equals' as const, value: 'windows' },
    { field: 'uptimeSeconds', operator: 'greaterThan' as const, value: '' },
  ] };
  const stored = { ...GROUP, filterConditions: STORED } as unknown as DeviceGroupRow;
  const writer = auth({ partnerOrgAccess: 'all' } as Partial<AuthContext>);

  beforeEach(() => { writes.update.mockClear(); });

  // Past the rule checks the save reads the database, which this test has not.
  it('passes the rule checks', async () => {
    await expect(updatePartnerDeviceGroup(writer, stored, { name: 'Renamed', filterConditions: structuredClone(STORED) }))
      .rejects.toThrow(/no (read|write) expected/);
  });

  it('refuses a changed rule holding the same value', async () => {
    const changed = { ...STORED, conditions: [STORED.conditions[1]!] };
    const saved = await updatePartnerDeviceGroup(writer, stored, { filterConditions: changed });
    expect(saved.ok).toBe(false);
    expect(!saved.ok && saved.refusal.status).toBe(400);
    expect(writes.update).not.toHaveBeenCalled();
  });
});

describe('an unchanged partner rule is compared as it is stored (#14387)', () => {
  // As stored: ISO text, and a key a request body loses in parsing.
  const STORED = { operator: 'AND' as const, conditions: [
    { field: 'lastSeenAt', operator: 'between' as const, value: { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' }, id: 'row-1' },
    { field: 'uptimeSeconds', operator: 'greaterThan' as const, value: '' },
  ] };
  const stored = { ...GROUP, filterConditions: STORED } as unknown as DeviceGroupRow;
  const writer = auth({ partnerOrgAccess: 'all' } as Partial<AuthContext>);

  beforeEach(() => { writes.update.mockClear(); });

  it('reads a rule holding each stored date as a Date, without the extra key, as unchanged', async () => {
    const parsed = { operator: 'AND' as const, conditions: [
      { field: 'lastSeenAt', operator: 'between' as const, value: { from: new Date('2026-01-01'), to: new Date('2026-02-01') } },
      { field: 'uptimeSeconds', operator: 'greaterThan' as const, value: '' },
    ] };
    await expect(updatePartnerDeviceGroup(writer, stored, { name: 'Renamed', filterConditions: parsed as never }))
      .rejects.toThrow(/no (read|write) expected/);
  });

  it('reads a Date as a change against any text other than its own ISO text', async () => {
    const dateOnly = { ...GROUP, filterConditions: { ...STORED, conditions: [
      { ...STORED.conditions[0]!, value: { from: '2026-01-01', to: '2026-02-01T00:00:00.000Z' } },
      STORED.conditions[1]!,
    ] } } as unknown as DeviceGroupRow;
    const parsed = { operator: 'AND' as const, conditions: [
      { field: 'lastSeenAt', operator: 'between' as const, value: { from: new Date('2026-01-01'), to: new Date('2026-02-01') } },
      { field: 'uptimeSeconds', operator: 'greaterThan' as const, value: '' },
    ] };
    const saved = await updatePartnerDeviceGroup(writer, dateOnly, { filterConditions: parsed as never });
    expect(!saved.ok && saved.refusal.status).toBe(400);
    expect(writes.update).not.toHaveBeenCalled();
  });

  it('still reads a different date as a change', async () => {
    const changed = { operator: 'AND' as const, conditions: [
      { field: 'lastSeenAt', operator: 'between' as const, value: { from: new Date('2026-01-02'), to: new Date('2026-02-01') } },
      { field: 'uptimeSeconds', operator: 'greaterThan' as const, value: '' },
    ] };
    const saved = await updatePartnerDeviceGroup(writer, stored, { filterConditions: changed as never });
    expect(!saved.ok && saved.refusal.status).toBe(400);
  });
});

describe('a partner rule edited to a date the calendar does not have (#14387)', () => {
  // A valid range, 2 March to 1 April 2026. 30 February is a different text
  // that a date parser rolls forward to 2 March.
  const VALID = { operator: 'AND' as const, conditions: [
    { field: 'lastSeenAt', operator: 'between' as const, value: { from: '2026-03-02', to: '2026-04-01' } },
  ] };
  const stored = { ...GROUP, filterConditions: VALID } as unknown as DeviceGroupRow;
  const writer = auth({ partnerOrgAccess: 'all' } as Partial<AuthContext>);

  beforeEach(() => { writes.update.mockClear(); });

  it('is refused with 400 naming the value, and the stored rule is not written', async () => {
    const edited = { operator: 'AND' as const, conditions: [
      { field: 'lastSeenAt', operator: 'between' as const, value: { from: '2026-02-30', to: '2026-04-01' } },
    ] };
    const saved = await updatePartnerDeviceGroup(writer, stored, { filterConditions: edited as never });
    expect(saved.ok).toBe(false);
    expect(!saved.ok && saved.refusal.status).toBe(400);
    expect(!saved.ok && JSON.stringify(saved.refusal.body)).toContain('2026-02-30');
    expect(writes.update).not.toHaveBeenCalled();
    expect(stored.filterConditions).toEqual(VALID);
  });

  it('still reads the valid rule sent back as unchanged', async () => {
    await expect(updatePartnerDeviceGroup(writer, stored, { name: 'Renamed', filterConditions: structuredClone(VALID) as never }))
      .rejects.toThrow(/no (read|write) expected/);
  });
});

describe('a partner group whose stored rule nests deeper than a rule may be (#14387)', () => {
  let deep: unknown = { field: 'hostname', operator: 'equals', value: 'x' };
  for (let i = 0; i < 20_000; i++) deep = { operator: 'AND', conditions: [deep] };
  const stored = { ...GROUP, filterConditions: deep } as unknown as DeviceGroupRow;
  const writer = auth({ partnerOrgAccess: 'all' } as Partial<AuthContext>);

  it('takes a valid replacement through the full check, without a stack overflow', async () => {
    await expect(updatePartnerDeviceGroup(writer, stored, { filterConditions: structuredClone(RULE) }))
      .rejects.toThrow(/no (read|write) expected/);
  });

  it('refuses a replacement the full check refuses', async () => {
    const bad = { operator: 'AND' as const, conditions: [{ field: 'uptimeSeconds', operator: 'greaterThan' as const, value: 'soon' }] };
    const saved = await updatePartnerDeviceGroup(writer, stored, { filterConditions: bad });
    expect(!saved.ok && saved.refusal.status).toBe(400);
  });
});
