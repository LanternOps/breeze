/**
 * groupMembership.ts loads deviceMembershipReferences.ts, and many route and
 * job suites load groupMembership.ts with partial mocks of the schema and
 * drizzle (a schema mock with no `deviceGroups`, a drizzle mock with no `sql`).
 * Those suites load the module and never call it, so it must read no schema
 * column, build no SQL and load no module that does, until it is called.
 * The modules groupMembership.ts itself already loads (the plan and lock
 * helpers) are stubbed: what is checked is what this module adds.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('drizzle-orm', () => ({}));
vi.mock('../db', () => ({}));
vi.mock('../db/schema', () => ({}));
vi.mock('./deviceMembershipDiff', () => ({ orderByGroupReferences: vi.fn() }));
vi.mock('./deviceGroupOwnership', () => ({ tryAcquireGroupOrgMembershipLocksShared: vi.fn() }));

describe('deviceMembershipReferences module load', () => {
  it('loads with empty schema, db and drizzle mocks', async () => {
    const mod = await import('./deviceMembershipReferences');
    expect(typeof mod.deferReferencingGroups).toBe('function');
  });
});

describe('referencingGroupBusy', () => {
  it('is the busy error itself, or every busy error of an AggregateError merged; null when any other error is among them', async () => {
    const { ReferencingGroupBusyError, referencingGroupBusy } = await import('./deviceMembershipReferences');
    const first = new ReferencingGroupBusyError('device', 'org', ['b1']);
    const second = new ReferencingGroupBusyError('device', 'org', ['b2', 'b1']);
    expect(referencingGroupBusy(first)).toBe(first);
    expect(referencingGroupBusy(new AggregateError([first, second]))).toMatchObject({ deviceId: 'device', orgId: 'org', groupIds: ['b1', 'b2'] });
    expect(referencingGroupBusy(new AggregateError([first, new Error('filter failed')]))).toBeNull();
    expect(referencingGroupBusy(new AggregateError([]))).toBeNull();
    expect(referencingGroupBusy(new Error('other'))).toBeNull();
  });
});
