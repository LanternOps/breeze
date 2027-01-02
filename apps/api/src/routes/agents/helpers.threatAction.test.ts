import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// A threat-action result updates a threat only on the device the command ran on.

const { selectMock, updateMock, updateCalls, insertCalls } = vi.hoisted(() => {
  const insertCalls: unknown[] = [];
  const updateCalls: Array<{ set: Record<string, unknown>; where: unknown }> = [];
  const updateMock = vi.fn(() => ({
    set: (set: Record<string, unknown>) => ({
      where: async (where: unknown) => {
        updateCalls.push({ set, where });
        return [];
      },
    }),
  }));
  const selectMock = vi.fn();
  return { selectMock, updateMock, updateCalls, insertCalls };
});

vi.mock('../../db', () => ({
  db: {
    select: selectMock,
    update: updateMock,
    insert: vi.fn(() => ({
      values: (values: unknown) => {
        insertCalls.push(values);
        return Object.assign(Promise.resolve([]), { onConflictDoUpdate: async () => [] });
      },
    })),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

// The writer's own database steps are tested in services/deviceFacts/securityChanges.test.ts.
vi.mock('../../services/deviceFacts/securityChanges', () => ({ withSecurityFactChanges: vi.fn((_deviceId: string, _orgId: string, write: () => Promise<unknown>) => write()) }));

import { handleSecurityCommandResult } from './helpers';
import { withSecurityFactChanges } from '../../services/deviceFacts/securityChanges';

const REPORTING_DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const THREAT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const dialect = new PgDialect();
const render = (where: unknown) => dialect.sqlToQuery(where as SQL);

function queueDeviceOrgLookup() {
  selectMock.mockReturnValueOnce({
    from: () => ({ where: () => ({ limit: async () => [{ orgId: ORG_ID }] }) }),
  });
}

function command(type: string, payload: Record<string, unknown>) {
  return {
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    deviceId: REPORTING_DEVICE_ID,
    type,
    payload,
    status: 'sent',
  } as never;
}

describe('threat-action results', () => {
  beforeEach(() => {
    selectMock.mockReset();
    updateMock.mockClear();
    updateCalls.length = 0;
    insertCalls.length = 0;
  });

  it.each([
    ['security_threat_quarantine', 'quarantined'],
    ['security_threat_remove', 'removed'],
    ['security_threat_restore', 'allowed'],
  ])('a completed %s updates the named threat only when it is on the reporting device', async (type, status) => {
    queueDeviceOrgLookup();

    await handleSecurityCommandResult(command(type, { threatId: THREAT_ID }), {
      status: 'completed',
      stdout: '',
    } as never);

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]!.set).toMatchObject({ status });
    const { sql, params } = render(updateCalls[0]!.where);
    expect(params).toContain(THREAT_ID);
    expect(params).toContain(REPORTING_DEVICE_ID);
    expect(sql).toMatch(/"device_id"/);
  });

  // A restore sends the file back from the place the device reported here.
  describe('the place of the quarantined file', () => {
    async function detailsAfter(type: string, stdout: string) {
      queueDeviceOrgLookup();
      await handleSecurityCommandResult(command(type, { threatId: THREAT_ID }), { status: 'completed', stdout } as never);
      const details = updateCalls[0]!.set.details;
      return details === undefined ? undefined : render(details);
    }

    it('a completed quarantine keeps the place the device reported on the threat', async () => {
      const place = 'C:\\ProgramData\\Breeze\\data\\quarantine\\x-1.bqz';
      const details = await detailsAfter('security_threat_quarantine', JSON.stringify({ path: 'C:\\x', quarantinedTo: place }));
      expect(details!.sql).toContain('quarantinedTo');
      expect(details!.params).toContain(place);
    });

    it.each([
      ['a password', '/q/password=Sup3rSecretValue-1.bqz', 'Sup3rSecretValue'],
      ['a key', '/q/AKIAIOSFODNN7EXAMPLE-1.bqz', 'AKIAIOSFODNN7EXAMPLE'],
    ])('a place that holds %s is not kept, in whole or in part', async (_label, quarantinedTo, secret) => {
      const details = await detailsAfter('security_threat_quarantine', JSON.stringify({ quarantinedTo }));
      expect(JSON.stringify(details!.params)).not.toContain(secret);
      expect(details!.sql).toMatch(/- 'quarantinedTo'/);
    });

    it.each([
      ['no place', JSON.stringify({ status: 'quarantined' })],
      ['a place that is not an absolute local path', JSON.stringify({ quarantinedTo: '..\\x' })],
      ['a place with a NUL', JSON.stringify({ quarantinedTo: '/q/x\u0000' })],
      ['text that is not JSON', 'done'],
    ])('a completed quarantine that reports %s drops an earlier place', async (_label, stdout) => {
      const details = await detailsAfter('security_threat_quarantine', stdout);
      expect(details!.sql).toMatch(/- 'quarantinedTo'/);
      expect(details!.params).toEqual([]);
    });

    it('a completed restore drops the place: the file is no longer there', async () => {
      const details = await detailsAfter('security_threat_restore', JSON.stringify({ quarantinedPath: '/q/x', status: 'restored' }));
      expect(details!.sql).toMatch(/- 'quarantinedTo'/);
    });

    it('a completed remove leaves the place as it is', async () => {
      expect((await detailsAfter('security_threat_remove', '{}'))!.sql).not.toContain('quarantinedTo');
    });
  });

  it('a completed restore frees every quarantined threat of the device that is kept at the same place', async () => {
    queueDeviceOrgLookup();
    await handleSecurityCommandResult(command('security_threat_restore', { threatId: THREAT_ID, quarantinedPath: '/q/x-1.bqz' }), {
      status: 'completed', stdout: '{}',
    } as never);
    expect(updateCalls).toHaveLength(1);
    const { sql, params } = render(updateCalls[0]!.where);
    expect(sql).toMatch(/"device_id" = \$\d+ and \("security_threats"\."id" = \$\d+ or \("security_threats"\."status" = \$\d+ and /);
    expect(sql).toMatch(/->> 'quarantinedTo' = /);
    expect(params).toEqual([REPORTING_DEVICE_ID, THREAT_ID, 'quarantined', '/q/x-1.bqz']);
  });

  describe('an action that the device could not do', () => {
    const failed = async (type: string, error: string, errorCode?: string) => {
      queueDeviceOrgLookup();
      await handleSecurityCommandResult(command(type, { threatId: THREAT_ID }), { status: 'failed', stdout: '', error, errorCode } as never);
    };

    it.each([
      ['security_threat_quarantine', 'quarantine'], ['security_threat_remove', 'remove'], ['security_threat_restore', 'restore'],
    ])('%s: the threat keeps its status and says why', async (type, action) => {
      await failed(type, 'failed to restore file: there is already a file at /home/ana/x.com');
      expect(updateCalls).toHaveLength(1);
      expect(Object.keys(updateCalls[0]!.set)).toEqual(['details']);
      const details = render(updateCalls[0]!.set.details);
      expect(JSON.parse(details.params[0] as string)).toEqual({
        lastActionFailure: {
          action, error: 'failed to restore file: there is already a file at /home/ana/x.com', at: expect.stringMatching(/^\d{4}-/),
        },
      });
      expect(render(updateCalls[0]!.where).params).toEqual([THREAT_ID, REPORTING_DEVICE_ID]);
    });

    it('the reason is redacted and short', async () => {
      await failed('security_threat_restore', `password=Sup3rSecretValue ${'x'.repeat(5000)}`);
      const stored = render(updateCalls[0]!.set.details).params[0] as string;
      expect(stored).not.toContain('Sup3rSecretValue');
      expect(stored.length).toBeLessThan(1200);
    });

    it.each(['security_threat_quarantine', 'security_threat_remove', 'security_threat_restore'])('a later %s that works drops the reason', async (type) => {
      queueDeviceOrgLookup();
      await handleSecurityCommandResult(command(type, { threatId: THREAT_ID }), { status: 'completed', stdout: '{"quarantinedTo":"/q/x"}' } as never);
      expect(render(updateCalls[0]!.set.details).sql).toMatch(/- 'lastActionFailure'/);
    });
  });
});

// The device's security status (antivirus, firewall, encryption) is one row
// that a report replaces, so only a status report may write it.
describe('which results carry the security status of the device', () => {
  const STATUS = { provider: 'windows_defender', realTimeProtection: true, firewallEnabled: true };
  const run = async (type: string, stdout: unknown) => {
    selectMock.mockReset();
    updateCalls.length = 0;
    insertCalls.length = 0;
    vi.mocked(withSecurityFactChanges).mockClear();
    selectMock.mockImplementation(() => ({
      from: () => ({ where: () => ({ limit: async () => [{ orgId: ORG_ID }], orderBy: () => ({ limit: async () => [] }) }) }),
    }));
    await handleSecurityCommandResult(command(type, { threatId: THREAT_ID }), { status: 'completed', stdout: JSON.stringify(stdout) } as never);
    const written = insertCalls.filter((values) => 'realTimeProtection' in (values as object));
    // Each write of the row, and nothing else, says which facts it changed.
    expect(vi.mocked(withSecurityFactChanges)).toHaveBeenCalledTimes(written.length);
    return written;
  };

  it('a status report writes it, whole or under `status`', async () => {
    for (const stdout of [STATUS, { status: STATUS, warning: 'slow' }]) {
      expect(await run('security_collect_status', stdout)).toEqual([expect.objectContaining({ realTimeProtection: true, firewallEnabled: true })]);
    }
  });

  it('a scan writes it only when it carries a status of its own', async () => {
    expect(await run('security_scan', { scanType: 'quick', threats: [], threatsFound: 0 })).toEqual([]);
    expect(await run('security_scan', { scanType: 'quick', threats: [], status: STATUS })).toEqual([expect.objectContaining({ realTimeProtection: true })]);
  });

  it.each([
    ['security_threat_quarantine', { path: 'C:\\x', quarantinedTo: 'C:\\q\\x', status: 'quarantined' }],
    ['security_threat_remove', { path: 'C:\\x', status: 'removed' }],
    ['security_threat_restore', { originalPath: 'C:\\x', status: 'restored' }],
  ])('%s leaves it as it is', async (type, stdout) => {
    expect(await run(type, stdout)).toEqual([]);
  });
});
