import { describe, expect, it } from 'vitest';
import { BACKUP_HEALTH_SORTS, EXTERNAL_BACKUP_STATUSES, type BackupHealthOrder, type BackupHealthRow } from '@breeze/shared';

import {
  cursorAfterRow,
  decodeOrderedCursor,
  encodeOrderedCursor,
  isOrderedCursor,
  pageOfOrderedRows,
} from './backupHealthOrder';
import { cursorFromRow, encodeBackupHealthCursor } from './backupHealthCursor';

let id = 0;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
function row(name: string, o: Partial<BackupHealthRow> = {}): BackupHealthRow {
  id += 1;
  return {
    key: `breeze:${uuid(id)}`, source: 'breeze', providerKey: null, providerLabel: null,
    orgId: 'o', orgName: 'Acme', siteId: null, deviceId: uuid(id), name, computerName: null,
    osType: 'server', accountType: 'endpoint', status: 'completed', health: 'healthy', recency: 'under_24h',
    covered: true, stale: false, lastSuccessAt: '2026-12-30T00:00:00.000Z', lastSessionAt: null,
    selectedBytes: null, usedBytes: null, errorsCount: 0, dataSources: [], history28d: [], agentOnline: true,
    verifiedBootableAt: null, verifiedBootable: null, verifiedBootableFailedChecks: null,
    lastTestRestoreAt: null, lastTestRestoreStatus: null, ...o,
  };
}

const by = (sort: BackupHealthOrder['sort'], order: 'asc' | 'desc' = 'asc'): BackupHealthOrder => ({ sort, order });
const names = (rows: BackupHealthRow[], order: BackupHealthOrder) =>
  pageOfOrderedRows(rows, order, null, 1000).rows.map((r) => r.name);

/** Every page, one request after the other, each with the cursor as it goes over the wire. */
function walk(rows: BackupHealthRow[], order: BackupHealthOrder, limit: number): string[] {
  const seen: string[] = [];
  let token: string | null = null;
  for (let i = 0; i < 500; i += 1) {
    const cursor = token === null ? null : decodeOrderedCursor(token, order);
    if (token !== null) expect(cursor).not.toBeNull();
    const page = pageOfOrderedRows(rows, order, cursor, limit);
    seen.push(...page.rows.map((r) => r.key));
    token = page.nextCursor;
    if (token === null) return seen;
  }
  throw new Error('the walk did not end');
}

describe('the order of the backup health list', () => {
  it('puts the worst status first', () => {
    const rows = [
      row('GOOD'),
      row('WARN', { health: 'warning', status: 'completed_with_errors' }),
      row('NOT-KNOWN', { health: 'unknown', status: 'unknown' }),
      row('NONE', { health: 'critical', status: 'no_backups', lastSuccessAt: null, recency: 'never' }),
      row('FAILED', { health: 'critical', status: 'failed' }),
    ];
    expect(names(rows, by('status'))).toEqual(['FAILED', 'NONE', 'WARN', 'NOT-KNOWN', 'GOOD']);
    expect(names(rows, by('status', 'desc'))).toEqual(['GOOD', 'NOT-KNOWN', 'WARN', 'NONE', 'FAILED']);
  });

  it('gives each status a place of its own', () => {
    const rows = EXTERNAL_BACKUP_STATUSES.flatMap((status) => [row(status, { status }), row(status, { status })]);
    const order = names(rows, by('status'));
    expect(new Set(order.filter((name, i) => i % 2 === 0)).size).toBe(EXTERNAL_BACKUP_STATUSES.length);
    for (let i = 0; i < order.length; i += 2) expect(order[i]).toBe(order[i + 1]);
  });

  it.each([
    ['lastSuccess', { lastSuccessAt: '2026-01-01T00:00:00.000Z' }, { lastSuccessAt: '2026-02-01T00:00:00.000Z' }, { lastSuccessAt: null }],
    ['used', { usedBytes: 9_000 }, { usedBytes: 2_000_000 }, { usedBytes: null }],
    ['selected', { selectedBytes: 0 }, { selectedBytes: 5 }, { selectedBytes: null }],
    ['organization', { orgName: 'acme 2' }, { orgName: 'Acme 10' }, { orgName: '' }],
    ['lastTestRestore', { lastTestRestoreAt: '2026-01-01T00:00:00.000Z' }, { lastTestRestoreAt: '2026-02-01T00:00:00.000Z' }, { lastTestRestoreAt: null }],
    ['agent', { agentOnline: false }, { agentOnline: true }, { agentOnline: null }],
    ['dataSources', { dataSources: ['files'] }, { dataSources: ['mssql'] }, { dataSources: [] }],
    ['verifiedBootable',
      { source: 'provider', providerKey: 'axcient', verifiedBootable: false },
      { source: 'provider', providerKey: 'axcient', verifiedBootable: true },
      {}],
  ] as const)('sorts %s by its value and keeps a missing one last both ways', (sort, low, high, none) => {
    const rows = [row('NONE', none as never), row('HIGH', high as never), row('LOW', low as never)];
    expect(names(rows, by(sort))).toEqual(['LOW', 'HIGH', 'NONE']);
    expect(names(rows, by(sort, 'desc'))).toEqual(['HIGH', 'LOW', 'NONE']);
  });

  it('sorts names with numbers as people read them, whatever their case', () => {
    expect(names([row('SRV10'), row('srv2'), row('SRV1')], by('device'))).toEqual(['SRV1', 'srv2', 'SRV10']);
  });

  it('sorts by errors, source and type', () => {
    const rows = [
      row('A', { errorsCount: 10, osType: 'workstation' }),
      row('B', { errorsCount: 9, osType: 'server', source: 'provider', providerKey: 'cove', providerLabel: 'Cove Data Protection' }),
      row('C', { errorsCount: 0, osType: 'unknown', accountType: 'm365', source: 'provider', providerKey: 'axcient', providerLabel: 'Axcient' }),
    ];
    expect(names(rows, by('errors'))).toEqual(['C', 'B', 'A']);
    expect(names(rows, by('source'))).toEqual(['C', 'A', 'B']);
    expect(names(rows, by('type'))).toEqual(['B', 'A', 'C']);
  });

  it('orders rows with the same value by name, then by key', () => {
    const twins = [row('SRV01'), row('SRV01')];
    const rows = [row('ZED'), twins[1]!, twins[0]!, row('ALPHA')];
    expect(names(rows, by('errors', 'desc'))).toEqual(['ALPHA', 'SRV01', 'SRV01', 'ZED']);
    expect(pageOfOrderedRows(rows, by('errors', 'desc'), null, 10).rows.slice(1, 3).map((r) => r.key)).toEqual(twins.map((r) => r.key));
  });

  it.each(BACKUP_HEALTH_SORTS.flatMap((sort) => [[sort, 'asc'], [sort, 'desc']] as const))(
    'finds every row once over all pages, with many equal values: %s %s',
    (sort, order) => {
      const rows = Array.from({ length: 47 }, (_, i) => row(`SRV${i % 5}`, {
        usedBytes: i % 3 === 0 ? null : i % 2,
        errorsCount: i % 2,
        orgName: ['Acme', 'acme', 'Zeta', ''][i % 4],
        status: EXTERNAL_BACKUP_STATUSES[i % EXTERNAL_BACKUP_STATUSES.length],
        lastSuccessAt: i % 4 === 0 ? null : '2026-12-30T00:00:00.000Z',
        dataSources: i % 5 === 0 ? [] : ['files', 'a source nobody knows'],
        agentOnline: [true, false, null][i % 3],
      }));
      const whole = pageOfOrderedRows(rows, by(sort, order), null, 1000).rows.map((r) => r.key);
      for (const limit of [1, 4, 47]) expect(walk(rows, by(sort, order), limit)).toEqual(whole);
      expect(new Set(whole).size).toBe(47);
    },
  );
});

describe('the cursor of an order', () => {
  const token = encodeOrderedCursor(cursorAfterRow(row('SRV01', { usedBytes: 7 }), by('used')));

  it('comes back as it was sent', () => {
    expect(decodeOrderedCursor(token, by('used'))).toMatchObject({ s: 'used', o: 'asc', x: 7, n: 'SRV01' });
    expect(isOrderedCursor(token)).toBe(true);
  });

  it('is refused for another order or direction', () => {
    expect(decodeOrderedCursor(token, by('used', 'desc'))).toBeNull();
    expect(decodeOrderedCursor(token, by('errors'))).toBeNull();
  });

  it('refuses the cursor of the list without an order', () => {
    const plain = encodeBackupHealthCursor(cursorFromRow(row('SRV01')));
    expect(decodeOrderedCursor(plain, by('device'))).toBeNull();
    expect(isOrderedCursor(plain)).toBe(false);
  });

  it.each([
    ['not a token', '%%%'],
    ['no JSON', Buffer.from('nope').toString('base64url')],
    ['a text where a number belongs', encodeOrderedCursor({ v: 2, s: 'used', o: 'asc', x: 'seven' as never, n: 'a', k: `breeze:${uuid(1)}` })],
    ['a key of no row', encodeOrderedCursor({ v: 2, s: 'used', o: 'asc', x: 7, n: 'a', k: 'device:1' })],
  ])('refuses %s', (_what, bad) => {
    expect(decodeOrderedCursor(bad, by('used'))).toBeNull();
  });
});
