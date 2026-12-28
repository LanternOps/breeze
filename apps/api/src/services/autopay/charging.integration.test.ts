import '../../__tests__/integration/setup';
import { toMinorUnits } from '../stripeMoney';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { and, eq, inArray, isNull, lte, or } from 'drizzle-orm';
import { db, withSystemDbAccessContext, withDbAccessContext, hasDbAccessContext } from '../../db';
import { createPartner, createOrganization, createUser } from '../../__tests__/integration/db-utils';
import { partners, invoices, orgAutopayEnrollments, orgPaymentMethods, invoiceAutopaySchedules,
  invoiceCollectionAttempts, invoiceStripePayments, stripeConnectAccounts, invoicePayments,
  organizations, billingPaymentSettings, orgAutopayConsents, billingNoticeOutbox, stripeFinancialEvents, orgMergeEvents, userNotifications } from '../../db/schema';
import { encryptSecret } from '../secretCrypto';
import { attemptCollection, resumeCollectionAttempt, applyAttemptOutcome } from './collectionEngine';
import {recordPayment,getInvoice} from '../invoiceService';
import {executeOrgMerge} from '../orgMerge';
import {ingestStripeFinancialEvent,processPendingStripeFinancialEvents,processPendingStripeFinancialEventsForPayment} from '../stripeReversalState';
import {enqueueAutopayNotice, type AutopayTerms} from './chargingNotice';
import { createInvoicePayLink } from '../invoiceCheckout';
const provider = vi.hoisted(() => ({ search: vi.fn(), create: vi.fn(), retrieve: vi.fn(), confirm: vi.fn(), cancel: vi.fn(),
  accountRetrieve: vi.fn(), probeUpdate: vi.fn(), setupRetrieve: vi.fn(), mandateRetrieve: vi.fn(), eventList: vi.fn(), sessionCreate: vi.fn(), sessionExpire: vi.fn(), sessionRetrieve: vi.fn(), methodRetrieve:vi.fn(),methodDetach:vi.fn() }));
vi.mock('../partnerStripeClient', () => {
  const stripe = () => ({ accounts: {retrieve: provider.accountRetrieve}, customers: {update: provider.probeUpdate}, setupIntents: {update: provider.probeUpdate, retrieve: provider.setupRetrieve}, mandates: {retrieve: provider.mandateRetrieve}, events: {list: provider.eventList}, paymentMethods:{update: provider.probeUpdate, retrieve:provider.methodRetrieve,detach:provider.methodDetach}, paymentIntents: { search: provider.search, update: provider.probeUpdate, create: provider.create, retrieve: provider.retrieve, confirm: provider.confirm, cancel: provider.cancel },
      checkout: { sessions: { create: provider.sessionCreate, expire: provider.sessionExpire, retrieve: provider.sessionRetrieve } } });
  return {
    getPartnerStripeClient: vi.fn(async (partnerId: string, options?: {reconciliationAccountId?: string}) => ({ stripeAccountId: options?.reconciliationAccountId ?? accountsByPartner.get(partnerId) ?? 'acct_autopay_test', defaultCurrency: 'USD',
      stripe: stripe() })),
    // Money moves only on the partner's connected live account (the real client reads the same row).
    getPartnerStripeChargeClient: vi.fn(async (partnerId: string, accountId: string) => {
      const { db: database } = await import('../../db');
      const { stripeConnectAccounts: connections } = await import('../../db/schema');
      const { eq: equals } = await import('drizzle-orm');
      const [row] = await database.select().from(connections).where(equals(connections.partnerId, partnerId)).limit(1);
      if (!row || row.status !== 'connected' || !row.apiKey) throw Object.assign(new Error('Online payment is not available'), { code: 'NO_STRIPE_KEY' });
      if (row.stripeAccountId !== accountId) throw Object.assign(new Error('Stripe account changed'), { code: 'STRIPE_CONNECTION_CHANGED' });
      return { stripeAccountId: accountId, defaultCurrency: 'USD', stripe: stripe() };
    }),
  };
});
vi.mock('../invoiceEvents', () => ({ emitInvoiceEvent: vi.fn() }));
vi.mock('../../jobs/accountingSyncWorker', () => ({ enqueueAccountingInvoicePush: vi.fn(), enqueueAccountingInvoiceVoid: vi.fn(),
  enqueueAccountingPaymentPush: vi.fn(), enqueueAccountingPaymentDelete: vi.fn() }));
vi.mock('../../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn() }));
let currentPi: any;
const intentsByKey = new Map<string, any>();
const accountsByPartner = new Map<string, string>();
afterEach(() => vi.useRealTimers());
beforeEach(() => {
  vi.stubEnv('ORG_MERGE_FENCE_DRAIN_MS', '0');
  vi.resetAllMocks();
  intentsByKey.clear();
  accountsByPartner.clear();
  provider.create.mockImplementation(async (params, options) => {
    expect(hasDbAccessContext()).toBe(false);
    if (!intentsByKey.has(options.idempotencyKey)) {
      intentsByKey.set(options.idempotencyKey, { ...params,
        id: intentsByKey.size === 0 ? 'pi_autopay_test' : `pi_autopay_test_${intentsByKey.size + 1}`,
        status: 'requires_confirmation', amount_received: 0, last_payment_error: null,
        latest_charge: null, created: Math.floor(Date.now()/1000) });
    }
    currentPi = intentsByKey.get(options.idempotencyKey);
    expect(options.idempotencyKey).toMatch(/^(autopay_|autopay-bankpay:)/);
    return currentPi;
  });
  provider.retrieve.mockImplementation(async () => { expect(hasDbAccessContext()).toBe(false); return currentPi; });
  provider.confirm.mockImplementation(async () => {
    expect(hasDbAccessContext()).toBe(false);
    currentPi = { ...currentPi, status: 'processing' }; return currentPi;
  });
  provider.cancel.mockImplementation(async () => { expect(hasDbAccessContext()).toBe(false); currentPi = { ...currentPi, status: 'canceled' }; return currentPi; });
  provider.methodRetrieve.mockImplementation(async id => {
    expect(hasDbAccessContext()).toBe(false);
    return { id, customer: 'cus_autopay_test', type: 'card',
      card: { brand: 'visa', funding: 'credit', wallet: null, networks: { available: ['visa'], preferred: null } } };
  });
  provider.methodDetach.mockResolvedValue({customer:null});
  currentPi = null;
});
type FeeFixture = { fee?: string; cardFeeBps?: number; acceptedBps?: number; funding?: 'credit' | 'debit';
  region?: string; currency?: string; principal?: string; consent?: 'missing' | 'malformed' };
async function fixture(accountId = 'acct_autopay_test', fees: FeeFixture = {}) {
  return withSystemDbAccessContext(async () => {
    const partner = await createPartner();
    accountsByPartner.set(partner.id, accountId);
    const org = await createOrganization({ partnerId: partner.id });
    await db.update(organizations).set({ billingContact: {email: 'billing@example.test'}, billingAddressCountry:'US', billingAddressRegion:fees.region ?? 'NY' }).where(eq(organizations.id, org.id));
    await db.update(partners).set({ autopayEnabled: true }).where(eq(partners.id, partner.id));
    const [connection] = await db.insert(stripeConnectAccounts).values({ partnerId: partner.id,
      stripeAccountId: accountId, status: 'connected', accountCountry: 'US', defaultCurrency: 'USD',
      keyLast4: 'only', apiKey: encryptSecret(['sk','test','fixture_only'].join('_')), autopayMissingPermissions: [],
      autopayCapabilitiesCheckedAt: new Date() }).returning();
    const [enrollment] = await db.insert(orgAutopayEnrollments).values({ orgId: org.id, partnerId: partner.id,
      status: 'active', generation: 1, stripeConnectionId: connection!.id, stripeAccountId: connection!.stripeAccountId,
      stripeCustomerId: 'cus_autopay_test', effectiveFrom: new Date('2020-01-01T00:00Z'), requestedAt: new Date() }).returning();
    const [method] = await db.insert(orgPaymentMethods).values({ orgId: org.id, enrollmentId: enrollment!.id,
      stripePaymentMethodId: 'pm_autopay_test',stripeSetupIntentId:'seti_fixture', type: 'card', cardBrand: 'visa', cardLast4: '4242', cardFunding: fees.funding ?? 'credit',
      status: 'active', isAutopayMethod: true }).returning();
    if (fees.consent !== 'missing') await db.insert(orgAutopayConsents).values({orgId:org.id,
      enrollmentId:enrollment!.id,generation:1,paymentMethodId:method!.id,consentTextVersion:'2026-10-01.v1',
      consentTextHash:'a'.repeat(64),source:'setup_page',contactEmail:'billing@example.test',
      scheduleTerms:{offsetDays:0,rule:'later',cap:{enabled:false}},
      feeTerms:{methodType:'card',cardFeeBps:fees.acceptedBps ?? fees.cardFeeBps ?? 0,
        achFeeAmount:fees.consent === 'malformed' ? 'NaN' : '0.00',feeAttested:true,currency:fees.currency ?? 'USD'}});
    if (fees.cardFeeBps !== undefined) {
      const actor = await createUser({partnerId:partner.id,withMembership:true});
      await db.insert(billingPaymentSettings).values({partnerId:partner.id,orgId:null,
        cardFeeBps:fees.cardFeeBps,achFeeAmount:'0.00',feeAttestedBy:actor.id,feeAttestedAt:new Date()});
    }
    await db.insert(autopaySetupAttempts).values({orgId:org.id,partnerId:partner.id,enrollmentId:enrollment!.id,
      generation:1,source:'setup_page',methodType:'card',stripeConnectionId:connection!.id,stripeAccountId:accountId,
      stripeCustomerId:'cus_autopay_test',setupIntentId:'seti_fixture',consentSnapshot:{},outcome:'activated'});
    const today = new Date().toISOString().slice(0,10);
    const [invoice] = await db.insert(invoices).values({ partnerId: partner.id, orgId: org.id,
      invoiceNumber: `T-${randomUUID()}`, currencyCode: fees.currency ?? 'USD', status: 'sent', issueDate: today, dueDate: today,
      total: fees.principal ?? '100.00', balance: fees.principal ?? '100.00', amountPaid: '0.00' }).returning();
    const [schedule] = await db.insert(invoiceAutopaySchedules).values({ orgId: org.id, invoiceId: invoice!.id,
      enrollmentId: enrollment!.id, enrollmentGeneration: 1, eligible: true, collectOn: today,
      state: 'scheduled', noticeSentAt: new Date(Date.now()-20*86_400_000), attemptCount: 0,
      termsSnapshot: { issuedAt: new Date().toISOString(), offsetDays: 0, rule: 'later', cap: {enabled:false},
        methodType:'card', methodId:method!.id, last4:'4242', methodLabel:'Visa ••4242', accountHolderType:null,
        noticeLeadDays:1, principal:fees.principal ?? '100.00', currency:fees.currency ?? 'USD', feeAmount:fees.fee ?? '0.00', feeKind:fees.fee && fees.fee !== '0.00' ? 'card_percent' : 'none',
        cardFeeBps:fees.cardFeeBps ?? 0, achFeeAmount:'0.00', chargeDate:today, noticeSeq:1 } satisfies AutopayTerms }).returning();
    const [notice] = await db.insert(billingNoticeOutbox).values({
      orgId: org.id, invoiceId: invoice!.id, enrollmentId: enrollment!.id,
      kind: 'invoice_autopay', seq: 1, dedupeKey: `${invoice!.id}:invoice_autopay:1`,
      toEmail: 'billing@example.test', status: 'sent', sentAt: schedule!.noticeSentAt,
      rendered: { subject: 'Payment notice', html: '<p>Payment notice</p>', text: 'Payment notice',
        frozen: { amount: fees.principal ?? '100.00', fee: fees.fee ?? '0.00', chargeDate: today, methodType: 'card', enrollmentGeneration: 1 } },
    }).returning();
    await db.update(invoiceAutopaySchedules).set({ noticeOutboxId: notice!.id })
      .where(eq(invoiceAutopaySchedules.id, schedule!.id));
    return { partner, org, connection: connection!, notice: notice!, enrollment:enrollment!, method:method!, invoice:invoice!, schedule:schedule!,
      actor:{userId:null,partnerId:partner.id,accessibleOrgIds:[org.id]} };
  });
}
async function attempts(invoiceId:string) {
  return withSystemDbAccessContext(() => db.select().from(invoiceCollectionAttempts)
    .where(eq(invoiceCollectionAttempts.invoiceId,invoiceId)));
}
it('holds a real reservation against manual and pay-link producers', async () => {
  const f = await fixture();
  const result = await attemptCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler'});
  expect(result.outcome).toBe('created');
  const ctx = {scope:'partner' as const,orgId:null,accessibleOrgIds:[f.org.id],accessiblePartnerIds:[f.partner.id]};
  await expect(withDbAccessContext(ctx, () => recordPayment(f.invoice.id, {
    amount:100, method:'cash', receivedAt:new Date().toISOString().slice(0,10),
  },f.actor))).rejects.toMatchObject({status:409});
  await expect(createInvoicePayLink(f.invoice.id,f.actor)).rejects.toMatchObject({status:409});
  expect(provider.create).toHaveBeenCalledTimes(1);
  expect(provider.sessionCreate).not.toHaveBeenCalled();
  expect((await attempts(f.invoice.id))[0]!.state).toBe('processing');
});
it('two collection workers reserve exactly one attempt', async () => {
  const f = await fixture();
  const input = {invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler' as const};
  const results = await Promise.all([attemptCollection(input),attemptCollection(input)]);
  expect(results.filter(r=>r.outcome==='created')).toHaveLength(1);
  expect(await attempts(f.invoice.id)).toHaveLength(1);
  expect(provider.create).toHaveBeenCalledTimes(1);
});
it('recovers a lost create response with the same key and one provider PI', async () => {
  const f = await fixture();
  const normal = provider.create.getMockImplementation()!;
  provider.create.mockImplementationOnce(async (...args) => { await normal(...args); throw new Error('response lost'); });
  await expect(attemptCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler'})).rejects.toThrow('response lost');
  const [attempt] = await attempts(f.invoice.id);
  expect(attempt!.state).toBe('reserved'); expect(provider.confirm).not.toHaveBeenCalled();
  await resumeCollectionAttempt(attempt!.id);
  expect(provider.create.mock.calls[0]![1].idempotencyKey).toBe(provider.create.mock.calls[1]![1].idempotencyKey);
  expect((await attempts(f.invoice.id))[0]!.stripePaymentIntentId).toBe('pi_autopay_test');
  expect(provider.confirm).toHaveBeenCalledOnce();
  expect((await attempts(f.invoice.id))[0]!.state).toBe('processing');
});
it('recovers a crash after mapping commit but before confirm without creating again', async () => {
  const f = await fixture();
  provider.confirm.mockRejectedValueOnce(new Error('process stopped'));
  await expect(attemptCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler'})).rejects.toThrow();
  const [attempt] = await attempts(f.invoice.id);
  expect(attempt!.invoiceStripePaymentId).toBeTruthy();
  await resumeCollectionAttempt(attempt!.id);
  expect(provider.create).toHaveBeenCalledTimes(1);
  expect(provider.confirm).toHaveBeenCalledTimes(2);
  expect((await attempts(f.invoice.id))[0]!.state).toBe('processing');
});
it('preserves captured money as unapplied after an out-of-band void', async () => {
  const f = await fixture();
  const result = await attemptCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler'});
  // Deliberately bypass the normal void guard to model an external/admin inconsistency.
  await withSystemDbAccessContext(()=>db.update(invoices).set({status:'void'}).where(eq(invoices.id,f.invoice.id)));
  currentPi = {...currentPi,status:'succeeded',amount_received:10000};
  await applyAttemptOutcome(f.partner.id,result.attemptId!);
  expect((await attempts(f.invoice.id))[0]!.state).toBe('unapplied');
  const [mapping] = await withSystemDbAccessContext(()=>db.select().from(invoiceStripePayments)
    .where(eq(invoiceStripePayments.invoiceId,f.invoice.id)));
  expect(mapping!.invoicePaymentId).toBeNull();
});
it('does not confirm an old enrollment generation after create', async () => {
  const f = await fixture();
  const normal = provider.create.getMockImplementation()!;
  provider.create.mockImplementationOnce(async (...args) => {
    const pi = await normal(...args);
    await withSystemDbAccessContext(()=>db.update(orgAutopayEnrollments).set({generation:2})
      .where(eq(orgAutopayEnrollments.id,f.enrollment.id)));
    return pi;
  });
  await attemptCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler'});
  expect(provider.confirm).not.toHaveBeenCalled();
  expect((await attempts(f.invoice.id))[0]!.state).toBe('canceled');
});
it.each([false,true])('reconciles original-org late success after real merge (unapplied=%s), then refunds once',async unapplied=>{
  const f=await fixture();
  const survivor=await withSystemDbAccessContext(()=>createOrganization({partnerId:f.partner.id}));
  const user=await withSystemDbAccessContext(()=>createUser({partnerId:f.partner.id,email:`merge-${randomUUID()}@example.test`}));
  provider.confirm.mockImplementationOnce(async()=>{
    currentPi={...currentPi,status:'requires_payment_method',last_payment_error:{code:'card_declined',decline_code:'do_not_honor'}};
    return currentPi;
  });
  const result=await attemptCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler'});
  expect((await attempts(f.invoice.id))[0]!.state).toBe('failed');
  if(unapplied)await withSystemDbAccessContext(()=>db.update(invoices).set({status:'void'}).where(eq(invoices.id,f.invoice.id)));
  await executeOrgMerge({loserOrgId:f.org.id,survivorOrgId:survivor.id,partnerId:f.partner.id,performedBy:user.id});
  const merged=(await attempts(f.invoice.id))[0]!;
  expect(merged).toMatchObject({orgId:survivor.id,paymentMethodId:null,state:'failed'});
  const [schedule]=await withSystemDbAccessContext(()=>db.select().from(invoiceAutopaySchedules).where(eq(invoiceAutopaySchedules.id,f.schedule.id)));
  expect(schedule).toMatchObject({orgId:survivor.id,enrollmentId:null});
  const history=await withSystemDbAccessContext(()=>db.select().from(orgMergeEvents).where(eq(orgMergeEvents.loserOrgId,f.org.id)));
  expect(history[0]).toMatchObject({partnerId:f.partner.id,survivorOrgId:survivor.id});
  const [loserAuthority]=await withSystemDbAccessContext(()=>db.select().from(orgAutopayEnrollments).where(eq(orgAutopayEnrollments.id,f.enrollment.id)));
  expect(loserAuthority).toMatchObject({orgId:f.org.id,status:'cancelled'});
  const beforeNotices=await withSystemDbAccessContext(()=>db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.invoiceId,f.invoice.id)));
  await withSystemDbAccessContext(()=>enqueueAutopayNotice(db,f.schedule.id));
  expect(await withSystemDbAccessContext(()=>db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.invoiceId,f.invoice.id))))
    .toHaveLength(beforeNotices.length);
  const unrelated=await withSystemDbAccessContext(()=>createOrganization({partnerId:f.partner.id}));
  currentPi={...currentPi,status:'succeeded',amount_received:10000,last_payment_error:null,
    metadata:{...currentPi.metadata,org_id:unrelated.id}};
  await expect(applyAttemptOutcome(f.partner.id,result.attemptId!)).rejects.toThrow('provenance mismatch');
  currentPi={...currentPi,metadata:{...currentPi.metadata,org_id:f.org.id}};
  await applyAttemptOutcome(f.partner.id,result.attemptId!);
  await applyAttemptOutcome(f.partner.id,result.attemptId!);
  expect((await attempts(f.invoice.id))[0]).toMatchObject({orgId:survivor.id,paymentMethodId:null,state:unapplied?'unapplied':'succeeded'});
  const paid=await withSystemDbAccessContext(()=>db.select().from(invoicePayments).where(eq(invoicePayments.invoiceId,f.invoice.id)));
  expect(paid).toHaveLength(unapplied?0:1);
  if(!unapplied)expect(paid[0]).toMatchObject({orgId:survivor.id,amount:'100.00'});
  const refund={partnerId:f.partner.id,stripeAccountId:'acct_autopay_test',stripeEventId:`evt_merge_refund_${f.invoice.id}`,
    eventType:'charge.refunded',livemode:false,providerCreated:Math.floor(Date.now()/1000),
    paymentIntentId:currentPi.id,currency:'USD',chargeAmountMinor:10000,refundedAmountMinor:10000};
  await ingestStripeFinancialEvent(refund);await ingestStripeFinancialEvent(refund);
  await applyAttemptOutcome(f.partner.id,result.attemptId!);
  expect(await withSystemDbAccessContext(()=>db.select().from(invoicePayments).where(eq(invoicePayments.invoiceId,f.invoice.id)))).toHaveLength(0);
  const final=(await attempts(f.invoice.id))[0]!;
  expect(final.paymentMethodId).toBeNull();
  if(unapplied)expect(final).toMatchObject({state:'canceled',failureCode:'unapplied_refunded'});
  const [finalSchedule]=await withSystemDbAccessContext(()=>db.select().from(invoiceAutopaySchedules).where(eq(invoiceAutopaySchedules.id,f.schedule.id)));
  expect(finalSchedule!.enrollmentId).toBeNull();expect(finalSchedule!.nextAttemptAt).toBeNull();
  expect(['scheduled','retry_scheduled','awaiting_notice','collecting']).not.toContain(finalSchedule!.state);
  expect(provider.create).toHaveBeenCalledTimes(1);expect(provider.confirm).toHaveBeenCalledTimes(1);
});
it('replays a PI event globally after its mapping arrives, even for a failed terminal attempt',async()=>{
  const f=await fixture();
  const eventId=`evt_early_${f.invoice.id}`;
  const early={partnerId:f.partner.id,stripeAccountId:'acct_autopay_test',stripeEventId:eventId,
    eventType:'payment_intent.succeeded',livemode:false,providerCreated:Math.floor(Date.now()/1000),
    paymentIntentId:'pi_autopay_test',currency:'USD',chargeAmountMinor:10000};
  expect(await ingestStripeFinancialEvent(early)).toMatchObject({state:'pending'});
  provider.confirm.mockImplementationOnce(async()=>{
    currentPi={...currentPi,status:'requires_payment_method',last_payment_error:{code:'card_declined',decline_code:'do_not_honor'}};
    return currentPi;
  });
  const result=await attemptCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler'});
  expect((await attempts(f.invoice.id))[0]!.state).toBe('failed');
  currentPi={...currentPi,status:'succeeded',amount_received:10000,last_payment_error:null};
  await withSystemDbAccessContext(()=>db.update(stripeFinancialEvents).set({nextAttemptAt:new Date(0)})
    .where(eq(stripeFinancialEvents.stripeEventId,eventId)));
  await processPendingStripeFinancialEventsForPayment('acct_autopay_test',currentPi.id);
  let [event]=await withSystemDbAccessContext(()=>db.select().from(stripeFinancialEvents).where(eq(stripeFinancialEvents.stripeEventId,eventId)));
  expect(event!.status).toBe('pending'); // per-payment replay must stay charge-only
  await processPendingStripeFinancialEvents();await processPendingStripeFinancialEvents();
  [event]=await withSystemDbAccessContext(()=>db.select().from(stripeFinancialEvents).where(eq(stripeFinancialEvents.stripeEventId,eventId)));
  expect(event!.status).toBe('applied');
  expect((await attempts(f.invoice.id))[0]).toMatchObject({id:result.attemptId,state:'succeeded'});
  expect(await withSystemDbAccessContext(()=>db.select().from(invoicePayments).where(eq(invoicePayments.invoiceId,f.invoice.id)))).toHaveLength(1);
  expect(provider.create).toHaveBeenCalledTimes(1);
});
it('shows unresolved money through authorized invoice reads after rollout is disabled',async()=>{
  const f=await fixture();
  const result=await attemptCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler'});
  await withSystemDbAccessContext(()=>db.update(invoices).set({status:'void'}).where(eq(invoices.id,f.invoice.id)));
  currentPi={...currentPi,status:'succeeded',amount_received:10000};
  await applyAttemptOutcome(f.partner.id,result.attemptId!);
  await withSystemDbAccessContext(()=>db.update(partners).set({autopayEnabled:false}).where(eq(partners.id,f.partner.id)));
  const actor={userId:randomUUID(),partnerId:f.partner.id,accessibleOrgIds:[f.org.id]};
  const detail=await withDbAccessContext({scope:'partner',orgId:null,accessibleOrgIds:[f.org.id],accessiblePartnerIds:[f.partner.id]},()=>getInvoice(f.invoice.id,actor));
  expect(detail.unappliedCount).toBe(1);
  const other=await withSystemDbAccessContext(()=>createOrganization({partnerId:f.partner.id}));
  await expect(withDbAccessContext({scope:'partner',orgId:null,accessibleOrgIds:[other.id],accessiblePartnerIds:[f.partner.id]},
    ()=>getInvoice(f.invoice.id,{...actor,accessibleOrgIds:[other.id]}))).rejects.toMatchObject({status:404});
  await ingestStripeFinancialEvent({partnerId:f.partner.id,stripeAccountId:'acct_autopay_test',stripeEventId:`evt_attention_${f.invoice.id}`,
    eventType:'charge.refunded',livemode:false,providerCreated:Math.floor(Date.now()/1000),paymentIntentId:currentPi.id,
    currency:'USD',chargeAmountMinor:10000,refundedAmountMinor:10000});
  expect((await withDbAccessContext({scope:'partner',orgId:null,accessibleOrgIds:[f.org.id],accessiblePartnerIds:[f.partner.id]},()=>getInvoice(f.invoice.id,actor))).unappliedCount).toBe(0);
});


// These barriers observe PostgreSQL's lock wait, rather than inferring contention
// from timing. Provider calls remain outside every app transaction.
import { getTestDb } from '../../__tests__/integration/setup';
import { sql } from 'drizzle-orm';
import { reserveCollection, runAutopayCollection } from './collectionEngine';
import { requestInvoiceControl, reconcilePendingControls } from './collectionControl';
import { invoiceAutopayNoticeSent } from './chargingNotice';
import { getPartnerStripeClient } from '../partnerStripe';
import { turnOffAutopay } from './enrollmentLifecycle';

const inputFor = (f: Awaited<ReturnType<typeof fixture>>) => ({
  invoiceId: f.invoice.id, scheduleId: f.schedule.id, initiatedBy: 'scheduler' as const,
});
const scheduleFor = (f: Awaited<ReturnType<typeof fixture>>) => withSystemDbAccessContext(async () =>
  (await db.select().from(invoiceAutopaySchedules).where(eq(invoiceAutopaySchedules.id, f.schedule.id)))[0]!);
function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}
async function blockedBy(pid: number, count = 1) {
  await vi.waitFor(async () => {
    const rows = await getTestDb().execute(sql`with recursive waiters(pid) as (
      select ${pid}::int union select a.pid from pg_stat_activity a join waiters w
      on w.pid = any(pg_blocking_pids(a.pid)) where a.wait_event_type = 'Lock'
    ) select pid from waiters where pid <> ${pid}`);
    expect(rows.length).toBeGreaterThanOrEqual(count);
  }, { timeout: 5000, interval: 20 });
}

it('manual-first holds the invoice lock; the losing collector never creates or confirms a PI', async () => {
  const f = await fixture();
  const locked = barrier(), release = barrier();
  let pid = 0;
  const holder = withSystemDbAccessContext(async () => {
    const [backend] = await db.execute<{pid: number}>(sql`select pg_backend_pid() as pid`);
    pid = backend!.pid;
    await db.select().from(invoices).where(eq(invoices.id, f.invoice.id)).for('update');
    locked.release();
    await release.wait;
  });
  await locked.wait;
  const manual = withSystemDbAccessContext(() => recordPayment(f.invoice.id,
    {amount: 100, method: 'cash', receivedAt: f.invoice.issueDate!}, f.actor));
  await blockedBy(pid);
  const collect = attemptCollection(inputFor(f));
  try {
    // Both manual and collector must be waiting before the holder releases.
    await blockedBy(pid, 2);
    expect(provider.create).not.toHaveBeenCalled();
  } finally { release.release(); await holder; await manual; await collect; }
  expect(await collect).toMatchObject({outcome: 'refused', reason: 'not_payable'});
  expect(provider.create).not.toHaveBeenCalled();
  expect(provider.confirm).not.toHaveBeenCalled();
  expect(await attempts(f.invoice.id)).toHaveLength(0);
});

it('autopay-first reserves before paused provider HTTP and rejects manual and Checkout contenders', async () => {
  const f = await fixture();
  const entered = barrier(), release = barrier();
  const normal = provider.create.getMockImplementation()!;
  provider.create.mockImplementationOnce(async (...args) => {
    entered.release(); await release.wait; return normal(...args);
  });
  const collect = attemptCollection(inputFor(f));
  await Promise.race([entered.wait, collect.then(() => { throw new Error("Provider barrier not reached"); })]);
  try {
    await withSystemDbAccessContext(() => db.execute(sql`select id from invoices where id=${f.invoice.id} for update nowait`));
    await expect(withSystemDbAccessContext(() => recordPayment(f.invoice.id,
      {amount: 100, method: 'cash', receivedAt: f.invoice.issueDate!}, f.actor))).rejects.toMatchObject({status: 409});
    await expect(createInvoicePayLink(f.invoice.id, f.actor)).rejects.toMatchObject({status: 409});
    expect(provider.sessionCreate).not.toHaveBeenCalled();
  } finally { release.release(); await collect; }
  expect(intentsByKey.size).toBe(1);
});

it.each(['observe', 'enforce'])('rechecks Checkout inserted after revocation in %s mode', async mode => {
  vi.stubEnv('STRIPE_SESSION_REVOCATION_MODE', mode);
  try {
    const f = await fixture();
    const normal = provider.methodRetrieve.getMockImplementation()!;
    provider.methodRetrieve.mockImplementationOnce(async (...args) => {
      const method = await normal(...args);
      // Admission is after requestInvoiceSessionRevocation and before reserve's lock.
      await withSystemDbAccessContext(() => db.insert(invoiceStripePayments).values({
        orgId: f.org.id, invoiceId: f.invoice.id, stripeAccountId: 'acct_autopay_test',
        stripeObjectType: 'checkout_session', stripeObjectId: `cs_${f.invoice.id}`,
        amount: '100.00', currency: 'USD', status: 'pending', revocationState: 'active',
      }));
      return method;
    });
    expect(await attemptCollection(inputFor(f))).toMatchObject({outcome: 'deferred', reason: 'checkout_session_unrevoked'});
    expect(provider.create).not.toHaveBeenCalled();
    expect(provider.confirm).not.toHaveBeenCalled();
    expect(await attempts(f.invoice.id)).toHaveLength(0);
  } finally { vi.unstubAllEnvs(); }
});

it.each(['invoice', 'org'] as const)('refuses an otherwise collectible schedule owned by a different %s', async ownership => {
  const f = await fixture();
  const foreign = ownership === 'org' ? await fixture(`acct_foreign_${randomUUID()}`) : await siblingInvoice(f);
  expect(await reserveCollection({...inputFor(f), scheduleId: foreign.schedule.id}))
    .toMatchObject({outcome: 'refused', reason: 'schedule_inactive'});
  expect(await attempts(f.invoice.id)).toHaveLength(0);
  expect(provider.create).not.toHaveBeenCalled();
  // Each schedule independently collects when paired with its actual invoice.
  expect(await attemptCollection(inputFor(f))).toMatchObject({outcome: 'created'});
  expect(await attemptCollection(inputFor(foreign))).toMatchObject({outcome: 'created'});
  expect(intentsByKey.size).toBe(2);
});

it.each(['skip', 'exclude', 'stop'] as const)('%s finalizes immediately and fences scheduler and charge-now producers', async kind => {
  const f = await fixture();
  await withSystemDbAccessContext(async () => {
    if (kind === 'stop') await turnOffAutopay(db, f.actor, f.org.id);
    else expect(await requestInvoiceControl(db, {invoiceId: f.invoice.id, kind, actor: f.actor}))
      .toMatchObject({status: kind === 'skip' ? 'skipped' : 'excluded'});
  });
  const schedule = await scheduleFor(f);
  expect(schedule).toMatchObject({state: {skip: 'skipped_by_client', exclude: 'excluded_by_msp', stop: 'cancelled'}[kind], nextAttemptAt: null});
  for (const initiatedBy of ['scheduler', 'msp_charge_now'] as const) {
    const result = await attemptCollection({invoiceId: f.invoice.id, initiatedBy,
      scheduleId: f.schedule.id});
    expect(result.outcome).not.toBe('created');
  }
  expect(await runAutopayCollection()).toMatchObject({attempted: 0});
  expect(provider.create).not.toHaveBeenCalled();
  expect(provider.confirm).not.toHaveBeenCalled();
});

// Client skip and MSP exclude are refused once an attempt is confirming (spec 6.6);
// stop still fences and cancels it. Exclude is driven from a created attempt (PI
// made, not yet sent for confirmation), the state it can really cancel. The
// refusals for confirming/processing are covered below.
it.each([['exclude', 'created'], ['stop', 'confirming']] as const)('%s stays pending until cancellation is verified, then finalizes once (%s)', async (kind, state) => {
  const f = await fixture();
  provider.confirm.mockRejectedValueOnce(new Error('crash before confirm'));
  await expect(attemptCollection(inputFor(f))).rejects.toThrow('crash before confirm');
  await withSystemDbAccessContext(async () => {
    if (state === 'created') await db.update(invoiceCollectionAttempts).set({state: 'created'})
      .where(eq(invoiceCollectionAttempts.invoiceId, f.invoice.id));
    if (kind === 'stop') await turnOffAutopay(db, f.actor, f.org.id);
    else expect(await requestInvoiceControl(db, {invoiceId: f.invoice.id, kind, actor: f.actor})).toMatchObject({status: 'pending'});
  });
  expect(await scheduleFor(f)).toMatchObject({state: 'collecting', stateReason: `control_pending:${kind}`});
  provider.cancel.mockRejectedValueOnce(new Error('cancel response lost'));
  await reconcilePendingControls(); // retrieve still says requires_confirmation
  expect((await attempts(f.invoice.id))[0]!.state).toBe(state);
  expect(await scheduleFor(f)).toMatchObject({stateReason: `control_pending:${kind}`});
  await reconcilePendingControls();
  expect((await attempts(f.invoice.id))[0]!.state).toBe('canceled');
  expect(await scheduleFor(f)).toMatchObject({state: {skip: 'skipped_by_client', exclude: 'excluded_by_msp', stop: 'cancelled'}[kind], nextAttemptAt: null});
  const count = (await withSystemDbAccessContext(() => db.select().from(billingNoticeOutbox))).length;
  await reconcilePendingControls();
  expect(await withSystemDbAccessContext(() => db.select().from(billingNoticeOutbox))).toHaveLength(count);
  expect(provider.confirm).toHaveBeenCalledTimes(1);
});

it.each(['confirming', 'processing'] as const)('refuses a client skip and an MSP exclusion once the attempt is %s; the payment completes with no skip confirmation', async state => {
  const f = await fixture();
  if (state === 'confirming') provider.confirm.mockRejectedValueOnce(new Error('crash before confirm'));
  await (state === 'confirming' ? expect(attemptCollection(inputFor(f))).rejects.toThrow('crash before confirm') : attemptCollection(inputFor(f)));
  expect((await attempts(f.invoice.id))[0]!.state).toBe(state);
  for (const kind of ['skip', 'exclude'] as const) {
    await expect(withSystemDbAccessContext(() => requestInvoiceControl(db, {invoiceId: f.invoice.id, kind, actor: f.actor})))
      .rejects.toMatchObject({status: 409, code: 'COLLECTION_IN_PROGRESS', details: {reason: 'payment_processing'}});
  }
  expect(await scheduleFor(f)).toMatchObject({state: 'collecting', stateReason: null, clientSkippedAt: null, mspExcludedAt: null});
  const [unexcluded] = await withSystemDbAccessContext(() => db.select().from(invoices).where(eq(invoices.id, f.invoice.id)));
  expect(unexcluded!.autopayExcluded).toBe(false);
  // No fence was written, so the ordinary reconcile path finishes the payment.
  const [attempt] = await attempts(f.invoice.id);
  if (state === 'confirming') await resumeCollectionAttempt(attempt!.id);
  currentPi = {...currentPi, status: 'succeeded', amount_received: 10000};
  await reconcilePendingControls();
  await applyAttemptOutcome(f.partner.id, attempt!.id);
  expect((await attempts(f.invoice.id))[0]!.state).toBe('succeeded');
  expect(await scheduleFor(f)).toMatchObject({state: 'succeeded', nextAttemptAt: null});
  const notices = await withSystemDbAccessContext(() => db.select().from(billingNoticeOutbox));
  expect(notices.some(row => row.dedupeKey === `invoice:${f.invoice.id}:skip:1`)).toBe(false);
  expect(await withSystemDbAccessContext(() => db.select().from(invoicePayments))).toHaveLength(1);
});

it.each([-1, 1])('unknown create at 23 hours %+i ms replays only inside the safety window', async epsilon => {
  const f = await fixture();
  const normal = provider.create.getMockImplementation()!;
  provider.create.mockImplementationOnce(async (...args) => {await normal(...args); throw new Error('lost create');});
  await expect(attemptCollection(inputFor(f))).rejects.toThrow('lost create');
  const [attempt] = await attempts(f.invoice.id);
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date());
  await withSystemDbAccessContext(async () => {
    await db.update(invoiceCollectionAttempts).set({createdAt: new Date(Date.now() - 23 * 3600000 - epsilon)})
      .where(eq(invoiceCollectionAttempts.id, attempt!.id));
    await requestInvoiceControl(db, {invoiceId: f.invoice.id, kind: 'skip', actor: f.actor});
  });
  if(epsilon>0) await withSystemDbAccessContext(()=>db.update(orgPaymentMethods).set({stripeSetupIntentId:null}).where(eq(orgPaymentMethods.id,f.method.id)));
  await reconcilePendingControls(); await reconcilePendingControls();
  const [final] = await attempts(f.invoice.id);
  if (epsilon < 0) {
    expect(final!.state).toBe('canceled');
    expect(provider.create).toHaveBeenCalledTimes(2);
    expect(provider.create.mock.calls[0]![1]).toEqual(provider.create.mock.calls[1]![1]);
    expect(await scheduleFor(f)).toMatchObject({state: 'skipped_by_client'});
  } else {
    expect(final).toMatchObject({state: 'reserved', failureCode: 'provider_create_unknown'});
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(await scheduleFor(f)).toMatchObject({stateReason: 'control_pending:skip'});
  }
  expect(intentsByKey.size).toBe(1);
  expect(provider.confirm).not.toHaveBeenCalled();
});

it('schedule-less pending exclusion is discovered and releases only a verified canceled attempt', async () => {
  const f = await fixture();
  provider.confirm.mockRejectedValueOnce(new Error('crash'));
  await expect(attemptCollection(inputFor(f))).rejects.toThrow('crash');
  await withSystemDbAccessContext(async () => {
    // A created attempt (PI made, not yet sent for confirmation) is the one exclusion can still stop.
    await db.update(invoiceCollectionAttempts).set({scheduleId: null, initiatedBy: 'client_on_session', state: 'created'})
      .where(eq(invoiceCollectionAttempts.invoiceId, f.invoice.id));
    await db.delete(invoiceAutopaySchedules).where(eq(invoiceAutopaySchedules.id, f.schedule.id));
    expect(await requestInvoiceControl(db, {invoiceId: f.invoice.id, kind: 'exclude', actor: f.actor})).toMatchObject({status: 'pending'});
  });
  await reconcilePendingControls();
  expect((await attempts(f.invoice.id))[0]!.state).toBe('canceled');
  expect(provider.cancel).toHaveBeenCalledTimes(1);
  expect(provider.confirm).toHaveBeenCalledTimes(1);
  expect(await withSystemDbAccessContext(() => requestInvoiceControl(db, {invoiceId: f.invoice.id, kind: 'exclude', actor: f.actor})))
    .toMatchObject({status: 'excluded'});
});

it('only the current notice acknowledgement advances identity and the elapsed lead clock', async () => {
  const f = await fixture();
  await withSystemDbAccessContext(async () => {
    await db.update(invoiceAutopaySchedules).set({state: 'awaiting_notice', noticeSentAt: null,
      termsSnapshot: {...f.schedule.termsSnapshot as object, noticeSeq: 2}}).where(eq(invoiceAutopaySchedules.id, f.schedule.id));
    await enqueueAutopayNotice(db, f.schedule.id);
  });
  const before = await scheduleFor(f);
  expect(before.noticeOutboxId).not.toBe(f.notice.id);
  await withSystemDbAccessContext(() => invoiceAutopayNoticeSent(db, {...f.notice, sentAt: new Date()}));
  expect(await scheduleFor(f)).toEqual(before);
  const [current] = await withSystemDbAccessContext(() => db.select().from(billingNoticeOutbox)
    .where(eq(billingNoticeOutbox.id, before.noticeOutboxId!)));
  const sentAt = new Date();
  await withSystemDbAccessContext(() => invoiceAutopayNoticeSent(db, {...current!, sentAt}));
  expect(await scheduleFor(f)).toMatchObject({noticeOutboxId: current!.id, noticeSentAt: sentAt, state: 'scheduled'});
  expect(await attemptCollection(inputFor(f))).toMatchObject({outcome: 'deferred', reason: 'notice_lead'});
  expect(provider.create).not.toHaveBeenCalled();
  const aged=new Date(Date.now()-2*86_400_000);
  await withSystemDbAccessContext(async()=>{
    await db.update(billingNoticeOutbox).set({status:'sent',sentAt:aged}).where(eq(billingNoticeOutbox.id,current!.id));
    await db.update(invoiceAutopaySchedules).set({noticeSentAt:aged}).where(eq(invoiceAutopaySchedules.id,f.schedule.id));
  });
  expect(await attemptCollection(inputFor(f))).toMatchObject({outcome:'created'});
  expect(provider.confirm).toHaveBeenCalledOnce();
});

it('breeze_app cannot read or forge another org collection history', async () => {
  const f = await fixture();
  await attemptCollection(inputFor(f));
  const other = await createOrganization({partnerId: f.partner.id});
  const ctx = {scope: 'organization' as const, orgId: other.id, accessibleOrgIds: [other.id], accessiblePartnerIds: []};
  await withDbAccessContext(ctx, async () => {
    const [role] = await db.execute<{name: string}>(sql`select current_user as name`);
    expect(role!.name).toBe('breeze_app');
    expect(await db.select().from(invoiceCollectionAttempts).where(eq(invoiceCollectionAttempts.invoiceId, f.invoice.id))).toEqual([]);
    expect(await db.select().from(invoiceAutopaySchedules).where(eq(invoiceAutopaySchedules.invoiceId, f.invoice.id))).toEqual([]);
    expect(await db.update(invoiceAutopaySchedules).set({state: 'cancelled'}).where(eq(invoiceAutopaySchedules.id, f.schedule.id)).returning()).toEqual([]);
  });
  const [attempt] = await attempts(f.invoice.id);
  await expect(withDbAccessContext(ctx, () => db.insert(invoiceCollectionAttempts).values({
    ...attempt!, id: randomUUID(), attemptNo: 2, idempotencyKey: `forged_${randomUUID()}`,
  }))).rejects.toMatchObject({cause: {code: '42501'}});
});

it.each(['pending', 'network', 'wallet', 'unsupported-network'])('refuses isolated %s method admission without creating money', async invalid => {
  const f = await fixture();
  if (invalid === 'pending') await withSystemDbAccessContext(() => db.update(orgPaymentMethods)
    .set({status: 'pending_verification'}).where(eq(orgPaymentMethods.id, f.method.id)));
  else if (invalid === 'network') provider.methodRetrieve.mockRejectedValueOnce(new Error('network unavailable'));
  else provider.methodRetrieve.mockResolvedValueOnce({id: f.method.stripePaymentMethodId, customer: 'cus_autopay_test', type: 'card',
    card: {brand: 'visa', funding: 'credit', networks: {available: invalid === 'unsupported-network' ? ['unknown'] : ['visa']},
      ...(invalid === 'wallet' ? {wallet: {type: 'link'}} : {})}});
  expect((await attemptCollection(inputFor(f))).outcome).toBe('deferred');
  expect(provider.create).not.toHaveBeenCalled();
  expect(provider.confirm).not.toHaveBeenCalled();
  expect(await attempts(f.invoice.id)).toHaveLength(0);
});

import type Stripe from 'stripe';
import { autopaySetupAttempts } from '../../db/schema/autopaySetupAttempts';
import { persistCapturedAutopayMethod } from './setupCompletion';
import { mintBillingLinkToken } from './linkTokens';
import { collectAfterBankSetup, getBankAutopayOffer, startInvoiceBankSetup } from './bankPayment';
import { disconnectPartnerStripe } from '../partnerStripe';
import { pollStripeFinancialEvents } from '../stripeFinancialEventPoller';

async function bankSetup(f: Awaited<ReturnType<typeof fixture>>, suffix: string, stripeMethodId = `pm_bank_${suffix}`, fee = '0.00', last4 = '6789') {
  const seeded = await withSystemDbAccessContext(async () => {
    const token = await mintBillingLinkToken(db, {orgId: f.org.id, invoiceId: f.invoice.id,
      enrollmentId: f.enrollment.id, generation: 1, purpose: 'enroll', ttlDays: 1});
    const [setup] = await db.insert(autopaySetupAttempts).values({
      orgId: f.org.id, partnerId: f.partner.id, enrollmentId: f.enrollment.id, generation: 1,
      stripeConnectionId: f.connection.id, stripeAccountId: f.connection.stripeAccountId, stripeCustomerId: 'cus_autopay_test',
      tokenId: token.id, source: 'setup_page', methodType: 'us_bank_account',
      checkoutSessionId: `cs_bank_${suffix}`, setupIntentId: `seti_bank_${suffix}`,
      consentSnapshot: {version: '2026-10-01.v1', text: 'Authorization', hash: 'a'.repeat(64), textHash: 'b'.repeat(64),
        partnerName: f.partner.name, scheduleText: 'Due date', feeText: fee === '0.00' ? 'No fee' : `Bank fee: USD ${fee}`, achMode: 'ach_preferred',
        scheduleTerms: {offsetDays: 0, rule: 'later', cap: {enabled: false}},
        feeTerms: {methodType: 'us_bank_account', cardFeeBps: 0, achFeeAmount: fee, feeAttested: false, currency: 'USD'},
        source: 'setup_page', contactEmail: 'billing@example.test', ip: null, userAgent: null,
        invoiceId: null, checkoutKey: null,
        bankPayment: {invoiceId: f.invoice.id, orgId: f.org.id, principal: '100.00', fee, currency: 'USD', disclosureHash: 'a'.repeat(64)}},
    }).returning();
    return {token, setup: setup!};
  });
  const method = {id: stripeMethodId, type: 'us_bank_account', customer: 'cus_autopay_test',
    us_bank_account: {account_holder_type: 'company', bank_name: 'Test bank', last4}} as Stripe.PaymentMethod;
  await persistCapturedAutopayMethod(seeded.setup.id, method, 'activated', seeded.setup.setupIntentId, `mandate_${suffix}`);
  const [saved] = await withSystemDbAccessContext(() => db.select().from(orgPaymentMethods)
    .where(eq(orgPaymentMethods.stripePaymentMethodId, method.id)));
  const session = {id: seeded.setup.checkoutSessionId, mode: 'setup', status: 'complete', customer: 'cus_autopay_test',
    setup_intent: seeded.setup.setupIntentId, metadata: {invoice_id: f.invoice.id, org_id: f.org.id,
      token_id: seeded.token.id, generation: '1', principal_minor: '10000', fee_minor: String(toMinorUnits(fee, 'USD')), currency: 'USD'}};
  const intent = {id: seeded.setup.setupIntentId, status: 'succeeded', customer: 'cus_autopay_test', payment_method: method.id,
    mandate: `mandate_${suffix}`, metadata: {setup_attempt_id: seeded.setup.id, org_id: f.org.id,
      enrollment_id: f.enrollment.id, generation: '1', token_id: seeded.token.id}};
  return {...seeded, method: saved!, liveMethod: method, session, intent,
    authority: {tokenId: seeded.token.id, invoiceId: f.invoice.id, generation: 1, methodId: saved!.id,
      principal: '100.00', fee, currency: 'USD', capture: {setupAttemptId: seeded.setup.id,
        stripePaymentMethodId: method.id, setupIntentId: seeded.setup.setupIntentId!,
        stripeAccountId: f.connection.stripeAccountId, stripeCustomerId: 'cus_autopay_test'}}};
}
function serveBank(setups: Awaited<ReturnType<typeof bankSetup>>[]) {
  provider.sessionRetrieve.mockImplementation(async id => {
    expect(hasDbAccessContext()).toBe(false);
    return setups.find(row => row.session.id === id)!.session;
  });
  provider.setupRetrieve.mockImplementation(async id => {
    expect(hasDbAccessContext()).toBe(false);
    return setups.find(row => row.intent.id === id)!.intent;
  });
  provider.methodRetrieve.mockImplementation(async id => {
    expect(hasDbAccessContext()).toBe(false);
    return setups.find(row => row.liveMethod.id === id)!.liveMethod;
  });
  provider.mandateRetrieve.mockImplementation(async id => {
    expect(hasDbAccessContext()).toBe(false);
    return {id, status: 'active', payment_method: setups.find(row => row.intent.mandate === id)!.method.stripePaymentMethodId};
  });
}

it('old bank A cannot be collected after replacement B, including replay of completed setup A', async () => {
  const f = await fixture();
  const a = await bankSetup(f, 'A');
  const b = await bankSetup(f, 'B');
  serveBank([a, b]);
  // A replaced method is a normal way for this authority to stop being usable: the
  // page is told so it can restart setup, and nothing is reserved or collected.
  expect(await collectAfterBankSetup({invoiceId: f.invoice.id, orgId: f.org.id, setupSessionId: a.session.id!}))
    .toEqual({attemptId: null, outcome: 'refused', reason: 'bank_authorization_changed'});
  expect(provider.create).not.toHaveBeenCalled();
  expect(provider.confirm).not.toHaveBeenCalled();
  expect(await attempts(f.invoice.id)).toHaveLength(0);
});

it.each([false, true])('recovers a lost bank create after same-method replacement without confirming old authority (cancelOnly=%s)', async cancelOnly => {
  const f = await fixture();
  const original = await bankSetup(f, 'original'); serveBank([original]);
  const create = provider.create.getMockImplementation()!;
  provider.create.mockImplementationOnce(async (...args) => {
    await create(...args);
    throw new Error('bank create response lost');
  });
  await expect(collectAfterBankSetup({invoiceId: f.invoice.id, orgId: f.org.id, setupSessionId: original.session.id!}))
    .rejects.toThrow('bank create response lost');
  const [reserved] = await attempts(f.invoice.id);
  expect(reserved).toMatchObject({state: 'reserved', stripePaymentIntentId: null,
    paymentMethodId: original.method.id, idempotencyKey: `autopay-bankpay:${original.setup.id}`});
  expect(provider.confirm).not.toHaveBeenCalled();

  // Complete a real replacement setup that updates the existing method row in place.
  const replacement = await bankSetup(f, 'replacement', original.method.stripePaymentMethodId);
  serveBank([original, replacement]);
  expect(replacement.method).toMatchObject({id: original.method.id, status: 'active', isAutopayMethod: true,
    stripeSetupIntentId: replacement.setup.setupIntentId});
  expect(replacement.method.stripeSetupIntentId).not.toBe(original.setup.setupIntentId);
  // Recovery is permitted inside the 23-hour idempotency safety window.
  await withSystemDbAccessContext(() => db.update(invoiceCollectionAttempts)
    .set({createdAt: new Date(Date.now() - 22 * 3_600_000)}).where(eq(invoiceCollectionAttempts.id, reserved!.id)));
  await resumeCollectionAttempt(reserved!.id, cancelOnly);

  expect(provider.create).toHaveBeenCalledTimes(2);
  expect(provider.create.mock.calls[1]).toEqual(provider.create.mock.calls[0]);
  expect(intentsByKey.size).toBe(1);
  expect(provider.confirm).not.toHaveBeenCalled();
  expect(provider.cancel).toHaveBeenCalledTimes(1);
  expect(currentPi.status).toBe('canceled');
  const recovered = await attempts(f.invoice.id);
  expect(recovered).toHaveLength(1);
  expect(recovered[0]).toMatchObject({id: reserved!.id, state: 'canceled', stripePaymentIntentId: currentPi.id});
  if (!cancelOnly) {
    const [schedule] = await withSystemDbAccessContext(() => db.select().from(invoiceAutopaySchedules)
      .where(eq(invoiceAutopaySchedules.id, f.schedule.id)));
    expect(schedule).toMatchObject({state: 'cancelled', stateReason: 'authority_changed'});
  }
  expect(await withSystemDbAccessContext(() => db.select().from(invoicePayments)
    .where(eq(invoicePayments.invoiceId, f.invoice.id)))).toHaveLength(0);
  const [setup] = await withSystemDbAccessContext(() => db.select().from(autopaySetupAttempts)
    .where(eq(autopaySetupAttempts.id, original.setup.id)));
  expect(setup!.consentSnapshot).toEqual(original.setup.consentSnapshot);
  expect(setup!.setupIntentId).toBe(original.setup.setupIntentId);
});

it('bank pay serializes simultaneous token collection into one distinct provider debit', async () => {
  const f = await fixture();
  const a = await bankSetup(f, 'A'); serveBank([a]);
  const input = {invoiceId: f.invoice.id, orgId: f.org.id, setupSessionId: a.session.id!};
  const results = await Promise.allSettled([collectAfterBankSetup(input), collectAfterBankSetup(input)]);
  expect(results.filter(result => result.status === 'fulfilled' && result.value.outcome === 'created')).toHaveLength(1);
  expect(await attempts(f.invoice.id)).toHaveLength(1);
  expect(intentsByKey.size).toBe(1);
  expect(provider.confirm).toHaveBeenCalledTimes(1);
});

it('bank reservation and consumed authority roll back together on a database fault', async () => {
  const f = await fixture();
  const a = await bankSetup(f, 'A'); serveBank([a]);
  await getTestDb().execute(sql`create function task_l_reject_attempt() returns trigger language plpgsql as $$
    begin raise exception 'task L bank reservation rollback'; end $$`);
  await getTestDb().execute(sql`create trigger task_l_reject_attempt after insert on invoice_collection_attempts
    for each row execute function task_l_reject_attempt()`);
  try {
    await expect(collectAfterBankSetup({invoiceId: f.invoice.id, orgId: f.org.id, setupSessionId: a.session.id!}))
      .rejects.toThrow();
  } finally {
    await getTestDb().execute(sql`drop trigger task_l_reject_attempt on invoice_collection_attempts`);
    await getTestDb().execute(sql`drop function task_l_reject_attempt()`);
  }
  expect(await attempts(f.invoice.id)).toHaveLength(0);
  expect(provider.create).not.toHaveBeenCalled();
  // Successful reuse proves the token/capture write also rolled back.
  expect(await collectAfterBankSetup({invoiceId: f.invoice.id, orgId: f.org.id, setupSessionId: a.session.id!}))
    .toMatchObject({outcome: 'created'});
});

it('replacement commits while bank A confirmation waits for the enrollment lock; A is canceled', async () => {
  const f = await fixture();
  const a = await bankSetup(f, 'A'); serveBank([a]);
  const created = barrier(), resume = barrier();
  const normalRetrieve = provider.retrieve.getMockImplementation()!;
  provider.retrieve.mockImplementationOnce(async (...args) => {created.release(); await resume.wait; return normalRetrieve(...args);});
  const collect = collectAfterBankSetup({invoiceId: f.invoice.id, orgId: f.org.id, setupSessionId: a.session.id!});
  await Promise.race([created.wait, collect.then(() => {throw new Error('PI barrier not reached');})]);
  const locked = barrier(), release = barrier(); let pid = 0;
  const replacement = withSystemDbAccessContext(async () => {
    const [backend] = await db.execute<{pid: number}>(sql`select pg_backend_pid() as pid`); pid = backend!.pid;
    await db.select().from(orgAutopayEnrollments).where(eq(orgAutopayEnrollments.id, f.enrollment.id)).for('update');
    locked.release(); await release.wait;
    await db.update(orgPaymentMethods).set({isAutopayMethod: false}).where(eq(orgPaymentMethods.id, a.method.id));
    await db.insert(orgPaymentMethods).values({orgId: f.org.id, enrollmentId: f.enrollment.id,
      stripePaymentMethodId: 'pm_bank_B', stripeSetupIntentId: 'seti_bank_B', type: 'us_bank_account',
      accountHolderType: 'company', bankLast4: '4321', status: 'active', isAutopayMethod: true});
  });
  await locked.wait; resume.release();
  try { await blockedBy(pid); expect(provider.confirm).not.toHaveBeenCalled(); }
  finally {release.release(); await replacement; await collect;}
  expect(provider.confirm).not.toHaveBeenCalled();
  expect(provider.cancel).toHaveBeenCalledTimes(1);
  expect((await attempts(f.invoice.id))[0]!.state).toBe('canceled');
});

it('stale-generation setup completion after stop never restores collection authority', async () => {
  const f = await fixture();
  const a = await bankSetup(f, 'stale');
  await withSystemDbAccessContext(async () => {
    await db.update(autopaySetupAttempts).set({outcome: null, completedAt: null}).where(eq(autopaySetupAttempts.id, a.setup.id));
    await turnOffAutopay(db, f.actor, f.org.id);
  });
  expect(await persistCapturedAutopayMethod(a.setup.id, a.liveMethod, 'activated', a.setup.setupIntentId, 'mandate_stale'))
    .toMatchObject({outcome: 'stale_generation'});
  expect(await withSystemDbAccessContext(() => db.select().from(orgPaymentMethods).where(eq(orgPaymentMethods.isAutopayMethod, true)))).toHaveLength(0);
  expect(provider.confirm).not.toHaveBeenCalled();
});

it('concurrent reconcilers serialize under the invoice lock and book one ledger payment', async () => {
  const f = await fixture(); const result = await attemptCollection(inputFor(f));
  currentPi = {...currentPi, status: 'succeeded', amount_received: 10000};
  const locked = barrier(), release = barrier(); let pid = 0;
  const holder = withSystemDbAccessContext(async () => {
    const [backend] = await db.execute<{pid: number}>(sql`select pg_backend_pid() as pid`); pid = backend!.pid;
    await db.select().from(invoices).where(eq(invoices.id, f.invoice.id)).for('update');
    locked.release(); await release.wait;
  });
  await locked.wait;
  const workers = Promise.all([applyAttemptOutcome(f.partner.id, result.attemptId!), applyAttemptOutcome(f.partner.id, result.attemptId!)]);
  try {await blockedBy(pid);} finally {release.release(); await holder; await workers;}
  expect(await withSystemDbAccessContext(() => db.select().from(invoicePayments).where(eq(invoicePayments.invoiceId, f.invoice.id)))).toHaveLength(1);
  expect((await attempts(f.invoice.id))[0]!.state).toBe('succeeded');
  expect(intentsByKey.size).toBe(1);
});

it('disconnect retains historical credentials and the real poller settles using the original account', async () => {
  const f = await fixture();
  await attemptCollection(inputFor(f));
  await disconnectPartnerStripe(f.partner.id);
  const [mapping] = await withSystemDbAccessContext(() => db.select().from(invoiceStripePayments).where(eq(invoiceStripePayments.invoiceId, f.invoice.id)));
  expect(mapping!.revocationCredentialId).toBeTruthy();
  currentPi = {...currentPi, status: 'succeeded', amount_received: 10000};
  provider.eventList.mockResolvedValue({has_more: false, data: [{id: `evt_poll_${f.invoice.id}`, type: 'payment_intent.succeeded',
    account: 'acct_autopay_test', created: Math.floor(Date.now()/1000), livemode: false, data: {object: currentPi}}]});
  // #7897: an event applied while it is ingested counts as applied, not only later replays.
  expect(await pollStripeFinancialEvents()).toMatchObject({accounts: 1, events: 1, applied: 1});
  expect((await attempts(f.invoice.id))[0]!.state).toBe('succeeded');
  expect(vi.mocked(getPartnerStripeClient)).toHaveBeenCalledWith(f.partner.id, expect.objectContaining({
    reconciliationAccountId: 'acct_autopay_test', archivedCredentialId: mapping!.revocationCredentialId,
  }));
  expect(await withSystemDbAccessContext(() => db.select().from(invoicePayments).where(eq(invoicePayments.invoiceId, f.invoice.id)))).toHaveLength(1);
});

import { drainAutopayMethodDetaches } from './merge';
import { billingLinkTokens } from '../../db/schema';

it('bank authority remains immutable and consumed after terminal cancellation', async () => {
  const f = await fixture(); const a = await bankSetup(f, 'terminal'); serveBank([a]);
  const before = a.setup.consentSnapshot;
  provider.confirm.mockImplementationOnce(async () => {
    currentPi = {...currentPi, status: 'canceled', last_payment_error: null};
    return currentPi;
  });
  const input = {invoiceId: f.invoice.id, orgId: f.org.id, setupSessionId: a.session.id!};
  await collectAfterBankSetup(input);
  expect((await attempts(f.invoice.id))[0]).toMatchObject({state: 'canceled',
    paymentMethodId: a.method.id, idempotencyKey: `autopay-bankpay:${a.setup.id}`});
  const [saved] = await withSystemDbAccessContext(() => db.select().from(autopaySetupAttempts).where(eq(autopaySetupAttempts.id, a.setup.id)));
  expect(saved!.consentSnapshot).toEqual(before);
  // Even if token consumption is reset, the durable attempt consumes this authority in every state.
  await withSystemDbAccessContext(() => db.update(billingLinkTokens).set({consumedAt: null}).where(eq(billingLinkTokens.id, a.token.id)));
  expect(await collectAfterBankSetup(input)).toMatchObject({outcome: 'refused', reason: 'client_authorization_used'});
  expect(await attempts(f.invoice.id)).toHaveLength(1);
  expect(provider.create).toHaveBeenCalledTimes(1);
});

it('Stop fences all invoices, sends one protected notice, and detaches only after every reservation settles', async () => {
  const f = await fixture();
  async function sibling() {
    return withSystemDbAccessContext(async () => {
      const [invoice] = await db.insert(invoices).values({...f.invoice, id: randomUUID(), invoiceNumber: `T-${randomUUID()}`}).returning();
      const [notice] = await db.insert(billingNoticeOutbox).values({...f.notice, id: randomUUID(), invoiceId: invoice!.id, dedupeKey: randomUUID()}).returning();
      const [schedule] = await db.insert(invoiceAutopaySchedules).values({...f.schedule, id: randomUUID(), invoiceId: invoice!.id, noticeOutboxId: notice!.id}).returning();
      return {...f, invoice: invoice!, schedule: schedule!};
    });
  }
  const second = await sibling(), idle = await sibling();
  await attemptCollection(inputFor(f)); const firstPi = {...currentPi};
  await attemptCollection(inputFor(second)); const secondPi = {...currentPi};
  const token = await withSystemDbAccessContext(() => mintBillingLinkToken(db, {orgId: f.org.id, enrollmentId: f.enrollment.id, generation: 1, purpose: 'enroll', ttlDays: 1}));
  // A custom body must not be able to suppress the in-flight money disclosure.
  await withSystemDbAccessContext(() => db.update(partners).set({settings: {emailTemplates: {autopay_stopped: {html: '<p>Custom stopped body</p>'}}}}).where(eq(partners.id, f.partner.id)));
  await withSystemDbAccessContext(() => turnOffAutopay(db, f.actor, f.org.id));
  expect(await scheduleFor(f)).toMatchObject({state: 'collecting', stateReason: 'control_pending:stop'});
  expect(await scheduleFor(second)).toMatchObject({state: 'collecting', stateReason: 'control_pending:stop'});
  expect(await scheduleFor(idle)).toMatchObject({state: 'cancelled', nextAttemptAt: null});
  const [enrollment] = await withSystemDbAccessContext(() => db.select().from(orgAutopayEnrollments).where(eq(orgAutopayEnrollments.id, f.enrollment.id)));
  expect(enrollment!.status).toBe('cancelled');
  const [revoked] = await withSystemDbAccessContext(() => db.select().from(billingLinkTokens).where(eq(billingLinkTokens.id, token.id)));
  expect(revoked!.revokedAt).not.toBeNull();
  const [method] = await withSystemDbAccessContext(() => db.select().from(orgPaymentMethods).where(eq(orgPaymentMethods.id, f.method.id)));
  expect(method).toMatchObject({status: 'removed', isAutopayMethod: false});
  const stopped = await withSystemDbAccessContext(() => db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.kind, 'autopay_stopped')));
  expect(stopped).toHaveLength(1);
  const stoppedContent = stopped[0]!.rendered as {html: string; text: string};
  for (const body of [stoppedContent.html, stoppedContent.text]) {
    expect(body).toContain(f.invoice.invoiceNumber); expect(body).toContain(second.invoice.invoiceNumber);
    // Both debits are processing when Stop runs: they complete, they are not cancelled (spec 6.6).
    expect(body).toContain('is already processing and can'); expect(body).toContain('receipt');
    expect(body).not.toContain('is being cancelled');
    // D-19: the announced charge that was simply cancelled is named; in-flight ones are not told "will not happen".
    expect(body).toContain(`Invoice ${idle.invoice.invoiceNumber}: the automatic payment we planned`);
    expect(body).not.toContain(`Invoice ${f.invoice.invoiceNumber}: the automatic payment we planned`);
    expect(body).not.toContain(`Invoice ${second.invoice.invoiceNumber}: the automatic payment we planned`);
  }
  await drainAutopayMethodDetaches(); expect(provider.methodDetach).not.toHaveBeenCalled();
  provider.retrieve.mockImplementation(async id => {
    expect(hasDbAccessContext()).toBe(false);
    return id === firstPi.id ? {...firstPi, status: 'canceled'} : secondPi;
  });
  await reconcilePendingControls();
  expect((await attempts(f.invoice.id))[0]!.state).toBe('canceled');
  expect((await attempts(second.invoice.id))[0]!.state).toBe('processing');
  await drainAutopayMethodDetaches(); expect(provider.methodDetach).not.toHaveBeenCalled();
  secondPi.status = 'succeeded'; secondPi.amount_received = 10000;
  await reconcilePendingControls();
  expect((await attempts(second.invoice.id))[0]!.state).toBe('succeeded');
  expect(await scheduleFor(f)).toMatchObject({state: 'cancelled'});
  expect(await scheduleFor(second)).toMatchObject({state: 'succeeded'});
  await drainAutopayMethodDetaches(); expect(provider.methodDetach).toHaveBeenCalledTimes(1);
  await withSystemDbAccessContext(() => turnOffAutopay(db, f.actor, f.org.id));
  await reconcilePendingControls(); await drainAutopayMethodDetaches();
  expect(provider.methodDetach).toHaveBeenCalledTimes(1);
  const notices = await withSystemDbAccessContext(() => db.select().from(billingNoticeOutbox));
  expect(notices.filter(n => n.kind === 'autopay_stopped')).toHaveLength(1);
  expect(notices.filter(n => n.kind === 'payment_receipt' && n.invoiceId === second.invoice.id)).toHaveLength(1);
});

it('Stop waits for a reservation transaction without blocking its org foreign key', async () => {
  const f = await fixture();
  const locked = barrier(), release = barrier(); let pid = 0;
  const reserving = withSystemDbAccessContext(async () => {
    const [backend] = await db.execute<{pid: number}>(sql`select pg_backend_pid() as pid`); pid = backend!.pid;
    await db.select().from(invoices).where(eq(invoices.id, f.invoice.id)).for('update');
    await db.select().from(orgAutopayEnrollments).where(eq(orgAutopayEnrollments.id, f.enrollment.id)).for('update');
    locked.release(); await release.wait;
    await db.insert(invoiceCollectionAttempts).values({orgId: f.org.id, invoiceId: f.invoice.id, scheduleId: f.schedule.id,
      paymentMethodId: f.method.id, attemptNo: 1, idempotencyKey: `autopay_${f.schedule.id}_1`,
      principalAmount: '100.00', feeAmount: '0.00', currency: 'USD', state: 'reserved', initiatedBy: 'scheduler'});
    await db.update(invoiceAutopaySchedules).set({state: 'collecting', attemptCount: 1}).where(eq(invoiceAutopaySchedules.id, f.schedule.id));
  }).then(() => null, error => error);
  await locked.wait;
  const stopping = withSystemDbAccessContext(() => turnOffAutopay(db, f.actor, f.org.id)).then(() => null, error => error);
  try {await blockedBy(pid);} finally {release.release();}
  expect(await reserving).toBeNull(); expect(await stopping).toBeNull();
  expect(await scheduleFor(f)).toMatchObject({state: 'collecting', stateReason: 'control_pending:stop'});
  expect((await attempts(f.invoice.id))[0]!.state).toBe('reserved');
  expect(provider.methodDetach).not.toHaveBeenCalled();
});

it('Stop includes a schedule-less bank debit in the protected pending notice', async () => {
  const f = await fixture(); const a = await bankSetup(f, 'stop'); serveBank([a]);
  await withSystemDbAccessContext(() => db.delete(invoiceAutopaySchedules).where(eq(invoiceAutopaySchedules.id, f.schedule.id)));
  await collectAfterBankSetup({invoiceId: f.invoice.id, orgId: f.org.id, setupSessionId: a.session.id!});
  expect((await attempts(f.invoice.id))[0]).toMatchObject({scheduleId: null, state: 'processing'});
  provider.methodDetach.mockClear();
  await withSystemDbAccessContext(() => turnOffAutopay(db, f.actor, f.org.id));
  const [notice] = await withSystemDbAccessContext(() => db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.kind, 'autopay_stopped')));
  expect((notice!.rendered as {text: string}).text).toContain(`invoice ${f.invoice.invoiceNumber} is already processing and can`);
  expect((notice!.rendered as {text: string}).text).not.toContain('is being cancelled');
  await drainAutopayMethodDetaches(); expect(provider.methodDetach).not.toHaveBeenCalled();
  expect((await attempts(f.invoice.id))[0]!.state).toBe('processing');
});

async function siblingInvoice(f: Awaited<ReturnType<typeof fixture>>) {
  return withSystemDbAccessContext(async () => {
    const [invoice] = await db.insert(invoices).values({...f.invoice, id: randomUUID(), invoiceNumber: `T-${randomUUID()}`}).returning();
    const [notice] = await db.insert(billingNoticeOutbox).values({...f.notice, id: randomUUID(), invoiceId: invoice!.id, dedupeKey: randomUUID()}).returning();
    const [schedule] = await db.insert(invoiceAutopaySchedules).values({...f.schedule, id: randomUUID(), invoiceId: invoice!.id, noticeOutboxId: notice!.id}).returning();
    return {...f, invoice: invoice!, schedule: schedule!, notice: notice!};
  });
}

it('Stop preserves every terminal schedule while canceling pending and fencing in-flight invoices', async () => {
  const f = await fixture();
  provider.confirm.mockImplementationOnce(async () => {
    currentPi = {...currentPi, status: 'succeeded', amount_received: 10000}; return currentPi;
  });
  await attemptCollection(inputFor(f));
  const skipped = await siblingInvoice(f);
  await withSystemDbAccessContext(() => requestInvoiceControl(db, {invoiceId: skipped.invoice.id, kind: 'skip', actor: f.actor}));
  const history = [f, skipped];
  for (const state of ['failed', 'excluded_by_msp', 'cancelled', 'not_needed'] as const) {
    const sibling = await siblingInvoice(f);
    await withSystemDbAccessContext(() => db.update(invoiceAutopaySchedules)
      .set({state, stateReason: `historical_${state}`}).where(eq(invoiceAutopaySchedules.id, sibling.schedule.id)));
    history.push(sibling);
  }
  const before = await Promise.all(history.map(scheduleFor));
  const pending = await siblingInvoice(f), inFlight = await siblingInvoice(f);
  await attemptCollection(inputFor(inFlight));
  await withSystemDbAccessContext(() => turnOffAutopay(db, f.actor, f.org.id));
  expect(await Promise.all(history.map(scheduleFor))).toEqual(before);
  expect(await scheduleFor(pending)).toMatchObject({state: 'cancelled', stateReason: 'stop', nextAttemptAt: null});
  expect(await scheduleFor(inFlight)).toMatchObject({state: 'collecting', stateReason: 'control_pending:stop'});
  currentPi = {...currentPi, status: 'canceled'};
  await reconcilePendingControls();
  expect(await scheduleFor(inFlight)).toMatchObject({state: 'cancelled'});
  expect(await Promise.all(history.map(scheduleFor))).toEqual(before);
});

import { withClientPaymentAuthority } from './clientPaymentAuthority';
it.each(['skip', 'exclude', 'stop'] as const)('%s refuses valid bank authority that collects without the fence', async kind => {
  const f = await fixture(); const bank = await bankSetup(f, 'fenced'); serveBank([bank]);
  const input = {invoiceId: f.invoice.id, initiatedBy: 'client_on_session' as const};
  // A real setup row, captured method, invoice-bound consent and unconsumed token.
  await withSystemDbAccessContext(async () => {
    if (kind === 'stop') await turnOffAutopay(db, f.actor, f.org.id);
    else await requestInvoiceControl(db, {invoiceId: f.invoice.id, kind, actor: f.actor});
  });
  expect(await withClientPaymentAuthority(bank.authority, () => attemptCollection(input)))
    .toMatchObject({outcome: 'refused', reason: kind === 'stop' ? 'enrollment_inactive' : 'schedule_inactive'});
  expect(await attempts(f.invoice.id)).toHaveLength(0);
  expect(provider.create).not.toHaveBeenCalled(); expect(provider.confirm).not.toHaveBeenCalled();
  // Matched positive control: same setup procedure on an unfenced invoice.
  const control = await fixture(`acct_control_${randomUUID()}`);
  const valid = await bankSetup(control, 'control'); serveBank([valid]);
  expect(await collectAfterBankSetup({invoiceId: control.invoice.id, orgId: control.org.id, setupSessionId: valid.session.id!}))
    .toMatchObject({outcome: 'created'});
  expect(provider.create).toHaveBeenCalledTimes(1); expect(provider.confirm).toHaveBeenCalledTimes(1);
});

it.each(['recovery', 'outcome'] as const)('durable re-notice survives a crash after provider cancellation (%s)', async replay => {
  const f = await fixture();
  const create = provider.create.getMockImplementation()!;
  provider.create.mockImplementationOnce(async (...args) => {
    const pi = await create(...args);
    // Real setup completion replaces the rail after reservation but before confirmation.
    const replacement = await bankSetup(f, 'renotice'); serveBank([replacement]);
    return pi;
  });
  await getTestDb().execute(sql`create function task_l_cancel_crash() returns trigger language plpgsql as $$
    begin if NEW.state = 'canceled' then raise exception 'crash after provider cancellation'; end if; return NEW; end $$`);
  await getTestDb().execute(sql`create trigger task_l_cancel_crash before update on invoice_collection_attempts
    for each row execute function task_l_cancel_crash()`);
  try {
    await expect(attemptCollection(inputFor(f))).rejects.toThrow();
    expect(currentPi.status).toBe('canceled');
    expect((await attempts(f.invoice.id))[0]!.state).toBe('created');
    expect(await scheduleFor(f)).toMatchObject({state: 'collecting', stateReason: 'control_pending:renotice'});
    expect(provider.cancel).toHaveBeenCalledTimes(1);
  } finally {
    await getTestDb().execute(sql`drop trigger task_l_cancel_crash on invoice_collection_attempts`);
    await getTestDb().execute(sql`drop function task_l_cancel_crash()`);
  }
  const [attempt] = await attempts(f.invoice.id);
  if (replay === 'recovery') await resumeCollectionAttempt(attempt!.id);
  else await applyAttemptOutcome(f.partner.id, attempt!.id);
  const schedule = await scheduleFor(f);
  expect(schedule).toMatchObject({state: 'awaiting_notice', stateReason: null, noticeSentAt: null,
    termsSnapshot: expect.objectContaining({methodType: 'us_bank_account', noticeSeq: 2})});
  expect(schedule.noticeOutboxId).not.toBe(f.notice.id);
  await resumeCollectionAttempt(attempt!.id); await applyAttemptOutcome(f.partner.id, attempt!.id);
  expect(await scheduleFor(f)).toEqual(schedule);
  const notices = await withSystemDbAccessContext(() => db.select().from(billingNoticeOutbox)
    .where(eq(billingNoticeOutbox.invoiceId, f.invoice.id)));
  expect(notices.filter(n => n.kind === 'invoice_autopay' && n.seq === 2)).toHaveLength(1);
  expect(provider.confirm).not.toHaveBeenCalled(); expect(provider.cancel).toHaveBeenCalledTimes(1);
  expect(intentsByKey.size).toBe(1);
});

it.each([
  ['USD', '0.01', 1], ['USD', '100.01', 10001], ['USD', '9999999999.99', 999999999999],
  ['JPY', '1.00', 1], ['JPY', '9999999999.00', 9999999999],
] as const)('preserves %s %s through numeric(12,2), provider minor units and settlement', async (currency, amount, minor) => {
  const f = await fixture(undefined,{currency,principal:amount});
  provider.confirm.mockImplementationOnce(async () => {
    currentPi = {...currentPi, status: 'succeeded', amount_received: minor}; return currentPi;
  });
  expect(await attemptCollection(inputFor(f))).toMatchObject({outcome: 'created'});
  expect(provider.create).toHaveBeenCalledWith(expect.objectContaining({amount: minor, currency: currency.toLowerCase()}), expect.anything());
  expect((await attempts(f.invoice.id))[0]).toMatchObject({principalAmount: amount, currency, state: 'succeeded'});
  const [invoice] = await withSystemDbAccessContext(() => db.select().from(invoices).where(eq(invoices.id, f.invoice.id)));
  expect(invoice).toMatchObject({status: 'paid', amountPaid: amount, balance: '0.00'});
  const [payment] = await withSystemDbAccessContext(() => db.select().from(invoicePayments).where(eq(invoicePayments.invoiceId, f.invoice.id)));
  expect(payment!.amount).toBe(amount);
});

it('Postgres refuses a value above the numeric(12,2) maximum without changing the obligation', async () => {
  const f = await fixture();
  await expect(withSystemDbAccessContext(() => db.update(invoices).set({total: '10000000000.00', balance: '10000000000.00'})
    .where(eq(invoices.id, f.invoice.id)))).rejects.toThrow();
  const [invoice] = await withSystemDbAccessContext(() => db.select().from(invoices).where(eq(invoices.id, f.invoice.id)));
  expect(invoice!.balance).toBe('100.00'); expect(provider.create).not.toHaveBeenCalled();
});

import { savePartnerStripeKey } from '../partnerStripe';
import { decryptSecret } from '../secretCrypto';
it('key rotation retains original-account credentials; different-account rotation is refused with unsettled money', async () => {
  const f = await fixture(); const result = await attemptCollection(inputFor(f));
  provider.accountRetrieve.mockImplementation(async () => {
    expect(hasDbAccessContext()).toBe(false);
    return {id: 'acct_autopay_test', country: 'US', default_currency: 'usd'};
  });
  provider.probeUpdate.mockImplementation(async () => {expect(hasDbAccessContext()).toBe(false); return {};});
  provider.eventList.mockResolvedValue({has_more: false, data: []});
  const newKey = ['sk', 'test', 'rotation_fixture_only'].join('_');
  await savePartnerStripeKey({partnerId: f.partner.id, apiKey: newKey, userId: null});
  const [connection] = await withSystemDbAccessContext(() => db.select().from(stripeConnectAccounts).where(eq(stripeConnectAccounts.id, f.connection.id)));
  expect(connection!.stripeAccountId).toBe('acct_autopay_test');
  expect(decryptSecret(connection!.apiKey!)).toBe(newKey);
  const [mapping] = await withSystemDbAccessContext(() => db.select().from(invoiceStripePayments).where(eq(invoiceStripePayments.invoiceId, f.invoice.id)));
  expect(mapping!.revocationCredentialId).toBeTruthy();
  provider.accountRetrieve.mockResolvedValue({id: 'acct_rotated', country: 'US', default_currency: 'usd'});
  await expect(savePartnerStripeKey({partnerId: f.partner.id, apiKey: ['sk', 'test', 'other_account_fixture'].join('_'), userId: null}))
    .rejects.toMatchObject({code: 'STRIPE_ACCOUNT_CHANGE_BLOCKED'});
  expect((await withSystemDbAccessContext(() => db.select().from(stripeConnectAccounts).where(eq(stripeConnectAccounts.id, f.connection.id))))[0])
    .toEqual(connection);
  currentPi = {...currentPi, status: 'succeeded', amount_received: 10000};
  vi.mocked(getPartnerStripeClient).mockClear();
  await applyAttemptOutcome(f.partner.id, result.attemptId!);
  expect(vi.mocked(getPartnerStripeClient)).toHaveBeenCalledWith(f.partner.id, expect.objectContaining({
    reconciliationAccountId: 'acct_autopay_test', archivedCredentialId: mapping!.revocationCredentialId,
  }));
  expect((await attempts(f.invoice.id))[0]!.state).toBe('succeeded');
  expect(provider.create).toHaveBeenCalledTimes(1);
});

it.each(['before_confirm', 'after_confirm', 'after_settlement'] as const)(
  'reconciles real late success versus replacement %s with distinct provider debit accounting', async arrival => {
    const f = await fixture();
    const debits = new Map<string, number>();
    const intent = (id: string) => [...intentsByKey.values()].find(pi => pi.id === id)!;
    const succeed = (id: string) => {
      const pi = intent(id);
      Object.assign(pi, {status: 'succeeded', amount_received: pi.amount, last_payment_error: null});
      debits.set(id, pi.amount); return pi;
    };
    provider.retrieve.mockImplementation(async id => {expect(hasDbAccessContext()).toBe(false); return intent(id);});
    provider.cancel.mockImplementation(async id => {
      expect(hasDbAccessContext()).toBe(false);
      Object.assign(intent(id), {status: 'canceled'}); return intent(id);
    });
    provider.confirm.mockImplementationOnce(async id => {
      expect(hasDbAccessContext()).toBe(false);
      // Age only the attempt timestamp so the real day-3 retry is due; leave
      // all reservation, failure, schedule and ledger transitions to the services.
      await withSystemDbAccessContext(() => db.update(invoiceCollectionAttempts)
        .set({createdAt: new Date(Date.now() - 4 * 86400000)}).where(eq(invoiceCollectionAttempts.stripePaymentIntentId, id)));
      Object.assign(intent(id), {status: 'requires_payment_method', last_payment_error: {code: 'card_declined', decline_code: 'insufficient_funds'}});
      return intent(id);
    });
    const old = await attemptCollection(inputFor(f));
    const oldPi = currentPi.id;
    expect((await attempts(f.invoice.id))[0]).toMatchObject({state: 'failed', failureClass: 'soft'});
    expect(await scheduleFor(f)).toMatchObject({state: 'retry_scheduled'});
    expect(intent(oldPi).status).toBe('canceled'); expect(debits.size).toBe(0);
    expect((await scheduleFor(f)).nextAttemptAt!.getTime()).toBeLessThan(Date.now());
    const entered = barrier(), release = barrier();
    const retrieve = provider.retrieve.getMockImplementation()!;
    if (arrival === 'before_confirm') {
      provider.retrieve.mockImplementation(async (...args) => {
        if (args[0] !== oldPi) {entered.release(); await release.wait;}
        return retrieve(...args);
      });
    }
    provider.confirm.mockImplementation(async id => {
      expect(hasDbAccessContext()).toBe(false);
      if (arrival === 'after_settlement') return succeed(id);
      Object.assign(intent(id), {status: 'processing'}); return intent(id);
    });
    const replacementWork = attemptCollection(inputFor(f));
    if (arrival === 'before_confirm') {
      await Promise.race([entered.wait, replacementWork.then(() => {throw new Error('replacement did not reach confirmation barrier');})]);
      try {
        succeed(oldPi);
        await applyAttemptOutcome(f.partner.id, old.attemptId!);
      } finally {release.release();}
    }
    const replacement = await replacementWork;
    expect(replacement.outcome).toBe(arrival==='before_confirm'?'canceled':'created');
    const replacementAttempt = (await attempts(f.invoice.id)).find(a => a.id === replacement.attemptId)!;
    if (arrival !== 'before_confirm') {
      succeed(oldPi); await applyAttemptOutcome(f.partner.id, old.attemptId!);
      if (arrival === 'after_confirm') {
        // The replacement is still unsettled; verified provider cancellation ends it.
        intent(replacementAttempt.stripePaymentIntentId!).status = 'canceled';
        await resumeCollectionAttempt(replacement.attemptId!);
      }
    }
    await applyAttemptOutcome(f.partner.id, old.attemptId!);
    await applyAttemptOutcome(f.partner.id, replacement.attemptId!);
    expect(intentsByKey.size).toBe(2);
    expect(provider.create).toHaveBeenCalledTimes(2);
    expect(provider.confirm).toHaveBeenCalledTimes(arrival === 'before_confirm' ? 1 : 2);
    const payments = await withSystemDbAccessContext(() => db.select().from(invoicePayments).where(eq(invoicePayments.invoiceId, f.invoice.id)));
    expect(payments).toHaveLength(1); expect(payments[0]!.amount).toBe('100.00');
    const detail = await withDbAccessContext({scope: 'partner', orgId: null, accessibleOrgIds: [f.org.id], accessiblePartnerIds: [f.partner.id]},
      () => getInvoice(f.invoice.id, f.actor));
    if (arrival === 'after_settlement') {
      // An anomalous provider success for a previously verified canceled PI is real
      // extra money, not a second invoice payment; never hide it in a fake single PI.
      expect(debits.size).toBe(2);
      expect([...debits.values()].reduce((sum, amount) => sum + amount, 0)).toBe(20000);
      expect((await attempts(f.invoice.id)).find(a => a.id === old.attemptId)!.state).toBe('unapplied');
      expect(detail.unappliedCount).toBe(1);
      const [mapping] = await withSystemDbAccessContext(() => db.select().from(invoiceStripePayments)
        .where(eq(invoiceStripePayments.stripeObjectId, oldPi)));
      expect(mapping!.invoicePaymentId).toBeNull();
      // Attention survives retries and rollout disablement.
      await withSystemDbAccessContext(() => db.update(partners).set({autopayEnabled: false}).where(eq(partners.id, f.partner.id)));
      await resumeCollectionAttempt(old.attemptId!);
      expect((await attempts(f.invoice.id)).find(a => a.id === old.attemptId)!.state).toBe('unapplied');
    } else {
      expect(debits.size).toBe(1); expect([...debits.values()]).toEqual([10000]);
      expect(detail.unappliedCount).toBe(0);
      expect((await attempts(f.invoice.id)).find(a => a.id === replacement.attemptId)!.state).toBe('canceled');
    }
  });

it.each(['failed', 'skipped_by_client', 'excluded_by_msp', 'cancelled', 'not_needed'] as const)(
  'exclusion preserves terminal %s schedule history', async state => {
    const f = await fixture();
    await withSystemDbAccessContext(() => db.update(invoiceAutopaySchedules).set({state, stateReason: 'historical'})
      .where(eq(invoiceAutopaySchedules.id, f.schedule.id)));
    const before = await scheduleFor(f);
    expect(await withSystemDbAccessContext(() => requestInvoiceControl(db, {invoiceId: f.invoice.id, kind: 'exclude', actor: f.actor})))
      .toMatchObject({status: 'excluded'});
    expect(await scheduleFor(f)).toEqual(before);
  });

it('exclude is refused for a processing bank debit and leaves terminal schedule history untouched', async () => {
  const f = await fixture(); const bank = await bankSetup(f, 'terminal_exclude'); serveBank([bank]);
  await withSystemDbAccessContext(() => db.update(invoiceAutopaySchedules).set({state: 'not_needed', stateReason: 'historical'})
    .where(eq(invoiceAutopaySchedules.id, f.schedule.id)));
  await collectAfterBankSetup({invoiceId: f.invoice.id, orgId: f.org.id, setupSessionId: bank.session.id!});
  const before = await scheduleFor(f);
  await expect(withSystemDbAccessContext(() => requestInvoiceControl(db, {invoiceId: f.invoice.id, kind: 'exclude', actor: f.actor})))
    .rejects.toMatchObject({status: 409, code: 'COLLECTION_IN_PROGRESS'});
  expect(await scheduleFor(f)).toEqual(before);
  expect((await attempts(f.invoice.id))[0]!.state).toBe('processing');
  const [invoice] = await withSystemDbAccessContext(() => db.select().from(invoices).where(eq(invoices.id, f.invoice.id)));
  expect(invoice!.autopayExcluded).toBe(false);
});
it.each(['stop'] as const)('%s preserves terminal schedule history even with a live bank reservation', async kind => {
  const f = await fixture(); const bank = await bankSetup(f, 'terminal_control'); serveBank([bank]);
  await withSystemDbAccessContext(() => db.update(invoiceAutopaySchedules).set({state: 'not_needed', stateReason: 'historical'})
    .where(eq(invoiceAutopaySchedules.id, f.schedule.id)));
  await collectAfterBankSetup({invoiceId: f.invoice.id, orgId: f.org.id, setupSessionId: bank.session.id!});
  const before = await scheduleFor(f);
  expect(before.state).toBe('not_needed');
  await withSystemDbAccessContext(async () => {
    if (kind === 'stop') await turnOffAutopay(db, f.actor, f.org.id);
    else expect(await requestInvoiceControl(db, {invoiceId: f.invoice.id, kind, actor: f.actor})).toMatchObject({status: 'pending'});
  });
  expect(await scheduleFor(f)).toEqual(before);
  expect((await attempts(f.invoice.id))[0]!.state).toBe('processing');
  currentPi = {...currentPi, status: 'canceled'};
  await reconcilePendingControls();
  expect((await attempts(f.invoice.id))[0]!.state).toBe('canceled');
  expect(await scheduleFor(f)).toEqual(before);
});

it.each(['empty', 'canceled', 'succeeded', 'changed_account', 'missing'] as const)(
  'quarantine recovery uses immutable setup provenance: %s', async mode => {
    const f = await fixture();
    if(mode==='missing')await withSystemDbAccessContext(()=>createUser({partnerId:f.partner.id,withMembership:true}));
    if (mode !== 'missing') await withSystemDbAccessContext(async () => {
      await db.update(orgPaymentMethods).set({ stripeSetupIntentId: 'seti_original' }).where(eq(orgPaymentMethods.id, f.method.id));
      await db.insert(autopaySetupAttempts).values({ orgId: f.org.id, partnerId: f.partner.id,
        enrollmentId: f.enrollment.id, generation: 1, source: 'setup_page', methodType: 'card',
        stripeConnectionId: f.connection.id, stripeAccountId: f.connection.stripeAccountId,
        stripeCustomerId: 'cus_autopay_test', setupIntentId: 'seti_original', consentSnapshot: {}, outcome: 'activated' });
    });
    const normal = provider.create.getMockImplementation()!;
    provider.create.mockImplementationOnce(async (...args) => { await normal(...args); throw new Error('lost'); });
    await expect(attemptCollection({ invoiceId: f.invoice.id, scheduleId: f.schedule.id, initiatedBy: 'scheduler' })).rejects.toThrow('lost');
    const [attempt] = await attempts(f.invoice.id);
    await withSystemDbAccessContext(async () => {
      await db.update(invoiceCollectionAttempts).set({ createdAt: new Date(Date.now() - 25 * 3600000) }).where(eq(invoiceCollectionAttempts.id, attempt!.id));
      if (mode === 'missing') await db.update(orgPaymentMethods).set({stripeSetupIntentId:null}).where(eq(orgPaymentMethods.id,f.method.id));
      if (mode === 'changed_account') await db.update(orgAutopayEnrollments).set({ stripeAccountId: 'acct_replacement' }).where(eq(orgAutopayEnrollments.id, f.enrollment.id));
    });
    currentPi = { ...currentPi, status: mode === 'succeeded' ? 'succeeded' : 'canceled', amount_received: mode === 'succeeded' ? 10000 : 0 };
    provider.search.mockImplementation(async params => {
      expect(hasDbAccessContext()).toBe(false);
      expect(params.query).toBe(`metadata['attempt_id']:'${attempt!.id}'`);
      return { data: ['canceled', 'succeeded'].includes(mode) ? [currentPi] : [], has_more: false };
    });
    vi.mocked(getPartnerStripeClient).mockClear();
    await resumeCollectionAttempt(attempt!.id);
    const [saved] = await attempts(f.invoice.id);
    expect(saved!.state).toBe(mode === 'missing' ? 'reserved' : mode === 'succeeded' ? 'succeeded' : 'canceled');
    expect(provider.create).toHaveBeenCalledTimes(1);
    if (mode === 'missing') {
      expect(provider.search).not.toHaveBeenCalled();
      await resumeCollectionAttempt(attempt!.id);
      const notices=await withSystemDbAccessContext(()=>db.select().from(userNotifications).where(eq(userNotifications.orgId,f.org.id)));
      expect(notices).toHaveLength(1);expect(notices[0]!.message).toContain('reservation is kept');
      // P-17: named by invoice number, never by the raw attempt or invoice id.
      expect(notices[0]!.message).toContain(f.invoice.invoiceNumber!);expect(notices[0]!.message).not.toContain(attempt!.id);
    }
    else {
      expect(provider.search).toHaveBeenCalledOnce();
      expect(getPartnerStripeClient).toHaveBeenCalledWith(f.partner.id, expect.objectContaining({ reconciliationAccountId: f.connection.stripeAccountId }));
    }
  });

it('re-notices with the current saved method, not the issued method snapshot', async () => {
  const f = await fixture();
  await withSystemDbAccessContext(async () => {
    await db.update(orgPaymentMethods).set({cardLast4:'9999'}).where(eq(orgPaymentMethods.id,f.method.id));
    const {renoticeSchedule}=await import('./invoiceControls');
    await renoticeSchedule(db,f.invoice.id);
  });
  expect((await scheduleFor(f)).termsSnapshot).toMatchObject({last4:'9999',noticeSeq:2,methodLabel:'Visa credit card ending in 9999'});
});
it('orphan notice sweep retries missing contacts and canceled notices', async () => {
  const f=await fixture();
  await withSystemDbAccessContext(async()=>{
    await db.update(invoiceAutopaySchedules).set({state:'awaiting_notice',noticeSentAt:null}).where(eq(invoiceAutopaySchedules.id,f.schedule.id));
    await db.update(billingNoticeOutbox).set({status:'cancelled'}).where(eq(billingNoticeOutbox.id,f.notice.id));
    await db.update(organizations).set({billingContact:null}).where(eq(organizations.id,f.org.id));
  });
  const {sweepOrphanAutopayNotices}=await import('./scheduler');
  await sweepOrphanAutopayNotices();
  expect(await scheduleFor(f)).toMatchObject({state:'awaiting_notice',stateReason:'no_billing_contact'});
  await withSystemDbAccessContext(()=>db.update(organizations).set({billingContact:{email:'billing@example.test'}}).where(eq(organizations.id,f.org.id)));
  await sweepOrphanAutopayNotices();
  const saved=await scheduleFor(f);
  expect(saved.state).toBe('awaiting_notice');expect(saved.noticeOutboxId).not.toBe(f.notice.id);
  const [notice]=await withSystemDbAccessContext(()=>db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.id,saved.noticeOutboxId!)));
  expect(notice?.status).toBe('pending');
});
/** The notice was handed to the mail provider (or not: nobody knows) and the worker stopped before it recorded that. */
async function stoppedNotice(leaseEnded: Date) {
  const f=await fixture();
  await withSystemDbAccessContext(async()=>{
    await db.update(invoiceAutopaySchedules).set({state:'awaiting_notice',noticeSentAt:null}).where(eq(invoiceAutopaySchedules.id,f.schedule.id));
    await db.update(billingNoticeOutbox).set({status:'sending',sentAt:null,attempts:1,lastError:'Delivery acknowledgement pending',nextAttemptAt:leaseEnded})
      .where(eq(billingNoticeOutbox.id,f.notice.id));
  });
  return f;
}
it('a payment whose notice worker stopped goes on after the lease, and is charged once', async () => {
  const f=await stoppedNotice(new Date(Date.now()-60_000));
  await deliverPendingFeeNotice(); // one (possibly second) notice mail
  const noticed=await scheduleFor(f);
  expect(noticed).toMatchObject({state:'scheduled',noticeOutboxId:f.notice.id});
  expect(noticed.noticeSentAt).toBeInstanceOf(Date);
  // The lead time runs from this mail, not from the one nobody could confirm.
  expect(await attemptCollection(inputFor(f))).toMatchObject({outcome:'deferred',reason:'notice_lead'});
  expect(provider.create).not.toHaveBeenCalled();
  const aged=new Date(Date.now()-2*86_400_000);
  await withSystemDbAccessContext(async()=>{
    await db.update(billingNoticeOutbox).set({sentAt:aged}).where(eq(billingNoticeOutbox.id,f.notice.id));
    await db.update(invoiceAutopaySchedules).set({noticeSentAt:aged,collectOn:new Date().toISOString().slice(0,10)}).where(eq(invoiceAutopaySchedules.id,f.schedule.id));
  });
  // Two runs at once, a later tick of both jobs, then one more run: one attempt, one provider charge.
  const runs=await Promise.all([attemptCollection(inputFor(f)),attemptCollection(inputFor(f))]);
  expect(runs.filter(r=>r.outcome==='created')).toHaveLength(1);
  registerAutopayNoticeHandlers();
  expect(await dispatchPendingBillingNotices(new Date(Date.now()+3_600_000))).toEqual({sent:0,failed:0});
  await attemptCollection(inputFor(f));
  expect(await attempts(f.invoice.id)).toHaveLength(1);
  expect(provider.create).toHaveBeenCalledTimes(1);
  expect(provider.confirm).toHaveBeenCalledTimes(1);
});
it('a late first worker cannot schedule or charge again after another one took the notice over', async () => {
  const f=await stoppedNotice(new Date(Date.now()-60_000));
  registerAutopayNoticeHandlers();
  let release!:()=>void; const held=new Promise<void>(resolve=>{release=resolve;});
  let started!:()=>void; const running=new Promise<void>(resolve=>{started=resolve;});
  const sendEmail=vi.fn(async()=>{ if(sendEmail.mock.calls.length===1){started();await held;} });
  const mail=vi.spyOn(emailModule,'getEmailService').mockReturnValue({sendEmail} as unknown as NonNullable<ReturnType<typeof emailModule.getEmailService>>);
  try {
    const slow=dispatchPendingBillingNotices();
    await running;
    await withSystemDbAccessContext(()=>db.update(billingNoticeOutbox).set({nextAttemptAt:new Date(Date.now()-1000)}).where(eq(billingNoticeOutbox.id,f.notice.id)));
    expect(await dispatchPendingBillingNotices()).toEqual({sent:1,failed:0});
    const taken=await scheduleFor(f);
    release();
    expect(await slow).toEqual({sent:0,failed:0});
    expect(await scheduleFor(f)).toEqual(taken);
  } finally { mail.mockRestore(); }
});
/** What API v0.134.0 and older select, copied: such a version can run beside this one, or again after a rollback. */
const previousVersion={
  sweepOrphanAutopayNotices:()=>withSystemDbAccessContext(()=>db.select({id:invoiceAutopaySchedules.id}).from(invoiceAutopaySchedules)
    .where(and(eq(invoiceAutopaySchedules.state,'awaiting_notice'),
      sql`NOT EXISTS (SELECT 1 FROM billing_notice_outbox n WHERE n.id=${invoiceAutopaySchedules.noticeOutboxId}
          AND n.status IN ('pending','sending'))`))),
  dispatchPendingBillingNotices:(now:Date)=>withSystemDbAccessContext(()=>db.select({id:billingNoticeOutbox.id}).from(billingNoticeOutbox).where(and(
    inArray(billingNoticeOutbox.status,['pending','sending']),
    sql`NOT (${billingNoticeOutbox.status} = 'sending' AND ${billingNoticeOutbox.sentAt} IS NULL AND ${billingNoticeOutbox.lastError} IS NOT DISTINCT FROM ${'Delivery acknowledgement pending'})`,
    or(isNull(billingNoticeOutbox.nextAttemptAt),lte(billingNoticeOutbox.nextAttemptAt,now)))))
};
const noticeFor=(id:string)=>withSystemDbAccessContext(async()=>(await db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.id,id)))[0]!);
/** A stopped notice older than the takeover limit, after the pass that puts its payment on hold. */
async function heldPayment() {
  const f=await stoppedNotice(new Date(Date.now()-25*3_600_000));
  const staff=await createUser({partnerId:f.partner.id,withMembership:true});
  registerAutopayNoticeHandlers();
  const sendEmail=vi.fn();
  const mail=vi.spyOn(emailModule,'getEmailService').mockReturnValue({sendEmail} as unknown as NonNullable<ReturnType<typeof emailModule.getEmailService>>);
  const {sweepOrphanAutopayNotices}=await import('./scheduler');
  try {
    expect(await dispatchPendingBillingNotices()).toEqual({sent:0,failed:1});
    // The orphan pass re-plans a payment whose notice is gone. It must leave this one to a person.
    await sweepOrphanAutopayNotices();
    // Held once: a later pass has nothing to do and nothing to report.
    expect(await dispatchPendingBillingNotices(new Date(Date.now()+48*3_600_000))).toEqual({sent:0,failed:0});
    expect(sendEmail).not.toHaveBeenCalled();
  } finally { mail.mockRestore(); }
  return {...f,staff};
}
it('a payment whose notice was stopped for more than 24 hours is held for staff: no mail, no new notice, no charge', async () => {
  const f=await heldPayment();
  expect(await scheduleFor(f)).toMatchObject({state:'awaiting_notice',stateReason:'delivery_failed',noticeOutboxId:f.notice.id,noticeSentAt:null});
  await runAutopayCollection();
  expect(provider.create).not.toHaveBeenCalled();
  const told=await withSystemDbAccessContext(()=>db.select().from(userNotifications).where(eq(userNotifications.userId,f.staff.id)));
  expect(told).toHaveLength(1);
  expect(told[0]).toMatchObject({link:`/billing/invoices/${f.invoice.id}`,priority:'high'});
  // Exclude, then include: the way for staff to start it again with a fresh notice.
  const {setInvoiceAutopayExcluded}=await import('./invoiceControls');
  await withSystemDbAccessContext(()=>setInvoiceAutopayExcluded(db,f.invoice.id,true,f.actor));
  await withSystemDbAccessContext(()=>setInvoiceAutopayExcluded(db,f.invoice.id,false,f.actor));
  const again=await scheduleFor(f);
  expect(again).toMatchObject({state:'awaiting_notice',stateReason:null});
  expect(again.noticeOutboxId).not.toBe(f.notice.id);
  // Nothing waits for the old notice any more, so the next pass closes it. The new one goes out once.
  await deliverPendingFeeNotice();
  expect(await noticeFor(f.notice.id)).toMatchObject({status:'cancelled',sentAt:null});
  expect(await scheduleFor(f)).toMatchObject({state:'scheduled',noticeOutboxId:again.noticeOutboxId});
});
it('the previous version leaves a held payment alone as well', async () => {
  const f=await heldPayment();
  expect((await previousVersion.sweepOrphanAutopayNotices()).map(r=>r.id)).not.toContain(f.schedule.id);
  expect((await previousVersion.dispatchPendingBillingNotices(new Date(Date.now()+48*3_600_000))).map(r=>r.id)).not.toContain(f.notice.id);
  expect(await noticeFor(f.notice.id)).toMatchObject({status:'sending',lastError:'Delivery acknowledgement pending'});
});
it('staff can still email the invoice of a held payment, and see that it needs attention', async () => {
  const f=await heldPayment();
  const {listAutopayEnrollments}=await import('./enrollmentViews');
  const {getCustomerInvoiceAutopay}=await import('./customerInvoiceStatus');
  const {sendInvoiceEmail}=await import('../invoicePdf');
  await withSystemDbAccessContext(()=>db.update(billingNoticeOutbox).set({rendered:{...f.notice.rendered as object,
    frozen:{enqueuedAt:new Date(Date.now()-26*3_600_000).toISOString()}}}).where(eq(billingNoticeOutbox.id,f.notice.id)));
  const [listed]=await listAutopayEnrollments(f.actor,f.org.id);
  expect(listed!.awaitingNotice).toMatchObject({count:1,reason:'delivery_failed',invoiceId:f.invoice.id});
  // The client is not promised an automatic payment that waits for staff.
  const client=await withSystemDbAccessContext(()=>getCustomerInvoiceAutopay(db,{invoiceId:f.invoice.id,orgId:f.org.id}));
  expect(client.status).toMatchObject({state:'delayed',reason:'on_hold',canPayNow:true});
  const sendEmail=vi.fn();
  const mail=vi.spyOn(emailModule,'getEmailService').mockReturnValue({sendEmail} as unknown as NonNullable<ReturnType<typeof emailModule.getEmailService>>);
  try {
    const sent=await withSystemDbAccessContext(()=>sendInvoiceEmail(f.invoice.id,f.actor,{includePdf:false}));
    expect(sent).toMatchObject({emailed:true,recipients:['billing@example.test']});
    expect(sendEmail).toHaveBeenCalledTimes(1);
  } finally { mail.mockRestore(); }
});
it.each(['paid','void'] as const)('closes a live schedule for an externally %s invoice', async status=>{
  const f=await fixture();
  await withSystemDbAccessContext(()=>db.update(invoices).set({status}).where(eq(invoices.id,f.invoice.id)));
  await runAutopayCollection();
  expect(await scheduleFor(f)).toMatchObject({state:'not_needed',stateReason:status==='paid'?'invoice_settled':'invoice_voided'});
});

it.each(['expired','revoked','consumed','valid'] as const)('bank reservation token consume predicate: %s',async mode=>{
 const f=await fixture(), bank=await bankSetup(f,mode);serveBank([bank]);
 if(mode!=='valid')await withSystemDbAccessContext(()=>db.update(billingLinkTokens).set(mode==='expired'?{expiresAt:new Date(0)}:mode==='revoked'?{revokedAt:new Date()}:{consumedAt:new Date()}).where(eq(billingLinkTokens.id,bank.token.id)));
 const result=await withClientPaymentAuthority(bank.authority,()=>attemptCollection({invoiceId:f.invoice.id,initiatedBy:'client_on_session'}));
 if(mode==='valid'){expect(result.outcome).toBe('created');expect(provider.create).toHaveBeenCalledOnce();}
 else {expect(result).toMatchObject({outcome:'refused',reason:'client_authorization_used'});expect(await attempts(f.invoice.id)).toEqual([]);expect(provider.create).not.toHaveBeenCalled();}
});
it('bank consent amounts are immutable in the database (23514)',async()=>{
 const f=await fixture(), bank=await bankSetup(f,'immutable');
 const consent=bank.setup.consentSnapshot as Record<string,unknown>;
 try {
   await withSystemDbAccessContext(()=>db.update(autopaySetupAttempts).set({consentSnapshot:{...consent,bankPayment:{...consent.bankPayment as object,principal:'999.00'}}}).where(eq(autopaySetupAttempts.id,bank.setup.id)));
   throw new Error('Consent mutation unexpectedly succeeded');
 }catch(error){expect((error as {cause?:{code?:string};code?:string}).cause?.code ?? (error as {code?:string}).code).toBe('23514');}
});

import * as linkTokensModule from './linkTokens';
import { getConfirmPaymentView, confirmInvoicePayment } from './confirmPayment';
it.each(['newer','attemptCount','generation','expired','revoked','consumed','valid'] as const)(
 'real confirm-token binding and consume race: %s',async mode=>{
 const f=await fixture();
 // Real off-session 3DS: Stripe answers confirm with a 402 and leaves the PI in requires_payment_method.
 provider.confirm.mockImplementationOnce(async()=>{
  currentPi={...currentPi,status:'requires_payment_method',last_payment_error:{type:'card_error',code:'authentication_required',decline_code:'authentication_required'}};
  throw Object.assign(new Error('This payment requires authentication.'),{type:'StripeCardError',statusCode:402,code:'authentication_required',payment_intent:currentPi});
 });
 const result=await attemptCollection(inputFor(f));
 const [attempt]=await attempts(f.invoice.id);
 const token=await withSystemDbAccessContext(async()=>{
   const token=await mintBillingLinkToken(db,{orgId:f.org.id,invoiceId:f.invoice.id,enrollmentId:f.enrollment.id,generation:1,purpose:'confirm_payment',ttlDays:14});
   await db.insert(billingNoticeOutbox).values({orgId:f.org.id,invoiceId:f.invoice.id,kind:'payment_failed',seq:2,dedupeKey:`confirm-test:${token.id}`,toEmail:'billing@example.test',rendered:{subject:'Confirm',html:'Confirm',text:'Confirm',frozen:{attemptId:attempt!.id,tokenId:token.id,variant:'confirm'}}});
   if(mode==='newer')await db.insert(invoiceCollectionAttempts).values({orgId:f.org.id,invoiceId:f.invoice.id,scheduleId:f.schedule.id,paymentMethodId:f.method.id,attemptNo:2,principalAmount:'100.00',feeAmount:'0.00',currency:'USD',idempotencyKey:`newer:${token.id}`,state:'failed',initiatedBy:'scheduler'});
   if(mode==='attemptCount'||mode==='generation')await db.update(invoiceAutopaySchedules).set(mode==='attemptCount'?{attemptCount:2}:{enrollmentGeneration:2}).where(eq(invoiceAutopaySchedules.id,f.schedule.id));
   return token;
 });
 if(['newer','attemptCount','generation'].includes(mode)){
  await expect(getConfirmPaymentView(token.token)).rejects.toMatchObject({status:404});expect(provider.cancel).not.toHaveBeenCalled();return;
 }
 expect(await getConfirmPaymentView(token.token)).toMatchObject({state:'requires_action'});
 const original=linkTokensModule.resolveBillingLinkToken;let calls=0;
 const spy=vi.spyOn(linkTokensModule,'resolveBillingLinkToken').mockImplementation(async(...args)=>{
   const link=await original(...args);calls++;
   // Race after the locked resolution but before consume: the real UPDATE must reject.
   if(calls===2&&mode!=='valid')await db.update(billingLinkTokens).set(mode==='expired'?{expiresAt:new Date(0)}:mode==='revoked'?{revokedAt:new Date()}:{consumedAt:new Date()}).where(eq(billingLinkTokens.id,token.id));
   return link;
 });
 try{
   if(mode==='valid')expect(await confirmInvoicePayment(token.token)).toMatchObject({url:expect.any(String)});
   else await expect(confirmInvoicePayment(token.token)).rejects.toMatchObject({status:404});
 }finally{spy.mockRestore();}
 expect(result.attemptId).toBe(attempt!.id);expect(provider.cancel).toHaveBeenCalledOnce();
});

it.each(['bank','pay_and_save','ambiguous','credential_missing'] as const)(
  'recovers only proven account provenance: %s',async mode=>{
  const f=await fixture();
  const bank=mode==='bank'?await bankSetup(f,'quarantine'):null;
  if(bank)serveBank([bank]);
  if(mode==='pay_and_save') {
    const setup=await withSystemDbAccessContext(async()=>{
      await db.update(orgPaymentMethods).set({stripeSetupIntentId:null}).where(eq(orgPaymentMethods.id,f.method.id));
      const [setup]=await db.insert(autopaySetupAttempts).values({orgId:f.org.id,partnerId:f.partner.id,enrollmentId:f.enrollment.id,
        generation:1,source:'pay_and_save',methodType:'card',stripeConnectionId:f.connection.id,stripeAccountId:f.connection.stripeAccountId,
        stripeCustomerId:'cus_autopay_test',paymentIntentId:'pi_saved_card',checkoutSessionId:'cs_saved_card',consentSnapshot:{},outcome:'activated'}).returning();
      return setup!;
    });
    provider.retrieve.mockImplementation(async id=>{
      expect(hasDbAccessContext()).toBe(false);
      return id==='pi_saved_card'?{id,status:'succeeded',payment_method:f.method.stripePaymentMethodId,
        customer:'cus_autopay_test',metadata:{autopay_setup_attempt_id:setup.id}}:currentPi;
    });
  }
  const normal=provider.create.getMockImplementation()!;
  provider.create.mockImplementationOnce(async(...args)=>{await normal(...args);throw new Error('lost');});
  const start=()=>bank?withClientPaymentAuthority(bank.authority,()=>attemptCollection({invoiceId:f.invoice.id,initiatedBy:'client_on_session'})):attemptCollection(inputFor(f));
  await expect(start()).rejects.toThrow('lost');
  const [attempt]=await attempts(f.invoice.id);
  await withSystemDbAccessContext(async()=>{
    await db.update(invoiceCollectionAttempts).set({createdAt:new Date(Date.now()-25*3600000)}).where(eq(invoiceCollectionAttempts.id,attempt!.id));
    await db.update(orgAutopayEnrollments).set({stripeAccountId:'acct_new'}).where(eq(orgAutopayEnrollments.id,f.enrollment.id));
    if(mode==='ambiguous')await db.insert(autopaySetupAttempts).values({orgId:f.org.id,partnerId:f.partner.id,enrollmentId:f.enrollment.id,
      generation:1,source:'setup_page',methodType:'card',stripeConnectionId:f.connection.id,stripeAccountId:'acct_ambiguous',
      stripeCustomerId:'cus_other',setupIntentId:'seti_fixture',consentSnapshot:{},outcome:'activated'});
  });
  if(mode==='credential_missing')vi.mocked(getPartnerStripeClient).mockRejectedValueOnce(new Error('Original credential unavailable'));
  provider.search.mockImplementation(async()=>{expect(hasDbAccessContext()).toBe(false);return {data:[],has_more:false};});
  await resumeCollectionAttempt(attempt!.id);
  const [saved]=await attempts(f.invoice.id);
  expect(saved!.state).toBe(mode==='ambiguous'||mode==='credential_missing'?'reserved':'canceled');
  if(mode==='ambiguous'||mode==='credential_missing')expect(provider.search).not.toHaveBeenCalled();
  else expect(provider.search).toHaveBeenCalledOnce();
  expect(provider.create).toHaveBeenCalledOnce();
});

it.each(['cancelled','missing'] as const)('Send does not claim a %s notice was queued',async mode=>{
 const f=await fixture();
 await withSystemDbAccessContext(async()=>{
   await db.update(invoiceAutopaySchedules).set({state:'awaiting_notice',noticeOutboxId:mode==='missing'?null:f.notice.id}).where(eq(invoiceAutopaySchedules.id,f.schedule.id));
   await db.update(billingNoticeOutbox).set({status:'cancelled'}).where(eq(billingNoticeOutbox.id,f.notice.id));
 });
 const {sendInvoiceEmail}=await import('../invoicePdf');
 expect(await withSystemDbAccessContext(()=>sendInvoiceEmail(f.invoice.id,f.actor))).toMatchObject({emailed:false,reason:'send_failed'});
});

// Lab regression: provider/configuration outages leave collectible work for a later tick.
it.each(['charging_disabled','stripe_unavailable'] as const)('resumes a real due schedule after %s clears',async reason=>{
 const f=await fixture();const now=new Date();
 await withSystemDbAccessContext(async()=>{
  if(reason==='charging_disabled')await db.update(partners).set({autopayEnabled:false}).where(eq(partners.id,f.partner.id));
  else await db.update(stripeConnectAccounts).set({autopayMissingPermissions:['payment_intents.write']}).where(eq(stripeConnectAccounts.id,f.connection.id));
 });
 await runAutopayCollection(now);
 expect(await scheduleFor(f)).toMatchObject({state:'scheduled',stateReason:reason,nextAttemptAt:new Date(now.getTime()+86_400_000)});
 expect(await attempts(f.invoice.id)).toEqual([]);expect(provider.create).not.toHaveBeenCalled();
 await withSystemDbAccessContext(async()=>{
  await db.update(partners).set({autopayEnabled:true}).where(eq(partners.id,f.partner.id));
  await db.update(stripeConnectAccounts).set({autopayMissingPermissions:[]}).where(eq(stripeConnectAccounts.id,f.connection.id));
 });
 await runAutopayCollection(new Date(now.getTime()+86_400_000));
 expect((await attempts(f.invoice.id))[0]?.state).toBe('processing');expect(provider.create).toHaveBeenCalledOnce();
});
it.each([
 ['America/Los_Angeles',0],['UTC',1],['Pacific/Auckland',1],['Mars/Olympus',1],
] as const)('charges on the announced day of the partner, never the evening before: %s',async(timezone,early)=>{
 const f=await fixture();const day=f.schedule.collectOn!;
 await withSystemDbAccessContext(()=>db.update(partners).set({timezone}).where(eq(partners.id,f.partner.id)));
 // 01:26 UTC is still the evening before in Los Angeles; 08:26 UTC is that day there too.
 expect(await runAutopayCollection(new Date(`${day}T01:26:00Z`))).toMatchObject({attempted:early});
 expect(await attempts(f.invoice.id)).toHaveLength(early);
 await runAutopayCollection(new Date(`${day}T08:26:00Z`));
 expect(await attempts(f.invoice.id)).toHaveLength(1);
 expect(provider.create).toHaveBeenCalledOnce();
});
const moveZone=(f:Awaited<ReturnType<typeof fixture>>,timezone:string)=>withSystemDbAccessContext(()=>
 db.update(partners).set({timezone}).where(eq(partners.id,f.partner.id)));
const dayAfter=(day:string,days:number)=>new Date(Date.parse(`${day}T00:00:00Z`)+days*86_400_000).toISOString().slice(0,10);
it('a late charge is not held back by the evening rule',async()=>{
 const f=await fixture();await moveZone(f,'America/Los_Angeles');
 // The runs of the announced day were missed: it is 17:26 or 18:26 on that day there, and already the next day in UTC.
 expect(await runAutopayCollection(new Date(`${dayAfter(f.schedule.collectOn!,1)}T01:26:00Z`))).toMatchObject({attempted:1});
 expect(provider.create).toHaveBeenCalledOnce();
});
it('a due retry is not held back by the evening rule',async()=>{
 const f=await fixture();await moveZone(f,'America/Los_Angeles');
 const today=f.schedule.collectOn!;const firstAt=new Date(`${dayAfter(today,-3)}T00:00:00Z`);
 await withSystemDbAccessContext(async()=>{
  await db.insert(invoiceCollectionAttempts).values({orgId:f.org.id,invoiceId:f.invoice.id,scheduleId:f.schedule.id,paymentMethodId:f.method.id,
   attemptNo:1,principalAmount:'100.00',feeAmount:'0.00',currency:'USD',idempotencyKey:`retry-${randomUUID()}`,state:'failed',
   failureClass:'soft',failureCode:'card_declined',initiatedBy:'scheduler',createdAt:firstAt,updatedAt:firstAt});
  await db.update(invoiceAutopaySchedules).set({state:'retry_scheduled',stateReason:'soft',attemptCount:1,
   collectOn:dayAfter(today,-3),nextAttemptAt:new Date(`${today}T00:00:00Z`)}).where(eq(invoiceAutopaySchedules.id,f.schedule.id));
 });
 expect(await runAutopayCollection(new Date(`${today}T01:26:00Z`))).toMatchObject({attempted:1});
 expect(await attempts(f.invoice.id)).toHaveLength(2);
 expect(provider.create).toHaveBeenCalledOnce();
});
it('a time zone changed between the notice and the charge: charged once, not early',async()=>{
 const west=await fixture();const day=west.schedule.collectOn!;
 await moveZone(west,'America/Los_Angeles'); // was UTC when the notice went out
 expect(await runAutopayCollection(new Date(`${day}T01:26:00Z`))).toMatchObject({attempted:0});
 expect(await runAutopayCollection(new Date(`${day}T08:26:00Z`))).toMatchObject({attempted:1});
 await moveZone(west,'Pacific/Auckland');
 await runAutopayCollection(new Date(`${dayAfter(day,1)}T01:26:00Z`));
 expect(await attempts(west.invoice.id)).toHaveLength(1);
 expect(provider.create).toHaveBeenCalledOnce();
});
it('a time zone moved ahead of UTC after the notice does not bring the charge forward',async()=>{
 const east=await fixture();const day=east.schedule.collectOn!;
 await moveZone(east,'Pacific/Auckland');
 expect(await runAutopayCollection(new Date(`${dayAfter(day,-1)}T20:26:00Z`))).toMatchObject({attempted:0}); // already the day there
 expect(await runAutopayCollection(new Date(`${day}T00:26:00Z`))).toMatchObject({attempted:1});
 await runAutopayCollection(new Date(`${day}T08:26:00Z`));
 expect(await attempts(east.invoice.id)).toHaveLength(1);
});
it('requires a fresh notice when terms changed during a charging deferral',async()=>{
 const f=await fixture();const now=new Date();
 await withSystemDbAccessContext(()=>db.update(partners).set({autopayEnabled:false}).where(eq(partners.id,f.partner.id)));
 await runAutopayCollection(now);
 await withSystemDbAccessContext(async()=>{
  await db.update(partners).set({autopayEnabled:true}).where(eq(partners.id,f.partner.id));
  await db.update(invoiceAutopaySchedules).set({termsSnapshot:{...f.schedule.termsSnapshot as object,cardFeeBps:100}}).where(eq(invoiceAutopaySchedules.id,f.schedule.id));
 });
 await runAutopayCollection(new Date(now.getTime()+86_400_000));
 expect(await scheduleFor(f)).toMatchObject({state:'awaiting_notice',noticeSentAt:null});
 expect(await attempts(f.invoice.id)).toEqual([]);expect(provider.create).not.toHaveBeenCalled();
});

it('dedupes charging-disabled attention across due invoices and daily reruns',async()=>{
 const f=await fixture();const now=new Date();
 const user=await withSystemDbAccessContext(async()=>{
  const user=await createUser({partnerId:f.partner.id,withMembership:true});
  await db.update(partners).set({autopayEnabled:false}).where(eq(partners.id,f.partner.id));
  const [second]=await db.insert(invoices).values({...f.invoice,id:randomUUID(),invoiceNumber:`T-${randomUUID()}`}).returning();
  await db.insert(invoiceAutopaySchedules).values({...f.schedule,id:randomUUID(),invoiceId:second!.id,noticeOutboxId:null});
  return user;
 });
 await runAutopayCollection(now);await runAutopayCollection(now);
 const notices=()=>withSystemDbAccessContext(()=>db.select().from(userNotifications).where(eq(userNotifications.userId,user.id)));
 expect(await notices()).toHaveLength(1);
 expect((await notices())[0]?.dedupeKey).toBe(`autopay:charging_disabled:${f.partner.id}:${now.toISOString().slice(0,10)}:${user.id}`);
 await runAutopayCollection(new Date(now.getTime()+86_400_000));
 expect(await notices()).toHaveLength(2);expect(provider.create).not.toHaveBeenCalled();
});


// Fee cases seed the delivered terms at creation; sent notices are never rewritten.
it.each([
  ['credit','NY','3.00',10300],['debit','NY','0.00',10000],
  ['credit','CA','0.00',10000],['credit','CO','2.00',10200],
] as const)('reserves current %s/%s fee %s and sends only principal plus fee', async (funding, region, fee, gross) => {
  const f = await fixture(undefined, {funding, region, fee, cardFeeBps:300});
  provider.methodRetrieve.mockImplementation(async id => {
    expect(hasDbAccessContext()).toBe(false);
    return {id, customer:'cus_autopay_test', type:'card',
      card:{brand:'visa', funding, wallet:null, networks:{available:['visa'], preferred:null}}};
  });
  expect((await attemptCollection(inputFor(f))).outcome).toBe('created');
  expect((await attempts(f.invoice.id))[0]).toMatchObject({principalAmount:'100.00', feeAmount:fee});
  expect(provider.create).toHaveBeenCalledWith(expect.objectContaining({amount:gross}),expect.anything());
});
it.each(['unchanged', 'card metadata absent', 'ach lowered'] as const)(
  'bank capture with inherited card 300 bps and accepted ACH 2.50: %s', async change => {
    const f = await fixture(undefined, { cardFeeBps: 300 });
    await withSystemDbAccessContext(() => db.update(billingPaymentSettings).set({ achFeeAmount: '2.50' })
      .where(eq(billingPaymentSettings.partnerId, f.partner.id)));
    const bank = await bankSetup(f, 'rail-fee', undefined, '2.50'); serveBank([bank]);
    const create = provider.create.getMockImplementation()!;
    provider.create.mockImplementationOnce(async (...args) => {
      const remote = await create(...args);
      if (change === 'card metadata absent') delete remote.metadata.authority_card_fee_bps;
      if (change === 'ach lowered') await withSystemDbAccessContext(() => db.update(billingPaymentSettings)
        .set({ achFeeAmount: '2.00' }).where(eq(billingPaymentSettings.partnerId, f.partner.id)));
      return remote;
    });
    const result = await collectAfterBankSetup({ invoiceId: f.invoice.id, orgId: f.org.id,
      setupSessionId: bank.session.id! });
    expect(provider.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 10250,
      metadata: expect.objectContaining({ authority_ach_fee: '2.50' }) }), expect.anything());
    const [saved] = await attempts(f.invoice.id);
    expect(saved).toMatchObject({ scheduleId: null, principalAmount: '100.00', feeAmount: '2.50' });
    if (change === 'ach lowered') {
      expect(result.outcome).toBe('canceled');
      expect(saved!.state).toBe('canceled');
      expect(provider.confirm).not.toHaveBeenCalled();
      expect(provider.cancel).toHaveBeenCalledOnce();
    } else {
      expect(result.outcome).toBe('created');
      expect(saved!.state).toBe('processing');
      expect(provider.confirm).toHaveBeenCalledOnce();
      expect(provider.cancel).not.toHaveBeenCalled();
    }
  });
// #7896: an ACH fee cut cancels the on-session attempt before any provider confirm. The
// client re-authorizes the new total with a fresh bank setup; the old authority stays spent.
it.each(['none', 'not_needed', 'scheduled'] as const)(
  'fee cut mid bank-pay: re-authorizing the new total collects it, the old authority never confirms (schedule=%s)', async shape => {
    const f = await fixture(undefined, { cardFeeBps: 300 });
    await withSystemDbAccessContext(async () => {
      await db.update(billingPaymentSettings).set({ achFeeAmount: '2.50' }).where(eq(billingPaymentSettings.partnerId, f.partner.id));
      // An invoice issued before the client enrolled has an ineligible, terminal schedule.
      if (shape === 'not_needed') await db.update(invoiceAutopaySchedules).set({ state: 'not_needed', eligible: false,
        ineligibleReason: 'enrolled_after_issue', stateReason: 'enrolled_after_issue' }).where(eq(invoiceAutopaySchedules.id, f.schedule.id));
      if (shape === 'none') await db.delete(invoiceAutopaySchedules).where(eq(invoiceAutopaySchedules.id, f.schedule.id));
    });
    const a = await bankSetup(f, 'feecut', undefined, '2.50');
    const create = provider.create.getMockImplementation()!;
    provider.create.mockImplementationOnce(async (...args) => {
      const remote = await create(...args);
      await withSystemDbAccessContext(() => db.update(billingPaymentSettings).set({ achFeeAmount: '2.00' })
        .where(eq(billingPaymentSettings.partnerId, f.partner.id)));
      return remote;
    });
    // Stripe's view of the hosted setup B that the re-authorization creates.
    const setupB = { id: 'cs_bank_reauth', setup_intent: 'seti_bank_reauth' };
    const liveB = { id: 'pm_bank_reauth', type: 'us_bank_account', customer: 'cus_autopay_test',
      us_bank_account: { account_holder_type: 'company', bank_name: 'Test bank', last4: '6789' } };
    provider.sessionCreate.mockImplementation(async () => {
      expect(hasDbAccessContext()).toBe(false);
      return { ...setupB, url: 'https://checkout.stripe.com/c/setup/reauth' };
    });
    const sentB = () => provider.sessionCreate.mock.calls[0]![0];
    provider.sessionRetrieve.mockImplementation(async id => id === a.session.id ? a.session
      : { ...setupB, mode: 'setup', status: 'complete', customer: 'cus_autopay_test', metadata: sentB().metadata });
    provider.setupRetrieve.mockImplementation(async id => id === a.intent.id ? a.intent
      : { id: setupB.setup_intent, status: 'succeeded', customer: 'cus_autopay_test', payment_method: liveB.id,
        mandate: 'mandate_reauth', metadata: sentB().setup_intent_data.metadata });
    provider.methodRetrieve.mockImplementation(async id => id === a.liveMethod.id ? a.liveMethod : liveB);
    provider.mandateRetrieve.mockImplementation(async id => ({ id, status: 'active',
      payment_method: id === 'mandate_reauth' ? liveB.id : a.liveMethod.id }));
    const collect = (setupSessionId: string) => collectAfterBankSetup({ invoiceId: f.invoice.id, orgId: f.org.id, setupSessionId });

    // The cut lands after reservation: the attempt is canceled before any confirm.
    expect(await collect(a.session.id!)).toMatchObject({ outcome: 'canceled' });
    expect(provider.confirm).not.toHaveBeenCalled();
    // The spent authority A can never be replayed into a provider confirm. Since 2a item E
    // a consumed authority is a structured refusal the page can act on, not a bare 409.
    expect(await collect(a.session.id!)).toEqual({ attemptId: null, outcome: 'refused', reason: 'bank_authorization_used' });
    expect(provider.confirm).not.toHaveBeenCalled();
    await withSystemDbAccessContext(() => db.update(billingLinkTokens).set({ consumedAt: null }).where(eq(billingLinkTokens.id, a.token.id)));
    // Its accepted fee (2.50) no longer matches the current one (2.00), so it is refused for
    // the changed terms before the used-authority check; either way nothing is confirmed (B1-1).
    expect(await collect(a.session.id!)).toMatchObject({ outcome: 'refused', reason: 'client_authorization_required' });
    expect(provider.confirm).not.toHaveBeenCalled();
    // A client attempt has no notice to redo: a terminal schedule keeps its history and is not
    // left with a pending re-notice marker that would cancel every later confirm on the invoice.
    const [schedule] = await withSystemDbAccessContext(() => db.select().from(invoiceAutopaySchedules)
      .where(eq(invoiceAutopaySchedules.invoiceId, f.invoice.id)));
    if (shape === 'none') expect(schedule).toBeUndefined();
    if (shape === 'not_needed') expect(schedule).toMatchObject({ state: 'not_needed', stateReason: 'enrolled_after_issue' });
    // A live schedule is re-noticed with the new method and fee, as before.
    if (shape === 'scheduled') expect(schedule).toMatchObject({ state: 'awaiting_notice' });
    expect(schedule?.stateReason).not.toBe('control_pending:renotice');

    // The invoice offers the new total and accepts a fresh authorization for it.
    const offer = await getBankAutopayOffer(f.invoice.id, f.org.id);
    expect(offer).toMatchObject({ available: true, principal: '100.00', fee: '2.00', methodStatus: 'active' });
    expect(offer!.consentText).toContain('plus a $2.00 processing fee ($102.00 in total)');
    await expect(startInvoiceBankSetup({ invoiceId: f.invoice.id, orgId: f.org.id, returnTo: 'public', ip: null, userAgent: null,
      terms: { methodType: 'us_bank_account', phase: 'setup', consentAccepted: true, principal: '100.00', fee: '2.50', currency: 'USD',
        disclosureHash: offer!.disclosureHash } })).rejects.toMatchObject({ status: 409 });
    expect(await startInvoiceBankSetup({ invoiceId: f.invoice.id, orgId: f.org.id, returnTo: 'public', ip: null, userAgent: null,
      terms: { methodType: 'us_bank_account', phase: 'setup', consentAccepted: true, principal: offer!.principal, fee: offer!.fee,
        currency: 'USD', disclosureHash: offer!.disclosureHash } })).toEqual({ url: 'https://checkout.stripe.com/c/setup/reauth' });
    expect(sentB().metadata).toMatchObject({ principal_minor: '10000', fee_minor: '200' });

    // Collecting B charges exactly the newly accepted total, once.
    expect(await collect(setupB.id)).toMatchObject({ outcome: 'created' });
    expect(provider.confirm).toHaveBeenCalledOnce();
    expect(provider.create).toHaveBeenLastCalledWith(expect.objectContaining({ amount: 10200,
      metadata: expect.objectContaining({ authority_ach_fee: '2.00' }) }), expect.anything());
    const rows = await attempts(f.invoice.id);
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.idempotencyKey === `autopay-bankpay:${a.setup.id}`)).toMatchObject({ state: 'canceled', feeAmount: '2.50' });
    const [setup] = await withSystemDbAccessContext(() => db.select().from(autopaySetupAttempts)
      .where(eq(autopaySetupAttempts.checkoutSessionId, setupB.id)));
    expect(rows.find(row => row.idempotencyKey === `autopay-bankpay:${setup!.id}`))
      .toMatchObject({ state: 'processing', principalAmount: '100.00', feeAmount: '2.00' });

    // B is spent by its confirmed debit: a replay, even with its token reset, starts nothing.
    // (Terminal confirmed attempts: 'bank authority remains immutable and consumed after terminal cancellation'.)
    await withSystemDbAccessContext(() => db.update(billingLinkTokens).set({ consumedAt: null }).where(eq(billingLinkTokens.id, setup!.tokenId!)));
    expect(await collect(setupB.id)).toMatchObject({ attemptId: null, outcome: 'deferred', reason: 'collection_in_progress' });
    expect(provider.confirm).toHaveBeenCalledOnce();
    expect(await attempts(f.invoice.id)).toHaveLength(2);
  });
it.each(['2.50', '3.00'])('binds a nonzero bank fee to complete client authorization: %s', async fee => {
  const f = await fixture();
  await withSystemDbAccessContext(async () => {
    const actor = await createUser({partnerId:f.partner.id});
    await db.insert(billingPaymentSettings).values({partnerId:f.partner.id,orgId:null,
      cardFeeBps:0,achFeeAmount:'3.00',feeAttestedBy:actor.id,feeAttestedAt:new Date()});
  });
  const bank = await bankSetup(f, 'fee', undefined, fee); serveBank([bank]);
  const result = await withClientPaymentAuthority(bank.authority,
    () => attemptCollection({invoiceId:f.invoice.id,initiatedBy:'client_on_session'}));
  const [token] = await withSystemDbAccessContext(() => db.select().from(billingLinkTokens).where(eq(billingLinkTokens.id,bank.token.id)));
  if (fee === '2.50') {
    expect(result).toMatchObject({outcome:'refused',reason:'client_authorization_required',attemptId:null});
    expect(await attempts(f.invoice.id)).toHaveLength(0);
    expect(provider.create).not.toHaveBeenCalled();
    expect(token!.consumedAt).toBeNull();
  } else {
    expect(result.outcome).toBe('created');
    expect((await attempts(f.invoice.id))[0]).toMatchObject({principalAmount:'100.00',feeAmount:'3.00',state:'processing'});
    expect(provider.create).toHaveBeenCalledWith(expect.objectContaining({amount:10300}),expect.anything());
    expect(token!.consumedAt).not.toBeNull();
  }
});
it.each([[0,'0.00',10000],[100,'1.00',10100]] as const)(
  'collects at accepted %s bps despite a higher current fee without deferring', async (acceptedBps,fee,gross) => {
    const f = await fixture(undefined,{cardFeeBps:acceptedBps,acceptedBps,fee});
    await withSystemDbAccessContext(() => db.update(billingPaymentSettings).set({cardFeeBps:300}).where(eq(billingPaymentSettings.partnerId,f.partner.id)));
    expect((await attemptCollection(inputFor(f))).outcome).toBe('created');
    expect((await attempts(f.invoice.id))[0]).toMatchObject({feeAmount:fee});
    expect(provider.create).toHaveBeenCalledWith(expect.objectContaining({amount:gross}),expect.anything());
  });
it('refuses scheduled collection without current consent', async () => {
  const f = await fixture(undefined,{consent:'missing'});
  await createUser({partnerId:f.partner.id,withMembership:true});
  for(let n=0;n<2;n++)expect(await attemptCollection(inputFor(f))).toMatchObject({outcome:'refused',reason:'consent_required'});
  const scheduled=await withSystemDbAccessContext(()=>planAutopayForInvoice(db,f.invoice.id,true));
  expect(scheduled).toMatchObject({eligible:false,ineligibleReason:'consent_required'});
  const notices=await withSystemDbAccessContext(()=>db.select().from(userNotifications).where(eq(userNotifications.orgId,f.org.id)));
  expect(notices.filter(n=>n.message?.includes('authorization is missing'))).toHaveLength(1);
  expect(await attempts(f.invoice.id)).toHaveLength(0);
  expect(provider.create).not.toHaveBeenCalled();
});
it('charges zero for malformed accepted fees and deduplicates MSP attention', async () => {
  const f = await fixture(undefined,{cardFeeBps:300,consent:'malformed'});
  expect((await attemptCollection(inputFor(f))).outcome).toBe('created');
  await resumeCollectionAttempt((await attempts(f.invoice.id))[0]!.id);
  expect((await attempts(f.invoice.id))[0]!.feeAmount).toBe('0.00');
  const notices = await withSystemDbAccessContext(() => db.select().from(userNotifications).where(eq(userNotifications.orgId,f.org.id)));
  expect(notices.filter(n => n.message?.includes('fee terms'))).toHaveLength(1);
});
it('requires a corrected notice and fresh lead time after a lawful fee decrease', async () => {
  const f = await fixture(undefined,{cardFeeBps:300,fee:'3.00'});
  await withSystemDbAccessContext(() => db.update(organizations).set({billingAddressRegion:'CO'}).where(eq(organizations.id,f.org.id)));
  expect(await attemptCollection(inputFor(f))).toMatchObject({outcome:'deferred',reason:'renotice_required'});
  expect(await attempts(f.invoice.id)).toHaveLength(0);
  expect(provider.create).not.toHaveBeenCalled();
  const schedule = await scheduleFor(f);
  expect(schedule).toMatchObject({state:'awaiting_notice',noticeSentAt:null,termsSnapshot:{feeAmount:'2.00',noticeSeq:2}});
  const [original] = await withSystemDbAccessContext(() => db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.id,f.notice.id)));
  expect(original!.rendered).toEqual(f.notice.rendered);
  expect(await attemptCollection(inputFor(f))).toMatchObject({outcome:'refused',reason:'schedule_inactive'});
  await deliverPendingFeeNotice();
  expect(await attemptCollection(inputFor(f))).toMatchObject({outcome:'deferred',reason:'notice_lead'});
  const aged = new Date(Date.now()-2*86_400_000);
  await withSystemDbAccessContext(async () => {
    await db.update(invoiceAutopaySchedules).set({noticeSentAt:aged}).where(eq(invoiceAutopaySchedules.id,f.schedule.id));
    await db.update(billingNoticeOutbox).set({sentAt:aged}).where(eq(billingNoticeOutbox.id,schedule.noticeOutboxId!));
  });
  expect((await attemptCollection(inputFor(f))).outcome).toBe('created');
  expect((await attempts(f.invoice.id))[0]!.feeAmount).toBe('2.00');
  expect(provider.create).toHaveBeenCalledWith(expect.objectContaining({amount:10200}),expect.anything());
});

async function appendFeeConsent(f: Awaited<ReturnType<typeof fixture>>, cardFeeBps: number, overrides: Record<string, unknown> = {}) {
  await withSystemDbAccessContext(async () => {
    const [consent] = await db.select().from(orgAutopayConsents).where(eq(orgAutopayConsents.paymentMethodId,f.method.id));
    await db.insert(orgAutopayConsents).values({...consent!,id:randomUUID(),createdAt:new Date(Date.now()+1000),
      feeTerms:{...consent!.feeTerms,cardFeeBps},...overrides});
  });
}
it('uses renewed consent for the same method and generation without altering old consent', async () => {
  const f = await fixture(undefined,{cardFeeBps:300,acceptedBps:0,fee:'3.00'});
  await appendFeeConsent(f,300);
  expect((await attemptCollection(inputFor(f))).outcome).toBe('created');
  expect((await attempts(f.invoice.id))[0]!.feeAmount).toBe('3.00');
  const accepted = await withSystemDbAccessContext(() => db.select().from(orgAutopayConsents).where(eq(orgAutopayConsents.orgId,f.org.id)));
  expect(accepted.map(c => c.feeTerms.cardFeeBps).sort()).toEqual([0,300]);
});
it('ignores fee consent from a different enrollment generation', async () => {
  const f = await fixture(undefined,{cardFeeBps:300,acceptedBps:0});
  await appendFeeConsent(f,300,{generation:2});
  expect((await attemptCollection(inputFor(f))).outcome).toBe('created');
  expect((await attempts(f.invoice.id))[0]!.feeAmount).toBe('0.00');
});
it('rechecks accepted fees after provider create and before confirmation', async () => {
  const f = await fixture(undefined,{cardFeeBps:300,fee:'3.00'});
  const normal = provider.create.getMockImplementation()!;
  provider.create.mockImplementationOnce(async (...args) => {
    const pi = await normal(...args);
    await appendFeeConsent(f,100);
    return pi;
  });
  await attemptCollection(inputFor(f));
  expect(provider.confirm).not.toHaveBeenCalled();
  expect(provider.cancel).toHaveBeenCalledOnce();
  expect((await attempts(f.invoice.id))[0]!.state).toBe('canceled');
});
it.each([[0,'0.00'],[100,'1.00']] as const)('schedules only the accepted %s bps fee', async (acceptedBps,fee) => {
  const f = await fixture(undefined,{cardFeeBps:300,acceptedBps});
  const {planAutopayForInvoice} = await import('./scheduler');
  const scheduled = await withSystemDbAccessContext(() => planAutopayForInvoice(db,f.invoice.id,true));
  expect(scheduled).toMatchObject({eligible:true,termsSnapshot:{feeAmount:fee}});
});
it('evaluates the accepted formula on the actual remaining principal', async () => {
  const f = await fixture(undefined,{cardFeeBps:300,acceptedBps:100,fee:'0.50'});
  await withSystemDbAccessContext(async () => {
    await db.insert(invoicePayments).values({invoiceId:f.invoice.id,orgId:f.org.id,amount:'50.00',method:'cash',receivedAt:f.invoice.issueDate!});
    await db.update(invoices).set({balance:'50.00',amountPaid:'50.00',status:'partially_paid'}).where(eq(invoices.id,f.invoice.id));
  });
  expect((await attemptCollection(inputFor(f))).outcome).toBe('created');
  expect((await attempts(f.invoice.id))[0]).toMatchObject({principalAmount:'50.00',feeAmount:'0.50'});
  expect(provider.create).toHaveBeenCalledWith(expect.objectContaining({amount:5050}),expect.anything());
});

import * as emailModule from '../email';
import {dispatchPendingBillingNotices} from './noticeOutbox';
import {registerAutopayNoticeHandlers} from './chargingNotice';
it('delivers a notice at the lower accepted fee and honors its lead time', async () => {
  const f = await fixture(undefined,{cardFeeBps:300,acceptedBps:100});
  const {planAutopayForInvoice} = await import('./scheduler');
  await withSystemDbAccessContext(() => planAutopayForInvoice(db,f.invoice.id,true));
  await deliverPendingFeeNotice();
  expect(await scheduleFor(f)).toMatchObject({state:'scheduled',termsSnapshot:{feeAmount:'1.00'}});
  expect(await attemptCollection(inputFor(f))).toMatchObject({outcome:'deferred',reason:'notice_lead'});
});
async function deliverPendingFeeNotice() {
  registerAutopayNoticeHandlers();
  const sendEmail = vi.fn(async () => {expect(hasDbAccessContext()).toBe(false);});
  const mail = vi.spyOn(emailModule,'getEmailService').mockReturnValue({sendEmail} as unknown as NonNullable<ReturnType<typeof emailModule.getEmailService>>);
  try {
    expect(await dispatchPendingBillingNotices()).toMatchObject({sent:1,failed:0});
    expect(sendEmail).toHaveBeenCalledOnce();
  } finally { mail.mockRestore(); }
}

async function scheduledBankFee(accepted:string,current:string,noticed=accepted){
  const f=await fixture(undefined,{cardFeeBps:0});
  const bank=await bankSetup(f,'scheduled-fee',undefined,accepted);serveBank([bank]);
  const terms=f.schedule.termsSnapshot as AutopayTerms;
  const rendered=f.notice.rendered as {subject:string;html:string;text:string;frozen:Record<string,unknown>};
  await withSystemDbAccessContext(async()=>{
    await db.update(billingPaymentSettings).set({achFeeAmount:current}).where(eq(billingPaymentSettings.partnerId,f.partner.id));
    await db.update(invoiceAutopaySchedules).set({state:'scheduled',termsSnapshot:{...terms,
      methodType:'us_bank_account',methodId:bank.method.id,accountHolderType:'company',last4:'6789',methodLabel:'Test bank ••6789',
      feeAmount:noticed,feeKind:noticed==='0.00'?'none':'ach_flat',achFeeAmount:accepted},noticeSentAt:f.schedule.noticeSentAt})
      .where(eq(invoiceAutopaySchedules.id,f.schedule.id));
    await db.update(billingNoticeOutbox).set({rendered:{...rendered,
      frozen:{...rendered.frozen,methodType:'us_bank_account',fee:noticed}}}).where(eq(billingNoticeOutbox.id,f.notice.id));
  });
  return {f,bank};
}
it('scheduled ACH charges the lower accepted 2.00 after settings rise to 5.00',async()=>{
  const {f}=await scheduledBankFee('2.00','5.00');
  expect((await attemptCollection(inputFor(f))).outcome).toBe('created');
  expect((await attempts(f.invoice.id))[0]).toMatchObject({feeAmount:'2.00'});
  expect(provider.create).toHaveBeenCalledWith(expect.objectContaining({amount:10200}),expect.anything());
});
it('scheduled ACH requires a new 2.00 notice after a decrease from 5.00',async()=>{
  const {f}=await scheduledBankFee('5.00','2.00');
  expect((await attemptCollection(inputFor(f))).outcome).toBe('deferred');
  expect(await scheduleFor(f)).toMatchObject({state:'awaiting_notice',termsSnapshot:{feeAmount:'2.00'}});
  expect(provider.create).not.toHaveBeenCalled();
});
it.each(['26.00','2.001','02.00','NaN'])('scheduled ACH rejects invalid accepted fee %s with one attention',async bad=>{
  const {f,bank}=await scheduledBankFee('2.00','5.00','0.00');
  await withSystemDbAccessContext(async()=>{
    const [consent]=await db.select().from(orgAutopayConsents).where(eq(orgAutopayConsents.paymentMethodId,bank.method.id));
    await db.insert(orgAutopayConsents).values({...consent!,id:randomUUID(),createdAt:new Date(Date.now()+1000),feeTerms:{...consent!.feeTerms,achFeeAmount:bad}});
  });
  expect((await attemptCollection(inputFor(f))).outcome).toBe('created');
  await resumeCollectionAttempt((await attempts(f.invoice.id))[0]!.id);
  expect((await attempts(f.invoice.id))[0]).toMatchObject({feeAmount:'0.00'});
  const notices=await withSystemDbAccessContext(()=>db.select().from(userNotifications).where(eq(userNotifications.orgId,f.org.id)));
  expect(notices.filter(n=>n.message?.includes('fee terms'))).toHaveLength(1);
});

import {planAutopayForInvoice} from './scheduler';

import { releaseInvoiceConfirmation } from './confirmPayment';
it('invoice page releases an off-session 3DS hold so card pay opens Checkout',async()=>{
 const f=await fixture();
 provider.confirm.mockImplementationOnce(async()=>{
  currentPi={...currentPi,status:'requires_payment_method',last_payment_error:{type:'card_error',code:'authentication_required',decline_code:'authentication_required'}};
  throw Object.assign(new Error('This payment requires authentication.'),{type:'StripeCardError',statusCode:402,code:'authentication_required',payment_intent:currentPi});
 });
 expect(await attemptCollection(inputFor(f))).toMatchObject({outcome:'requires_action'});
 await expect(createInvoicePayLink(f.invoice.id,f.actor)).rejects.toMatchObject({status:409});
 expect(await releaseInvoiceConfirmation({invoiceId:f.invoice.id,orgId:f.org.id})).toEqual({outcome:'released'});
 expect(provider.cancel).toHaveBeenCalledOnce();
 expect((await attempts(f.invoice.id))[0]!.state).toBe('canceled');
 expect(await scheduleFor(f)).toMatchObject({state:'cancelled',stateReason:'provider_canceled'});
 provider.sessionCreate.mockResolvedValue({id:'cs_after_release',url:'https://checkout.stripe.com/c/pay/after-release',payment_intent:null});
 await expect(createInvoicePayLink(f.invoice.id,f.actor)).resolves.toMatchObject({url:'https://checkout.stripe.com/c/pay/after-release'});
 // A second press is a no-op, never a second provider call.
 expect(await releaseInvoiceConfirmation({invoiceId:f.invoice.id,orgId:f.org.id})).toEqual({outcome:'not_needed'});
 expect(provider.cancel).toHaveBeenCalledOnce();
});

async function siblingSchedule(f: Awaited<ReturnType<typeof fixture>>) {
 return withSystemDbAccessContext(async()=>{
  const [invoice]=await db.insert(invoices).values({...f.invoice,id:randomUUID(),invoiceNumber:`T-${randomUUID()}`}).returning();
  const [schedule]=await db.insert(invoiceAutopaySchedules).values({...f.schedule,id:randomUUID(),invoiceId:invoice!.id,noticeOutboxId:null}).returning();
  const [notice]=await db.insert(billingNoticeOutbox).values({...f.notice,id:randomUUID(),invoiceId:invoice!.id,dedupeKey:`${invoice!.id}:invoice_autopay:1`}).returning();
  await db.update(invoiceAutopaySchedules).set({noticeOutboxId:notice!.id}).where(eq(invoiceAutopaySchedules.id,schedule!.id));
  return {invoice:invoice!,schedule:schedule!};
 });
}
it('a sibling due after a hard decline fails once with one update-method notice, then reminders apply',async()=>{
 const f=await fixture();
 provider.confirm.mockImplementationOnce(async()=>{
  currentPi={...currentPi,status:'requires_payment_method',last_payment_error:{type:'card_error',code:'card_declined',decline_code:'stolen_card'}};
  throw Object.assign(new Error('Your card was declined.'),{type:'StripeCardError',statusCode:402,code:'card_declined',decline_code:'stolen_card',payment_intent:currentPi});
 });
 const b=await siblingSchedule(f);
 expect(await attemptCollection(inputFor(f))).toMatchObject({outcome:'failed',failureClass:'hard'});
 const [method]=await withSystemDbAccessContext(()=>db.select().from(orgPaymentMethods).where(eq(orgPaymentMethods.id,f.method.id)));
 expect(method!.status).toBe('unusable');
 const now=new Date();
 for(const day of [0,1]) await runAutopayCollection(new Date(now.getTime()+day*86_400_000));
 const [scheduleB]=await withSystemDbAccessContext(()=>db.select().from(invoiceAutopaySchedules).where(eq(invoiceAutopaySchedules.id,b.schedule.id)));
 expect(scheduleB).toMatchObject({state:'failed',stateReason:'method_not_usable',nextAttemptAt:null});
 const notices=await withSystemDbAccessContext(()=>db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.invoiceId,b.invoice.id)));
 const failed=notices.filter(n=>n.kind==='payment_failed');
 expect(failed).toHaveLength(1);
 expect(failed[0]).toMatchObject({dedupeKey:`${b.invoice.id}:payment_failed:method_not_usable:1`,toEmail:'billing@example.test',
  rendered:expect.objectContaining({frozen:expect.objectContaining({attemptId:null,scheduleId:b.schedule.id,variant:'update'})})});
 expect(await attempts(b.invoice.id)).toEqual([]);expect(provider.create).toHaveBeenCalledOnce();
 const {validatePaymentActionNotice}=await import('./paymentNoticeValidation');
 expect(await withSystemDbAccessContext(()=>validatePaymentActionNotice(db,failed[0]!))).toBeNull();
 // Dispatch for real: the pre-send validator must let the attemptless notice through.
 const sendEmail=vi.fn(async(_message:{to:string;subject:string;text:string;html:string})=>{expect(hasDbAccessContext()).toBe(false);});
 const mail=vi.spyOn(emailModule,'getEmailService').mockReturnValue({sendEmail} as unknown as NonNullable<ReturnType<typeof emailModule.getEmailService>>);
 try { await dispatchPendingBillingNotices(); } finally { mail.mockRestore(); }
 const [sent]=await withSystemDbAccessContext(()=>db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.id,failed[0]!.id)));
 expect(sent).toMatchObject({status:'sent'});expect(sent!.sentAt).toBeInstanceOf(Date);
 const toB=sendEmail.mock.calls.map(([message])=>message).filter(message=>message.subject.includes(b.invoice.invoiceNumber!));
 expect(toB).toHaveLength(1);
 expect(toB[0]).toMatchObject({to:'billing@example.test'});
 // Both links and the note, in the delivered email: pay this invoice first, update second.
 const delivered=toB[0]!;
 expect(delivered.text).toMatch(/Pay invoice: https?:\/\/\S+\/invoice\/\S+/);
 expect(delivered.text).toMatch(/Update payment method: https?:\/\/\S+\/autopay\/\S+/);
 expect(delivered.text).toContain('was not charged automatically');
 expect(delivered.text).toContain('It does not pay this invoice.');
 expect(delivered.html).toContain('It does not pay this invoice.');
});

// The consent said "Only invoices up to X qualify": the effective cap is the lower of
// the current setting and the accepted consent, enforced at planning and before confirm.
async function capFixture(accepted:{enabled:false}|{enabled:true;amount:string;currency:string},current?:string){
 const f=await fixture();
 await withSystemDbAccessContext(async()=>{
  // Consents are append-only: the newest acceptance for the method is authoritative.
  const [prior]=await db.select().from(orgAutopayConsents).where(eq(orgAutopayConsents.orgId,f.org.id));
  const {id:_id,createdAt:_createdAt,...rest}=prior!;
  await db.insert(orgAutopayConsents).values({...rest,scheduleTerms:{offsetDays:0,rule:'later',cap:accepted},createdAt:new Date(Date.now()+60_000)});
  if(current)await db.insert(billingPaymentSettings).values({partnerId:f.partner.id,orgId:null,autopayCapEnabled:true,autopayCapAmount:current,autopayCapCurrency:'USD'});
 });
 return f;
}
it.each([
 ['MSP removed the cap the client accepted',{enabled:true,amount:'50.00',currency:'USD'},undefined,'above_authorized_cap'],
 ['MSP raised the cap above the accepted one',{enabled:true,amount:'50.00',currency:'USD'},'500.00','above_authorized_cap'],
 ['MSP lowered the cap below the accepted one',{enabled:true,amount:'500.00',currency:'USD'},'50.00','over_cap'],
] as const)('planning: %s',async(_case,accepted,current,reason)=>{
 const f=await capFixture(accepted,current);
 const planned=await withSystemDbAccessContext(()=>planAutopayForInvoice(db,f.invoice.id,true));
 expect(planned).toMatchObject({eligible:false,ineligibleReason:reason,state:'not_needed',stateReason:reason});
});
it('planning keeps an invoice within the accepted cap eligible',async()=>{
 const f=await capFixture({enabled:true,amount:'100.00',currency:'USD'});
 expect(await withSystemDbAccessContext(()=>planAutopayForInvoice(db,f.invoice.id,true))).toMatchObject({eligible:true,ineligibleReason:null});
});
// The cap is checked when the charge is reserved, before any PaymentIntent exists: an
// over-cap invoice is refused with nothing created at Stripe, for every caller.
it.each([
 ['scheduler','the accepted cap no longer covers it',{enabled:true,amount:'50.00',currency:'USD'},undefined,'above_authorized_cap'],
 ['msp_charge_now','the accepted cap no longer covers it',{enabled:true,amount:'50.00',currency:'USD'},undefined,'above_authorized_cap'],
 ['scheduler','the MSP lowered its cap below it',{enabled:true,amount:'500.00',currency:'USD'},'50.00','over_cap'],
 ['msp_charge_now','the MSP lowered its cap below it',{enabled:true,amount:'500.00',currency:'USD'},'50.00','over_cap'],
] as const)('%s refuses an already-scheduled invoice before creating a PaymentIntent once %s',async(initiatedBy,_case,accepted,current,reason)=>{
 const f=await capFixture(accepted,current);
 expect(await attemptCollection({...inputFor(f),initiatedBy})).toMatchObject({attemptId:null,outcome:'refused',reason});
 expect(provider.create).not.toHaveBeenCalled();expect(provider.confirm).not.toHaveBeenCalled();expect(provider.cancel).not.toHaveBeenCalled();
 expect(await attempts(f.invoice.id)).toEqual([]);
 expect(await scheduleFor(f)).toMatchObject({state:'cancelled',stateReason:reason,nextAttemptAt:null});
 expect((await outboxFor(f.invoice.id)).filter(n=>n.kind==='payment_reminder').map(n=>n.dedupeKey))
  .toEqual([`invoice:${f.invoice.id}:not_charged:1`]);
});
it('the scheduled run refuses an over-cap invoice without creating a PaymentIntent and tells the client once',async()=>{
 const f=await capFixture({enabled:true,amount:'500.00',currency:'USD'},'50.00');
 await runAutopayCollection();
 await runAutopayCollection(new Date(Date.now()+86_400_000));
 expect(provider.create).not.toHaveBeenCalled();expect(provider.confirm).not.toHaveBeenCalled();
 expect(await attempts(f.invoice.id)).toEqual([]);
 expect(await scheduleFor(f)).toMatchObject({state:'cancelled',stateReason:'over_cap'});
 expect((await outboxFor(f.invoice.id)).filter(n=>n.kind==='payment_reminder')).toHaveLength(1);
});
it('the confirm-time cap check still cancels a charge whose cap was lowered after it was reserved',async()=>{
 const f=await capFixture({enabled:true,amount:'500.00',currency:'USD'});
 const reserved=await reserveCollection(inputFor(f));
 if(!('attempt' in reserved))throw new Error(`expected a reservation, got ${JSON.stringify(reserved)}`);
 await withSystemDbAccessContext(()=>db.insert(billingPaymentSettings).values({partnerId:f.partner.id,orgId:null,
  autopayCapEnabled:true,autopayCapAmount:'50.00',autopayCapCurrency:'USD'}));
 await resumeCollectionAttempt(reserved.attempt.id);
 expect(provider.create).toHaveBeenCalledOnce();expect(provider.confirm).not.toHaveBeenCalled();expect(provider.cancel).toHaveBeenCalledOnce();
 expect((await attempts(f.invoice.id))[0]).toMatchObject({state:'canceled',failureCode:'over_cap'});
 expect(await scheduleFor(f)).toMatchObject({state:'cancelled',stateReason:'over_cap'});
});

it.each(['expired','revoked'] as const)('a %s bank authority is a structured, restartable outcome with nothing reserved',async mode=>{
 const f=await fixture(); const a=await bankSetup(f,`authority_${mode}`); serveBank([a]);
 await withSystemDbAccessContext(()=>db.update(billingLinkTokens).set(mode==='expired'?{expiresAt:new Date(Date.now()-1000)}:{revokedAt:new Date()})
  .where(eq(billingLinkTokens.id,a.token.id)));
 expect(await collectAfterBankSetup({invoiceId:f.invoice.id,orgId:f.org.id,setupSessionId:a.session.id!}))
  .toEqual({attemptId:null,outcome:'refused',reason:'bank_authorization_expired'});
 expect(await attempts(f.invoice.id)).toEqual([]);expect(provider.create).not.toHaveBeenCalled();
});

// D-17 (lab B4): after a hard decline the dead card kept is_autopay_method, so the
// charging-notice pre-send check read the dead card and cancelled every new notice
// ("Automatic payment notice no longer current"), re-minted each minute.
it('after a hard-declined card is replaced, the next charging notice is sent, not cancelled (D-17)',async()=>{
 const f=await fixture();
 provider.confirm.mockImplementationOnce(async()=>{
  currentPi={...currentPi,status:'requires_payment_method',last_payment_error:{type:'card_error',code:'card_declined',decline_code:'stolen_card'}};
  throw Object.assign(new Error('Your card was declined.'),{type:'StripeCardError',statusCode:402,code:'card_declined',decline_code:'stolen_card',payment_intent:currentPi});
 });
 expect(await attemptCollection(inputFor(f))).toMatchObject({outcome:'failed',failureClass:'hard'});
 const setup=await withSystemDbAccessContext(async()=>{
  const token=await mintBillingLinkToken(db,{orgId:f.org.id,enrollmentId:f.enrollment.id,generation:1,purpose:'enroll',ttlDays:1});
  const [row]=await db.insert(autopaySetupAttempts).values({orgId:f.org.id,partnerId:f.partner.id,enrollmentId:f.enrollment.id,generation:1,
   stripeConnectionId:f.connection.id,stripeAccountId:f.connection.stripeAccountId,stripeCustomerId:'cus_autopay_test',tokenId:token.id,
   source:'setup_page',methodType:'card',setupIntentId:'seti_card_replacement',
   consentSnapshot:{version:'2026-10-01.v1',text:'Authorization',hash:'a'.repeat(64),textHash:'b'.repeat(64),partnerName:f.partner.name,
    scheduleText:'Due date',feeText:'No fee',achMode:'ach_preferred',scheduleTerms:{offsetDays:0,rule:'later',cap:{enabled:false}},
    feeTerms:{methodType:'card',cardFeeBps:0,achFeeAmount:'0.00',feeAttested:true,currency:'USD'},source:'setup_page',
    contactEmail:'billing@example.test',ip:null,userAgent:null,invoiceId:null,checkoutKey:null}}).returning();
  return row!;
 });
 const card={id:'pm_card_replacement',type:'card',customer:'cus_autopay_test',card:{brand:'visa',funding:'credit',last4:'4444',exp_month:12,
  exp_year:2030,country:'US',wallet:null,networks:{available:['visa'],preferred:null}}} as unknown as Stripe.PaymentMethod;
 expect((await persistCapturedAutopayMethod(setup.id,card,'activated','seti_card_replacement',null)).outcome).toBe('activated');
 const next=await withSystemDbAccessContext(async()=>{
  const today=new Date().toISOString().slice(0,10);
  const [invoice]=await db.insert(invoices).values({partnerId:f.partner.id,orgId:f.org.id,invoiceNumber:`T-${randomUUID()}`,currencyCode:'USD',
   status:'sent',issueDate:today,dueDate:today,total:'40.00',balance:'40.00',amountPaid:'0.00'}).returning();
  return planAutopayForInvoice(db,invoice!.id);
 });
 expect(next).toMatchObject({eligible:true,state:'awaiting_notice'});
 registerAutopayNoticeHandlers();
 const sendEmail=vi.fn(async()=>{});
 const mail=vi.spyOn(emailModule,'getEmailService').mockReturnValue({sendEmail} as unknown as NonNullable<ReturnType<typeof emailModule.getEmailService>>);
 try { await dispatchPendingBillingNotices(); } finally { mail.mockRestore(); }
 const [notice]=await withSystemDbAccessContext(()=>db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.id,next!.noticeOutboxId!)));
 expect(notice).toMatchObject({kind:'invoice_autopay',status:'sent',lastError:null});
 const [schedule]=await withSystemDbAccessContext(()=>db.select().from(invoiceAutopaySchedules).where(eq(invoiceAutopaySchedules.id,next!.id)));
 expect(schedule).toMatchObject({state:'scheduled',noticeOutboxId:notice!.id});
});

// B1-1: a one-time bank authorization is for an exact principal and fee. Any difference,
// lower included (a partial payment or a fee cut before collection), needs a new
// acceptance; nothing is reserved and the page offers the new total.
it('bank pay refuses a lower principal than the client authorized and offers the new total (B1-1)',async()=>{
 const f=await fixture(); const a=await bankSetup(f,'lower_principal'); serveBank([a]);
 const ctx={scope:'partner' as const,orgId:null,accessibleOrgIds:[f.org.id],accessiblePartnerIds:[f.partner.id]};
 await withDbAccessContext(ctx,()=>recordPayment(f.invoice.id,{amount:20,method:'cash',receivedAt:new Date().toISOString().slice(0,10)},f.actor));
 expect(await collectAfterBankSetup({invoiceId:f.invoice.id,orgId:f.org.id,setupSessionId:a.session.id!}))
  .toEqual({attemptId:null,outcome:'refused',reason:'client_authorization_required'});
 expect(provider.create).not.toHaveBeenCalled(); expect(await attempts(f.invoice.id)).toEqual([]);
 const [token]=await withSystemDbAccessContext(()=>db.select().from(billingLinkTokens).where(eq(billingLinkTokens.id,a.token.id)));
 expect(token!.consumedAt).toBeNull();
 expect(await getBankAutopayOffer(f.invoice.id,f.org.id)).toMatchObject({available:true,principal:'80.00',fee:'0.00'});
});
it('bank pay refuses a lower fee than the client authorized (B1-1)',async()=>{
 const f=await fixture(undefined,{cardFeeBps:0}); const a=await bankSetup(f,'lower_fee',undefined,'2.50'); serveBank([a]);
 await withSystemDbAccessContext(()=>db.update(billingPaymentSettings).set({achFeeAmount:'2.00'}).where(eq(billingPaymentSettings.partnerId,f.partner.id)));
 expect(await collectAfterBankSetup({invoiceId:f.invoice.id,orgId:f.org.id,setupSessionId:a.session.id!}))
  .toEqual({attemptId:null,outcome:'refused',reason:'client_authorization_required'});
 expect(provider.create).not.toHaveBeenCalled(); expect(await attempts(f.invoice.id)).toEqual([]);
});

// B1-2: money captured but not applied still belongs to this invoice. Offering another
// debit (bank) or a card save on it is a path to charging the client twice.
import { getInvoiceAutopayOffer } from './payAndSave';
it('offers neither bank pay nor card pay-and-save while an unapplied attempt holds money for the invoice (B1-2)',async()=>{
 const f=await fixture();
 // Not yet active: bank pay is never offered over a working method on active automatic payments (G3).
 await withSystemDbAccessContext(()=>db.update(orgAutopayEnrollments).set({status:'requested'}).where(eq(orgAutopayEnrollments.id,f.enrollment.id)));
 expect(await getBankAutopayOffer(f.invoice.id,f.org.id)).toMatchObject({available:true});
 expect(await getInvoiceAutopayOffer(f.org.id,f.invoice.id)).toMatchObject({eligible:true});
 await withSystemDbAccessContext(()=>db.insert(invoiceCollectionAttempts).values({orgId:f.org.id,invoiceId:f.invoice.id,scheduleId:f.schedule.id,
  attemptNo:1,paymentMethodId:f.method.id,idempotencyKey:`autopay_${f.schedule.id}_1`,principalAmount:'100.00',feeAmount:'0.00',
  currency:'USD',state:'unapplied',initiatedBy:'scheduler'}));
 expect(await getBankAutopayOffer(f.invoice.id,f.org.id)).toBeNull();
 expect(await getInvoiceAutopayOffer(f.org.id,f.invoice.id)).toBeNull();
 // Without an invoice (e.g. the portal payment methods page) the org-level offer is unchanged.
 expect(await getInvoiceAutopayOffer(f.org.id)).toMatchObject({eligible:true});
});

// P-20 / W04 O4: a PaymentIntent verified as canceled can never capture, so its mapping
// must not stay 'pending' (it reads as an open payment).
it.each(['hard_decline','released_3ds'] as const)('marks the mapping failed once its PaymentIntent is canceled (%s)',async path=>{
 const f=await fixture();
 provider.confirm.mockImplementationOnce(async()=>{
  currentPi=path==='hard_decline'
   ?{...currentPi,status:'requires_payment_method',last_payment_error:{type:'card_error',code:'card_declined',decline_code:'stolen_card'}}
   :{...currentPi,status:'requires_payment_method',last_payment_error:{type:'card_error',code:'authentication_required',decline_code:'authentication_required'}};
  throw Object.assign(new Error('declined'),{type:'StripeCardError',statusCode:402,code:currentPi.last_payment_error.code,
   decline_code:currentPi.last_payment_error.decline_code,payment_intent:currentPi});
 });
 await attemptCollection(inputFor(f));
 if(path==='released_3ds')expect(await releaseInvoiceConfirmation({invoiceId:f.invoice.id,orgId:f.org.id})).toEqual({outcome:'released'});
 const [attempt]=await attempts(f.invoice.id);
 expect(attempt!.state).toBe(path==='hard_decline'?'failed':'canceled');
 const [mapping]=await withSystemDbAccessContext(()=>db.select().from(invoiceStripePayments).where(eq(invoiceStripePayments.id,attempt!.invoiceStripePaymentId!)));
 expect(mapping).toMatchObject({status:'failed',invoicePaymentId:null});
});

it.each(['scheduler','bank_pay'] as const)('the %s PaymentIntent names the invoice and the MSP in its description',async path=>{
 const f=await fixture();
 if(path==='scheduler')await attemptCollection(inputFor(f));
 else { const a=await bankSetup(f,'described'); serveBank([a]);
  await collectAfterBankSetup({invoiceId:f.invoice.id,orgId:f.org.id,setupSessionId:a.session.id!}); }
 expect(provider.create).toHaveBeenCalledOnce();
 expect(provider.create.mock.calls[0]![0]).toMatchObject({description:`Invoice ${f.invoice.invoiceNumber} · ${f.partner.name}`,
  metadata:expect.objectContaining({invoice_id:f.invoice.id,attempt_id:expect.any(String)})});
});

// #7897: a card disputed at charge time (lab test card 0259) is applied as a reversed
// payment, so the schedule records payment_reversed. Winning the dispute restores the
// payment; the schedule must not keep saying the payment was reversed.
it('clears payment_reversed once a won dispute restores the payment (#7897)',async()=>{
 const f=await fixture();
 const result=await attemptCollection(inputFor(f));
 const dispute=(id:string,eventType:string,withdrawn:boolean,created:number)=>({partnerId:f.partner.id,stripeAccountId:'acct_autopay_test',
  stripeEventId:id,eventType,livemode:false,providerCreated:created,paymentIntentId:currentPi.id,chargeId:'ch_dispute_won',
  disputeId:'du_won',currency:'USD',disputeAmountMinor:10000,disputeFundsWithdrawn:withdrawn});
 const now=Math.floor(Date.now()/1000);
 expect(await ingestStripeFinancialEvent(dispute(`evt_withdrawn_${f.invoice.id}`,'charge.dispute.funds_withdrawn',true,now))).toMatchObject({state:'pending'});
 currentPi={...currentPi,status:'succeeded',amount_received:10000,last_payment_error:null};
 await applyAttemptOutcome(f.partner.id,result.attemptId!);
 expect(await scheduleFor(f)).toMatchObject({state:'succeeded',stateReason:'payment_reversed'});
 expect((await withSystemDbAccessContext(()=>db.select().from(invoices).where(eq(invoices.id,f.invoice.id))))[0]!.status).not.toBe('paid');
 await ingestStripeFinancialEvent(dispute(`evt_won_${f.invoice.id}`,'charge.dispute.closed',false,now+60));
 expect((await withSystemDbAccessContext(()=>db.select().from(invoices).where(eq(invoices.id,f.invoice.id))))[0]!.status).toBe('paid');
 expect(await scheduleFor(f)).toMatchObject({state:'succeeded',stateReason:null});
});

// ---- S-1, R1, R2, 2a-3, R3: collection outcomes that stop a noticed charge ----
function captureMail(){
 const sendEmail=vi.fn(async(_message:{to:string;purpose:string;subject:string;text:string;html:string})=>{});
 const spy=vi.spyOn(emailModule,'getEmailService').mockReturnValue({sendEmail} as unknown as NonNullable<ReturnType<typeof emailModule.getEmailService>>);
 return {restore:()=>spy.mockRestore(),staff:()=>sendEmail.mock.calls.map(([message])=>message).filter(message=>message.purpose==='staff.autopay')};
}
async function withStaffEmail(f:Awaited<ReturnType<typeof fixture>>){
 await withSystemDbAccessContext(async()=>{
  await db.update(partners).set({billingEmail:'msp@example.test'}).where(eq(partners.id,f.partner.id));
  await createUser({partnerId:f.partner.id,withMembership:true});
 });
}
const outboxFor=(invoiceId:string)=>withSystemDbAccessContext(()=>db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.invoiceId,invoiceId)));
const uuidPattern=/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

it('a missing authorization at charge time emails staff once and tells each noticed client the charge will not happen (S-1, 2a-3)',async()=>{
 const f=await fixture(undefined,{consent:'missing'}); await withStaffEmail(f);
 const b=await siblingSchedule(f);
 const mail=captureMail();
 try {
  await runAutopayCollection();
  await vi.waitFor(()=>expect(mail.staff()).toHaveLength(1));
 } finally { mail.restore(); }
 expect(mail.staff()[0]).toMatchObject({to:'msp@example.test'});
 expect(mail.staff()[0]!.text).toMatch(/authorization/i); expect(mail.staff()[0]!.text).not.toMatch(uuidPattern);
 for(const invoice of [f.invoice,b.invoice]){
  const [schedule]=await withSystemDbAccessContext(()=>db.select().from(invoiceAutopaySchedules).where(eq(invoiceAutopaySchedules.invoiceId,invoice.id)));
  expect(schedule).toMatchObject({state:'failed',stateReason:'consent_required'});
  const notices=(await outboxFor(invoice.id)).filter(n=>n.kind==='payment_reminder');
  expect(notices).toEqual([expect.objectContaining({dedupeKey:`invoice:${invoice.id}:not_charged:1`,toEmail:'billing@example.test',status:'pending'})]);
  expect((notices[0]!.rendered as {text:string}).text).toMatch(/needs your updated authorization before charging automatically\. The automatic payment we planned .*will not happen\./);
 }
 expect(provider.create).not.toHaveBeenCalled();
});

it('a method the live check rejects is marked unusable, so the due invoice fails and client and staff are told once (R1, R2)',async()=>{
 const f=await fixture(); await withStaffEmail(f);
 // A stored credit card whose live record now reports debit: collection can never charge it as noticed.
 provider.methodRetrieve.mockImplementation(async id=>({id,customer:'cus_autopay_test',type:'card',
  card:{brand:'visa',funding:'debit',wallet:null,networks:{available:['visa'],preferred:null}}}));
 const b=await siblingSchedule(f);
 const mail=captureMail();
 try {
  await runAutopayCollection(); await runAutopayCollection(new Date(Date.now()+86_400_000));
  await vi.waitFor(()=>expect(mail.staff().length).toBeGreaterThanOrEqual(2));
 } finally { mail.restore(); }
 // One email per stage for the dead method, across both invoices and both runs (F3): the
 // admission check that found it, then the invoices it left uncharged.
 expect(mail.staff().map(message=>message.text.includes('was not charged automatically')).sort()).toEqual([false,true]);
 const [method]=await withSystemDbAccessContext(()=>db.select().from(orgPaymentMethods).where(eq(orgPaymentMethods.id,f.method.id)));
 expect(method).toMatchObject({status:'unusable',isAutopayMethod:true});
 for(const invoice of [f.invoice,b.invoice]){
  const [schedule]=await withSystemDbAccessContext(()=>db.select().from(invoiceAutopaySchedules).where(eq(invoiceAutopaySchedules.invoiceId,invoice.id)));
  expect(schedule).toMatchObject({state:'failed',stateReason:'method_not_usable',nextAttemptAt:null});
  expect((await outboxFor(invoice.id)).filter(n=>n.dedupeKey===`${invoice.id}:payment_failed:method_not_usable:1`)).toHaveLength(1);
  const attention=await withSystemDbAccessContext(()=>db.select().from(userNotifications).where(eq(userNotifications.orgId,f.org.id)));
  expect(attention.some(n=>n.link===`/billing/invoices/${invoice.id}`&&(n.metadata as {event?:string})?.event==='autopay.needs_attention')).toBe(true);
 }
 expect(provider.create).not.toHaveBeenCalled();
});

it('a failed method-unusable schedule with no billing contact still tells staff, and logs that the client was not told (R2)',async()=>{
 const f=await fixture(); await withStaffEmail(f);
 await withSystemDbAccessContext(()=>db.update(organizations).set({billingContact:null}).where(eq(organizations.id,f.org.id)));
 provider.methodRetrieve.mockImplementation(async id=>({id,customer:'cus_autopay_test',type:'card',
  card:{brand:'visa',funding:'debit',wallet:null,networks:{available:['visa'],preferred:null}}}));
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 const mail=captureMail();
 try {
  await runAutopayCollection();
  await vi.waitFor(()=>expect(mail.staff().length).toBeGreaterThanOrEqual(1));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('no client notice'),expect.objectContaining({invoiceId:f.invoice.id,reason:'no_billing_contact'}));
 } finally { mail.restore(); warn.mockRestore(); }
 expect(await scheduleFor(f)).toMatchObject({state:'failed',stateReason:'method_not_usable'});
 expect((await outboxFor(f.invoice.id)).filter(n=>n.kind==='payment_failed')).toEqual([]);
 const attention=await withSystemDbAccessContext(()=>db.select().from(userNotifications).where(eq(userNotifications.orgId,f.org.id)));
 expect(attention.find(n=>n.link===`/billing/invoices/${f.invoice.id}`)?.message).toMatch(/no billing contact/i);
});

it('a cap refusal before any PaymentIntent records its reason and tells the client and staff (R3)',async()=>{
 const f=await capFixture({enabled:true,amount:'50.00',currency:'USD'}); await withStaffEmail(f);
 const info=vi.spyOn(console,'info').mockImplementation(()=>{});
 const mail=captureMail();
 let result:Awaited<ReturnType<typeof attemptCollection>>;
 try {
  result=await attemptCollection(inputFor(f));
  await vi.waitFor(()=>expect(mail.staff()).toHaveLength(1));
  expect(info).toHaveBeenCalledWith(expect.stringContaining('not charged automatically'),expect.objectContaining({invoiceId:f.invoice.id,reason:'above_authorized_cap'}));
 } finally { mail.restore(); info.mockRestore(); }
 expect(result).toMatchObject({outcome:'refused',reason:'above_authorized_cap'});
 expect(provider.create).not.toHaveBeenCalled();
 expect(await attempts(f.invoice.id)).toEqual([]);
 expect(await scheduleFor(f)).toMatchObject({state:'cancelled',stateReason:'above_authorized_cap'});
 const notices=(await outboxFor(f.invoice.id)).filter(n=>n.kind==='payment_reminder');
 expect(notices).toEqual([expect.objectContaining({dedupeKey:`invoice:${f.invoice.id}:not_charged:1`,status:'pending'})]);
 const text=(notices[0]!.rendered as {text:string}).text;
 expect(text).toContain('limit you authorized');
 // One shape with the MSP exclusion notice (D-19): it names the announced charge that will not happen.
 // One date formatter ("November 4, 2026") and the locked not-charged wording (wave 1).
 expect(text).toMatch(/The automatic payment we planned to take on or around [A-Z][a-z]+ \d{1,2}, \d{4} will not happen\. Please pay \$[\d,]+\.\d{2} using the invoice link\./);
 expect(mail.staff()[0]!.text).toMatch(/limit the client authorized/);
 // Once per announcement, whatever the reason: a later exclusion of the same announced charge adds nothing.
 await withSystemDbAccessContext(()=>noticeChargeNotMade(db,{invoiceId:f.invoice.id,reason:'exclude'}));
 expect((await outboxFor(f.invoice.id)).filter(n=>n.kind==='payment_reminder')).toHaveLength(1);
});
import { noticeChargeNotMade } from './notChargedNotice';

// B1-5 / P-18: re-authorizing a bank payment for the same invoice (a changed total, or a
// spent authority) re-runs bank setup. It is the same enrollment, not a new one: the
// client already got "Automatic payments are set up" and gets nothing new.
it('a bank-pay re-authorization for the same invoice sends no second enrolled email (B1-5)',async()=>{
 const f=await fixture();
 const a=await bankSetup(f,'first');
 const enrolled=async()=>(await withSystemDbAccessContext(()=>db.select().from(billingNoticeOutbox)
  .where(eq(billingNoticeOutbox.orgId,f.org.id)))).filter(n=>n.kind==='autopay_enrolled');
 expect(await enrolled()).toHaveLength(1);
 const stops=async()=>(await withSystemDbAccessContext(()=>db.select().from(billingLinkTokens)
  .where(eq(billingLinkTokens.orgId,f.org.id)))).filter(t=>t.purpose==='stop_autopay');
 const stopCount=(await stops()).length;
 const b=await bankSetup(f,'retry');
 expect(await enrolled()).toHaveLength(1);
 expect(await stops()).toHaveLength(stopCount);
 // The new authorization itself is still recorded and is the active method.
 const consents=await withSystemDbAccessContext(()=>db.select().from(orgAutopayConsents).where(eq(orgAutopayConsents.paymentMethodId,b.method.id)));
 expect(consents).toHaveLength(1);
 expect(b.method).toMatchObject({status:'active',isAutopayMethod:true});
 expect(a.method.id).not.toBe(b.method.id);
});

// Batch 3b (D-19): the client was told "we will initiate payment on or around <date>".
// An MSP exclusion, pause or stop afterwards tells them that charge will not happen.
import { pauseAutopay } from './enrollmentLifecycle';
it.each([['exclude', 'payment_reminder'], ['pause', 'autopay_paused'], ['stop', 'autopay_stopped']] as const)(
  'MSP %s of an announced invoice tells the client the charge will not happen', async (kind, noticeKind) => {
    const f = await fixture();
    await withSystemDbAccessContext(async () => {
      if (kind === 'exclude') expect(await requestInvoiceControl(db, {invoiceId: f.invoice.id, kind, actor: f.actor}))
        .toMatchObject({status: 'excluded'});
      else if (kind === 'pause') await pauseAutopay(db, f.actor, f.org.id);
      else await turnOffAutopay(db, f.actor, f.org.id);
    });
    const rows = await withSystemDbAccessContext(() => db.select().from(billingNoticeOutbox)
      .where(eq(billingNoticeOutbox.orgId, f.org.id)));
    const told = rows.filter(row => row.kind === noticeKind);
    expect(told).toHaveLength(1);
    expect(told[0]!.invoiceId ?? f.invoice.id).toBe(f.invoice.id);
    const text = (told[0]!.rendered as {text: string}).text;
    expect(text).toContain(f.invoice.invoiceNumber);
    // One date formatter: "November 4, 2026", never an ISO date.
    expect(text).toMatch(/we planned to take on or around [A-Z][a-z]+ \d{1,2}, \d{4} will not happen/);
    if (kind !== 'exclude') expect(text).not.toMatch(/processing fee/i);
  });
it('an MSP exclusion before the charging notice went out sends nothing new', async () => {
  const f = await fixture();
  await withSystemDbAccessContext(async () => {
    await db.update(billingNoticeOutbox).set({status: 'pending', sentAt: null}).where(eq(billingNoticeOutbox.id, f.notice.id));
    await db.update(invoiceAutopaySchedules).set({state: 'awaiting_notice', noticeSentAt: null}).where(eq(invoiceAutopaySchedules.id, f.schedule.id));
    expect(await requestInvoiceControl(db, {invoiceId: f.invoice.id, kind: 'exclude', actor: f.actor})).toMatchObject({status: 'excluded'});
  });
  const rows = await withSystemDbAccessContext(() => db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.orgId, f.org.id)));
  expect(rows.filter(row => row.kind === 'payment_reminder')).toHaveLength(0);
});

// Batch 3b (2b-1 / review R1): the client replaces nothing and autopay is stopped while the
// sibling's method-unusable email waits. The failure is still true, so it is re-issued as
// the pay variant (no update link) and delivered on the next run, never silently dropped.
it('re-issues a waiting method-unusable email as the pay variant after autopay is stopped, and delivers it', async () => {
  const f = await fixture();
  provider.confirm.mockImplementationOnce(async () => {
    currentPi = {...currentPi, status: 'requires_payment_method', last_payment_error: {type: 'card_error', code: 'card_declined', decline_code: 'stolen_card'}};
    throw Object.assign(new Error('Your card was declined.'), {type: 'StripeCardError', statusCode: 402, code: 'card_declined', decline_code: 'stolen_card', payment_intent: currentPi});
  });
  const b = await siblingSchedule(f);
  expect(await attemptCollection(inputFor(f))).toMatchObject({outcome: 'failed', failureClass: 'hard'});
  await runAutopayCollection(new Date());
  await withSystemDbAccessContext(() => turnOffAutopay(db, f.actor, f.org.id));
  const sendEmail = vi.fn(async (_message: {to: string; subject: string; text: string; html: string}) => undefined);
  const mail = vi.spyOn(emailModule, 'getEmailService').mockReturnValue({sendEmail} as unknown as NonNullable<ReturnType<typeof emailModule.getEmailService>>);
  try {
    await dispatchPendingBillingNotices();
    const failures = async () => (await withSystemDbAccessContext(() => db.select().from(billingNoticeOutbox)
      .where(eq(billingNoticeOutbox.invoiceId, b.invoice.id)))).filter(n => n.kind === 'payment_failed');
    let rows = await failures();
    const update = rows.find(n => (n.rendered as {frozen: {variant: string}}).frozen.variant === 'update')!;
    expect(update).toMatchObject({status: 'cancelled', lastError: 'Re-issued without the update-method link'});
    const pay = rows.find(n => (n.rendered as {frozen: {variant: string}}).frozen.variant === 'pay')!;
    expect(pay).toMatchObject({dedupeKey: `${b.invoice.id}:payment_failed:method_not_usable:pay:1`, status: 'pending'});
    await dispatchPendingBillingNotices(new Date(Date.now() + 1000));
    rows = await failures();
    expect(rows.find(n => n.id === pay.id)).toMatchObject({status: 'sent'});
    const toB = sendEmail.mock.calls.map(([message]) => message).filter(message => message.subject.includes(b.invoice.invoiceNumber!));
    expect(toB).toHaveLength(1);
    expect(toB[0]!.text).toContain('was not charged automatically');
    expect(toB[0]!.text).toMatch(/Pay invoice: https?:\/\/\S+\/invoice\/\S+/);
    expect(toB[0]!.text).not.toContain('Update payment method');
  } finally { mail.mockRestore(); }
});

// B1-2 follow-up: plain card Pay (Checkout) starts a new payment too. While Stripe holds
// money captured for this invoice that could not be applied, a card payment would charge
// the client twice.
it('card Pay refuses to mint Checkout while an unapplied attempt holds the client\'s money',async()=>{
 const f=await fixture();
 await withSystemDbAccessContext(()=>db.insert(invoiceCollectionAttempts).values({orgId:f.org.id,invoiceId:f.invoice.id,scheduleId:f.schedule.id,
  attemptNo:1,paymentMethodId:f.method.id,idempotencyKey:`autopay_${f.schedule.id}_1`,principalAmount:'100.00',feeAmount:'0.00',
  currency:'USD',state:'unapplied',initiatedBy:'scheduler'}));
 provider.sessionCreate.mockResolvedValue({id:'cs_unapplied',url:'https://checkout.stripe.com/c/pay/unapplied',payment_intent:null});
 await expect(createInvoicePayLink(f.invoice.id,f.actor)).rejects.toMatchObject({status:409,code:'COLLECTION_IN_PROGRESS'});
 expect(provider.sessionCreate).not.toHaveBeenCalled();
});

// F5: money captured but never applied (the invoice was voided first), then refunded in
// full by the MSP. The client was charged and refunded; they get a refund email that says
// nothing was applied to the invoice.
it('a full refund of an unapplied autopay capture sends the client a refund notice (F5)',async()=>{
 const f=await fixture();
 const result=await attemptCollection(inputFor(f));
 await withSystemDbAccessContext(()=>db.update(invoices).set({status:'void'}).where(eq(invoices.id,f.invoice.id)));
 currentPi={...currentPi,status:'succeeded',amount_received:10000,last_payment_error:null};
 await applyAttemptOutcome(f.partner.id,result.attemptId!);
 expect((await attempts(f.invoice.id))[0]!.state).toBe('unapplied');
 const refund={partnerId:f.partner.id,stripeAccountId:'acct_autopay_test',stripeEventId:`evt_unapplied_refund_${f.invoice.id}`,
  eventType:'charge.refunded',livemode:false,providerCreated:Math.floor(Date.now()/1000),paymentIntentId:currentPi.id,
  currency:'USD',chargeAmountMinor:10000,refundedAmountMinor:10000};
 await ingestStripeFinancialEvent(refund); await ingestStripeFinancialEvent(refund);
 expect((await attempts(f.invoice.id))[0]).toMatchObject({state:'canceled',failureCode:'unapplied_refunded'});
 const refunds=(await withSystemDbAccessContext(()=>db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.invoiceId,f.invoice.id))))
  .filter(n=>n.kind==='payment_receipt'&&(n.rendered as {frozen?:{variant?:string}}).frozen?.variant==='refund');
 expect(refunds).toHaveLength(1);
 const text=(refunds[0]!.rendered as {text:string}).text;
 expect(text).toContain('Refunded: $100.00');
 expect(text).toContain(`was not applied to invoice ${f.invoice.invoiceNumber}`);
 expect(text).not.toContain('Balance due');
});

// F4: a contract the MSP excluded from autopay after the charging notice went out. Charge
// now (not only the scheduler) must tell the client, in the transaction that ends the schedule.
import { contracts, invoiceLines } from '../../db/schema';
it.each(['msp_charge_now','scheduler'] as const)('a %s attempt on an excluded contract tells the client once, in the same transaction (F4)',async initiatedBy=>{
 const f=await fixture();
 await withSystemDbAccessContext(async()=>{
  const [contract]=await db.insert(contracts).values({partnerId:f.partner.id,orgId:f.org.id,name:'Managed services',intervalMonths:1,
   startDate:'2026-07-01',currencyCode:'USD',autopayExcluded:true}).returning({id:contracts.id});
  await db.insert(invoiceLines).values({invoiceId:f.invoice.id,orgId:f.org.id,sourceType:'contract',sourceContractId:contract!.id,
   description:'Managed services',quantity:'1.00',unitPrice:'100.00',lineTotal:'100.00'});
 });
 const result=initiatedBy==='msp_charge_now'
  ? await attemptCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy})
  : (await runAutopayCollection(), {outcome:'refused',reason:'excluded_contract'});
 expect(result).toMatchObject({outcome:'refused',reason:'excluded_contract'});
 expect(await scheduleFor(f)).toMatchObject({state:'excluded_by_msp',stateReason:'excluded_contract'});
 const notices=(await withSystemDbAccessContext(()=>db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.invoiceId,f.invoice.id))))
  .filter(n=>n.kind==='payment_reminder');
 expect(notices).toEqual([expect.objectContaining({dedupeKey:`invoice:${f.invoice.id}:not_charged:1`})]);
 expect((notices[0]!.rendered as {text:string}).text).toContain('asked for this invoice to be paid directly');
 expect(provider.create).not.toHaveBeenCalled();
});

// F1: a staff email for an org with no autopay enrollment (a pay-link card dispute) is sent,
// not dropped because its dedupe claim had no enrollment row to live on.
import { sendAutopayStaffEmail } from './staffNotifications';
it('sends a staff email for an org with no autopay enrollment (F1)',async()=>{
 const partner=await withSystemDbAccessContext(()=>createPartner());
 const org=await withSystemDbAccessContext(()=>createOrganization({partnerId:partner.id}));
 await withSystemDbAccessContext(()=>db.update(partners).set({billingEmail:'msp@example.test'}).where(eq(partners.id,partner.id)));
 expect(await withSystemDbAccessContext(()=>db.select().from(orgAutopayEnrollments).where(eq(orgAutopayEnrollments.orgId,org.id)))).toEqual([]);
 const mail=captureMail();
 try { await sendAutopayStaffEmail({orgId:org.id,partnerId:partner.id,event:'payment.disputed',
   dedupeKey:`payment:${randomUUID()}:disputed:dp_f1`,message:'A payment was disputed.'}); }
 finally { mail.restore(); }
 expect(mail.staff()).toEqual([expect.objectContaining({to:'msp@example.test',subject:expect.stringContaining('Payment disputed')})]);
});

// F7: the B1-5 suppression is for the same account re-authorizing. A bank-pay retry that
// links a DIFFERENT account is a method change the client and staff must hear about.
it('a bank-pay re-authorization with a different bank account still announces the change (F7)',async()=>{
 const f=await fixture();
 await bankSetup(f,'first');
 const enrolled=async()=>(await withSystemDbAccessContext(()=>db.select().from(billingNoticeOutbox)
  .where(eq(billingNoticeOutbox.orgId,f.org.id)))).filter(n=>n.kind==='autopay_enrolled');
 expect(await enrolled()).toHaveLength(1);
 await bankSetup(f,'other_account',undefined,'0.00','4321');
 const notices=await enrolled();
 expect(notices).toHaveLength(2);
 expect((notices.at(-1)!.rendered as {text:string}).text).toContain('4321');
});

// F2: pause then resume (or stop then re-request) before the pause/stop email goes out. That
// email is cancelled as superseded, but its "the payment announced for … will not happen"
// lines were still true: the cancelled schedules are never re-planned. They are re-issued as
// the per-invoice not-charged notice.
import { resumeAutopay, requestAutopay } from './enrollmentLifecycle';
it.each(['pause_then_resume','stop_then_rerequest'] as const)('a superseded %s email re-issues its announced-charge lines per invoice (F2)',async path=>{
 const f=await fixture();
 await withSystemDbAccessContext(async()=>{
  if(path==='pause_then_resume'){ await pauseAutopay(db,f.actor,f.org.id); await resumeAutopay(db,f.actor,f.org.id); }
  else { await turnOffAutopay(db,f.actor,f.org.id); await requestAutopay(db,f.actor,{orgIds:[f.org.id]}); }
 });
 registerAutopayNoticeHandlers();
 const mail=captureMail();
 try { await dispatchPendingBillingNotices(); await dispatchPendingBillingNotices(); } finally { mail.restore(); }
 const rows=await withSystemDbAccessContext(()=>db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.orgId,f.org.id)));
 const lifecycle=rows.find(row=>row.kind===(path==='pause_then_resume'?'autopay_paused':'autopay_stopped'))!;
 expect(lifecycle).toMatchObject({status:'cancelled',lastError:'Automatic payment status changed since this notice'});
 const told=rows.filter(row=>row.kind==='payment_reminder'&&row.invoiceId===f.invoice.id);
 expect(told).toEqual([expect.objectContaining({dedupeKey:`invoice:${f.invoice.id}:not_charged:1`,status:'sent'})]);
 expect((told[0]!.rendered as {text:string}).text).toMatch(/we planned to take on or around [A-Z][a-z]+ \d{1,2}, \d{4} will not happen/);
 expect(await scheduleFor(f)).toMatchObject({state:'cancelled'});
});

// G1/G2: an invoice is either still going to be charged (schedule active, no reminders) or it
// is not (schedule ended, client told once, reminders resume). A deferral that outlasts the
// grace (2 days from when the charge was due) ends the schedule with the not-charged notice.
async function deferFor(f:Awaited<ReturnType<typeof fixture>>,cause:'charging_disabled'|'stripe_unavailable'|'bank_unverified'){
 await withSystemDbAccessContext(async()=>{
  if(cause==='charging_disabled')await db.update(partners).set({autopayEnabled:false}).where(eq(partners.id,f.partner.id));
  else if(cause==='stripe_unavailable')await db.update(stripeConnectAccounts).set({autopayMissingPermissions:['payment_intents.write']}).where(eq(stripeConnectAccounts.id,f.connection.id));
  else await db.update(orgPaymentMethods).set({type:'us_bank_account',cardBrand:null,cardLast4:null,cardFunding:null,bankName:'Test Bank',bankLast4:'6789',
   accountHolderType:'individual',status:'pending_verification'}).where(eq(orgPaymentMethods.id,f.method.id));
 });
}
const endReason={charging_disabled:'charging_on_hold',stripe_unavailable:'service_unavailable',bank_unverified:'bank_unverified'} as const;
const endLine={charging_disabled:/Automatic payments are on hold/,stripe_unavailable:/couldn't reach our payment service/,
 bank_unverified:/bank account still isn't verified/} as const;
it.each(['charging_disabled','stripe_unavailable','bank_unverified'] as const)('a %s deferral within the grace keeps the schedule; past it, the schedule ends and the client is told once (G1)',async cause=>{
 const f=await fixture();
 const due=new Date(`${f.schedule.collectOn}T00:00:00.000Z`);
 await deferFor(f,cause);
 // Within the grace: deferred, still covering the invoice.
 await runAutopayCollection(new Date(due.getTime()+30*3_600_000));
 expect(await scheduleFor(f)).toMatchObject({state:'scheduled'});
 expect((await outboxFor(f.invoice.id)).filter(n=>n.kind==='payment_reminder')).toEqual([]);
 // Past the grace: ended, told once however many runs follow.
 await runAutopayCollection(new Date(due.getTime()+49*3_600_000));
 await runAutopayCollection(new Date(due.getTime()+73*3_600_000));
 expect(await scheduleFor(f)).toMatchObject({state:'cancelled',stateReason:endReason[cause],nextAttemptAt:null});
 const told=(await outboxFor(f.invoice.id)).filter(n=>n.kind==='payment_reminder');
 expect(told).toEqual([expect.objectContaining({dedupeKey:`invoice:${f.invoice.id}:not_charged:1`,toEmail:'billing@example.test'})]);
 expect((told[0]!.rendered as {text:string}).text).toMatch(endLine[cause]);
 expect((told[0]!.rendered as {text:string}).text).toMatch(/will not happen/);
 expect(provider.create).not.toHaveBeenCalled();
});
it('a short switch-off within the grace still charges on the next run (G1)',async()=>{
 const f=await fixture();
 const due=new Date(`${f.schedule.collectOn}T00:00:00.000Z`);
 await deferFor(f,'charging_disabled');
 await runAutopayCollection(new Date(due.getTime()+8*3_600_000));
 await withSystemDbAccessContext(()=>db.update(partners).set({autopayEnabled:true}).where(eq(partners.id,f.partner.id)));
 await runAutopayCollection(new Date(due.getTime()+33*3_600_000));
 expect((await attempts(f.invoice.id))[0]?.state).toBe('processing');
 expect((await outboxFor(f.invoice.id)).filter(n=>n.kind==='payment_reminder')).toEqual([]);
});
// G2: a retry that keeps being deferred (a soft decline, then autopay switched off) is measured
// from when the retry was due, not left 'retry_scheduled' forever.
it.each([['within',1],['past',3]] as const)('a deferred retry %s the grace (G2)',async(_label,daysLate)=>{
 const f=await fixture();
 const now=new Date();
 // The first attempt failed softly; the retry was due 3 days after it (retryAt), daysLate days ago.
 const firstAt=new Date(now.getTime()-(3+daysLate)*86_400_000);
 await withSystemDbAccessContext(async()=>{
  await db.insert(invoiceCollectionAttempts).values({orgId:f.org.id,invoiceId:f.invoice.id,scheduleId:f.schedule.id,paymentMethodId:f.method.id,
   attemptNo:1,principalAmount:'100.00',feeAmount:'0.00',currency:'USD',idempotencyKey:`retry-${randomUUID()}`,state:'failed',
   failureClass:'soft',failureCode:'card_declined',initiatedBy:'scheduler',createdAt:firstAt,updatedAt:firstAt});
  await db.update(invoiceAutopaySchedules).set({state:'retry_scheduled',stateReason:'soft',attemptCount:1,
   collectOn:firstAt.toISOString().slice(0,10),nextAttemptAt:new Date(now.getTime()-3_600_000)}).where(eq(invoiceAutopaySchedules.id,f.schedule.id));
  // The failure email told the client the retry date (V2-5).
  await db.insert(billingNoticeOutbox).values({orgId:f.org.id,invoiceId:f.invoice.id,enrollmentId:f.enrollment.id,kind:'payment_failed',seq:1,
   dedupeKey:`${f.invoice.id}:payment_failed:retry`,toEmail:'billing@example.test',status:'sent',sentAt:firstAt,
   rendered:{subject:'Payment failed',html:'<p>x</p>',text:'x',frozen:{variant:'pay',retryOn:new Date(firstAt.getTime()+3*86_400_000).toISOString()}}});
 });
 await deferFor(f,'charging_disabled');
 await runAutopayCollection(now);
 if(daysLate===1){
  expect(await scheduleFor(f)).toMatchObject({state:'retry_scheduled',stateReason:'charging_disabled'});
  expect((await outboxFor(f.invoice.id)).filter(n=>n.kind==='payment_reminder')).toEqual([]);
 }else{
  expect(await scheduleFor(f)).toMatchObject({state:'cancelled',stateReason:'charging_on_hold',nextAttemptAt:null});
  const told=(await outboxFor(f.invoice.id)).filter(n=>n.kind==='payment_reminder');
  expect(told).toEqual([expect.objectContaining({dedupeKey:`invoice:${f.invoice.id}:not_charged:1`})]);
  // V2-5: the date the client was last given is the retry, not the first notice's date.
  const retryDay=new Intl.DateTimeFormat('en-US',{month:'long',day:'numeric',year:'numeric',timeZone:'UTC'}).format(new Date(firstAt.getTime()+3*86_400_000));
  expect((told[0]!.rendered as {text:string}).text).toContain(`The automatic payment we planned to try again on or after ${retryDay} will not happen.`);
 }
 expect(provider.create).not.toHaveBeenCalled();
});
// G3: bank pay makes the new account the autopay method at once (exempt from F-1's keep-working
// rule), so the API refuses it over a working card on active automatic payments, not only the UI.
it('refuses bank pay over a working card on active automatic payments (G3)',async()=>{
 const f=await fixture();
 expect(await getBankAutopayOffer(f.invoice.id,f.org.id)).toBeNull();
 await expect(startInvoiceBankSetup({invoiceId:f.invoice.id,orgId:f.org.id,returnTo:'public',ip:null,userAgent:null,
  terms:{methodType:'us_bank_account',phase:'setup',consentAccepted:true,principal:'100.00',fee:'0.00',currency:'USD',disclosureHash:'a'.repeat(64)}}))
  .rejects.toMatchObject({status:409});
 expect(provider.sessionCreate).not.toHaveBeenCalled();
 const [method]=await withSystemDbAccessContext(()=>db.select().from(orgPaymentMethods).where(eq(orgPaymentMethods.id,f.method.id)));
 expect(method).toMatchObject({status:'active',isAutopayMethod:true});
});

// Automatic payments run only for an active partner: a suspended, churned or deleted partner's
// due charges, retries and in-flight attempts never reach Stripe, and its notices stop for good.
type PartnerChange='suspended'|'churned'|'offboarding'|'deleted';
const makePartnerInactive=(f:Awaited<ReturnType<typeof fixture>>,change:PartnerChange)=>withSystemDbAccessContext(()=>db.update(partners)
 .set(change==='deleted'?{status:'churned',deletedAt:new Date()}:{status:change}).where(eq(partners.id,f.partner.id)));
it.each(['suspended','churned','offboarding','deleted'] as const)('defers due and retry charges for a %s partner without calling Stripe',async change=>{
 const f=await fixture();const now=new Date();
 await makePartnerInactive(f,change);
 expect(await attemptCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler'}))
  .toMatchObject({attemptId:null,outcome:'deferred',reason:'charging_disabled'});
 await runAutopayCollection(now);
 expect(await scheduleFor(f)).toMatchObject({state:'scheduled',stateReason:'charging_disabled'});
 await withSystemDbAccessContext(()=>db.update(invoiceAutopaySchedules).set({state:'retry_scheduled',nextAttemptAt:new Date(now.getTime()-1000)})
  .where(eq(invoiceAutopaySchedules.id,f.schedule.id)));
 await runAutopayCollection(now);
 expect(await scheduleFor(f)).toMatchObject({state:'retry_scheduled',stateReason:'charging_disabled'});
 expect(await attempts(f.invoice.id)).toEqual([]);
 expect(provider.methodRetrieve).not.toHaveBeenCalled();expect(provider.create).not.toHaveBeenCalled();expect(provider.confirm).not.toHaveBeenCalled();
});
it.each(['suspended','deleted'] as const)('reconcile does not create a payment for a reservation made before the partner became %s',async change=>{
 const f=await fixture();
 const reserved=await reserveCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler'});
 expect('attempt' in reserved).toBe(true);
 await makePartnerInactive(f,change);
 const {reconcilePendingStripePayments}=await import('../../jobs/stripeReconcileSweep');
 await reconcilePendingStripePayments();
 expect(provider.create).not.toHaveBeenCalled();expect(provider.confirm).not.toHaveBeenCalled();
 expect((await attempts(f.invoice.id))[0]?.state).toBe('reserved');
});
it('a client or MSP control releases a reservation of a suspended partner without creating a payment',async()=>{
 const f=await fixture();
 const reserved=await reserveCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler'});
 if(!('attempt' in reserved))throw new Error('expected a reservation');
 await makePartnerInactive(f,'suspended');
 provider.search.mockResolvedValue({data:[],has_more:false});
 await resumeCollectionAttempt(reserved.attempt.id,true);
 expect(provider.create).not.toHaveBeenCalled();expect(provider.search).toHaveBeenCalledOnce();
 expect((await attempts(f.invoice.id))[0]).toMatchObject({state:'canceled',failureCode:'provider_create_not_found'});
});
it('reconcile cancels, never confirms, a created payment once the partner is suspended',async()=>{
 const f=await fixture();
 provider.confirm.mockRejectedValueOnce(new Error('connection reset'));
 await expect(attemptCollection({invoiceId:f.invoice.id,scheduleId:f.schedule.id,initiatedBy:'scheduler'})).rejects.toThrow();
 expect((await attempts(f.invoice.id))[0]?.stripePaymentIntentId).toBeTruthy();
 expect(provider.confirm).toHaveBeenCalledOnce();
 await makePartnerInactive(f,'suspended');
 const {reconcilePendingStripePayments}=await import('../../jobs/stripeReconcileSweep');
 await reconcilePendingStripePayments();
 expect(provider.confirm).toHaveBeenCalledOnce();expect(provider.cancel).toHaveBeenCalledOnce();
 expect((await attempts(f.invoice.id))[0]?.state).toBe('canceled');
});
it.each(['suspended','deleted'] as const)('the orphan notice sweep does not re-plan a cancelled notice for a %s partner',async change=>{
 const f=await fixture();
 await withSystemDbAccessContext(async()=>{
  await db.update(invoiceAutopaySchedules).set({state:'awaiting_notice',noticeSentAt:null}).where(eq(invoiceAutopaySchedules.id,f.schedule.id));
  await db.update(billingNoticeOutbox).set({status:'cancelled'}).where(eq(billingNoticeOutbox.id,f.notice.id));
 });
 await makePartnerInactive(f,change);
 const counts=()=>withSystemDbAccessContext(async()=>({
  notices:(await db.select({id:billingNoticeOutbox.id}).from(billingNoticeOutbox).where(eq(billingNoticeOutbox.orgId,f.org.id))).length,
  links:(await db.select({id:billingLinkTokens.id}).from(billingLinkTokens).where(eq(billingLinkTokens.orgId,f.org.id))).length,
 }));
 const before=await counts();
 const {sweepOrphanAutopayNotices}=await import('./scheduler');
 for(let run=0;run<3;run++)await sweepOrphanAutopayNotices();
 expect(await counts()).toEqual(before);
 expect(await scheduleFor(f)).toMatchObject({state:'not_needed',stateReason:'charging_disabled'});
});
// A confirm the processor refuses for the partner's key, when the cancel needs the same key
// and is refused as well: the attempt is marked and from then on only ever cancelled.
const keyRefusal=(type:string,statusCode:number)=>Object.assign(new Error(type),{type,statusCode});
it.each([['StripeAuthenticationError',401],['StripePermissionError',403]] as const)('a confirm refused for the key is never sent again, and the attempt ends once a key works (%s)',async(type,statusCode)=>{
 const f=await fixture();
 const {reconcilePendingStripePayments}=await import('../../jobs/stripeReconcileSweep');
 provider.confirm.mockRejectedValue(keyRefusal(type,statusCode));
 provider.cancel.mockRejectedValue(keyRefusal(type,statusCode));
 const read=provider.retrieve.getMockImplementation()!;
 // 401: a rolled key with no working archived key, so reads fail after the refused confirm too.
 if(type==='StripeAuthenticationError')provider.retrieve.mockImplementationOnce(read).mockRejectedValue(keyRefusal(type,statusCode));
 expect(await attemptCollection(inputFor(f))).toMatchObject({outcome:'created',state:'confirming'});
 expect((await attempts(f.invoice.id))[0]).toMatchObject({state:'confirming',failureCode:'key_rejected'});
 if(type==='StripeAuthenticationError')await expect(reconcilePendingStripePayments()).rejects.toThrow('Every autopay reconciliation failed');
 else await reconcilePendingStripePayments();
 expect(provider.confirm).toHaveBeenCalledOnce();
 expect((await attempts(f.invoice.id))[0]).toMatchObject({state:'confirming',failureCode:'key_rejected'});
 // The invoice stays held while the payment is open at the processor.
 await expect(createInvoicePayLink(f.invoice.id,f.actor)).rejects.toMatchObject({status:409});
 // The partner's key works again.
 provider.retrieve.mockImplementation(read);
 provider.cancel.mockImplementation(async()=>{currentPi={...currentPi,status:'canceled'};return currentPi;});
 await reconcilePendingStripePayments();
 expect(provider.confirm).toHaveBeenCalledOnce();
 expect(currentPi.status).toBe('canceled');
 const [ended]=await attempts(f.invoice.id);
 expect(ended).toMatchObject({state:'canceled',failureCode:'authority_changed'});
 expect(await scheduleFor(f)).toMatchObject({state:'cancelled',stateReason:'authority_changed'});
 // Released: the invoice can be collected again, here by the client's own payment.
 provider.sessionCreate.mockResolvedValue({id:'cs_after_key',url:'https://checkout.stripe.com/c/pay/after-key',payment_intent:null});
 await expect(createInvoicePayLink(f.invoice.id,f.actor)).resolves.toMatchObject({url:'https://checkout.stripe.com/c/pay/after-key'});
 expect(provider.confirm).toHaveBeenCalledOnce();
});
it('a pass that loaded the attempt before another pass marked it cancels instead of confirming',async()=>{
 const f=await fixture();
 provider.confirm.mockRejectedValueOnce(new Error('connection reset'));
 await expect(attemptCollection(inputFor(f))).rejects.toThrow('connection reset');
 const [open]=await attempts(f.invoice.id);
 expect(open).toMatchObject({state:'confirming',failureCode:null});
 const read=provider.retrieve.getMockImplementation()!;
 provider.retrieve.mockImplementationOnce(async(...args:unknown[])=>{
  await withSystemDbAccessContext(()=>db.update(invoiceCollectionAttempts).set({failureCode:'key_rejected'}).where(eq(invoiceCollectionAttempts.id,open!.id)));
  return read(...args);
 });
 await resumeCollectionAttempt(open!.id);
 expect(provider.confirm).toHaveBeenCalledOnce();
 expect(provider.cancel).toHaveBeenCalledOnce();
 expect((await attempts(f.invoice.id))[0]).toMatchObject({state:'canceled',failureCode:'authority_changed'});
});
it('two passes at once on a marked attempt: no confirm, one cancel outcome',async()=>{
 const f=await fixture();
 provider.confirm.mockRejectedValue(keyRefusal('StripePermissionError',403));
 provider.cancel.mockRejectedValueOnce(keyRefusal('StripePermissionError',403));
 await attemptCollection(inputFor(f));
 const [marked]=await attempts(f.invoice.id);
 expect(marked).toMatchObject({state:'confirming',failureCode:'key_rejected'});
 // Both passes reach the processor's cancel before either records an outcome.
 const both=barrier();let waiting=0;
 provider.cancel.mockImplementation(async()=>{
  if(++waiting===2)both.release();
  await both.wait;
  currentPi={...currentPi,status:'canceled'};return currentPi;
 });
 await Promise.all([resumeCollectionAttempt(marked!.id),resumeCollectionAttempt(marked!.id)]);
 expect(provider.confirm).toHaveBeenCalledOnce();
 expect(provider.cancel).toHaveBeenCalledTimes(3);
 const after=await attempts(f.invoice.id);
 expect(after).toHaveLength(1);
 expect(after[0]).toMatchObject({state:'canceled',failureCode:'authority_changed'});
 const [mapping]=await withSystemDbAccessContext(()=>db.select().from(invoiceStripePayments).where(eq(invoiceStripePayments.invoiceId,f.invoice.id)));
 expect(mapping).toMatchObject({status:'failed'});
 expect(await scheduleFor(f)).toMatchObject({state:'cancelled',stateReason:'authority_changed'});
});
