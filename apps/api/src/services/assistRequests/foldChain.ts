import { sql, type SQL } from 'drizzle-orm';

const MAX_FOLD_HOPS = 64;

/** The recursive term reads one edge. Each seed keeps its own depth and visited ids. */
function walkRequestFolds(anchor: SQL, edge: SQL, member: SQL): SQL {
  const columns = sql`assist_requests.id, assist_requests.ticket_id, assist_requests.folded_into_request_id,
    assist_requests.org_id, assist_requests.owner_key, assist_requests.origin_device_id,
    assist_requests.origin_agent_id, assist_requests.origin_ownership_epoch, t.merged_into_ticket_id`;
  const ticket = sql`JOIN tickets t ON t.id = assist_requests.ticket_id AND t.org_id = assist_requests.org_id`;
  return sql`
    SELECT ${columns}, t.id AS root_ticket_id, 0 AS depth, ARRAY[assist_requests.id] AS path
    FROM assist_requests ${ticket} WHERE ${anchor}
    UNION ALL
    SELECT ${columns}, family.root_ticket_id, family.depth + 1, family.path || assist_requests.id
    FROM family JOIN assist_requests ON ${edge}
    ${ticket}
    WHERE family.depth < ${MAX_FOLD_HOPS} AND NOT (assist_requests.id = ANY(family.path)) AND ${member}`;
}

/** A family starts at the requested ticket, including when it is itself a folded source. */
export function requestFamilyFrom(anchor: SQL, member?: SQL): SQL {
  return walkRequestFolds(anchor, sql`assist_requests.folded_into_request_id = family.id`, sql`
    assist_requests.org_id = family.org_id
    AND assist_requests.owner_key = family.owner_key
    AND assist_requests.origin_device_id = family.origin_device_id
    AND assist_requests.origin_agent_id = family.origin_agent_id
    AND assist_requests.origin_ownership_epoch = family.origin_ownership_epoch
    ${member ? sql`AND ${member}` : sql``}`);
}

export function requestHeadFrom(anchor: SQL, member: SQL): SQL {
  return walkRequestFolds(anchor, sql`assist_requests.id = family.folded_into_request_id`, member);
}
