import {beforeEach,expect,it,vi} from 'vitest';
const h=vi.hoisted(()=>({rows:[] as unknown[][],predicates:[] as unknown[],method:vi.fn(),ready:vi.fn()}));
vi.mock('../../db',()=>{const q:any={};for(const op of ['select','selectDistinctOn','from','leftJoin','where','orderBy','limit'])q[op]=(v:unknown)=>{if(op==='where')h.predicates.push(v);return q;};q.then=(f:any)=>Promise.resolve(h.rows.shift()??[]).then(f);return {db:q,runOutsideDbContext:(f:any)=>f(),withSystemDbAccessContext:(f:any)=>f()};});
vi.mock('./paymentMethods',()=>({getAutopayMethod:h.method}));
vi.mock('./stripeCapabilities',()=>({getAutopayStripeReadiness:h.ready}));
import {listAutopayEnrollments} from './enrollmentViews';
import {PgDialect} from 'drizzle-orm/pg-core';
import type {SQL} from 'drizzle-orm';
beforeEach(()=>{h.rows=[];h.predicates=[];h.method.mockResolvedValue(null);h.ready.mockResolvedValue({ready:true,missing:[]});});
it.each(['failed','handler_failed','sent'])('exposes latest request delivery state %s scoped to the enrollment and generation',async status=>{
 h.rows.push([{org:{id:'org',partnerId:'partner',name:'Example',billingContact:null},enrollment:{id:'enrollment',status:'requested',generation:2,effectiveFrom:null,needsAttentionReason:null}}],[],[],[{status}]);
 expect((await listAutopayEnrollments({partnerId:'partner',userId:null,accessibleOrgIds:['org']}))[0]).toMatchObject({requestNoticeStatus:status});
 const query=new PgDialect().sqlToQuery(h.predicates[3] as SQL);
 expect(query.params).toEqual(['org','enrollment','autopay_request',2]);
});

it('scopes charge and notice attention to authorized organizations',async()=>{
 h.rows.push([{org:{id:'org',partnerId:'partner',name:'Example'},enrollment:null}],
 [{orgId:'org',state:'processing',createdAt:new Date('2026-01-01'),principalAmount:'100.00',currency:'USD'}],
 [{orgId:'org',invoiceId:'invoice',reason:null,status:'pending',rendered:{frozen:{enqueuedAt:'2020-01-01T00:00:00Z'}}}]);
 const rows=await listAutopayEnrollments({partnerId:'partner',userId:null,accessibleOrgIds:['org']});
 expect(rows[0]).toMatchObject({lastCharge:{state:'processing',createdAt:'2026-01-01T00:00:00.000Z'},awaitingNotice:{count:1,invoiceId:'invoice'}});
 for(const predicate of h.predicates.slice(1,3)){expect(new PgDialect().sqlToQuery(predicate as SQL).params).toContain('org');}
 expect(await listAutopayEnrollments({partnerId:'partner',userId:null,accessibleOrgIds:['org']},'foreign')).toEqual([]);
});
it('uses the full 24-hour enqueue age and surfaces missing contacts immediately',async()=>{
 const now=Date.now();
 h.rows.push([{org:{id:'org',partnerId:'partner',name:'Example'},enrollment:null}],[],[
  {orgId:'org',invoiceId:'young',reason:null,status:'failed',rendered:{frozen:{enqueuedAt:new Date(now-23*3_600_000).toISOString()}}},
  {orgId:'org',invoiceId:'old',reason:null,status:'failed',rendered:{frozen:{enqueuedAt:new Date(now-24*3_600_000).toISOString()}}},
  {orgId:'org',invoiceId:'missing-contact',reason:'no_billing_contact',status:null,rendered:null},
  {orgId:'org',invoiceId:'no-timestamp',reason:null,status:'pending',rendered:{frozen:{}}},
  {orgId:'org',invoiceId:'already-sent',reason:null,status:'sent',rendered:{frozen:{enqueuedAt:'2020-01-01T00:00:00Z'}}},
 ]);
 const [row]=await listAutopayEnrollments({partnerId:'partner',userId:null,accessibleOrgIds:['org']});
 expect(row!.awaitingNotice).toMatchObject({count:2,invoiceId:'old',reason:'delivery_failed'});
});

// FP-19: a succeeded last charge that was returned, refunded or disputed is not "Payment received".
it.each([
  ['disputed', 'us_bank_account', 'returned'], ['partially_disputed', 'us_bank_account', 'returned'], ['disputed', 'card', 'disputed'],
  ['refunded', 'card', 'refunded'], ['partially_refunded', 'us_bank_account', 'refunded'], ['succeeded', 'card', 'succeeded'],
] as const)('a succeeded last charge whose payment is %s (%s) reads %s', async (paymentStatus, methodType, state) => {
  h.rows.push([{ org: { id: 'org', partnerId: 'partner', name: 'Example' }, enrollment: null }],
    [{ orgId: 'org', state: 'succeeded', createdAt: new Date('2026-01-01'), principalAmount: '100.00', currency: 'USD', paymentStatus, paymentMethodType: methodType }], []);
  const rows = await listAutopayEnrollments({ partnerId: 'partner', userId: null, accessibleOrgIds: ['org'] });
  expect(rows[0]!.lastCharge).toEqual({ state, principalAmount: '100.00', currency: 'USD', createdAt: '2026-01-01T00:00:00.000Z' });
});

// The invoice behind the last charge is named only to a reader who may open invoices.
it.each([[true, { id: 'invoice', number: 'INV-0042' }], [false, undefined]])('invoices readable = %s: the last charge names %j', async (canReadInvoices, invoice) => {
  h.rows.push([{ org: { id: 'org', partnerId: 'partner', name: 'Example' }, enrollment: null }],
    [{ orgId: 'org', state: 'failed', createdAt: new Date('2026-01-01'), principalAmount: '100.00', currency: 'USD', invoiceId: 'invoice', invoiceNumber: 'INV-0042', invoiceSiteId: null }], []);
  const [row] = await listAutopayEnrollments({ partnerId: 'partner', userId: null, accessibleOrgIds: ['org'] }, undefined, { canReadInvoices });
  expect(row!.lastCharge).toEqual({ state: 'failed', principalAmount: '100.00', currency: 'USD', createdAt: '2026-01-01T00:00:00.000Z', invoice });
});
it.each([[['s1'], true], [['s2'], false]])('a reader limited to sites %j gets the invoice of site s1 = %s', async (allowedSiteIds, named) => {
  h.rows.push([{ org: { id: 'org', partnerId: 'partner', name: 'Example' }, enrollment: null }],
    [{ orgId: 'org', state: 'failed', createdAt: new Date('2026-01-01'), principalAmount: '100.00', currency: 'USD', invoiceId: 'invoice', invoiceNumber: 'INV-0042', invoiceSiteId: 's1' }], []);
  const [row] = await listAutopayEnrollments({ partnerId: 'partner', userId: null, accessibleOrgIds: ['org'], allowedSiteIds }, undefined, { canReadInvoices: true });
  expect(!!row!.lastCharge!.invoice).toBe(named);
});
