import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { DEVICE_FACT_FAMILIES, DEVICE_FACTS, DEVICE_LIST_PROJECTION_SORT_KEYS, MAX_PROJECTIONS, DEVICE_LIST_EXPORT_MAX_PROJECTION_COLUMNS } from '@breeze/shared';

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {},
}));

const gates = vi.hoisted(() => ({
  signedIn: true, scopes: [] as string[][], permissions: [] as string[][], deny: false,
  held: [{ resource: 'devices', action: 'read' }],
}));
vi.mock('../../middleware/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../middleware/auth')>(),
  authMiddleware: vi.fn((_c: any, next: any) => {
    if (!gates.signedIn) throw new HTTPException(401, { message: 'Not authenticated' });
    return next();
  }),
  requireScope: vi.fn((...scopes: string[]) => {
    gates.scopes.push(scopes);
    return async (_c: any, next: any) => next();
  }),
  requirePermission: vi.fn((...permission: string[]) => {
    gates.permissions.push(permission);
    return async (c: any, next: any) => {
      if (gates.deny) throw new HTTPException(403, { message: 'Permission denied' });
      c.set('permissions', { permissions: gates.held });
      return next();
    };
  }),
}));

const release = vi.hoisted(() => ({
  ready: { security: false, onedrive: false, time: false, baseline: false, cis: false } as Record<string, boolean>,
  groupUse: false,
  wideLimits: false,
}));
vi.mock('../../services/deviceFacts/ready', () => ({ DEVICE_FACTS_READY: release.ready }));
vi.mock('../../services/deviceFacts/open', () => ({
  get DEVICE_FACTS_GROUP_USE() { return release.groupUse; },
  get DEVICE_FACTS_WIDE_LIMITS() { return release.wideLimits; },
}));

import { buildClassUnionOrder, classesOf } from '../../services/deviceListQuery/classes';
import { DEVICE_LIST_PROJECTIONS } from '../../services/deviceListQuery/projections';
import { compileDeviceListProjections } from '../../services/deviceListQuery/projections/compile';
import { deviceQueryFieldsRoutes } from './queryFields';

const app = new Hono().route('/devices', deviceQueryFieldsRoutes);
const read = () => app.request('/devices/query/fields');
const NARROW = { projections: 3, exportProjectionColumns: 24, classAllSort: false };

beforeEach(() => {
  Object.assign(gates, { signedIn: true, deny: false, held: [{ resource: 'devices', action: 'read' }] });
  Object.assign(release, { groupUse: false, wideLimits: false });
  for (const family of DEVICE_FACT_FAMILIES) release.ready[family] = false;
  delete DEVICE_FACTS.security.permission;
});

describe('GET /devices/query/fields', () => {
  it('answers the ready families only', async () => {
    expect(await (await read()).json()).toEqual({ families: {}, searchAlso: [], limits: NARROW });
    release.ready.onedrive = true;
    expect(await (await read()).json()).toEqual({ families: { onedrive: { list: true, group: false } }, searchAlso: [], limits: NARROW });
    release.ready.security = true;
    const res = await read();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      families: { security: { list: true, group: false }, onedrive: { list: true, group: false } }, searchAlso: [], limits: NARROW,
    });
  });

  it('leaves out a family whose permission the caller lacks', async () => {
    Object.assign(release.ready, { security: true, onedrive: true });
    DEVICE_FACTS.security.permission = { resource: 'audit', action: 'read' };
    expect((await (await read()).json()).families).toEqual({ onedrive: { list: true, group: false } });
    gates.held = [...gates.held, { resource: 'audit', action: 'read' }];
    expect(Object.keys((await (await read()).json()).families)).toEqual(['security', 'onedrive']);
  });

  it('answers the narrow limits while they are closed', async () => {
    Object.assign(release.ready, { security: true, onedrive: true });
    release.groupUse = true;
    const { limits, families } = await (await read()).json();
    expect(limits).toEqual(NARROW);
    expect(families.security).toEqual({ list: true, group: true });
  });

  it('answers what the server takes once the limits are open; a list-only family stays out of groups', async () => {
    Object.assign(release.ready, { security: true, onedrive: true, baseline: true });
    Object.assign(release, { groupUse: true, wideLimits: true });
    const { limits, families } = await (await read()).json();
    expect(limits).toMatchObject({ projections: MAX_PROJECTIONS, exportProjectionColumns: DEVICE_LIST_EXPORT_MAX_PROJECTION_COLUMNS });
    expect(families.baseline).toEqual({ list: true, group: false });
  });

  it("401 without sign-in, 403 without devices:read, in the list's own scopes", async () => {
    expect(gates.permissions).toEqual([['devices', 'read']]);
    expect(gates.scopes).toEqual([['organization', 'partner', 'system']]);
    gates.deny = true;
    expect((await read()).status).toBe(403);
    gates.signedIn = false;
    expect((await read()).status).toBe(401);
  });
});

describe('limits.classAllSort', () => {
  const keysOf = (projection: string) => DEVICE_LIST_PROJECTION_SORT_KEYS.filter((key) => key.startsWith(`${projection}.`));
  const classAllSort = async () => (await (await read()).json()).limits.classAllSort;

  it.each(['security', 'onedrive'] as const)('open, class all orders by every sort key of %s, those of its page fields too', async (family) => {
    const { projection } = DEVICE_FACTS[family];
    const keys = keysOf(projection);
    expect(keys).toEqual(expect.arrayContaining(family === 'security'
      ? ['securityStatus.status', 'securityStatus.riskLevel', 'securityStatus.lastScanAt', 'securityStatus.definitionsUpdatedAt']
      : ['onedrive.kfmShare']));
    const { sortKeys } = compileDeviceListProjections([{ name: projection }]);
    for (const key of keys) expect(() => buildClassUnionOrder({ key, dir: 'asc' }, classesOf('all'), sortKeys), key).not.toThrow();
    release.ready[family] = true;
    release.wideLimits = true;
    expect(await classAllSort()).toBe(true);
  });

  it('is false while class all refuses one of an offered family\'s sort keys', async () => {
    Object.assign(release.ready, { security: true, onedrive: true });
    release.wideLimits = true;
    const types = DEVICE_LIST_PROJECTIONS.securityStatus!.sortKeyTypes!;
    for (const key of keysOf('securityStatus')) {
      const type = types[key]!;
      delete types[key];
      try {
        expect(await classAllSort(), key).toBe(false);
      } finally {
        types[key] = type;
      }
    }
    expect(await classAllSort()).toBe(true);
  });
});
