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
  // Written again into an emptied table: an update can leave each row on the page it is on, however often it runs.
  const against = [...ids].reverse();
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`CREATE TEMP TABLE compliance_rows ON COMMIT DROP AS TABLE software_compliance_status`);
    await tx.execute(sql`TRUNCATE software_compliance_status`);
    await tx.execute(sql`INSERT INTO software_compliance_status SELECT * FROM compliance_rows ORDER BY id DESC`);
  });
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
