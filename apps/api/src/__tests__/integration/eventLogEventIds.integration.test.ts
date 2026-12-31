import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import { closeDb, db, withDbAccessContext, type DbAccessContext } from '../../db';
import { deviceEventLogs, devices } from '../../db/schema';
import { eventLogHandler } from '../../services/alertConditions/handlers/eventLog';
import { createOrganization, createPartner, createSite } from './db-utils';

// #14799 — the eventIds filter against real rows shaped like the collectors'.
const SYSTEM_CTX: DbAccessContext = {
  scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null,
};
const system = <T>(fn: () => Promise<T>) => withDbAccessContext(SYSTEM_CTX, fn);
const createdOrgIds: string[] = [];

afterAll(async () => { await closeDb(); });
afterEach(async () => {
  const orgIds = createdOrgIds.splice(0);
  if (!orgIds.length) return;
  await system(async () => {
    await db.delete(deviceEventLogs).where(inArray(deviceEventLogs.orgId, orgIds));
    await db.delete(devices).where(inArray(devices.orgId, orgIds));
  });
});

describe('event_log eventIds filter (real database)', () => {
  it('counts only Windows rows whose numeric details.eventId is listed', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    createdOrgIds.push(org.id);
    const site = await createSite({ orgId: org.id });
    const [device] = await getTestDb().insert(devices).values({
      orgId: org.id, siteId: site.id, agentId: `evid-${randomUUID()}`,
      hostname: 'evid-test', osType: 'windows', osVersion: '11', architecture: 'x64',
      agentVersion: '1.0.0', status: 'online', lastSeenAt: new Date(),
    }).returning();
    const base = { orgId: org.id, deviceId: device!.id, timestamp: new Date(), level: 'error' as const, category: 'security' as const, source: 'src' };
    await system(() => db.insert(deviceEventLogs).values([
      // Windows rows: event_id "<id>:<recordId>", details.eventId a number
      { ...base, message: 'a', eventId: '4625:1', details: { eventId: 4625, recordId: 1 } },
      { ...base, message: 'b', eventId: '4625:2', details: { eventId: 4625, recordId: 2 } },
      { ...base, message: 'c', eventId: '4740:3', details: { eventId: 4740, recordId: 3 } },
      { ...base, message: 'd', eventId: '4624:4', details: { eventId: 4624, recordId: 4 } },
      // macOS / Linux rows: event_id looks like "source:pid", no numeric details.eventId
      { ...base, message: 'e', eventId: '4625:abcdef0123456789', details: { logName: 'x' } },
      { ...base, message: 'f', eventId: 'crash:4625', details: null },
      // a string details.eventId is never a Windows ID
      { ...base, message: 'g', eventId: 'h:1', details: { eventId: '4625' } },
    ]));

    const cond = { type: 'event_log', category: 'security', level: 'error', countThreshold: 1, windowMinutes: 60 };
    const count = async (extra: Record<string, unknown>) =>
      (await system(() => eventLogHandler.evaluate({ ...cond, ...extra }, device!.id))).actualValue;

    expect(await count({})).toBe(7);
    expect(await count({ eventIds: [] })).toBe(7);
    expect(await count({ eventIds: [4625] })).toBe(2);
    expect(await count({ eventIds: [4625, 4740] })).toBe(3);
    expect(await count({ eventIds: [1] })).toBe(0);
  });
});
