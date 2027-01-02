import { sql } from 'drizzle-orm';
import { db } from '../../db';

/**
 * Serializes slug check-and-insert per partner. One lock per partner covers
 * both shadow directions (org vs partner-wide). Transaction-scoped: released
 * when the caller's DB context commits.
 *
 * Lock order: after the Job and flow rows, before the partner-export locks
 * (which a flow write takes in its trigger). Enable, the conversion switch and
 * org merge all take it there.
 */
export async function lockFlowSlugsForPartner(partnerId: string): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`flows_slug:${partnerId}`}, 0))`);
}
