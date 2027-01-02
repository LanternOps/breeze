import { asc, eq, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../../db';
import { softwareComplianceStatus } from '../../../db/schema';
import { getTestDb } from '../setup';
import { waitForLockWaiter } from './lockWaiters';

/**
 * Runs `write` beside a transaction that locks the policy's compliance rows by
 * ascending id, as a pass does, one at a time and with the write in between.
 * The rows lie in the table in the opposite order, so a write that takes them
 * as it finds them deadlocks with that transaction. Resolves when both ended.
 */
export async function besideRowsLockedById(policyId: string, write: () => Promise<unknown>): Promise<void> {
  const ofPolicy = eq(softwareComplianceStatus.policyId, policyId);
  const ids = (await getTestDb().select({ id: softwareComplianceStatus.id }).from(softwareComplianceStatus)
    .where(ofPolicy).orderBy(asc(softwareComplianceStatus.id))).map(({ id }) => id);
  expect(ids.length).toBeGreaterThan(1);
  const against = [...ids].reverse();
  // Writes the table anew in this order. Updates do not do it: a row that has room on its page stays on that page.
  await getTestDb().execute(sql`CREATE INDEX compliance_row_order_idx ON software_compliance_status (id DESC)`);
  try {
    await getTestDb().execute(sql`CLUSTER software_compliance_status USING compliance_row_order_idx`);
  } finally {
    await getTestDb().execute(sql`DROP INDEX compliance_row_order_idx`);
  }
  const found = (await getTestDb().select({ id: softwareComplianceStatus.id }).from(softwareComplianceStatus).where(ofPolicy).orderBy(sql`ctid`)).map(({ id }) => id);
  expect(found, 'the fixture: against the id order').toEqual(against);

  let writing: Promise<unknown> | undefined;
  const holder = runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    for (const [n, id] of ids.entries()) {
      await db.select({ id: softwareComplianceStatus.id }).from(softwareComplianceStatus).where(eq(softwareComplianceStatus.id, id)).for('update');
      if (n > 0) continue;
      writing = runOutsideDbContext(write);
      writing.catch(() => {});
      await waitForLockWaiter('the write');
    }
  }));
  const [held] = await Promise.allSettled([holder]);
  await writing;
  expect(held).toEqual({ status: 'fulfilled', value: undefined });
}
