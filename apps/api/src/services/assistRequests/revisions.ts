import type { AssistOwnerRevision } from '@breeze/shared';
import { and, asc, sql } from 'drizzle-orm';
import { db } from '../../db';
import { assistRequests } from '../../db/schema';
import { requestDeviceConditions, type RequestDevice } from './access';

/** All rows contribute, including folded sources and requests awaiting their first staff activity. */
export function assistRevisionSql() {
  const { staffActivitySeq, foldedIntoRequestId, id } = assistRequests;
  return sql<string>`md5(string_agg(
    ${staffActivitySeq}::text || ':' || (${foldedIntoRequestId} is not null)::int::text,
    ',' order by ${staffActivitySeq}, ${id}
  ))`;
}

export async function deviceAssistRevisions(device: RequestDevice): Promise<AssistOwnerRevision[]> {
  // Owners beyond the first 64 get their revision from the personal unread endpoint on refresh.
  return db.select({ ownerKey: assistRequests.ownerKey, revision: assistRevisionSql() })
    .from(assistRequests).where(and(...requestDeviceConditions(device)))
    .groupBy(assistRequests.ownerKey).orderBy(asc(assistRequests.ownerKey)).limit(64);
}
