import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../db';
import { aiSessions, assistRequests, devices, organizations } from '../../db/schema';
import type { HelperDevice } from '../../middleware/helperAuth';
import type { HelperPrincipalRow } from '../helperPrincipalTokens';
import { requestFamilyFrom, requestHeadFrom } from './foldChain';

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
  return db.select({
    partnerId: organizations.partnerId, status: devices.status, agentTokenSuspendedAt: devices.agentTokenSuspendedAt,
  }).from(devices)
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

/** Every step remains on this owner, install and org, including a technician-merged source. */
export async function resolveOwnedRequestHead(device: RequestDevice, principal: RequestPrincipal, id: string) {
  const visible = sql`t.deleted_at IS NULL AND ${ownedRequestConditions(device, principal)}`;
  const chain = requestHeadFrom(sql`assist_requests.id = ${id} AND ${visible}`, visible);
  const [head] = await db.execute<{ id: string }>(sql`
    WITH RECURSIVE family AS (${chain})
    SELECT id FROM family WHERE folded_into_request_id IS NULL AND merged_into_ticket_id IS NULL
  `);
  return head?.id ?? null;
}

/** Current head and all of its folded requests, scoped at every step. */
export function ownedRequestFamily(device: RequestDevice, principal: RequestPrincipal, head: string) {
  const owner = ownedRequestConditions(device, principal);
  return requestFamilyFrom(sql`assist_requests.id = ${head} AND folded_into_request_id IS NULL
    AND t.deleted_at IS NULL AND t.merged_into_ticket_id IS NULL AND ${owner}`, owner);
}
