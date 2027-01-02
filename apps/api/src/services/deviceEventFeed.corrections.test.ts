/**
 * #14783: the change history of a device marks an entry whose change was not
 * saved, and shows its correction in the same filtered views. The SQL against
 * real rows: auditCorrectionReadersWave2.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql, type SQL } from 'drizzle-orm';

const state = vi.hoisted(() => ({ rows: [] as unknown[], corrections: [] as unknown[], wheres: [] as unknown[], lookups: [] as unknown[] }));

vi.mock('../db', () => ({
  db: {
    // The feed reads two arms with a `sortKey`; the correction lookup reads `{ id, details }`.
    select: vi.fn((fields: Record<string, unknown>) => {
      const chain: any = {
        from: () => chain,
        leftJoin: () => chain,
        where: (where: unknown) => {
          if (!('sortKey' in fields)) {
            state.lookups.push(where);
            return Promise.resolve(state.corrections);
          }
          const rows = state.wheres.length === 0 ? state.rows : [];
          state.wheres.push(where);
          return { orderBy: () => ({ limit: async () => rows }) };
        },
      };
      return chain;
    }),
  },
}));

import { formatActionMessage, queryDeviceEventFeed } from './deviceEventFeed';

const DEVICE = { id: '11111111-1111-4111-8111-111111111111', orgId: '22222222-2222-4222-8222-222222222222' };
const FIRST = '3f0c1b52-7a7e-4c5e-9a53-0d7f7a1f2b11';
const CORRECTING = '3f0c1b52-7a7e-8c5e-9a53-0d7f7a1f2b11';
const PLAIN = '6a1f0b0e-1111-4222-8333-444455556666';
const LABEL = 'Correction of an earlier entry';

const details = (outcome = 'not_saved') => ({ correctsEntryId: FIRST, correctsAction: 'device.update', outcome, part: 'request' });
const row = (id: string, action: string, sortKey: string, over: Record<string, unknown> = {}) => ({
  id, action, sortKey, timestamp: new Date('2026-12-27T10:00:00Z'), actorType: 'user', actorEmail: null, actorId: 'a', actorName: 'Tech',
  resourceType: 'device', resourceId: DEVICE.id, resourceName: 'PC-1', result: 'success', details: {}, errorMessage: null, ipAddress: null,
  initiatedBy: null, ...over,
});
const feed = (over: Record<string, unknown> = {}) =>
  queryDeviceEventFeed(DEVICE, { page: 1, limit: 10, includeAutomated: false, withTotal: false, ...over });
const render = (where: unknown) => new PgDialect().sqlToQuery(sql`${where as SQL}`);

beforeEach(() => {
  state.rows = [
    row(CORRECTING, 'audit.entry.corrected', '3', { result: 'failure', details: details() }),
    row(FIRST, 'device.update', '2'),
    row(PLAIN, 'device.update', '1'),
  ];
  state.corrections = [{ id: CORRECTING, details: details() }];
  state.wheres = [];
  state.lookups = [];
});

describe('device feed: corrected entries', () => {
  it('marks both rows of a pair and leaves the others unmarked', async () => {
    const { data } = await feed();
    expect(data.map((e) => [e.id, e.correction, e.corrects])).toEqual([
      [CORRECTING, null, { id: FIRST, action: 'device.update', outcome: 'not_saved' }],
      [FIRST, { id: CORRECTING, outcome: 'not_saved', part: 'request' }, null],
      [PLAIN, null, null],
    ]);
    // The correction belongs to the same kind of event as the entry it corrects.
    expect(data.map((e) => e.category)).toEqual(['device', 'device', 'device']);
  });

  it.each([
    ['not_saved', 'Device updated — PC-1 (request not saved)'],
    ['unknown', 'Device updated — PC-1 (request outcome unknown)'],
  ])('%s: the message says so', async (outcome, message) => {
    state.corrections = [{ id: CORRECTING, details: details(outcome) }];
    expect((await feed()).data.map((e) => e.message)).toEqual([`${LABEL} — PC-1`, message, 'Device updated — PC-1']);
  });

  it('a correcting entry has its own label and never "(failed)"', () => {
    expect(formatActionMessage('audit.entry.corrected', null, 'failure')).toBe(LABEL);
    expect(formatActionMessage('device.update', null, 'failure')).toBe('Device updated (failed)');
  });

  it('looks up only the entries of the page', async () => {
    await feed({ page: 2, limit: 2 });
    expect(state.lookups).toHaveLength(1);
    expect(render(state.lookups[0]).params).toEqual(['6a1f0b0e-1111-8222-8333-444455556666', 'audit.entry.corrected']);
  });

  it.each([
    ['category', { category: 'device' }, 'device.%'],
    ['actions', { actions: ['device.'] }, 'device.%'],
    ['automated commands', { includeAutomated: true }, 'agent.command.%'],
    ['search', { search: 'device.up' }, '%device.up%'],
  ])('the %s filter also judges a correction by the action it corrects, in both arms', async (_name, filter, pattern) => {
    await feed(filter);
    expect(state.wheres).toHaveLength(2);
    for (const where of state.wheres.map(render)) {
      // Only an entry that says which one it corrects, as `correctsOf` reads it.
      expect(where.sql).toMatch(/"audit_logs"\."action" = \$\d+ AND jsonb_typeof\("audit_logs"\."details"->'correctsEntryId'\) = 'string' AND jsonb_typeof\("audit_logs"\."details"->'correctsAction'\) = 'string'\)/);
      expect(where.sql).toMatch(/"audit_logs"\."details"->>'correctsAction' (I?LIKE \$\d+|ELSE "audit_logs"\."action" END\) LIKE \$\d+)/i);
      expect(where.params).toContain(pattern);
    }
  });
});
