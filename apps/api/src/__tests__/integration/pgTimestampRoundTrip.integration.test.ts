/**
 * Guards that Drizzle's `timestamp` parser override, installed through
 * `client.options.parsers`, still takes effect under postgres.js 4: a value
 * written through the ORM must come back as the same instant on the request path.
 */
import './setup';

import { describe, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { getTestDb } from './setup';
import { db, withDbAccessContext } from '../../db';
import { deviceEventLogs, devices } from '../../db/schema';
import { createPartner, createOrganization, createSite } from './db-utils';

describe('timestamp column round trip', () => {
  it('returns the instant written through the ORM', async () => {
    const org = await createOrganization({ partnerId: (await createPartner()).id });
    const site = await createSite({ orgId: org.id });
    const [device] = await getTestDb().insert(devices).values({
      orgId: org.id, siteId: site.id, agentId: `agent-${org.id}`, hostname: `host-${org.id.slice(0, 8)}`,
      osType: 'linux', osVersion: '1.0', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
    }).returning();
    const at = new Date('2026-03-08T01:30:15.123Z');
    await getTestDb().insert(deviceEventLogs).values({
      deviceId: device!.id, orgId: org.id, timestamp: at, createdAt: at, level: 'info', category: 'system', source: 'rt', message: 'rt',
    });
    const ctx = { scope: 'organization' as const, orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: null, userId: null };
    const [row] = await withDbAccessContext(ctx, () =>
      db.select({ timestamp: deviceEventLogs.timestamp, createdAt: deviceEventLogs.createdAt }).from(deviceEventLogs).where(eq(deviceEventLogs.deviceId, device!.id)));
    expect(row!.timestamp.toISOString()).toBe(at.toISOString());
    // `created_at` is timestamp WITHOUT time zone: the case the docstring guards.
    expect(row!.createdAt.toISOString()).toBe(at.toISOString());
  });
});
