import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AssistRecipient } from '@breeze/shared';
import { and, desc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { db } from '../../db';
import { assistRequests, devices, helperPrincipalTokens as tokens, tickets } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { ticketCounterpartScopeCondition } from '../../routes/tickets/siteScope';
import { getSecretDerivedKeyMaterials } from '../secretCrypto';
import { requestDeviceConditions, type RequestDevice, type RequestPrincipal } from './access';
import { assistDisplayName } from './displayName';

export const ASSIST_RECIPIENT_WINDOW_DAYS = 30;

type Account = {
  principalKey: string;
  ownerKind: RequestPrincipal['principalKind'];
  displayName: string;
};

type RecipientBinding = Pick<RequestDevice, 'id' | 'agentId' | 'ownershipEpoch'>;

export function assistRecipientRef(device: RecipientBinding, principalKey: string): string {
  const { active } = getSecretDerivedKeyMaterials('assist-recipient:v1');
  return signRecipient(device, principalKey, active.key);
}

function signRecipient(device: RecipientBinding, principalKey: string, key: Buffer): string {
  return createHmac('sha256', key)
    .update(JSON.stringify([device.id, device.agentId, device.ownershipEpoch, principalKey]))
    .digest('base64url');
}

async function eligibleAccounts(device: RequestDevice) {
  // Rank before checking revocation: an earlier session cannot restore a moved account.
  const ranked = db.select({
    principalKey: tokens.principalKey,
    ownerKind: sql<Account['ownerKind']>`${tokens.principalKind}`.as('owner_kind'),
    displayUsername: tokens.displayUsername,
    expiresAt: tokens.expiresAt,
    revokedAt: tokens.revokedAt,
    revokeReason: tokens.revokeReason,
    position: sql<number>`row_number() over (partition by ${tokens.principalKey}
      order by ${tokens.issuedAt} desc, ${tokens.id} desc)`.as('position'),
  }).from(tokens).innerJoin(devices, and(
    eq(devices.id, tokens.deviceId), eq(devices.orgId, tokens.orgId),
    eq(devices.agentId, tokens.agentId), eq(devices.ownershipEpoch, tokens.ownershipEpoch),
  )).where(and(
    eq(tokens.deviceId, device.id), eq(tokens.orgId, device.orgId),
    eq(tokens.agentId, device.agentId), eq(tokens.ownershipEpoch, device.ownershipEpoch),
  )).as('ranked');

  const rows = await db.select().from(ranked).where(eq(ranked.position, 1));
  const now = Date.now();
  const cutoff = now - ASSIST_RECIPIENT_WINDOW_DAYS * 86_400_000;
  return rows.filter(row => row.revokeReason !== 'device_moved' && row.revokeReason !== 'reenrolled'
    && (row.revokedAt ?? row.expiresAt).getTime() >= cutoff).map(row => {
    const name = assistDisplayName(row.displayUsername);
    const bareKey = row.principalKey.replace(/^(win|mac|lin):/i, '').toLowerCase();
    return {
      principalKey: row.principalKey,
      ownerKind: row.ownerKind,
      displayName: name && !/(?:win:|mac:|lin:|S-1-\d)/i.test(name)
        && !name.toLowerCase().includes(bareKey) ? name : 'OS account',
      live: row.revokedAt === null && row.expiresAt.getTime() > now,
    };
  });
}

export async function listAssistRecipients(
  device: RequestDevice & { status: string | null },
  scope: Pick<AuthContext, 'allowedSiteIds' | 'allowedDeviceIds'>,
): Promise<(AssistRecipient & { principalKey: string })[]> {
  // An unexpired credential on a device that is not online does not show anyone
  // is signed in now; the console then says the device is offline instead.
  const online = device.status === 'online';
  const accounts = (await eligibleAccounts(device)).map(row => ({ ...row, live: online && row.live }));
  if (!accounts.length) return [];
  const requests = await db.select({
    ownerKey: assistRequests.ownerKey,
    ticketId: tickets.id,
    number: sql<string>`coalesce(${tickets.internalNumber}, ${tickets.ticketNumber})`,
    subject: tickets.subject,
  }).from(assistRequests).innerJoin(tickets, and(
    eq(tickets.id, assistRequests.ticketId), eq(tickets.orgId, assistRequests.orgId),
  )).where(and(
    ...requestDeviceConditions(device), inArray(assistRequests.ownerKey, accounts.map(row => row.principalKey)),
    isNull(assistRequests.foldedIntoRequestId), isNull(tickets.deletedAt), isNull(tickets.mergedIntoTicketId),
    ticketCounterpartScopeCondition(scope),
    notInArray(tickets.status, ['closed', 'resolved']),
  )).orderBy(desc(assistRequests.createdAt));

  const byOwner = new Map<string, AssistRecipient['openRequests']>();
  for (const { ownerKey, ...request } of requests) {
    const open = byOwner.get(ownerKey) ?? [];
    open.push(request);
    byOwner.set(ownerKey, open);
  }

  return accounts.sort((a, b) => Number(b.live) - Number(a.live) || a.displayName.localeCompare(b.displayName))
    .map(({ principalKey, displayName, live }) => {
      const recipient = {
        principalKey, displayName, ref: assistRecipientRef(device, principalKey),
        ...(live && { signedInNow: true as const }), openRequests: byOwner.get(principalKey) ?? [],
      };
      // Keep the internal lookup key out of JSON even if a route forgets to strip it.
      return Object.defineProperty(recipient, 'principalKey', { enumerable: false });
    });
}

/** True when `ref` was minted for this account under this binding with the active or a retained key. */
export function assistRecipientRefMatches(device: RecipientBinding, principalKey: string, ref: string): boolean {
  const { active, retained } = getSecretDerivedKeyMaterials('assist-recipient:v1');
  const supplied = Buffer.from(ref);
  return [active, ...retained].some(({ key }) => {
    const expected = Buffer.from(signRecipient(device, principalKey, key));
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  });
}

export async function resolveAssistRecipient(device: RequestDevice, ref: string): Promise<Account | null> {
  const accounts = await eligibleAccounts(device);
  const match = accounts.find(row => assistRecipientRefMatches(device, row.principalKey, ref));
  return match ? { principalKey: match.principalKey, ownerKind: match.ownerKind, displayName: match.displayName } : null;
}
