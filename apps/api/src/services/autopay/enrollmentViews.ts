import { NOTICE_DELIVERY_FAILED_REASON, type RenderedNotice } from './types';
import type {AutopayListRow} from '@breeze/shared';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { organizations, orgAutopayEnrollments, billingNoticeOutbox, invoices, invoiceCollectionAttempts, invoiceAutopaySchedules, invoiceStripePayments } from '../../db/schema';
import type { InvoiceActor } from '../invoiceTypes';
import { getAutopayMethod } from './paymentMethods';
import { getAutopayStripeReadiness } from './stripeCapabilities';
/** `canReadInvoices` names the invoice of the last charge; left out, the rows carry none. */
export async function listAutopayEnrollments(actor: InvoiceActor, orgId?: string, reader:{canReadInvoices?:boolean}={}):Promise<AutopayListRow[]> {
  if (!actor.partnerId || actor.accessibleOrgIds?.length === 0) return [];
  if (orgId && actor.accessibleOrgIds && !actor.accessibleOrgIds.includes(orgId)) return [];
  return runOutsideDbContext(() => withSystemDbAccessContext(async()=>{
    const rows=await db.select({org:organizations,enrollment:orgAutopayEnrollments})
      .from(organizations).leftJoin(orgAutopayEnrollments,and(eq(orgAutopayEnrollments.orgId,organizations.id),eq(orgAutopayEnrollments.partnerId,organizations.partnerId)))
      .where(and(eq(organizations.partnerId,actor.partnerId!),isNull(organizations.deletedAt),
        inArray(organizations.status,['active','trial']),eq(organizations.type,'customer'),
        orgId?eq(organizations.id,orgId):undefined,
        actor.accessibleOrgIds?inArray(organizations.id,actor.accessibleOrgIds):undefined))
      .orderBy(organizations.name,organizations.id);
    const authorizedOrgIds = rows.map(({org}) => org.id);
    if (!authorizedOrgIds.length) return [];
    const latest = await db.selectDistinctOn([invoiceCollectionAttempts.orgId], {
      orgId: invoiceCollectionAttempts.orgId, state: invoiceCollectionAttempts.state,
      createdAt: invoiceCollectionAttempts.createdAt, principalAmount: invoiceCollectionAttempts.principalAmount,
      currency: invoiceCollectionAttempts.currency,
      invoiceId: invoices.id, invoiceNumber: invoices.invoiceNumber, invoiceSiteId: invoices.siteId,
      paymentStatus: invoiceStripePayments.status, paymentMethodType: invoiceStripePayments.paymentMethodType,
    }).from(invoiceCollectionAttempts)
      .leftJoin(invoiceStripePayments, and(eq(invoiceStripePayments.id, invoiceCollectionAttempts.invoiceStripePaymentId),
        eq(invoiceStripePayments.orgId, invoiceCollectionAttempts.orgId)))
      .leftJoin(invoices, and(eq(invoices.id, invoiceCollectionAttempts.invoiceId), eq(invoices.orgId, invoiceCollectionAttempts.orgId)))
      .where(inArray(invoiceCollectionAttempts.orgId, authorizedOrgIds))
      .orderBy(invoiceCollectionAttempts.orgId, desc(invoiceCollectionAttempts.createdAt), desc(invoiceCollectionAttempts.id));
    // FP-19: a succeeded charge later returned (bank), disputed or refunded is not "Payment received".
    type LastChargeState = NonNullable<AutopayListRow['lastCharge']>['state'];
    const settled = (state: LastChargeState, payment: string | null, type: string | null): LastChargeState => state !== 'succeeded' || !payment ? state
      : payment === 'refunded' || payment === 'partially_refunded' ? 'refunded'
      : payment === 'disputed' || payment === 'partially_disputed' ? (type === 'us_bank_account' ? 'returned' : 'disputed') : state;
    // The site rule of the invoice itself: one without a site is not for a site-restricted reader.
    const readable = (siteId: string | null) => !!reader.canReadInvoices && (!actor.allowedSiteIds || (!!siteId && actor.allowedSiteIds.includes(siteId)));
    const lastByOrg = new Map(latest.map(({orgId,createdAt,paymentStatus,paymentMethodType,state,invoiceId,invoiceNumber,invoiceSiteId,...attempt}) =>
      [orgId,{state:settled(state,paymentStatus??null,paymentMethodType??null),...attempt,createdAt:createdAt.toISOString(),
        ...(invoiceId && readable(invoiceSiteId) ? {invoice:{id:invoiceId,number:invoiceNumber}} : {})}]));
    const waiting = await db.select({orgId:invoiceAutopaySchedules.orgId,invoiceId:invoiceAutopaySchedules.invoiceId,
      reason:invoiceAutopaySchedules.stateReason,rendered:billingNoticeOutbox.rendered,status:billingNoticeOutbox.status,
    }).from(invoiceAutopaySchedules).leftJoin(billingNoticeOutbox,and(eq(billingNoticeOutbox.id,invoiceAutopaySchedules.noticeOutboxId),
      eq(billingNoticeOutbox.orgId,invoiceAutopaySchedules.orgId)))
      .where(and(inArray(invoiceAutopaySchedules.orgId,authorizedOrgIds),eq(invoiceAutopaySchedules.state,'awaiting_notice')))
      .orderBy(asc(invoiceAutopaySchedules.id));
    const attentionByOrg = new Map<string, NonNullable<AutopayListRow['awaitingNotice']>>();
    for (const row of waiting) {
      if (row.reason !== 'no_billing_contact' && row.reason !== NOTICE_DELIVERY_FAILED_REASON && !['pending','failed','handler_failed'].includes(row.status ?? '')) continue;
      const reason = row.reason ?? (row.status === 'failed' || row.status === 'handler_failed' ? NOTICE_DELIVERY_FAILED_REASON : null);
      const stamp = (row.rendered as RenderedNotice | null)?.frozen?.enqueuedAt;
      const age = typeof stamp === 'string' ? Date.parse(stamp) : NaN;
      if (row.reason !== 'no_billing_contact' && (!Number.isFinite(age) || Date.now() - age < 24 * 3_600_000)) continue;
      const oldestCreatedAt = Number.isFinite(age) ? new Date(age).toISOString() : new Date().toISOString();
      const prior = attentionByOrg.get(row.orgId);
      if (prior) {
        prior.count++;
        if (oldestCreatedAt < prior.oldestCreatedAt) Object.assign(prior,{oldestCreatedAt,reason,invoiceId:row.invoiceId});
      } else attentionByOrg.set(row.orgId,{count:1,oldestCreatedAt,reason,invoiceId:row.invoiceId});
    }
    return Promise.all(rows.map(async({org,enrollment}):Promise<AutopayListRow>=>{
      const [requestNotice]=enrollment?await db.select({status:billingNoticeOutbox.status}).from(billingNoticeOutbox).where(and(
        eq(billingNoticeOutbox.orgId,org.id),eq(billingNoticeOutbox.enrollmentId,enrollment.id),
        eq(billingNoticeOutbox.kind,'autopay_request'),eq(billingNoticeOutbox.seq,enrollment.generation))).orderBy(desc(billingNoticeOutbox.seq),desc(billingNoticeOutbox.id)).limit(1):[];
      const saved=await getAutopayMethod(db,org.id);
      const stripeReadiness=await getAutopayStripeReadiness(db,org.partnerId);
      const contact=org.billingContact;
      const billingContact=contact&&typeof contact==='object'&&'email' in contact&&typeof contact.email==='string'?{email:contact.email}:null;
      return {orgId:org.id,orgName:org.name,billingContact,lastCharge:lastByOrg.get(org.id)??null,awaitingNotice:attentionByOrg.get(org.id)??null,requestNoticeStatus:requestNotice?.status??null,
        status:enrollment?.needsAttentionReason?'needs_attention':enrollment?.status??'not_requested',
        enrollment:enrollment?{status:enrollment.status,generation:enrollment.generation,effectiveFrom:enrollment.effectiveFrom?.toISOString()??null,
          needsAttentionReason:enrollment.needsAttentionReason}:null,
        method:saved?{type:saved.type,cardBrand:saved.cardBrand,cardFunding:saved.cardFunding,
          cardLast4:saved.cardLast4,cardExpMonth:saved.cardExpMonth,cardExpYear:saved.cardExpYear,
          bankName:saved.bankName,bankLast4:saved.bankLast4,status:saved.status}:null,
        stripeReadiness:{ready:stripeReadiness.ready,missing:stripeReadiness.missing}};
    }));
  }));
}
