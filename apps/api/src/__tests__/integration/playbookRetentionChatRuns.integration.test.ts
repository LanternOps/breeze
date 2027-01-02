import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { withSystemDbAccessContext } from '../../db';
import { devices, playbookDefinitions, playbookExecutions } from '../../db/schema';
import { cancelStaleExecutions } from '../../jobs/playbookRetention';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const SHOULD_RUN = Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL_APP);

const HOUR = 60 * 60 * 1000;
const CHAT = 'Started in a chat; its end is not recorded.';
const STALE = 'Automatically cancelled: no update for 2+ hours';

describe.skipIf(!SHOULD_RUN)('clean-up of playbook runs without an end (#14905)', () => {
  it('says of a run started in a chat that its end is not recorded, and of the others what it said before', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const user = await createUser({ partnerId: partner.id, orgId: org.id });
    const db = getTestDb();
    const [device] = await db.insert(devices).values({
      orgId: org.id, siteId: site.id, agentId: `agent-${randomUUID()}`, hostname: 'host-1', osType: 'linux',
      osVersion: '1.0', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
    }).returning({ id: devices.id });
    const [playbook] = await db.insert(playbookDefinitions).values({
      orgId: org.id, name: 'Free disk space', description: 'Synthetic', category: 'disk', steps: [], requiredPermissions: [],
    }).returning({ id: playbookDefinitions.id });

    const old = new Date(Date.now() - 3 * HOUR);
    const run = async (values: Partial<typeof playbookExecutions.$inferInsert>) => {
      const [row] = await db.insert(playbookExecutions).values({
        orgId: org.id, deviceId: device!.id, playbookId: playbook!.id, status: 'pending', triggeredBy: 'ai',
        triggeredByUserId: user.id, context: { variables: {} }, createdAt: old, updatedAt: old, ...values,
      }).returning({ id: playbookExecutions.id });
      return row!.id;
    };
    const ids = {
      chat: await run({}),
      chatWithoutUserRow: await run({ triggeredByUserId: null, context: { conversationId: randomUUID(), variables: {} } }),
      chatWithoutContext: await run({ context: null }),
      agent: await run({ triggeredByUserId: null }),
      agentWithoutContext: await run({ triggeredByUserId: null, context: null }),
      carriedOut: await run({ status: 'running', startedAt: old }),
      withSteps: await run({ steps: [{ stepIndex: 0, stepName: 'Check', status: 'completed' }] }),
      otherTrigger: await run({ triggeredBy: 'alert' }),
      recent: await run({ updatedAt: new Date() }),
      done: await run({ status: 'completed', startedAt: old, completedAt: old }),
    };

    await withSystemDbAccessContext(() => cancelStaleExecutions());

    const stored: Record<string, unknown> = {};
    for (const [name, id] of Object.entries(ids)) {
      const [row] = await db
        .select({ status: playbookExecutions.status, errorMessage: playbookExecutions.errorMessage })
        .from(playbookExecutions).where(eq(playbookExecutions.id, id));
      stored[name] = [row!.status, row!.errorMessage];
    }
    expect(stored).toEqual({
      chat: ['cancelled', CHAT],
      chatWithoutUserRow: ['cancelled', CHAT],
      chatWithoutContext: ['cancelled', CHAT],
      agent: ['cancelled', STALE],
      agentWithoutContext: ['cancelled', STALE],
      carriedOut: ['cancelled', STALE],
      withSteps: ['cancelled', STALE],
      otherTrigger: ['cancelled', STALE],
      recent: ['pending', null],
      done: ['completed', null],
    });
  });
});
