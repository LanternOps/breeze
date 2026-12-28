import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// Bounds on the policy state one device can store: per-entry length limits
// (an over-long value is stored truncated and marked, an over-long path or
// name drops that entry only), a per-request entry cap, the per-device lock,
// and duplicate keys in one request collapsed before the upsert. Merges past
// the per-device row limit run on real Postgres in state.integration.test.ts.

const AGENT_ID = 'agent-001';
const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../db/schema', () => ({
  devices: { id: 'id', agentId: 'agent_id' },
  deviceRegistryState: {
    deviceId: 'device_id',
    registryPath: 'registry_path',
    valueName: 'value_name',
    valueData: 'value_data',
    valueType: 'value_type',
    collectedAt: 'collected_at',
    updatedAt: 'updated_at',
  },
  deviceConfigState: {
    deviceId: 'device_id',
    filePath: 'file_path',
    configKey: 'config_key',
    configValue: 'config_value',
    collectedAt: 'collected_at',
    updatedAt: 'updated_at',
  },
}));

vi.mock('./helpers', () => ({
  normalizeStateValue: vi.fn((v: any) => (v === undefined ? null : String(v))),
  parseDate: vi.fn((d: any) => (d ? new Date(d) : null)),
}));

import { db } from '../../db';
import { stateRoutes } from './state';
import { policyRegistryValueMatchKey } from './policyProbeSafety';

const ROW_LIMIT = 512;

function mockDeviceFound() {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([{ id: DEVICE_ID, agentId: AGENT_ID, orgId: 'org-1' }]),
      }),
    }),
  } as any);
}

/** A transaction fake that records the order of the lock, reads and writes. */
function mockTransaction(opts: { held?: number; present?: Array<{ path: string; name: string }> } = {}) {
  const calls: string[] = [];
  const values = vi.fn(() => {
    calls.push('insert');
    return { onConflictDoUpdate: vi.fn(async () => undefined) };
  });
  const tx = {
    execute: vi.fn(async () => {
      calls.push('lock');
      return [];
    }),
    select: vi.fn((fields: Record<string, unknown>) => ({
      from: () => ({
        where: async () => {
          if ('held' in fields) {
            calls.push('count');
            return [{ held: opts.held ?? 0 }];
          }
          calls.push('present');
          return opts.present ?? [];
        },
      }),
    })),
    delete: vi.fn(() => ({
      where: vi.fn(async () => {
        calls.push('delete');
      }),
    })),
    insert: vi.fn(() => ({ values })),
  };
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));
  return { tx, calls, values };
}

function registryEntries(n: number, prefix = 'Name') {
  return Array.from({ length: n }, (_, i) => ({
    registryPath: 'HKLM\\SOFTWARE\\Policies\\Example',
    valueName: `${prefix}${i}`,
    valueData: '1',
    valueType: 'REG_DWORD',
  }));
}

describe('policy state bounds', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.use('*', async (c, next) => {
      c.set('agent', { deviceId: DEVICE_ID, agentId: AGENT_ID, orgId: 'org-1', siteId: 'site-1', role: 'agent' } as any);
      return next();
    });
    app.route('/agents', stateRoutes);
  });

  const put = (path: string, body: unknown) => app.request(`/agents/${AGENT_ID}/${path}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  describe('one over-long entry does not cost the device its report', () => {
    it('stores an over-long registry value truncated and marked, drops an over-long path or name, keeps the rest', async () => {
      mockDeviceFound();
      const { values } = mockTransaction();
      const res = await put('registry-state', {
        entries: [
          { registryPath: 'HKLM\\SOFTWARE\\X', valueName: 'Before', valueData: '1' },
          { registryPath: 'HKLM\\SOFTWARE\\X', valueName: 'Long', valueData: 'd'.repeat(20_000), valueType: 'REG_MULTI_SZ' },
          { registryPath: `HKLM\\${'a'.repeat(1020)}`, valueName: 'X', valueData: '1' },
          { registryPath: 'HKLM\\SOFTWARE\\X', valueName: 'n'.repeat(513), valueData: '1' },
          { registryPath: 'HKLM\\SOFTWARE\\X', valueName: 'OddType', valueData: '1', valueType: 'T'.repeat(65) },
          { registryPath: 'HKLM\\SOFTWARE\\X', valueName: 'After', valueData: '2' },
        ],
        replace: true,
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, count: 4, truncated: 1, dropped: 2 });
      const rows = (values.mock.calls[0] as unknown as [Array<Record<string, unknown>>])[0];
      const byName = new Map(rows.map((row) => [row.valueName, row]));
      expect([...byName.keys()]).toEqual(['Before', 'Long', 'OddType', 'After']);
      expect((byName.get('Long')!.valueData as string).length).toBe(8192);
      expect(byName.get('Long')!.valueTruncated).toBe(true);
      expect(byName.get('Before')!.valueTruncated).toBe(false);
      // The type is not compared by any rule; an over-long one is not stored.
      expect(byName.get('OddType')!.valueType).toBeNull();
    });

    it('does not split a character in two when it truncates', async () => {
      mockDeviceFound();
      const { values } = mockTransaction();
      // 8191 ASCII then an emoji (two UTF-16 units) across the limit.
      const res = await put('registry-state', {
        entries: [{ registryPath: 'HKLM\\SOFTWARE\\X', valueName: 'V', valueData: `${'d'.repeat(8191)}\u{1F600}tail` }],
        replace: true,
      });
      expect(res.status).toBe(200);
      const [row] = (values.mock.calls[0] as unknown as [Array<{ valueData: string; valueTruncated: boolean }>])[0];
      expect(row!.valueData).toBe('d'.repeat(8191));
      expect(row!.valueTruncated).toBe(true);
    });

    it('stores an over-long config value truncated and marked, drops an over-long key, keeps the rest', async () => {
      mockDeviceFound();
      const { values } = mockTransaction();
      const res = await put('config-state', {
        entries: [
          { filePath: '/etc/ssh/sshd_config', configKey: 'PermitRootLogin', configValue: 'v'.repeat(5000) },
          { filePath: '/etc/ssh/sshd_config', configKey: 'k'.repeat(257), configValue: 'x' },
          { filePath: '/etc/ssh/sshd_config', configKey: 'MaxAuthTries', configValue: '4' },
        ],
        replace: true,
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, count: 2, truncated: 1, dropped: 1 });
      const rows = (values.mock.calls[0] as unknown as [Array<Record<string, unknown>>])[0];
      expect(rows.map((row) => [row.configKey, (row.configValue as string).length, row.valueTruncated]))
        .toEqual([['PermitRootLogin', 4096, true], ['MaxAuthTries', 1, false]]);
    });

    it('accepts strings at their limits unchanged', async () => {
      mockDeviceFound();
      const { values } = mockTransaction();
      const res = await put('registry-state', {
        entries: [{
          registryPath: `HKLM\\${'a'.repeat(1019)}`,
          valueName: 'n'.repeat(512),
          valueData: 'd'.repeat(8192),
          valueType: 'T'.repeat(64),
        }],
        replace: true,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ count: 1, truncated: 0, dropped: 0 });
      const [row] = (values.mock.calls[0] as unknown as [Array<Record<string, unknown>>])[0];
      expect(row).toMatchObject({ valueTruncated: false, valueType: 'T'.repeat(64) });
    });
  });

  describe('a known secret-bearing registry value is kept only as a match key', () => {
    const WINLOGON = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon';

    it('a probe of the Winlogon password stores no value', async () => {
      mockDeviceFound();
      const { values } = mockTransaction();
      const res = await put('registry-state', {
        entries: [
          { registryPath: WINLOGON, valueName: 'DefaultPassword', valueData: 'Synthetic-Pass-123', valueType: 'REG_SZ' },
          { registryPath: WINLOGON, valueName: 'AutoAdminLogon', valueData: '1', valueType: 'REG_SZ' },
        ],
        replace: true,
      });
      expect(res.status).toBe(200);
      const rows = (values.mock.calls[0] as unknown as [Array<Record<string, unknown>>])[0];
      const byName = new Map(rows.map((row) => [row.valueName, row]));
      const stored = byName.get('DefaultPassword')!.valueData as string;
      expect(stored).not.toContain('Synthetic-Pass-123');
      expect(stored.toLowerCase()).not.toContain('synthetic-pass-123');
      // Keyed for the device's organization.
      expect(stored).toBe(policyRegistryValueMatchKey('org-1', 'Synthetic-Pass-123'));
      const keyed = (key: string) => key.slice(key.lastIndexOf(':') + 1);
      expect(keyed(stored)).not.toBe(keyed(policyRegistryValueMatchKey('org-2', 'Synthetic-Pass-123')!));
      // The neighbouring setting is not a secret and is stored as reported.
      expect(byName.get('AutoAdminLogon')!.valueData).toBe('1');
    });

    it('keys an over-long secret value whole instead of storing its start', async () => {
      mockDeviceFound();
      const { values } = mockTransaction();
      const res = await put('registry-state', {
        entries: [{ registryPath: WINLOGON, valueName: 'DefaultPassword', valueData: 'p'.repeat(20_000) }],
        replace: true,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ truncated: 0 });
      const [row] = (values.mock.calls[0] as unknown as [Array<{ valueData: string; valueTruncated: boolean }>])[0];
      expect(row!.valueData).toBe(policyRegistryValueMatchKey('org-1', 'p'.repeat(20_000)));
      expect(row!.valueData).not.toContain('pppp');
      expect(row!.valueTruncated).toBe(false);
    });
  });

  describe('per-device row limit', () => {
    it('refuses more entries in one request than a device may hold', async () => {
      const res = await put('registry-state', { entries: registryEntries(ROW_LIMIT + 1), replace: true });
      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('takes the per-device lock before the replace delete', async () => {
      mockDeviceFound();
      const { calls, tx } = mockTransaction({ held: 5000 });

      const res = await put('registry-state', { entries: registryEntries(3), replace: true });

      expect(res.status).toBe(200);
      expect(calls).toEqual(['lock', 'delete', 'insert']);
      const lockSql = JSON.stringify(tx.execute.mock.calls[0]);
      expect(lockSql).toContain('pg_advisory_xact_lock');
      expect(lockSql).toContain(`device_policy_state:registry:${DEVICE_ID}`);
    });
  });

  it('collapses duplicate keys in one request to one row (last one wins)', async () => {
    mockDeviceFound();
    const { values } = mockTransaction();

    const res = await put('registry-state', {
      entries: [
        { registryPath: 'HKLM\\SOFTWARE\\X', valueName: 'Y', valueData: 'first' },
        { registryPath: 'HKLM\\SOFTWARE\\X', valueName: 'Y', valueData: 'second' },
      ],
      replace: true,
    });

    expect(res.status).toBe(200);
    expect((await res.json()).count).toBe(1);
    const rows = (values.mock.calls[0] as unknown as [Array<{ valueData: string }>])[0];
    expect(rows.map((r) => r.valueData)).toEqual(['second']);
  });
});
