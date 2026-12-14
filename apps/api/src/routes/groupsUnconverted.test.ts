/**
 * `GET /groups/unconverted-saved-filters` with a mocked database (#13184 W2a,
 * C10): one rule-group read per organization, the request bound and
 * `truncated`, the `orgId` narrowing, a row whose classification throws, and
 * `retryStateAvailable`. Real Postgres coverage:
 * groupUnconvertedSavedFilters.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const state = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  store: null as null | { get: (key: string) => Promise<string | null> },
  limits: [] as number[],
}));

vi.mock('../db', async () => {
  const schema = await vi.importActual<typeof import('../db/schema')>('../db/schema');
  const chain = (resolve: (table: unknown) => unknown) => {
    let table: unknown;
    const proxy: any = new Proxy({}, {
      get(_target, prop) {
        if (prop === 'then') {
          const promise = Promise.resolve().then(() => resolve(table));
          return promise.then.bind(promise);
        }
        return (...args: unknown[]) => {
          if (prop === 'from') table = args[0];
          if (prop === 'limit') state.limits.push(args[0] as number);
          return proxy;
        };
      },
    });
    return proxy;
  };
  return {
    db: {
      select: vi.fn(() => chain((table) => {
        if (table === schema.savedFilters) return state.rows.slice(0, state.limits.at(-1) ?? state.rows.length);
        if (table === schema.organizations) return [...new Set(state.rows.map((row) => row.orgId))].map((id) => ({ id, partnerId: 'partner-1' }));
        return [];
      })),
    },
    withDbTransaction: vi.fn((fn: () => unknown) => fn()),
  };
});
vi.mock('../services/redis', () => ({ getRedis: () => null, getBullMQConnection: () => ({}) }));
vi.mock('../services/groupFilterRefs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/groupFilterRefs')>()),
  readOrgRuleGroups: vi.fn(async () => [{ id: 'rule-group', name: 'g', siteId: null, filterConditions: {} }]),
}));
vi.mock('../services/deviceGroupOwnership', () => ({ deviceGroupIdsTakenByAnyOwner: vi.fn(async () => new Set<string>()) }));
vi.mock('../services/deviceGroupSave', () => ({
  checkConvertedOrgGroup: vi.fn(async () => ({ ok: true, plan: {} })),
  createConvertedOrgDeviceGroup: vi.fn(),
}));
vi.mock('../jobs/savedFilterConversion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../jobs/savedFilterConversion')>();
  return { ...actual, redisConversionStateStore: () => state.store };
});

import { db, withDbTransaction } from '../db';
import { readOrgRuleGroups } from '../services/groupFilterRefs';
import { checkConvertedOrgGroup } from '../services/deviceGroupSave';
import { zValidator } from '../lib/validation';
import {
  decodeUnconvertedCursor,
  encodeUnconvertedCursor,
  listUnconvertedSavedFilters,
  unconvertedListOrgIds,
  unconvertedSavedFiltersHandler,
  unconvertedSavedFiltersQuerySchema,
  UNCONVERTED_LIST_MAX_ROWS,
} from './groupsUnconverted';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ORG_OTHER = '33333333-3333-4333-8333-333333333333';

let seq = 0;
function row(orgId: string) {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, orgId, name: 'Filter', description: null,
    conditions: { operator: 'AND', conditions: [] }, updatedAtRaw: '2026-01-01 00:00:00',
  };
}

const partner = {
  scope: 'partner' as const, orgId: null, accessibleOrgIds: [ORG_A, ORG_B],
  canAccessOrg: (orgId: string) => orgId === ORG_A || orgId === ORG_B,
};
const ALL = [ORG_A, ORG_B];

describe('listUnconvertedSavedFilters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkConvertedOrgGroup).mockImplementation(async () => ({ ok: true, plan: {} as never }));
    state.rows = [];
    state.store = null;
    state.limits = [];
  });

  it('reads the organization\'s rule groups once for all its rows and passes them to each classification', async () => {
    state.rows = [row(ORG_A), row(ORG_A), row(ORG_A), row(ORG_B)];

    await listUnconvertedSavedFilters(ALL);

    expect(readOrgRuleGroups).toHaveBeenCalledTimes(2);
    expect(vi.mocked(readOrgRuleGroups).mock.calls.map(([orgId]) => orgId)).toEqual([ORG_A, ORG_B]);
    expect(checkConvertedOrgGroup).toHaveBeenCalledTimes(4);
    const indexes = vi.mocked(checkConvertedOrgGroup).mock.calls.map(([, reads]) => reads?.orgIndex);
    for (const index of indexes) expect(index?.rules).toEqual([expect.objectContaining({ id: 'rule-group' })]);
    // One index (and so one reference graph) per organization, shared by its rows (#13435).
    expect(indexes[0]).toBe(indexes[1]);
    expect(indexes[1]).toBe(indexes[2]);
    expect(indexes[3]).not.toBe(indexes[0]);
  });

  it('examines at most the bound and says when more exist', async () => {
    state.rows = Array.from({ length: UNCONVERTED_LIST_MAX_ROWS + 3 }, () => row(ORG_A));

    const page = await listUnconvertedSavedFilters(ALL);

    expect(state.limits).toContain(UNCONVERTED_LIST_MAX_ROWS + 1);
    expect(page.truncated).toBe(true);
    expect(checkConvertedOrgGroup).toHaveBeenCalledTimes(UNCONVERTED_LIST_MAX_ROWS);
  });

  it('returns nextCursor naming the last examined row when truncated, null otherwise', async () => {
    state.rows = [row(ORG_A), row(ORG_A), row(ORG_A)];

    const page = await listUnconvertedSavedFilters(ALL, { maxRows: 2 });

    expect(page.truncated).toBe(true);
    expect(decodeUnconvertedCursor(page.nextCursor!)).toEqual({ orgId: ORG_A, id: state.rows[1]!.id });
    expect(checkConvertedOrgGroup).toHaveBeenCalledTimes(2);

    state.rows = [row(ORG_A)];
    expect((await listUnconvertedSavedFilters(ALL)).nextCursor).toBeNull();
  });

  it('a classification that fails for a transient reason fails the request instead of returning a partial list', async () => {
    state.rows = [row(ORG_A), row(ORG_A)];
    for (const error of [
      Object.assign(new Error('lock'), { code: '55P03' }),
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
      Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' }),
    ]) {
      vi.mocked(checkConvertedOrgGroup).mockRejectedValueOnce(error);
      await expect(listUnconvertedSavedFilters(ALL)).rejects.toBe(error);
    }
  });

  it('is not truncated at or under the bound', async () => {
    state.rows = [row(ORG_A)];
    expect((await listUnconvertedSavedFilters(ALL)).truncated).toBe(false);
  });

  it('a partner caller is narrowed to a pinned organization it can access, and refused one it cannot', () => {
    expect(unconvertedListOrgIds(partner, undefined)).toEqual({ orgIds: ALL });
    expect(unconvertedListOrgIds(partner, ORG_B)).toEqual({ orgIds: [ORG_B] });
    expect(unconvertedListOrgIds(partner, ORG_OTHER)).toEqual({ forbidden: true });
  });

  it('an organization caller keeps its own organization whatever orgId says; a system caller is narrowed', () => {
    const orgUser = { scope: 'organization' as const, orgId: ORG_A, accessibleOrgIds: [ORG_A], canAccessOrg: () => false };
    expect(unconvertedListOrgIds(orgUser, ORG_OTHER)).toEqual({ orgIds: [ORG_A] });
    const system = { scope: 'system' as const, orgId: null, accessibleOrgIds: null, canAccessOrg: () => true };
    expect(unconvertedListOrgIds(system as never, undefined)).toEqual({ orgIds: null });
    expect(unconvertedListOrgIds(system as never, ORG_OTHER)).toEqual({ orgIds: [ORG_OTHER] });
  });

  it('lists nothing and reads nothing for an empty organization set', async () => {
    const page = await listUnconvertedSavedFilters([]);
    expect(page).toMatchObject({ data: [], truncated: false });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('a row whose classification throws is listed classification_failed, in its own savepoint, and the next row is still classified', async () => {
    const broken = row(ORG_A);
    const refused = row(ORG_A);
    state.rows = [broken, refused];
    vi.mocked(checkConvertedOrgGroup).mockImplementation(async (input) => {
      if (input.id === broken.id) throw Object.assign(new Error('Failed query: select ... params: Servers'), { code: '22P02' });
      return { ok: false, reason: 'invalid_filter', details: ['Unknown field'] };
    });

    const page = await listUnconvertedSavedFilters(ALL);

    expect(page.data.map((item) => [item.id, item.reason])).toEqual([[broken.id, 'classification_failed'], [refused.id, 'invalid_filter']]);
    expect(page.data[0]!.details.join(' ')).not.toContain('Servers');
    expect(withDbTransaction).toHaveBeenCalledTimes(2);
  });

  it('lists a stored rule nested deeper than a rule may be as invalid_filter, with its rule as null, and the page serializes (#13435)', async () => {
    let deep: unknown = { field: 'hostname', operator: 'equals', value: 'x' };
    for (let i = 0; i < 20_000; i++) deep = { operator: 'AND', conditions: [deep] };
    const deepRow = { ...row(ORG_A), conditions: deep };
    const next = row(ORG_A);
    state.rows = [deepRow, next];

    const page = await listUnconvertedSavedFilters(ALL);

    expect(page.data).toEqual([expect.objectContaining({ id: deepRow.id, reason: 'invalid_filter', conditions: null })]);
    expect(() => JSON.stringify(page)).not.toThrow();
    // The deep row never reaches the save service's checks; the next row does.
    expect(vi.mocked(checkConvertedOrgGroup).mock.calls.map(([input]) => input.id)).toEqual([next.id]);
  });

  it('retryStateAvailable is false with no store, false when a read fails, true otherwise', async () => {
    state.rows = [row(ORG_A)];
    expect((await listUnconvertedSavedFilters(ALL)).retryStateAvailable).toBe(false);

    state.store = { get: async () => { throw new Error('redis down'); } };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await listUnconvertedSavedFilters(ALL)).retryStateAvailable).toBe(false);

    state.store = { get: async () => null };
    expect((await listUnconvertedSavedFilters(ALL)).retryStateAvailable).toBe(true);
  });

  it('lists a row in backoff under the reason its last attempt recorded', async () => {
    const failed = row(ORG_A);
    state.rows = [failed];
    state.store = { get: async () => JSON.stringify({ attempts: 1, retryAt: 1, details: ['boom'], reason: 'classification_failed' }) };

    const page = await listUnconvertedSavedFilters(ALL);

    expect(page.data).toEqual([expect.objectContaining({ id: failed.id, reason: 'classification_failed', details: ['boom'] })]);
  });
});

describe('the list cursor', () => {
  it('round-trips an organization id and a row id', () => {
    const cursor = encodeUnconvertedCursor({ orgId: ORG_A, id: ORG_B });
    expect(typeof cursor).toBe('string');
    expect(cursor).not.toContain(ORG_A);
    expect(decodeUnconvertedCursor(cursor)).toEqual({ orgId: ORG_A, id: ORG_B });
  });

  it('refuses anything that is not a cursor it made', () => {
    const valid = encodeUnconvertedCursor({ orgId: ORG_A, id: ORG_B });
    const b64 = (text: string) => Buffer.from(text).toString('base64url');
    for (const bad of ['', 'nope', `${valid}x`, `${valid}=`, b64(`${ORG_A}.${ORG_B}`), b64(`v1.${ORG_A}.not-a-uuid`),
      b64(`v1.${ORG_A}.${ORG_B}.extra`), b64(`v2.${ORG_A}.${ORG_B}`), valid.toUpperCase()]) {
      expect(decodeUnconvertedCursor(bad), bad).toBeNull();
    }
  });
});

describe('GET /groups/unconverted-saved-filters handler', () => {
  function app() {
    const hono = new Hono();
    hono.use('*', async (c, next) => { c.set('auth', partner as never); await next(); });
    hono.get('/unconverted', zValidator('query', unconvertedSavedFiltersQuerySchema), unconvertedSavedFiltersHandler);
    return hono;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    state.rows = [];
    state.store = null;
    state.limits = [];
  });

  it('answers data, truncated and retryStateAvailable', async () => {
    const res = await app().request('/unconverted');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [], truncated: false, nextCursor: null, retryStateAvailable: false });
  });

  it('answers 403 Forbidden, as POST /filters/preview does, for a pinned organization outside the caller\'s access', async () => {
    const res = await app().request(`/unconverted?orgId=${ORG_OTHER}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('refuses a malformed cursor with 400 and reads nothing', async () => {
    const res = await app().request('/unconverted?cursor=not-a-cursor');
    expect(res.status).toBe(400);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('answers nextCursor: null when the list is complete', async () => {
    const res = await app().request(`/unconverted?cursor=${encodeUnconvertedCursor({ orgId: ORG_A, id: ORG_A })}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [], truncated: false, nextCursor: null, retryStateAvailable: false });
  });

  it('refuses an orgId that is not a UUID with 400', async () => {
    const res = await app().request('/unconverted?orgId=not-a-uuid');
    expect(res.status).toBe(400);
    expect(db.select).not.toHaveBeenCalled();
  });
});
