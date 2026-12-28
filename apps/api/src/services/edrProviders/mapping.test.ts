import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// The guard has its own suite (mappingGuard.test.ts, real Postgres in
// edrTenantMappingGuard.integration.test.ts). Here: who calls it, when, and what a hit does.
const guard = vi.hoisted(() => ({ find: vi.fn() }));
vi.mock('./mappingGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./mappingGuard')>()),
  lockAndFindOtherMapping: guard.find,
}));

import {
  autoMapEdrTenants,
  listNameSuggestions,
  remapEdrTenant,
  RemapEdrTenantError,
} from './mapping';

const PARTNER = '00000000-0000-4000-8000-0000000000a1';
const OTHER_PARTNER = '00000000-0000-4000-8000-0000000000a2';
const CONN = { id: '00000000-0000-4000-8000-0000000000c1', partnerId: PARTNER, provider: 'bitdefender' };
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const TENANT = '33333333-3333-4333-8333-333333333333';
const actor = { partnerId: PARTNER, userId: null };
const dialect = new PgDialect();
const render = (value: unknown): string => {
  const q = dialect.sqlToQuery(value as SQL);
  return `${q.sql} ${JSON.stringify(q.params)}`;
};

type Op = { kind: string; table?: string; set?: Record<string, unknown>; where?: unknown; locked?: boolean; sql?: string };

function makeTx(opts: { selects?: unknown[][]; updates?: unknown[][]; deletes?: unknown[][]; executes?: unknown[][] } = {}) {
  const selects = [...(opts.selects ?? [])];
  const updates = [...(opts.updates ?? [])];
  const deletes = [...(opts.deletes ?? [])];
  const executes = [...(opts.executes ?? [])];
  const ops: Op[] = [];
  const chainFor = (op: Op, result: () => unknown) => {
    const chain: Record<string, unknown> = {};
    chain.from = vi.fn(() => chain);
    chain.innerJoin = vi.fn(() => chain);
    chain.where = vi.fn((w: unknown) => { op.where = w; return chain; });
    chain.set = vi.fn((s: Record<string, unknown>) => { op.set = s; return chain; });
    chain.for = vi.fn(() => { op.locked = true; return chain; });
    chain.limit = vi.fn(() => chain);
    chain.returning = vi.fn(() => chain);
    (chain as { then: unknown }).then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(result()).then(res, rej);
    return chain;
  };
  const tx = {
    select: vi.fn(() => { const op: Op = { kind: 'select' }; ops.push(op); return chainFor(op, () => selects.shift() ?? []); }),
    update: vi.fn((t: never) => { const op: Op = { kind: 'update', table: getTableName(t) }; ops.push(op); return chainFor(op, () => updates.shift() ?? []); }),
    delete: vi.fn((t: never) => { const op: Op = { kind: 'delete', table: getTableName(t) }; ops.push(op); return chainFor(op, () => deletes.shift() ?? []); }),
    execute: vi.fn((s: SQL) => { ops.push({ kind: 'execute', sql: render(s) }); return Promise.resolve(executes.shift() ?? []); }),
    transaction: vi.fn(),
  };
  return { tx: tx as never, ops };
}

beforeEach(() => { guard.find.mockReset().mockResolvedValue(null); });

describe('remapEdrTenant', () => {
  const tenantRow = (over: Record<string, unknown> = {}) => ({
    id: TENANT, partnerId: PARTNER, orgId: ORG_A, vendorTenantId: 'company-1', provider: 'bitdefender', ...over,
  });
  const orgRow = (over: Record<string, unknown> = {}) => ({ id: ORG_B, partnerId: PARTNER, type: 'customer', ...over });

  it('detaches detections and actions, deletes endpoints, THEN moves the tenant (statement order)', async () => {
    const { tx, ops } = makeTx({
      selects: [[tenantRow()], [orgRow()]],
      updates: [[{ id: 'd1' }, { id: 'd2' }], [{ id: 'a1' }], []],
      deletes: [[{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }]],
    });
    const out = await remapEdrTenant(tx, actor, TENANT, ORG_B);
    expect(out).toEqual({
      tenantId: TENANT, previousOrgId: ORG_A, orgId: ORG_B,
      endpointsDeleted: 3, detectionsDetached: 2, actionsDetached: 1,
    });

    expect(ops.filter((o) => o.kind !== 'select').map((o) => `${o.kind}:${o.table}`)).toEqual([
      'update:edr_detections', 'update:edr_actions', 'delete:edr_endpoints', 'update:edr_tenants',
    ]);

    const [detections, actions, , tenant] = ops.filter((o) => o.kind !== 'select');
    for (const op of [detections!, actions!]) {
      expect(op.set).toMatchObject({ tenantId: null, endpointId: null });
      expect(op.set!.detachedAt).toBeInstanceOf(Date);
      expect(render(op.where)).toContain('"detached_at" is null');
    }
    expect(tenant!.set).toMatchObject({
      orgId: ORG_B, mappingSource: 'manual', detectionCursor: null, openDetectionCount: 0, endpointCount: 0,
    });
  });

  it('locks the tenant row FOR UPDATE', async () => {
    const { tx, ops } = makeTx({ selects: [[tenantRow()], [orgRow()]] });
    await remapEdrTenant(tx, actor, TENANT, ORG_B);
    expect(ops[0]!.locked).toBe(true);
  });

  it('un-mapping (org -> NULL) also tombstones, and records manual_unmapped', async () => {
    const { tx, ops } = makeTx({ selects: [[tenantRow()]], updates: [[{ id: 'd1' }], [], []] });
    const out = await remapEdrTenant(tx, actor, TENANT, null);
    expect(out.orgId).toBeNull();
    expect(out.detectionsDetached).toBe(1);
    expect(ops.at(-1)!.set).toMatchObject({ orgId: null, mappingSource: 'manual_unmapped' });
    expect(ops.filter((o) => o.kind === 'select')).toHaveLength(1); // no org lookup for NULL
  });

  it('same org is a no-op except confirming the mapping source (no detach, no delete)', async () => {
    const { tx, ops } = makeTx({ selects: [[tenantRow()], [orgRow({ id: ORG_A })]] });
    const out = await remapEdrTenant(tx, actor, TENANT, ORG_A);
    expect(out).toMatchObject({ endpointsDeleted: 0, detectionsDetached: 0, actionsDetached: 0 });
    const writes = ops.filter((o) => o.kind !== 'select');
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ kind: 'update', table: 'edr_tenants' });
    expect(Object.keys(writes[0]!.set!).sort()).toEqual(['mappingSource', 'updatedAt']);
    expect(writes[0]!.set!.mappingSource).toBe('manual');
  });

  it('refuses the holding org and writes nothing', async () => {
    const { tx, ops } = makeTx({ selects: [[tenantRow()], [orgRow({ type: 'unassigned_pool' })]] });
    await expect(remapEdrTenant(tx, actor, TENANT, ORG_B)).rejects.toMatchObject({ code: 'HOLDING_ORG' });
    expect(ops.filter((o) => o.kind !== 'select')).toEqual([]);
  });

  it('refuses an org of another partner', async () => {
    const { tx, ops } = makeTx({ selects: [[tenantRow()], [orgRow({ partnerId: OTHER_PARTNER })]] });
    await expect(remapEdrTenant(tx, actor, TENANT, ORG_B)).rejects.toMatchObject({ code: 'ORG_NOT_IN_PARTNER' });
    expect(ops.filter((o) => o.kind !== 'select')).toEqual([]);
  });

  it('refuses a nonexistent org', async () => {
    const { tx } = makeTx({ selects: [[tenantRow()], []] });
    await expect(remapEdrTenant(tx, actor, TENANT, ORG_B)).rejects.toMatchObject({ code: 'ORG_NOT_IN_PARTNER' });
  });

  it('a tenant of another partner reads as NOT_FOUND (even when RLS did not hide it)', async () => {
    const { tx, ops } = makeTx({ selects: [[tenantRow({ partnerId: OTHER_PARTNER })]] });
    const err = await remapEdrTenant(tx, actor, TENANT, ORG_B).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemapEdrTenantError);
    expect(err).toMatchObject({ code: 'NOT_FOUND' });
    expect(ops.filter((o) => o.kind !== 'select')).toEqual([]);
  });

  it('a missing tenant is NOT_FOUND', async () => {
    const { tx } = makeTx({ selects: [[]] });
    await expect(remapEdrTenant(tx, actor, TENANT, ORG_B)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  describe('one live mapping per vendor tenant (#8169)', () => {
    const other = { tenantId: 'other-tenant', connectionId: 'other-conn', connectionName: 'Partner key' };

    it('asks the guard for this vendor tenant, except this row, before the first write', async () => {
      const { tx, ops } = makeTx({ selects: [[tenantRow()], [orgRow()]] });
      let writesAtCheck = -1;
      guard.find.mockImplementation(async () => { writesAtCheck = ops.filter((o) => o.kind !== 'select').length; return null; });
      await remapEdrTenant(tx, actor, TENANT, ORG_B);
      expect(guard.find.mock.calls).toEqual([[tx, {
        partnerId: PARTNER, provider: 'bitdefender', vendorTenantId: 'company-1', exceptTenantId: TENANT,
      }]]);
      expect(writesAtCheck).toBe(0);
    });

    it.each([['another org', ORG_B], ['the org it already has (confirm)', ORG_A]])(
      'a tenant mapped through another connection is refused for %s; nothing is written',
      async (_label, target) => {
        guard.find.mockResolvedValue(other);
        const { tx, ops } = makeTx({ selects: [[tenantRow()], [orgRow({ id: target })]] });
        const err = await remapEdrTenant(tx, actor, TENANT, target).catch((e: unknown) => e);
        expect(err).toMatchObject({ name: 'EdrTenantClaimedError', code: 'tenant_mapped_elsewhere', other });
        expect((err as Error).message).toContain('"Partner key"');
        expect(ops.filter((o) => o.kind !== 'select')).toEqual([]);
      },
    );

    it('unmapping never asks', async () => {
      guard.find.mockResolvedValue(other);
      const { tx } = makeTx({ selects: [[tenantRow()]] });
      await expect(remapEdrTenant(tx, actor, TENANT, null)).resolves.toMatchObject({ orgId: null });
      expect(guard.find).not.toHaveBeenCalled();
    });

    it('an org that is refused anyway takes no vendor-tenant lock', async () => {
      const { tx } = makeTx({ selects: [[tenantRow()], [orgRow({ partnerId: OTHER_PARTNER })]] });
      await expect(remapEdrTenant(tx, actor, TENANT, ORG_B)).rejects.toMatchObject({ code: 'ORG_NOT_IN_PARTNER' });
      expect(guard.find).not.toHaveBeenCalled();
    });
  });
});

describe('autoMapEdrTenants', () => {
  const tenants = [
    { id: 't-code', vendorName: 'Acme', vendorExternalCode: ORG_A },
    { id: 't-name', vendorName: 'Beta Corp', vendorExternalCode: null },
  ];
  const orgs = [{ id: ORG_A, name: 'Acme Ltd' }, { id: ORG_B, name: 'beta corp' }];

  it('maps by external code only, in one guarded UPDATE, and returns name matches as suggestions', async () => {
    const { tx, ops } = makeTx({ selects: [tenants, orgs], executes: [[{ id: 't-code' }]] });
    const out = await autoMapEdrTenants(tx, CONN);
    expect(out.mapped).toBe(1);
    expect(out.suggestions).toEqual([{ tenantId: 't-name', orgId: ORG_B }]);

    const update = ops.find((o) => o.kind === 'execute')!.sql!;
    expect(update).toContain('auto_external_code');
    expect(update).toMatch(/t\.mapping_source IS NULL/);
    expect(update).toContain(ORG_A);
    expect(update).not.toContain(ORG_B); // the name match is never written
  });

  it('eligibility is mapping_source IS NULL and the org candidates exclude hidden and holding orgs', async () => {
    const { tx, ops } = makeTx({ selects: [tenants, orgs], executes: [[]] });
    await autoMapEdrTenants(tx, CONN);
    const [tenantQuery, orgQuery] = ops.filter((o) => o.kind === 'select');
    expect(render(tenantQuery!.where)).toContain('"mapping_source" is null');
    const orgText = render(orgQuery!.where);
    expect(orgText).toContain('"partner_id"');
    expect(orgText).toContain('"type" not in');
    expect(orgText).toContain("<> 'unassigned_pool'");
  });

  it('does nothing (no org query, no write) when every tenant is already decided', async () => {
    const { tx, ops } = makeTx({ selects: [[]] });
    expect(await autoMapEdrTenants(tx, CONN)).toEqual({ mapped: 0, suggestions: [], skippedClaimed: 0 });
    expect(ops.filter((o) => o.kind === 'select')).toHaveLength(1);
    expect(ops.some((o) => o.kind === 'execute')).toBe(false);
  });

  it('with only name matches it writes nothing', async () => {
    const { tx, ops } = makeTx({ selects: [[tenants[1]], orgs] });
    const out = await autoMapEdrTenants(tx, CONN);
    expect(out.mapped).toBe(0);
    expect(out.suggestions).toHaveLength(1);
    expect(ops.some((o) => o.kind === 'execute')).toBe(false);
  });
});

describe('autoMapEdrTenants: claimed vendor tenants (#8169)', () => {
  const ORG_C = '44444444-4444-4444-8444-444444444444';
  const rows = [
    { id: 't-z', vendorTenantId: 'v-z', vendorName: 'Z', vendorExternalCode: ORG_A },
    { id: 't-a', vendorTenantId: 'v-a', vendorName: 'A', vendorExternalCode: ORG_B },
    { id: 't-M', vendorTenantId: 'V-m', vendorName: 'M', vendorExternalCode: ORG_C },
  ];
  const orgs = [ORG_A, ORG_B, ORG_C].map((id) => ({ id, name: `Org ${id}` }));

  it('checks every decision in one fixed key order (two runs can never wait on each other)', async () => {
    const { tx } = makeTx({ selects: [rows, orgs], executes: [[]] });
    await autoMapEdrTenants(tx, CONN);
    const asked = guard.find.mock.calls.map((c) => c[1] as Record<string, unknown>);
    expect(asked.map((a) => a.vendorTenantId)).toEqual(['V-m', 'v-a', 'v-z']); // code units, not locale
    expect(asked[1]).toEqual({ partnerId: PARTNER, provider: 'bitdefender', vendorTenantId: 'v-a', exceptTenantId: 't-a' });
  });

  it('drops a claimed decision, maps the rest and counts the skip', async () => {
    guard.find.mockImplementation(async (_tx: unknown, o: { vendorTenantId: string }) =>
      (o.vendorTenantId === 'v-a' ? { tenantId: 'x', connectionId: 'y', connectionName: 'z' } : null));
    const { tx, ops } = makeTx({ selects: [rows, orgs], executes: [[{ id: 't-z' }, { id: 't-M' }]] });
    expect(await autoMapEdrTenants(tx, CONN)).toMatchObject({ mapped: 2, skippedClaimed: 1 });
    const update = ops.find((o) => o.kind === 'execute')!.sql!;
    expect(update).toContain('t-z');
    expect(update).toContain('t-M');
    expect(update).not.toContain('t-a');
  });

  it('a tenant another connection maps does not hold the org back from this connection\'s other tenant', async () => {
    // Both carry ORG_A's id. resolveAutoMappings gives an org to the first tenant only, so the taken
    // one must be out of the way before it decides, or t-second would never be mapped.
    const contested = [
      { id: 't-first', vendorTenantId: 'v-first', vendorName: 'F', vendorExternalCode: ORG_A },
      { id: 't-second', vendorTenantId: 'v-second', vendorName: 'S', vendorExternalCode: ORG_A },
    ];
    const { tx, ops } = makeTx({ selects: [contested, orgs, [{ vendorTenantId: 'v-first' }]], executes: [[{ id: 't-second' }]] });
    expect(await autoMapEdrTenants(tx, CONN)).toMatchObject({ mapped: 1, skippedClaimed: 1 });
    expect(guard.find.mock.calls.map((c) => (c[1] as { vendorTenantId: string }).vendorTenantId)).toEqual(['v-second']);
    const update = ops.find((o) => o.kind === 'execute')!.sql!;
    expect(update).toContain('t-second');
    expect(update).not.toContain('t-first');
  });

  it('writes nothing when every decision is claimed', async () => {
    guard.find.mockResolvedValue({ tenantId: 'x', connectionId: 'y', connectionName: 'z' });
    const { tx, ops } = makeTx({ selects: [rows, orgs] });
    expect(await autoMapEdrTenants(tx, CONN)).toMatchObject({ mapped: 0, skippedClaimed: 3 });
    expect(ops.some((o) => o.kind === 'execute')).toBe(false);
  });
});

describe('listNameSuggestions', () => {
  it('returns [] for a connection without tenants', async () => {
    const { tx } = makeTx({ selects: [[]] });
    expect(await listNameSuggestions(tx, CONN.id)).toEqual([]);
  });

  it('does not suggest a tenant another connection maps, nor let it hold an org back (#8169)', async () => {
    const { tx } = makeTx({
      selects: [
        [{ partnerId: PARTNER, provider: 'bitdefender' }],
        [
          // Taken, and its code names ORG_A: it must not keep ORG_A from t-free either.
          { id: 't-taken-code', vendorTenantId: 'v-1', vendorName: 'Other', vendorExternalCode: ORG_A },
          { id: 't-free', vendorTenantId: 'v-2', vendorName: 'acme ltd', vendorExternalCode: null },
          { id: 't-taken-name', vendorTenantId: 'v-3', vendorName: 'beta corp', vendorExternalCode: null },
        ],
        [{ id: ORG_A, name: 'Acme Ltd' }, { id: ORG_B, name: 'Beta Corp' }],
        [{ vendorTenantId: 'v-1' }, { vendorTenantId: 'v-3' }],
      ],
    });
    expect(await listNameSuggestions(tx, CONN.id)).toEqual([{ tenantId: 't-free', orgId: ORG_A }]);
  });

  it('suggests name matches but not for an org an external code already claims', async () => {
    const { tx } = makeTx({
      selects: [
        [{ partnerId: PARTNER }],
        [
          { id: 't-code', vendorName: 'Acme', vendorExternalCode: ORG_A },
          { id: 't-name', vendorName: 'acme ltd', vendorExternalCode: null },
        ],
        [{ id: ORG_A, name: 'Acme Ltd' }],
      ],
    });
    expect(await listNameSuggestions(tx, CONN.id)).toEqual([]);
  });
});
