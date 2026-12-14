import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// A threat-action result updates a threat only on the device the command ran on.

const { selectMock, updateMock, updateCalls } = vi.hoisted(() => {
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
  return { selectMock, updateMock, updateCalls };
});

vi.mock('../../db', () => ({
  db: { select: selectMock, update: updateMock },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import { handleSecurityCommandResult } from './helpers';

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

  it('a failed result changes nothing', async () => {
    queueDeviceOrgLookup();
    await handleSecurityCommandResult(command('security_threat_remove', { threatId: THREAT_ID }), {
      status: 'failed',
      stdout: '',
    } as never);
    expect(updateCalls).toHaveLength(0);
  });
});
