import { and, eq, isNull, sql } from 'drizzle-orm';
import { aiSessions, assistRequests } from '../../db/schema';
import type { HelperDevice } from '../../middleware/helperAuth';
import type { HelperPrincipalRow } from '../helperPrincipalTokens';

export type RequestDevice = Pick<HelperDevice, 'id' | 'agentId' | 'orgId' | 'ownershipEpoch'>;
export type RequestPrincipal = Pick<HelperPrincipalRow, 'principalKey' | 'principalKind' | 'displayUsername'>;

export function ownedRequestConditions(device: RequestDevice, principal: Pick<RequestPrincipal, 'principalKey'>) {
  return and(
    eq(assistRequests.originDeviceId, device.id),
    eq(assistRequests.originAgentId, device.agentId),
    eq(assistRequests.originOwnershipEpoch, device.ownershipEpoch),
    eq(assistRequests.orgId, device.orgId),
    eq(assistRequests.ownerKey, principal.principalKey),
  )!;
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
