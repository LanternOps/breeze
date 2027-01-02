/**
 * Disconnect and reconnect of a partner's Pax8 connection. The routes are in
 * pax8.ts, behind the gates of the route that stores the connection.
 *
 * Disconnect is soft, like SentinelOne and Huntress
 * (services/securityIntegrationDisconnect.ts): the row stays, because company
 * mappings, subscriptions, their contract links and orders hang on it with ON
 * DELETE CASCADE. `is_active` goes false and every stored credential is erased.
 * The client id and the client secret are NOT NULL columns, so they become the
 * empty string, which every reader already treats as "no credential".
 *
 * Reconnect switches the partner's most recently disconnected row on again
 * instead of inserting a new one, so everything that was kept stays attached.
 * Both credentials must be entered again; nothing stored is revived.
 *
 * Races with an order. Submit commits the claim (`submitting`) first and then
 * reads the connection FOR SHARE before the first request to Pax8. Disconnect
 * locks the connection FOR UPDATE before it looks for open orders. So either
 * this sees the claim and refuses, or submit sees the connection switched off
 * and reopens the order with nothing sent.
 */
import { and, count, countDistinct, desc, eq, exists, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import {
  organizations,
  pax8CompanyMappings,
  pax8ContractLineLinks,
  pax8Integrations,
  pax8OrderLines,
  pax8Orders,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { canManagePartnerWidePolicies, PartnerWideWriteDeniedError } from '../services/partnerWideAccess';

export const PAX8_NOT_CONNECTED = {
  error: 'Pax8 is not connected. Connect it under Integrations first.',
  code: 'PAX8_NOT_CONNECTED',
} as const;

export interface OpenPax8Order {
  orderId: string;
  orgId: string;
  organizationName: string;
  openOrders: number;
}

export type Pax8DisconnectOutcome =
  | { status: 'disconnected'; integration: { id: string; partnerId: string; name: string } }
  | { status: 'already_disconnected' }
  | { status: 'order_open'; order: OpenPax8Order };

/** The orders of this connection that Pax8 may have received and not answered yet. */
async function findOpenOrder(integrationId: string, partnerId: string): Promise<OpenPax8Order | null> {
  const [open] = await db
    .select({
      orderId: pax8Orders.id,
      orgId: pax8Orders.orgId,
      orgName: organizations.name,
      total: sql<number>`count(*) over ()`,
    })
    .from(pax8Orders)
    .leftJoin(organizations, eq(pax8Orders.orgId, organizations.id))
    .where(and(
      eq(pax8Orders.integrationId, integrationId),
      eq(pax8Orders.partnerId, partnerId),
      or(
        eq(pax8Orders.status, 'submitting'),
        exists(db
          .select({ one: sql`1` })
          .from(pax8OrderLines)
          .where(and(
            eq(pax8OrderLines.orderId, pax8Orders.id),
            inArray(pax8OrderLines.submitState, ['in_flight', 'needs_reconcile']),
          ))),
      ),
    ))
    .orderBy(pax8Orders.submittedAt, pax8Orders.id)
    .limit(1);
  if (!open) return null;
  return {
    orderId: open.orderId,
    orgId: open.orgId,
    organizationName: open.orgName ?? open.orgId,
    openOrders: Number(open.total),
  };
}

export function openOrderMessage(order: OpenPax8Order): string {
  const subject = order.openOrders === 1
    ? `An order for ${order.organizationName} was sent to Pax8 and its answer is still open.`
    : `${order.openOrders} orders were sent to Pax8 and their answers are still open, the oldest for ${order.organizationName}.`;
  return `${subject} Wait until it has finished, or use Reconcile on the order in the organization's Pax8 tab. Then disconnect again.`;
}

/** Throws PartnerWideWriteDeniedError, before any statement, unless the caller may manage partner-wide state. */
export async function disconnectPax8Integration(
  auth: Pick<AuthContext, 'scope' | 'partnerOrgAccess'>,
  partnerId: string,
): Promise<Pax8DisconnectOutcome> {
  if (!canManagePartnerWidePolicies(auth)) throw new PartnerWideWriteDeniedError();
  return withDbTransaction(async () => {
    const [active] = await db
      .select({ id: pax8Integrations.id, partnerId: pax8Integrations.partnerId, name: pax8Integrations.name })
      .from(pax8Integrations)
      .where(and(eq(pax8Integrations.partnerId, partnerId), eq(pax8Integrations.isActive, true)))
      .limit(1)
      .for('update');
    if (!active) return { status: 'already_disconnected' };

    const order = await findOpenOrder(active.id, partnerId);
    if (order) return { status: 'order_open', order };

    await db
      .update(pax8Integrations)
      .set({
        isActive: false,
        clientIdEncrypted: '',
        clientSecretEncrypted: '',
        accessTokenEncrypted: null,
        accessTokenExpiresAt: null,
        webhookSecretEncrypted: null,
        updatedAt: new Date(),
      })
      .where(and(eq(pax8Integrations.id, active.id), eq(pax8Integrations.partnerId, partnerId)));
    return { status: 'disconnected', integration: { id: active.id, partnerId: active.partnerId, name: active.name } };
  });
}

/** What the page says after a disconnect. Null when the partner never had a connection. */
export async function describeDisconnectedPax8(partnerId: string): Promise<{
  name: string;
  mappedOrganizations: number;
  linkedSubscriptions: number;
} | null> {
  const [row] = await db
    .select({
      name: pax8Integrations.name,
      mappedOrganizations: sql<number>`(${db
        .select({ value: countDistinct(pax8CompanyMappings.orgId) })
        .from(pax8CompanyMappings)
        .where(and(
          eq(pax8CompanyMappings.integrationId, pax8Integrations.id),
          isNotNull(pax8CompanyMappings.orgId),
          eq(pax8CompanyMappings.ignored, false),
        ))})`,
      linkedSubscriptions: sql<number>`(${db
        .select({ value: count() })
        .from(pax8ContractLineLinks)
        .where(eq(pax8ContractLineLinks.integrationId, pax8Integrations.id))})`,
    })
    .from(pax8Integrations)
    .where(and(eq(pax8Integrations.partnerId, partnerId), eq(pax8Integrations.isActive, false)))
    .orderBy(desc(pax8Integrations.updatedAt), desc(pax8Integrations.id))
    .limit(1);
  if (!row) return null;
  return {
    name: row.name,
    mappedOrganizations: Number(row.mappedOrganizations),
    linkedSubscriptions: Number(row.linkedSubscriptions),
  };
}

/** The row that a reconnect switches on again, locked. Only what may be kept: no credential. */
export async function lockReconnectablePax8(partnerId: string): Promise<{
  id: string;
  apiBaseUrl: string;
  tokenUrl: string;
} | null> {
  const [row] = await db
    .select({ id: pax8Integrations.id, apiBaseUrl: pax8Integrations.apiBaseUrl, tokenUrl: pax8Integrations.tokenUrl })
    .from(pax8Integrations)
    .where(and(eq(pax8Integrations.partnerId, partnerId), eq(pax8Integrations.isActive, false)))
    .orderBy(desc(pax8Integrations.updatedAt), desc(pax8Integrations.id))
    .limit(1)
    .for('update');
  return row ?? null;
}
