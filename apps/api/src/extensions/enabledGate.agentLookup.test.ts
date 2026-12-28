/**
 * #13615 — the enabled read agent auth runs inside its device lookup
 * transaction. It must read in the HELD system context (no new transaction, no
 * second connection) and must refuse to run anywhere else: outside a system
 * scope RLS would filter installed_extensions to zero rows and the read would
 * report "disabled" for every extension without an error.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbState = vi.hoisted(() => ({
  context: undefined as undefined | { scope: string },
  rows: [] as Array<{ enabled: boolean }>,
  whereArgs: [] as unknown[],
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn((condition: unknown) => {
          dbState.whereArgs.push(condition);
          return { limit: vi.fn(async () => dbState.rows) };
        }),
      })),
    })),
  },
  getCurrentDbAccessContext: vi.fn(() => dbState.context),
  runOutsideDbContext: vi.fn(() => {
    throw new Error('the lookup read must not leave the held context');
  }),
  withSystemDbAccessContext: vi.fn(() => {
    throw new Error('the lookup read must not open a context');
  }),
}));

import { createAgentLookupEnabledRead } from './enabledGate';

beforeEach(() => {
  dbState.context = { scope: 'system' };
  dbState.rows = [];
  dbState.whereArgs = [];
});

describe('createAgentLookupEnabledRead (#13615)', () => {
  const read = createAgentLookupEnabledRead();

  it('returns the row flag, read in the held system context', async () => {
    dbState.rows = [{ enabled: true }];
    await expect(read('workspace')).resolves.toBe(true);
    dbState.rows = [{ enabled: false }];
    await expect(read('workspace')).resolves.toBe(false);
    expect(dbState.whereArgs).toHaveLength(2);
  });

  it('an unknown extension reads as disabled', async () => {
    dbState.rows = [];
    await expect(read('nope')).resolves.toBe(false);
  });

  it('throws instead of answering when no context is held', async () => {
    dbState.context = undefined;
    await expect(read('workspace')).rejects.toThrow(/system/);
    expect(dbState.whereArgs).toHaveLength(0);
  });

  it('throws instead of answering in a tenant scope (RLS would hide the row)', async () => {
    dbState.context = { scope: 'organization' };
    await expect(read('workspace')).rejects.toThrow(/system/);
    expect(dbState.whereArgs).toHaveLength(0);
  });
});
