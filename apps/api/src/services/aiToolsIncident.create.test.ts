/**
 * create_incident: the related alert and affected device ids must belong to
 * the incident's organization (and, for a site-restricted caller, its sites),
 * checked through the same service as POST /incidents, and the ids are stored
 * in canonical lowercase form.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), insert: vi.fn() },
}));
vi.mock('./aiDispatch', () => ({ aiQueueCommandForExecution: vi.fn() }));
vi.mock('./eventBus', () => ({ publishEvent: vi.fn(async () => undefined) }));
vi.mock('./aiTools', () => ({
  resolveWritableToolOrgId: vi.fn(() => ({ orgId: '11111111-1111-4111-8111-111111111111' })),
  verifyDeviceAccess: vi.fn(),
}));

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '../db';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { registerIncidentTools } from './aiToolsIncident';

const ORG = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ALERT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SITE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const tools = new Map<string, AiTool>();
registerIncidentTools(tools);
const create = (input: Record<string, unknown>, auth: Partial<AuthContext> = {}) =>
  tools.get('create_incident')!.handler(
    { title: 'Suspicious activity', classification: 'malware', severity: 'p2', ...input },
    { scope: 'organization', orgId: ORG, user: { id: 'u-1' }, ...auth } as unknown as AuthContext,
  ).then((out) => JSON.parse(out));

const dialect = new PgDialect();
let lookupWheres: SQL[] = [];
let insertedValues: Record<string, unknown> | undefined;

function lookups(...results: unknown[][]) {
  for (const rows of results) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: (w: SQL) => { lookupWheres.push(w); return Promise.resolve(rows); } }),
    } as never);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  lookupWheres = [];
  insertedValues = undefined;
  vi.mocked(db.insert).mockReturnValue({
    values: (v: Record<string, unknown>) => {
      insertedValues = v;
      return { returning: () => Promise.resolve([{ id: 'inc-1', title: v.title, severity: v.severity, status: 'detected' }]) };
    },
  } as never);
});

describe('create_incident related ids', () => {
  it('a device id outside the organization is refused and nothing is inserted', async () => {
    lookups([]);
    const out = await create({ affectedDeviceIds: [DEVICE] });
    expect(out.error).toMatch(/affectedDevices/);
    expect(db.insert).not.toHaveBeenCalled();
    const q = dialect.sqlToQuery(lookupWheres[0]!);
    expect(q.sql).toContain('"devices"."org_id" = $1');
    expect(q.params[0]).toBe(ORG);
  });

  it('an alert id outside the organization is refused and nothing is inserted', async () => {
    lookups([]);
    const out = await create({ relatedAlertIds: [ALERT] });
    expect(out.error).toMatch(/relatedAlerts/);
    expect(db.insert).not.toHaveBeenCalled();
    const q = dialect.sqlToQuery(lookupWheres[0]!);
    expect(q.sql).toContain('"alerts"."org_id" = $1');
    expect(q.params[0]).toBe(ORG);
  });

  it('a site-restricted caller has the device lookup narrowed to its sites', async () => {
    lookups([]);
    const out = await create({ affectedDeviceIds: [DEVICE] }, { allowedSiteIds: [SITE] });
    expect(out.error).toMatch(/affectedDevices/);
    const q = dialect.sqlToQuery(lookupWheres[0]!);
    expect(q.sql).toContain('"devices"."site_id" in');
    expect(q.params).toContain(SITE);
  });

  it('ids that belong are stored, in lowercase, after a lowercase lookup', async () => {
    lookups([{ id: ALERT }], [{ id: DEVICE }]);
    const out = await create({ relatedAlertIds: [ALERT.toUpperCase()], affectedDeviceIds: [DEVICE.toUpperCase()] });
    expect(out.success).toBe(true);
    expect(insertedValues).toMatchObject({ relatedAlerts: [ALERT], affectedDevices: [DEVICE] });
    expect(dialect.sqlToQuery(lookupWheres[1]!).params).toContain(DEVICE);
  });
});
