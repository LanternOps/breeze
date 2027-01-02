import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { inArray, type SQL } from 'drizzle-orm';

vi.mock('../db', () => ({
  db: { select: vi.fn(), execute: vi.fn(async () => [{ prior_ms: '60000' }]) },
  withDbTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../services/flows/service', () => ({ listFlows: vi.fn() }));

const state = vi.hoisted(() => ({ auth: {} as Record<string, unknown> }));
vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', state.auth);
    return next();
  }),
}));

vi.mock('../services/permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/permissions')>();
  return { ...actual, getUserPermissions: vi.fn() };
});

import { db } from '../db';
import { devices } from '../db/schema';
import { getUserPermissions } from '../services/permissions';
import { searchRoutes } from './search';
import { beginningsInEitherCase, parseDeviceIdentifiers } from './searchDeviceIdentifiers';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const SITE_A = '44444444-4444-4444-8444-444444444444';

describe('parseDeviceIdentifiers', () => {
  it.each([
    ['C02X', { serial: 'C02X' }],
    ['c02xk1abjg5h', { serial: 'c02xk1abjg5h' }],
    ['50%_a\\b', { serial: '50%_a\\b' }],
    ['10.0.4.17', { serial: '10.0.4.17', ip: '10.0.4.17' }],
    ['10.', { ip: '10.' }],
    ['.4.17', { serial: '.4.17', ip: '.4.17' }],
    ['fe80::1c', { ip: 'fe80::1c' }],
    ['00:1A:2b:3C:4d:5E', { mac: { digits: '001a2b3c4d5e', offset: 0 } }],
    ['00-1A-2B-3C-4D-5E', { mac: { digits: '001a2b3c4d5e', offset: 0 } }],
    ['001a.2b3c.4d5e', { mac: { digits: '001a2b3c4d5e', offset: 0 } }],
    ['001a2b3c4d5e', { mac: { digits: '001a2b3c4d5e', offset: 0 } }],
    ['00 1a 2b 3c 4d 5e', { mac: { digits: '001a2b3c4d5e', offset: 0 } }],
    ['a:2b:3c', { mac: { digits: 'a2b3c', offset: 1 } }],
    ['001a-2b3c-4d5e', { mac: { digits: '001a2b3c4d5e', offset: 0 } }],
    ['001a2b-3c4d5e', { mac: { digits: '001a2b3c4d5e', offset: 0 } }],
    ['001a 2b3c 4d5e', { mac: { digits: '001a2b3c4d5e', offset: 0 } }],
    ['00.1a.2b.3c.4d.5e', { mac: { digits: '001a2b3c4d5e', offset: 0 } }],
    ['1a.2b3c.4d5e', { mac: { digits: '1a2b3c4d5e', offset: 0 } }],
    ['.2b3c.4d5e', { mac: { digits: '2b3c4d5e', offset: 0 } }],
    ['1a-2b-3c', { mac: { digits: '1a2b3c', offset: 0 } }],
    [':2b:3c:', { mac: { digits: '2b3c', offset: 0 } }],
  ])('reads %s', (typed, expected) => {
    expect(parseDeviceIdentifiers(typed)).toMatchObject(expected);
  });

  it.each(['a', 'pc', '10', '...', ':', 'abc'])('does not take the short text %s for an identifier', (typed) => {
    expect(parseDeviceIdentifiers(typed)).toBeNull();
  });

  it.each(['reception', '2024', 'cafe', 'dc-01', 'db 2', '1a-2b-3', '1a2b-3c-4d5e', 'web-server-01', '%%%%', '1.2.3.4.5'])('does not take %s for an address', (typed) => {
    const parsed = parseDeviceIdentifiers(typed);
    expect(parsed?.ip).toBeUndefined();
    expect(parsed?.mac).toBeUndefined();
  });
});

it.each([
  // Text that can be both is searched as both.
  ['00:1a:2b', '00:1a:2b', '001a2b'],
  ['2001:abcd:1234', '2001:abcd:1234', '2001abcd1234'],
  ['00:1a:2b:3c:4d:5e', '00:1a:2b:3c:4d:5e', '001a2b3c4d5e'],
  ['10.11.12', '10.11.12', '101112'],
])('reads %s as an IP address and as a MAC address', (typed, ip, digits) => {
  expect(parseDeviceIdentifiers(typed)).toMatchObject({ ip, mac: { digits, offset: 0 } });
});

it.each(['00.1a.2b', '1a.2b.3c.4d', '00.1A.2B.3C.4D'])('reads %s, a part of a MAC with dots, as a MAC address only', (typed) => {
  const parsed = parseDeviceIdentifiers(typed);
  expect(parsed?.mac).toEqual({ digits: typed.replaceAll('.', '').toLowerCase(), offset: 0 });
  expect(parsed?.ip).toBeUndefined();
});

it.each(['10.11.12.13', '10.11.12.1'])('reads the four numbers of %s as an IP address only', (typed) => {
  expect(parseDeviceIdentifiers(typed)).toEqual({ serial: typed, ip: typed });
});

it('takes no group of more than four digits for a part of an IPv6 address', () => {
  expect(parseDeviceIdentifiers('001a2b:3c4d5e')).toEqual({ serial: '001a2b:3c4d5e', mac: { digits: '001a2b3c4d5e', offset: 0 } });
});

describe('beginningsInEitherCase', () => {
  it('covers either case of the first characters and keeps the others as they are', () => {
    expect(beginningsInEitherCase('c0x9', 3).sort()).toEqual(['C0X', 'C0x', 'c0X', 'c0x'].sort());
    expect(beginningsInEitherCase('%_\\a', 3)).toEqual(['%_\\']);
  });
});

describe('GET /search?deviceFields=identifiers', () => {
  const dialect = new PgDialect();
  type Query = { where: SQL; join?: SQL; limit: number; orderBy: SQL[] };
  let queries: Query[];
  let answers: unknown[][];
  let app: Hono;

  beforeEach(() => {
    vi.mocked(db.select).mockReset();
    queries = [];
    answers = [];
    state.auth = {
      user: { id: 'user-1' },
      scope: 'partner',
      orgId: null,
      partnerId: 'partner-1',
      accessibleOrgIds: [ORG_A, ORG_B],
      canAccessOrg: (id: string) => id === ORG_A || id === ORG_B,
      orgCondition: (col: never) => inArray(col, [ORG_A, ORG_B] as never),
    };
    perms({});
    // One chain for every query; the organization name lookup ends at where().
    vi.mocked(db.select).mockImplementation((() => {
      const query = {} as Query;
      const chain: Record<string, unknown> = {
        from: () => chain,
        innerJoin: (table: SQL) => { query.join = table; return chain; },
        where: (where: SQL) => {
          query.where = where;
          return Object.assign(Promise.resolve([{ id: ORG_A, name: 'Acme' }]), chain);
        },
        orderBy: (...terms: SQL[]) => { query.orderBy = terms; return chain; },
        limit: (n: number) => { query.limit = n; queries.push(query); return Promise.resolve(answers.shift() ?? []); },
      };
      return chain;
    }) as never);
    app = new Hono();
    app.route('/search', searchRoutes);
  });

  function perms(extra: Record<string, unknown>, resource = 'devices') {
    vi.mocked(getUserPermissions).mockResolvedValue({
      permissions: [{ resource, action: 'read' }], partnerId: 'partner-1', orgId: null, roleId: 'r', scope: 'partner', ...extra,
    } as never);
  }
  const render = (value: SQL) => dialect.sqlToQuery(value);
  const device = { id: 'dev-1', orgId: ORG_A, title: 'Front desk', hostname: 'pc-7', status: 'online', lastUser: null };

  it('without the parameter asks one device query and answers as before', async () => {
    answers = [[device]];
    const res = await app.request('/search?q=C02XK1AB');
    expect(res.status).toBe(200);
    expect(queries).toHaveLength(1);
    expect(render(queries[0]!.where).sql).not.toMatch(/device_hardware|device_network/);
    expect((await res.json()).results).toEqual([{
      id: 'dev-1', type: 'devices', orgId: ORG_A, orgName: 'Acme', title: 'Front desk', description: 'pc-7 · online',
    }]);
  });

  it('says that the serial number matched', async () => {
    answers = [[], [{ ...device, preferred: 0, rank: 0, matchField: 'serialNumber', matchValue: 'C02XK1AB' }]];
    const res = await app.request('/search?q=C02XK1AB&deviceFields=identifiers');
    expect(res.status).toBe(200);
    expect((await res.json()).results).toEqual([{
      id: 'dev-1', type: 'devices', orgId: ORG_A, orgName: 'Acme', title: 'Front desk', description: 'pc-7 · online',
      match: { field: 'serialNumber', value: 'C02XK1AB' },
    }]);
  });

  it('limits the identifier query to the organizations and sites of the caller', async () => {
    perms({ allowedSiteIds: [SITE_A] });
    await app.request(`/search?q=C02XK1AB&deviceFields=identifiers&orgId=${ORG_A}`);
    expect(queries).toHaveLength(2);
    const names = render(queries[0]!.where);
    const identifiers = render(queries[1]!.where);
    for (const where of [names, identifiers]) {
      expect(where.sql).toContain('"devices"."site_id" in');
      expect(where.sql).toContain('"devices"."org_id" in');
      expect(where.sql).toContain('"devices"."org_id" = ');
      expect(where.params).toEqual(expect.arrayContaining([SITE_A, ORG_A, ORG_B]));
    }
  });

  it('narrows every table it looks in to the organizations of the caller', async () => {
    await app.request('/search?q=00:1a:2b&deviceFields=identifiers');
    const { sql: text } = render(queries[1]!.join!);
    for (const table of ['device_hardware', 'device_network', 'devices']) {
      expect(text).toMatch(new RegExp(`FROM "${table}"\\s+WHERE \\("${table}"\\."org_id" in`));
    }
  });

  it('finds no device for an empty site list', async () => {
    perms({ allowedSiteIds: [] });
    await app.request('/search?q=C02XK1AB&deviceFields=identifiers');
    expect(render(queries[1]!.where).sql).toContain('false');
  });

  it('asks nothing without the permission to read devices', async () => {
    perms({}, 'reports');
    const res = await app.request('/search?q=C02XK1AB&deviceFields=identifiers');
    expect(res.status).toBe(200);
    expect(queries).toHaveLength(0);
  });

  it('runs no second query for a text that cannot be an identifier', async () => {
    await app.request('/search?q=pc&deviceFields=identifiers');
    expect(queries).toHaveLength(1);
  });

  it('refuses a text with a NUL character', async () => {
    for (const q of ['%00', 'pc%007', 'pc%00']) expect((await app.request(`/search?q=${q}`)).status, q).toBe(400);
    expect(queries).toHaveLength(0);
  });

  it('keeps the names in their order and adds the devices found by an identifier after them', async () => {
    const other = { ...device, id: 'dev-2', title: 'Other' };
    answers = [[device], [{ ...other, matchField: 'serialNumber', matchValue: 'C02XK1AB' }]];
    const res = await app.request(`/search?q=C02XK1AB&deviceFields=identifiers&limit=4&preferOrgId=${ORG_B}`);
    expect((await res.json()).results.map((r: { id: string }) => r.id)).toEqual(['dev-1', 'dev-2']);
    // The read by name is the one without the parameter; the other leaves out what it found.
    const plain = queries[0]!;
    answers = [[device]];
    await app.request(`/search?q=C02XK1AB&limit=4&preferOrgId=${ORG_B}`);
    expect(render(plain.where)).toEqual(render(queries[2]!.where));
    expect(plain.orderBy.map(render)).toEqual(queries[2]!.orderBy.map(render));
    expect(render(queries[1]!.where)).toMatchObject({ sql: expect.stringContaining('"devices"."id" not in'), params: expect.arrayContaining(['dev-1']) });
  });

  it('says apart whether there are more devices by name and more by an identifier', async () => {
    const named = [1, 2].map((n) => ({ ...device, id: `dev-${n}` }));
    const hit = (n: number) => ({ ...device, id: `hit-${n}`, matchField: 'serialNumber', matchValue: `C02XK1AB${n}` });
    answers = [named, [hit(1)]];
    const byName = await (await app.request('/search?q=C02XK1AB&deviceFields=identifiers&limit=4')).json();
    expect(byName.results.map((r: { id: string }) => r.id)).toEqual(['dev-1', 'hit-1']);
    expect(byName.more).toEqual(['devices']);
    // Only what the answer names is left out of the read by identifier.
    expect(render(queries[1]!.where).params).not.toContain('dev-2');

    answers = [[device], [hit(1), hit(2)]];
    const byIdentifier = await (await app.request('/search?q=C02XK1AB&deviceFields=identifiers&limit=4')).json();
    expect(byIdentifier.results.map((r: { id: string }) => r.id)).toEqual(['dev-1', 'hit-1']);
    expect(byIdentifier.more).toEqual(['identifiers']);
  });

  it('answers with the names and says what is missing when the identifiers cannot be read', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    answers = [[device], Promise.reject(new Error('boom')) as never];
    const res = await app.request('/search?q=C02XK1AB&deviceFields=identifiers');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ results: [{ id: 'dev-1' }], incomplete: ['identifiers'] });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('refuses an unknown value of deviceFields and a text that is too long', async () => {
    expect((await app.request('/search?q=abcd&deviceFields=password')).status).toBe(400);
    expect((await app.request(`/search?q=${'a'.repeat(101)}&deviceFields=identifiers`)).status).toBe(400);
    expect(queries).toHaveLength(0);
  });

  it('orders by relevance, name and then id before the limit', async () => {
    await app.request('/search?q=C02XK1AB&deviceFields=identifiers&limit=8');
    expect(queries[1]!.limit).toBe(3);
    expect(render(queries[1]!.orderBy.at(-1)!).sql).toContain(`"${'devices'}"."${devices.id.name}" asc`);
  });
});
