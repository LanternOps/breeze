/** The event logs of one organization, for a user who may read several (real Postgres, as `breeze_app`). */
import './setup';

import { expect, it } from 'vitest';
import { getTestDb } from './setup';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { deviceEventLogs, devices } from '../../db/schema';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { getLogAggregation, getLogTrends, searchFleetLogs } from '../../services/logSearch';
import { createOrganization, createPartner, createSite } from './db-utils';

async function seedOrg(partnerId: string, source: string) {
  const org = await createOrganization({ partnerId });
  const site = await createSite({ orgId: org.id });
  const [device] = await getTestDb().insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: `agent-${org.id}`, hostname: `host-${source}`,
    osType: 'linux', osVersion: '1.0', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
  }).returning();
  await getTestDb().insert(deviceEventLogs).values({
    deviceId: device!.id, orgId: org.id, timestamp: new Date(Date.now() - 60_000),
    level: 'error', category: 'system', source, message: `message of ${source}`,
  });
  return org.id;
}

it('search, aggregation and trends hold the named organization, and all of them without one', async () => {
  const partner = await createPartner();
  const orgA = await seedOrg(partner.id, 'source-a');
  const orgB = await seedOrg(partner.id, 'source-b');
  const orgIds = [orgA, orgB];
  const auth = {
    principal: 'user', scope: 'partner', partnerId: partner.id, orgId: null, accessibleOrgIds: orgIds,
    user: { id: '00000000-0000-0000-0000-0000000000aa', email: 'op@example.com', name: 'Op', isPlatformAdmin: false },
    token: {}, ...buildOrgAccessClosures(orgIds),
  } as unknown as AuthContext;
  const context: DbAccessContext = {
    scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [partner.id], userId: null,
  };

  const read = (orgId?: string) => withDbAccessContext(context, async () => ({
    search: (await searchFleetLogs(auth, { orgId })).results.map((row) => row.log.source).sort(),
    aggregation: JSON.stringify(await getLogAggregation(auth, { orgId, groupBy: 'source' })),
    trends: JSON.stringify(await getLogTrends(auth, { orgId })),
  }));

  const one = await read(orgB);
  expect(one.search).toEqual(['source-b']);
  for (const answer of [one.aggregation, one.trends]) {
    expect(answer).toContain('source-b');
    expect(answer).not.toContain('source-a');
  }
  expect((await read()).search).toEqual(['source-a', 'source-b']);
});
