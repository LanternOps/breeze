import { describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { EdrTenantClaimedError, lockAndFindOtherMapping } from './mappingGuard';

const dialect = new PgDialect();
const O = {
  partnerId: '00000000-0000-4000-8000-0000000000a1',
  provider: 'bitdefender',
  vendorTenantId: 'company-1',
  exceptTenantId: '33333333-3333-4333-8333-333333333333',
};

function makeTx(found: unknown[]) {
  const order: string[] = [];
  const seen: { lock?: { sql: string; params: unknown[] }; where?: { sql: string; params: unknown[] } } = {};
  const chain = {
    from: vi.fn(() => chain),
    innerJoin: vi.fn(() => chain),
    where: vi.fn((w: SQL) => { seen.where = dialect.sqlToQuery(w); return chain; }),
    orderBy: vi.fn(() => chain),
    limit: vi.fn(async () => { order.push('select'); return found; }),
  };
  const tx = {
    execute: vi.fn(async (q: SQL) => { order.push('lock'); seen.lock = dialect.sqlToQuery(q); return []; }),
    select: vi.fn(() => chain),
  };
  return { tx: tx as never, order, seen };
}

describe('lockAndFindOtherMapping', () => {
  it('takes the lock in its OWN statement, then looks (a snapshot taken with the lock would be stale)', async () => {
    const { tx, order, seen } = makeTx([]);
    expect(await lockAndFindOtherMapping(tx, O)).toBeNull();
    expect(order).toEqual(['lock', 'select']);
    expect(seen.lock!.sql).toMatch(/pg_advisory_xact_lock\(hashtextextended\(\$1(::text)?, 0\)\)/);
    expect(seen.lock!.params).toEqual([`edr_vendor_tenant:${O.partnerId}:bitdefender:company-1`]);
  });

  it('looks for a MAPPED row of the same partner, vendor and vendor tenant, other than this one, in any connection state', async () => {
    const { tx, seen } = makeTx([]);
    await lockAndFindOtherMapping(tx, O);
    expect(seen.where!.params).toEqual([O.partnerId, 'bitdefender', 'company-1', O.exceptTenantId]);
    expect(seen.where!.sql).toContain('"edr_tenants"."org_id" is not null');
    expect(seen.where!.sql).toContain('"edr_tenants"."id" <>');
    expect(seen.where!.sql).not.toMatch(/is_active|vendor_missing_since|"status"/);
  });

  it('returns the holder', async () => {
    const holder = { tenantId: 't', connectionId: 'c', connectionName: 'Partner key' };
    expect(await lockAndFindOtherMapping(makeTx([holder]).tx, O)).toEqual(holder);
  });
});

describe('EdrTenantClaimedError', () => {
  it('names the holding connection and carries the wire code', () => {
    const other = { tenantId: 't', connectionId: 'c', connectionName: 'Partner key' };
    const err = new EdrTenantClaimedError(other);
    expect(err).toMatchObject({ name: 'EdrTenantClaimedError', code: 'tenant_mapped_elsewhere', other });
    expect(err.message).toBe('This vendor tenant is already mapped through the connection "Partner key". Unmap it there first.');
  });
});
