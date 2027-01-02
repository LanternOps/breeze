/**
 * Two cancels of the same commands must take them in one order, or each can end
 * up holding what the other waits for. Real Postgres, real connections.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/commandCancelLockOrder.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { withSystemDbAccessContext } from '../../db';
import { deviceCommands } from '../../db/schema';
import { cancelDeviceCommands } from '../../services/commandCancelPropagation';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { waitForLockWaiter } from './helpers/lockWaiters';
import { getTestDb } from './setup';

it.runIf(!!process.env.DATABASE_URL)('a cancel locks its commands by id, whatever order the table stores them in', async () => {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string];
  for (const id of [high, low]) {
    await getTestDb().insert(deviceCommands).values({
      id, deviceId: device.id, type: 'refresh_inventory', status: 'pending', submittedOrgId: org.id, payload: {},
    });
  }

  let cancel: Promise<unknown> | undefined;
  await getTestDb().transaction(async (tx) => {
    await tx.select().from(deviceCommands).where(eq(deviceCommands.id, low)).for('update');
    cancel = withSystemDbAccessContext(() =>
      cancelDeviceCommands({ where: eq(deviceCommands.deviceId, device.id), result: {} }));
    cancel.catch(() => undefined);
    await waitForLockWaiter('the cancel');

    // It waits for the low id, so it must not hold the high one yet.
    const free = await tx.select({ id: deviceCommands.id }).from(deviceCommands)
      .where(eq(deviceCommands.id, high)).for('update', { skipLocked: true });
    expect(free).toEqual([{ id: high }]);
  });
  expect(await cancel).toHaveLength(2);
});
