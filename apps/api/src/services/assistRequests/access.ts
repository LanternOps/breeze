import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../db';
import { aiSessions, assistRequests, devices, organizations } from '../../db/schema';
import type { HelperDevice } from '../../middleware/helperAuth';
import type { HelperPrincipalRow } from '../helperPrincipalTokens';

export type RequestDevice = Pick<HelperDevice, 'id' | 'agentId' | 'orgId' | 'ownershipEpoch'>;
export type RequestPrincipal = Pick<HelperPrincipalRow, 'principalKey' | 'principalKind' | 'displayUsername'>;

export function requestDeviceConditions(device: RequestDevice) {
  return [
    eq(assistRequests.originDeviceId, device.id),
    eq(assistRequests.originAgentId, device.agentId),
    eq(assistRequests.originOwnershipEpoch, device.ownershipEpoch),
    eq(assistRequests.orgId, device.orgId),
  ];
}

export function ownedRequestConditions(device: RequestDevice, principal: Pick<RequestPrincipal, 'principalKey'>) {
  return and(...requestDeviceConditions(device), eq(assistRequests.ownerKey, principal.principalKey))!;
}

/** Helper-created sessions carry an owner stamp and use the device principal columns. */
export function helperOwnedSessionConditions(principalKey?: string) {
  return [
    isNull(aiSessions.userId),
    isNull(aiSessions.clientUserId),
    isNull(aiSessions.agentId),
    sql`${aiSessions.contextSnapshot}->>'source' = 'helper'`,
    principalKey === undefined
      ? sql`${aiSessions.contextSnapshot}->>'principalKey' IS NULL`
      : sql`${aiSessions.contextSnapshot}->>'principalKey' = ${principalKey}`,
  ];
}

export function assistDeviceBinding(device: RequestDevice) {
  return db.select({ partnerId: organizations.partnerId }).from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(and(eq(devices.id, device.id), eq(devices.agentId, device.agentId),
      eq(devices.ownershipEpoch, device.ownershipEpoch), eq(devices.orgId, device.orgId)));
}

/** Ticket writers hold the authenticated install stable before taking any ticket or request lock. */
export async function readAssistDeviceBinding(device: RequestDevice, lock: boolean) {
  const binding = assistDeviceBinding(device);
  const [live] = await (lock ? binding.for('share', { of: devices }) : binding);
  return live ?? null;
}

const MAX_FOLD_HOPS = 64;

/** Every step remains on this owner, install and org, including a technician-merged source. */
export async function resolveOwnedRequestHead(device: RequestDevice, principal: RequestPrincipal, id: string) {
  const owner = ownedRequestConditions(device, principal);
  const visible = sql`JOIN tickets t ON t.id = assist_requests.ticket_id
    AND t.org_id = ${device.orgId} AND t.deleted_at IS NULL`;
  const [head] = await db.execute<{ id: string }>(sql`
    WITH RECURSIVE chain(id, parent, merged, depth) AS (
      SELECT assist_requests.id, folded_into_request_id, t.merged_into_ticket_id, 0
        FROM assist_requests ${visible} WHERE assist_requests.id = ${id} AND ${owner}
      UNION ALL
      SELECT assist_requests.id, folded_into_request_id, t.merged_into_ticket_id, chain.depth + 1
        FROM chain JOIN assist_requests ON assist_requests.id = chain.parent
        ${visible} WHERE chain.depth < ${MAX_FOLD_HOPS} AND ${owner}
    )
    SELECT id FROM chain WHERE parent IS NULL AND merged IS NULL
  `);
  return head?.id ?? null;
}

/** Current head and all of its folded requests, scoped at every step. */
export function ownedRequestFamily(device: RequestDevice, principal: RequestPrincipal, head: string) {
  const owner = ownedRequestConditions(device, principal);
  return sql`SELECT assist_requests.id, assist_requests.ticket_id FROM assist_requests
    JOIN tickets t ON t.id = assist_requests.ticket_id AND t.org_id = assist_requests.org_id
      AND t.deleted_at IS NULL AND t.merged_into_ticket_id IS NULL
    WHERE assist_requests.id = ${head} AND folded_into_request_id IS NULL AND ${owner}
    UNION
    SELECT assist_requests.id, assist_requests.ticket_id FROM assist_requests
    JOIN family ON family.id = assist_requests.folded_into_request_id WHERE ${owner}`;
}
