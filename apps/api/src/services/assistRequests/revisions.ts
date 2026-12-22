import type { AssistOwnerRevision } from '@breeze/shared';
import { and, asc, desc, max, sql, type SQLWrapper } from 'drizzle-orm';
import { db } from '../../db';
import { assistRequests } from '../../db/schema';
import { requestDeviceConditions, type RequestDevice } from './access';

/** All rows contribute, including folded sources and requests awaiting their first staff activity. */
export function assistRevisionSql(columns: {
  staffActivitySeq: SQLWrapper;
  foldedIntoRequestId: SQLWrapper;
  id: SQLWrapper;
} = assistRequests) {
  const { staffActivitySeq, foldedIntoRequestId, id } = columns;
  return sql<string>`md5(string_agg(
    ${staffActivitySeq}::text || ':' || (${foldedIntoRequestId} is not null)::int::text,
    ',' order by ${staffActivitySeq}, ${id}
  ))`;
}

export async function deviceAssistRevisions(device: RequestDevice): Promise<AssistOwnerRevision[]> {
  // The 64 most recently active owners receive check-in hints. Every owner can refresh the personal unread endpoint.
  return db.select({ ownerKey: assistRequests.ownerKey, revision: assistRevisionSql() })
    .from(assistRequests).where(and(...requestDeviceConditions(device)))
    .groupBy(assistRequests.ownerKey)
    .orderBy(desc(max(assistRequests.staffActivitySeq)), asc(assistRequests.ownerKey)).limit(64);
}
