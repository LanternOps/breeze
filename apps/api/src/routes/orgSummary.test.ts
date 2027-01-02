import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { orgSummaryRoutes } from './orgSummary';

// Real (unmocked) permission catalogue + matcher — these are pure, DB-free
// helpers, and using the real PERMISSIONS constants keeps the test's granted
// lists honest against whatever resource/action strings the route actually
// checks (a typo'd literal in the route would fail these tests instead of
// silently never matching).
import { PERMISSIONS } from '../services/permissions';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((_c: any, next: any) => next()),
  requireScope: vi.fn((...scopes: string[]) => (c: any, next: any) => {
    const auth = c.get('auth');
    if (!scopes.includes(auth?.scope)) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    return next();
  }),
  requirePermission: vi.fn((resource: string, action: string) => (c: any, next: any) => {
    const perms = c.get('permissions');
    const granted = Array.isArray(perms?.permissions) && perms.permissions.some(
      (p: { resource: string; action: string }) =>
        (p.resource === resource || p.resource === '*') && (p.action === action || p.action === '*'),
    );
    if (!granted) {
      return c.json({ error: 'Permission denied' }, 403);
    }
    return next();
  }),
}));

vi.mock('../db', () => ({
  db: { select: vi.fn() },
}));

import { db } from '../db';
import {
  organizations,
  devices,
  alerts,
  tickets,
  contracts,
  invoices,
  sites,
  contacts,
  portalUsers,
  auditLogs,
  deviceStatusEnum,
} from '../db/schema';

const ORG_ID = '11111111-1111-1111-1111-111111111111';

/** Wraps `rows` so it behaves both as an awaited select-chain result (`baseRows`)
 * and one with a trailing `.limit()` call (`limitedRows`). The organizations
 * existence check and the primary-contact lookup both call `.limit(1)` —
 * `limitedRows` defaults to `baseRows` for every caller that doesn't need to
 * tell the two apart. */
function queryResult<T>(baseRows: T[], limitedRows: T[] = baseRows) {
  const promise = Promise.resolve(baseRows) as Promise<T[]> & {
    limit: (n: number) => Promise<T[]>;
    orderBy: (...a: unknown[]) => Promise<T[]> & { limit: (n: number) => Promise<T[]> };
  };
  promise.limit = (n: number) => {
    joinLimits.push(n);
    return Promise.resolve(limitedRows);
  };
  promise.orderBy = () => promise;
  return promise;
}

/** Either a plain row array (used for both the awaited result and any
 * trailing `.limit()` on that table's queries), or — for a table queried
 * BOTH ways with different expected rows (`contacts`: a plain `count(*)` and
 * a separate `.limit(1)` primary-contact lookup) — a `{ base, limited }` pair
 * that lets a test express the two independently. */
type RowsSpec<T> = T[] | { base: T[]; limited: T[]; joined?: T[] };

/** Table-keyed row stubs. `db.select` is mocked to look up the table passed
 * to `.from()` rather than pinning exact call order/count — the route issues
 * a different number of queries depending on which permission sections are
 * granted, so a positional mock would be brittle to read and to extend. */
function setupDb(rowsByTable: Map<unknown, RowsSpec<unknown>>) {
  vi.mocked(db.select).mockImplementation(
    () =>
      ({
        from: (table: unknown) => {
          const run = (condition: unknown, joined: boolean) => {
            whereByTable.set(joined ? JOINED_KEY : table, condition);
            const spec = rowsByTable.get(table);
            if (joined) {
              const rows = (spec && !Array.isArray(spec) ? spec.joined : undefined) ?? [];
              return queryResult(rows);
            }
            if (spec && !Array.isArray(spec)) {
              return queryResult(spec.base, spec.limited);
            }
            return queryResult((spec as unknown[] | undefined) ?? []);
          };
          return {
            where: (condition: unknown) => run(condition, false),
            innerJoin: () => ({ where: (condition: unknown) => run(condition, true) }),
          };
        },
      }) as any,
  );
}

/** WHERE condition captured per table by `setupDb`, so a test can assert on the
 * predicate the route actually built and not just the rows the mock returned. */
const whereByTable = new Map<unknown, unknown>();
const JOINED_KEY = 'contacts+sites join query';
const joinLimits: number[] = [];

/** Compile a captured WHERE into its REAL SQL text.
 *
 * `JSON.stringify` on a Drizzle condition is NOT a usable substitute: the tree
 * embeds the `devices.status` column object, whose `enumValues` array literally
 * contains the string `'decommissioned'` — so a substring assertion on the dump
 * passes against unfixed code (a vacuous red). Compiling through the real
 * dialect renders only the statement the database would receive.
 */
function compiledWhere(table: unknown): { sql: string; params: unknown[] } {
  const condition = whereByTable.get(table);
  if (!condition) throw new Error('no WHERE captured for that table');
  const query = new PgDialect().sqlToQuery(condition as SQL);
  return { sql: query.sql, params: query.params as unknown[] };
}

function buildApp(opts: {
  scope?: 'system' | 'partner' | 'organization';
  canAccessOrg?: (orgId: string) => boolean;
  grants?: Array<{ resource: string; action: string }>;
}) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      user: { id: 'user-1', email: 'tech@example.com', name: 'Tech' },
      scope: opts.scope ?? 'partner',
      partnerId: 'partner-1',
      orgId: null,
      canAccessOrg: opts.canAccessOrg ?? (() => true),
    } as any);
    c.set('permissions', {
      permissions: opts.grants ?? [],
      scope: opts.scope ?? 'partner',
      partnerId: 'partner-1',
      orgId: null,
      roleId: 'role-1',
    } as any);
    await next();
  });
  app.route('/orgs', orgSummaryRoutes);
  return app;
}

const WILDCARD_GRANTS = [{ resource: '*', action: '*' }];

describe('GET /orgs/organizations/:id/summary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    whereByTable.clear();
  });

  it('404s when :id is not UUID-shaped', async () => {
    const app = buildApp({ grants: WILDCARD_GRANTS });
    const res = await app.request('/orgs/organizations/not-a-uuid/summary');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Organization not found' });
  });

  it('404s when a partner token cannot access the org', async () => {
    const app = buildApp({ grants: WILDCARD_GRANTS, canAccessOrg: () => false });
    const res = await app.request(`/orgs/organizations/${ORG_ID}/summary`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Organization not found' });
    // Never reaches the DB — canAccessOrg is checked before any lookup.
    expect(db.select).not.toHaveBeenCalled();
  });

  it('404s when the organization does not exist', async () => {
    setupDb(new Map([[organizations, []]]));
    const app = buildApp({ grants: WILDCARD_GRANTS });
    const res = await app.request(`/orgs/organizations/${ORG_ID}/summary`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Organization not found' });
  });

  // #5315 — the Overview "Devices" tile read `count(*)` with no status filter
  // while the record's Devices tab (GET /devices) excludes decommissioned rows
  // by default, so a removed device made the tile disagree with its own tab.
  it('excludes decommissioned devices from the device counts', async () => {
    setupDb(
      new Map<unknown, unknown[]>([
        [organizations, [{ id: ORG_ID, currencyCode: 'USD' }]],
        [devices, [{ total: '5', online: '3', offline: '2' }]],
      ]),
    );
    const app = buildApp({ grants: WILDCARD_GRANTS });
    const res = await app.request(`/orgs/organizations/${ORG_ID}/summary`);

    expect(res.status).toBe(200);
    const where = compiledWhere(devices);
    expect(where.sql).toContain('"devices"."status" <>');
    expect(where.params).toContain('decommissioned');
  });

  // The Overview named every device that was not online "Offline", while the
  // Devices tab tells the states apart.
  it('counts every device status under its own name, and the counts add up to the total', async () => {
    const statuses = deviceStatusEnum.enumValues.filter((status) => status !== 'decommissioned');
    const row = Object.fromEntries(statuses.map((status, i) => [status, String(i + 1)]));
    const total = statuses.reduce((sum, _status, i) => sum + i + 1, 0);
    setupDb(
      new Map<unknown, unknown[]>([
        [organizations, [{ id: ORG_ID, currencyCode: 'USD' }]],
        [devices, [{ ...row, total: String(total) }]],
      ]),
    );
    const res = await buildApp({ grants: WILDCARD_GRANTS }).request(`/orgs/organizations/${ORG_ID}/summary`);
    const { total: sent, ...states } = (await res.json()).devices as Record<string, number>;
    expect(Object.keys(states).sort()).toEqual([...statuses].sort());
    expect(sent).toBe(total);
    expect(Object.values(states).reduce((sum, n) => sum + n, 0)).toBe(total);

    const fields = vi.mocked(db.select).mock.calls.map(([f]) => f as unknown as Record<string, SQL>).find((f) => f && 'offline' in f)!;
    for (const status of statuses) {
      // The status the Devices list shows: a running maintenance lease counts as maintenance.
      const { sql: counted } = new PgDialect().sqlToQuery(fields[status]!);
      expect(counted).toContain('"devices"."maintenance_until" > now()');
      expect(counted).toContain(`= '${status}')`);
    }
  });

  it('returns every section for a wildcard-permission partner', async () => {
    setupDb(
      new Map<unknown, unknown[]>([
        [organizations, [{ id: ORG_ID, currencyCode: 'USD' }]],
        [devices, [{ total: '7', online: '3', offline: '2', maintenance: '1', quarantined: '0', updating: '0', pending: '1' }]],
        [alerts, [{ open: '2', critical: '1', high: '1' }]],
        [tickets, [{ open: '4', awaitingCustomer: '1' }]],
        [contracts, [{ active: '1', nextRenewalAt: '2026-12-01' }]],
        [invoices, [{ outstanding: '150.00', nextDueAt: '2026-10-01', overdueCount: '1' }]],
        [sites, [{ count: '2' }]],
        [
          contacts,
          [{ count: '3', id: 'contact-1', name: 'Jane Doe', email: 'jane@x.example', phone: '555-0100' }],
        ],
        [portalUsers, [{ count: '2' }]],
        [auditLogs, [{ lastActivityAt: '2026-09-01T00:00:00.000Z' }]],
      ]),
    );
    const app = buildApp({ grants: WILDCARD_GRANTS });
    const res = await app.request(`/orgs/organizations/${ORG_ID}/summary`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.orgId).toBe(ORG_ID);
    expect(body.devices).toEqual({ total: 7, online: 3, offline: 2, maintenance: 1, quarantined: 0, updating: 0, pending: 1 });
    expect(body.alerts).toEqual({ open: 2, critical: 1, high: 1 });
    expect(body.tickets).toEqual({ open: 4, awaitingCustomer: 1 });
    expect(body.contracts).toEqual({ active: 1, nextRenewalAt: new Date('2026-12-01').toISOString() });
    expect(body.invoices).toEqual({
      outstanding: '150.00',
      currencyCode: 'USD',
      nextDueAt: new Date('2026-10-01').toISOString(),
      overdueCount: 1,
    });
    expect(body.sites).toEqual({ count: 2 });
    expect(body.contacts).toEqual({
      count: 3,
      primary: { id: 'contact-1', name: 'Jane Doe', email: 'jane@x.example', phone: '555-0100' },
    });
    expect(body.portalUsers).toEqual({ count: 2 });
    expect(body.lastActivityAt).toBe(new Date('2026-09-01T00:00:00.000Z').toISOString());
  });

  it('omits tickets and invoices when those permissions are missing, but keeps sites', async () => {
    setupDb(
      new Map<unknown, RowsSpec<unknown>>([
        [organizations, [{ id: ORG_ID, currencyCode: 'USD' }]],
        [devices, [{ total: '1', online: '1', offline: '0' }]],
        [alerts, [{ open: '0', critical: '0', high: '0' }]],
        [contracts, [{ active: '0', nextRenewalAt: null }]],
        [sites, [{ count: '1' }]],
        // Discriminated: the plain count(*) sees a row, the `.limit(1)`
        // primary-contact lookup sees none — an org with zero contacts has no
        // primary either. Before this stub distinguished the two queries,
        // both saw `[{ count: '0' }]`, so the route built a garbage
        // `primary: { id: undefined, name: '', ... }` object that nothing
        // here checked for.
        [contacts, { base: [{ count: '0' }], limited: [] }],
        [portalUsers, [{ count: '0' }]],
        [auditLogs, [{ lastActivityAt: null }]],
      ]),
    );
    const app = buildApp({
      grants: [
        PERMISSIONS.DEVICES_READ,
        PERMISSIONS.ALERTS_READ,
        PERMISSIONS.CONTRACTS_READ,
        PERMISSIONS.USERS_READ,
        PERMISSIONS.ORGS_READ,
      ],
    });
    const res = await app.request(`/orgs/organizations/${ORG_ID}/summary`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).not.toHaveProperty('tickets');
    expect(body).not.toHaveProperty('invoices');
    expect(body).not.toHaveProperty('lastActivityAt');
    expect(body.sites).toEqual({ count: 1 });
    expect(body.devices).toMatchObject({ total: 1, online: 1, offline: 0 });
    expect(body.contacts).toEqual({ count: 0, primary: null });
  });

  it('grants tickets/invoices independently of devices/alerts/contracts (disjoint grant set)', async () => {
    setupDb(
      new Map<unknown, RowsSpec<unknown>>([
        [organizations, [{ id: ORG_ID, currencyCode: 'USD' }]],
        [tickets, [{ open: '2', awaitingCustomer: '1' }]],
        [invoices, [{ outstanding: '50.00', nextDueAt: '2026-10-01', overdueCount: '0' }]],
        [sites, [{ count: '1' }]],
        [contacts, { base: [{ count: '0' }], limited: [] }],
      ]),
    );
    const app = buildApp({
      grants: [PERMISSIONS.ORGS_READ, PERMISSIONS.TICKETS_READ, PERMISSIONS.INVOICES_READ],
    });
    const res = await app.request(`/orgs/organizations/${ORG_ID}/summary`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.tickets).toEqual({ open: 2, awaitingCustomer: 1 });
    expect(body.invoices).toEqual({
      outstanding: '50.00',
      currencyCode: 'USD',
      nextDueAt: new Date('2026-10-01').toISOString(),
      overdueCount: 0,
    });
    expect(body.sites).toEqual({ count: 1 });
    expect(body.contacts).toEqual({ count: 0, primary: null });
    expect(body).not.toHaveProperty('devices');
    expect(body).not.toHaveProperty('alerts');
    expect(body).not.toHaveProperty('contracts');
    expect(body).not.toHaveProperty('portalUsers');
    expect(body).not.toHaveProperty('lastActivityAt');
  });

  it('several contacts, none primary: count is real, primary is null', async () => {
    setupDb(
      new Map<unknown, RowsSpec<unknown>>([
        [organizations, [{ id: ORG_ID, currencyCode: 'USD' }]],
        [sites, [{ count: '1' }]],
        [contacts, { base: [{ count: '3' }], limited: [] }],
      ]),
    );
    const app = buildApp({ grants: [PERMISSIONS.ORGS_READ] });
    const res = await app.request(`/orgs/organizations/${ORG_ID}/summary`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.contacts).toEqual({ count: 3, primary: null });
  });

  it('site-level primary only: primary is null and sitePrimaries names the contact and site (#9317)', async () => {
    whereByTable.clear();
    joinLimits.length = 0;
    setupDb(
      new Map<unknown, RowsSpec<unknown>>([
        [organizations, [{ id: ORG_ID, currencyCode: 'USD' }]],
        [sites, [{ count: '2' }]],
        [
          contacts,
          {
            base: [{ count: '1' }],
            limited: [],
            joined: [
              { id: 'c-site', name: 'Sam Site', email: 'sam@x.example', phone: null, siteId: 'site-1', siteName: 'HQ' },
            ],
          },
        ],
      ]),
    );
    const app = buildApp({ grants: [PERMISSIONS.ORGS_READ] });
    const res = await app.request(`/orgs/organizations/${ORG_ID}/summary`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.contacts.primary).toBeNull();
    // Scoped to this org's site-level primaries, capped at 3.
    const q = new PgDialect().sqlToQuery(whereByTable.get(JOINED_KEY) as SQL);
    expect(q.sql).toContain('"is_primary" = $');
    expect(q.sql).toContain('"site_id" is not null');
    expect(q.params).toContain(ORG_ID);
    expect(joinLimits).toContain(3);
    expect(body.contacts.sitePrimaries).toEqual([
      { id: 'c-site', name: 'Sam Site', email: 'sam@x.example', phone: null, siteId: 'site-1', siteName: 'HQ' },
    ]);
  });

  it('org-level primary present: sitePrimaries is empty and the site query is skipped (#9317)', async () => {
    whereByTable.clear();
    setupDb(
      new Map<unknown, RowsSpec<unknown>>([
        [organizations, [{ id: ORG_ID, currencyCode: 'USD' }]],
        [sites, [{ count: '1' }]],
        [
          contacts,
          {
            base: [{ count: '2' }],
            limited: [{ id: 'c1', name: 'Jane Doe', email: null, phone: null }],
            joined: [{ id: 'x', name: 'Should not appear', email: null, phone: null, siteId: 's', siteName: 'S' }],
          },
        ],
      ]),
    );
    const app = buildApp({ grants: [PERMISSIONS.ORGS_READ] });
    const res = await app.request(`/orgs/organizations/${ORG_ID}/summary`);

    const body = await res.json();
    expect(body.contacts.primary).toEqual({ id: 'c1', name: 'Jane Doe', email: null, phone: null });
    expect(body.contacts.sitePrimaries).toBeUndefined();
    expect(whereByTable.has(JOINED_KEY)).toBe(false);
  });

  it('includes lastActivityAt only when the caller holds audit:read', async () => {
    setupDb(
      new Map<unknown, RowsSpec<unknown>>([
        [organizations, [{ id: ORG_ID, currencyCode: 'USD' }]],
        [sites, [{ count: '0' }]],
        [contacts, { base: [{ count: '0' }], limited: [] }],
        [auditLogs, [{ lastActivityAt: '2026-09-01T00:00:00.000Z' }]],
      ]),
    );

    const appWithAudit = buildApp({ grants: [PERMISSIONS.ORGS_READ, PERMISSIONS.AUDIT_READ] });
    const resWithAudit = await appWithAudit.request(`/orgs/organizations/${ORG_ID}/summary`);
    expect(resWithAudit.status).toBe(200);
    const bodyWithAudit = await resWithAudit.json();
    expect(bodyWithAudit.lastActivityAt).toBe(new Date('2026-09-01T00:00:00.000Z').toISOString());

    const appWithoutAudit = buildApp({ grants: [PERMISSIONS.ORGS_READ] });
    const resWithoutAudit = await appWithoutAudit.request(`/orgs/organizations/${ORG_ID}/summary`);
    expect(resWithoutAudit.status).toBe(200);
    const bodyWithoutAudit = await resWithoutAudit.json();
    expect(bodyWithoutAudit).not.toHaveProperty('lastActivityAt');
  });

  it('200s for a system-scoped token even when canAccessOrg would be false', async () => {
    setupDb(
      new Map<unknown, RowsSpec<unknown>>([
        [organizations, [{ id: ORG_ID, currencyCode: 'USD' }]],
        [sites, [{ count: '0' }]],
        [contacts, { base: [{ count: '0' }], limited: [] }],
      ]),
    );
    const app = buildApp({ scope: 'system', grants: WILDCARD_GRANTS, canAccessOrg: () => false });
    const res = await app.request(`/orgs/organizations/${ORG_ID}/summary`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.orgId).toBe(ORG_ID);
  });

  it('403s an organization-scoped token before any org lookup', async () => {
    const app = buildApp({ scope: 'organization', grants: WILDCARD_GRANTS });
    const res = await app.request(`/orgs/organizations/${ORG_ID}/summary`);
    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });
});
