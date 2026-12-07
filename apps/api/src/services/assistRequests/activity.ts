import { sql } from 'drizzle-orm';
import type { DbExecutor } from '../ticketRowLock';

/** The caller holds the ticket lock. Serialize the owner's sequence allocation through commit. */
export async function noteAssistStaffActivity(tx: Pick<DbExecutor, 'execute'>, ticketId: string): Promise<void> {
  await tx.execute(sql`
    WITH owner_lock AS MATERIALIZED (
      SELECT id, pg_advisory_xact_lock(hashtext(origin_agent_id), hashtext(owner_key))
      FROM assist_requests WHERE ticket_id = ${ticketId}::uuid
    )
    UPDATE assist_requests AS r SET staff_activity_seq = nextval('assist_request_activity_seq')
    FROM owner_lock WHERE r.id = owner_lock.id
  `);
}
