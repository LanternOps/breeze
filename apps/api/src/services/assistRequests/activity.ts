import { sql } from 'drizzle-orm';
import type { DbExecutor } from '../ticketRowLock';

/** The caller's ticket lock serializes activity for this request. */
export async function noteAssistStaffActivity(tx: Pick<DbExecutor, 'execute'>, ticketId: string): Promise<void> {
  await tx.execute(sql`
    UPDATE assist_requests SET staff_activity_seq = nextval('assist_request_activity_seq')
    WHERE ticket_id = ${ticketId}::uuid AND folded_into_request_id IS NULL
  `);
}
