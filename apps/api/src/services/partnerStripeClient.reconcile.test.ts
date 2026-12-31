import {beforeEach,describe,expect,it,vi} from 'vitest';
const h=vi.hoisted(()=>({rows:[] as unknown[],latest:vi.fn(),archived:vi.fn(),decrypt:vi.fn(),construct:vi.fn(),retrieve:vi.fn(),
  create:vi.fn(),confirm:vi.fn(),cancel:vi.fn(),expire:vi.fn(),refundCancel:vi.fn()}));
vi.mock('../db',()=>({runOutsideDbContext:async(fn:()=>unknown)=>fn(),withSystemDbAccessContext:async(fn:()=>unknown)=>fn(),db:{select:()=>({from:()=>({where:()=>({limit:async()=>h.rows})})})}}));
vi.mock('./partnerStripe',()=>({PartnerStripeError:class extends Error {constructor(message:string,readonly code:string){super(message);}}}));
vi.mock('./secretCrypto',()=>({decryptSecret:h.decrypt}));
vi.mock('./stripeCredentialArchive',()=>({findLatestArchivedCredentialForAccount:h.latest,getSupersededStripeCredential:h.archived}));
vi.mock('stripe',()=>({default:class { paymentIntents={retrieve:h.retrieve,create:h.create,confirm:h.confirm,cancel:h.cancel};
  checkout={sessions:{expire:h.expire}}; refunds={cancel:h.refundCancel}; constructor(key:string){h.construct(key);} }}));
import {getPartnerStripeChargeClient,getPartnerStripeClient} from './partnerStripeClient';
beforeEach(()=>{vi.clearAllMocks();h.rows=[];h.decrypt.mockReturnValue('synthetic_live');});
it('preserves candidate, stored and explicit archive overloads',async()=>{
  await getPartnerStripeClient('p',{candidateApiKey:'synthetic_candidate'});
  expect(h.construct).toHaveBeenCalledWith('synthetic_candidate');
  h.rows=[{status:'connected',apiKey:'cipher',stripeAccountId:'acct_live',defaultCurrency:'USD'}];
  expect(await getPartnerStripeClient('p')).toMatchObject({stripeAccountId:'acct_live',defaultCurrency:'USD'});
  h.archived.mockResolvedValue({stripe:{},partnerId:'p',stripeAccountId:'acct_old'});
  expect(await getPartnerStripeClient('p',{archivedCredentialId:'old',reason:'autopay_org_merge_detach'}))
    .toMatchObject({stripeAccountId:'acct_old'});
  expect(h.archived).toHaveBeenCalledWith('old',{reason:'autopay_org_merge_detach',invoiceStripePaymentId:undefined});
});
it('uses the original account and checks both archive identities',async()=>{
  h.rows=[{status:'connected',apiKey:'cipher',stripeAccountId:'acct_new',defaultCurrency:'USD'}];
  h.latest.mockResolvedValue({id:'old'});
  h.archived.mockResolvedValue({stripe:{},partnerId:'p',stripeAccountId:'acct_old'});
  const source={reconciliationAccountId:'acct_old',reason:'autopay_outcome' as const};
  expect(await getPartnerStripeClient('p',source)).toMatchObject({stripeAccountId:'acct_old'});
  expect(h.construct).not.toHaveBeenCalled();
  for(const mismatch of [{partnerId:'other',stripeAccountId:'acct_old'},{partnerId:'p',stripeAccountId:'acct_wrong'}]){
    h.archived.mockResolvedValue({stripe:{},...mismatch});
    await expect(getPartnerStripeClient('p',source)).rejects.toThrow('Stripe account mismatch');
  }
});
it('prefers a connected same-account live key over a pinned archive',async()=>{
  h.rows=[{status:'connected',apiKey:'cipher',stripeAccountId:'acct_old'}];
  h.archived.mockResolvedValue({stripe:{},partnerId:'p',stripeAccountId:'acct_old'});
  await getPartnerStripeClient('p',{reconciliationAccountId:'acct_old',archivedCredentialId:'pinned',
    invoiceStripePaymentId:'mapping',reason:'payment_intent_settlement'});
  expect(h.latest).not.toHaveBeenCalled();
  expect(h.construct).toHaveBeenCalledWith('synthetic_live');
  expect(h.archived).not.toHaveBeenCalled();
});

it('rejects explicit archives from another partner', async () => {
  h.archived.mockResolvedValue({ stripe: {}, partnerId: 'other', stripeAccountId: 'acct_old' });
  await expect(getPartnerStripeClient('p', { archivedCredentialId: 'old' }))
    .rejects.toThrow('Archived credential belongs to another partner');
  expect(h.construct).not.toHaveBeenCalled();
});
it('uses a connected matching live account for unpinned reconciliation', async () => {
  h.rows = [{ status: 'connected', apiKey: 'cipher', stripeAccountId: 'acct_live', defaultCurrency: 'USD' }];
  await expect(getPartnerStripeClient('p', { reconciliationAccountId: 'acct_live', reason: 'autopay_recovery' }))
    .resolves.toMatchObject({ stripeAccountId: 'acct_live', defaultCurrency: 'USD' });
  expect(h.construct).toHaveBeenCalledWith('synthetic_live');
  expect(h.latest).not.toHaveBeenCalled();
  expect(h.archived).not.toHaveBeenCalled();
});
it('permits historical reconciliation after disconnect but refuses new live authority', async () => {
  h.rows = [{ status: 'disconnected', apiKey: null, stripeAccountId: 'acct_old' }];
  h.latest.mockResolvedValue({ id: 'old' });
  h.archived.mockResolvedValue({ stripe: {}, partnerId: 'p', stripeAccountId: 'acct_old' });
  await expect(getPartnerStripeClient('p')).rejects.toMatchObject({ code: 'NO_STRIPE_KEY' });
  await expect(getPartnerStripeClient('p', { reconciliationAccountId: 'acct_old', reason: 'financial_event_poll' }))
    .resolves.toMatchObject({ stripeAccountId: 'acct_old' });
  expect(h.latest).toHaveBeenCalledWith('p', 'acct_old');
  expect(h.archived).toHaveBeenCalledWith('old', { reason: 'financial_event_poll', invoiceStripePaymentId: undefined });
});
it('fails closed without an original-account archive', async () => {
  h.rows = [{ status: 'connected', apiKey: 'cipher', stripeAccountId: 'acct_new' }];
  h.latest.mockResolvedValue(null);
  await expect(getPartnerStripeClient('p', { reconciliationAccountId: 'acct_old', reason: 'client_confirmation' }))
    .rejects.toMatchObject({ code: 'NO_STRIPE_KEY' });
  expect(h.construct).not.toHaveBeenCalled();
});
it.each([null, 'throws'])('preserves unreadable stored-key rejection: %s', async result => {
  h.rows = [{ status: 'connected', apiKey: 'cipher', stripeAccountId: 'acct_live' }];
  h.decrypt.mockImplementation(() => { if (result === 'throws') throw new Error('synthetic decrypt failure'); return result; });
  await expect(getPartnerStripeClient('p')).rejects.toMatchObject({ code: 'STRIPE_KEY_UNREADABLE' });
  expect(h.construct).not.toHaveBeenCalled();
});

it('retries a revoked current same-account key with the bound archive outside DB context', async () => {
  h.rows = [{ status: 'connected', apiKey: 'cipher', stripeAccountId: 'acct_old' }];
  const retrieve = vi.fn().mockResolvedValue({ id: 'pi_original' });
  h.archived.mockResolvedValue({ stripe: { paymentIntents: { retrieve } }, partnerId: 'p', stripeAccountId: 'acct_old' });
  h.retrieve.mockRejectedValue(Object.assign(new Error('revoked'), { type: 'StripeAuthenticationError' }));
  const client = await getPartnerStripeClient('p', { reconciliationAccountId: 'acct_old', archivedCredentialId: 'pinned', reason: 'autopay_recovery' });
  expect(await client.stripe.paymentIntents.retrieve('pi_original')).toEqual({ id: 'pi_original' });
  expect(retrieve).toHaveBeenCalledWith('pi_original');
});

describe('a rejected live key never moves money on a replaced key', () => {
  const authError = () => Object.assign(new Error('revoked'), { type: 'StripeAuthenticationError' });
  const archivedApi = { paymentIntents: { create: vi.fn(), confirm: vi.fn(), cancel: vi.fn(), retrieve: vi.fn() },
    checkout: { sessions: { expire: vi.fn() } } };
  const reconciliation = { reconciliationAccountId: 'acct_old', archivedCredentialId: 'pinned', reason: 'autopay_recovery' as const };
  beforeEach(() => {
    for (const fn of [...Object.values(archivedApi.paymentIntents), archivedApi.checkout.sessions.expire]) fn.mockReset();
    h.rows = [{ status: 'connected', apiKey: 'cipher', stripeAccountId: 'acct_old' }];
    h.archived.mockResolvedValue({ stripe: archivedApi, partnerId: 'p', stripeAccountId: 'acct_old' });
  });
  it.each(['create', 'confirm'] as const)('does not retry paymentIntents.%s on the archived key', async method => {
    h[method].mockRejectedValue(authError());
    const { stripe } = await getPartnerStripeClient('p', reconciliation);
    await expect((stripe.paymentIntents[method] as (...a: unknown[]) => Promise<unknown>)('pi_or_params'))
      .rejects.toMatchObject({ type: 'StripeAuthenticationError' });
    expect(archivedApi.paymentIntents[method]).not.toHaveBeenCalled();
    expect(h.archived).not.toHaveBeenCalled();
  });
  it('still cancels and expires on the archived key when the live key is rejected', async () => {
    h.cancel.mockRejectedValue(authError()); h.expire.mockRejectedValue(authError());
    archivedApi.paymentIntents.cancel.mockResolvedValue({ id: 'pi_1', status: 'canceled' });
    archivedApi.checkout.sessions.expire.mockResolvedValue({ id: 'cs_1', status: 'expired' });
    const { stripe } = await getPartnerStripeClient('p', reconciliation);
    await expect(stripe.paymentIntents.cancel('pi_1')).resolves.toMatchObject({ status: 'canceled' });
    await expect(stripe.checkout.sessions.expire('cs_1')).resolves.toMatchObject({ status: 'expired' });
  });
  it('gives a charge client only for the connected live key on the same account', async () => {
    await expect(getPartnerStripeChargeClient('p', 'acct_old')).resolves.toMatchObject({ stripeAccountId: 'acct_old' });
    expect(h.construct).toHaveBeenCalledWith('synthetic_live');
    h.rows = [{ status: 'connected', apiKey: 'cipher', stripeAccountId: 'acct_new' }];
    await expect(getPartnerStripeChargeClient('p', 'acct_old')).rejects.toMatchObject({ code: 'STRIPE_CONNECTION_CHANGED' });
    h.rows = [{ status: 'disconnected', apiKey: null, stripeAccountId: 'acct_old' }];
    await expect(getPartnerStripeChargeClient('p', 'acct_old')).rejects.toMatchObject({ code: 'NO_STRIPE_KEY' });
    expect(h.latest).not.toHaveBeenCalled(); expect(h.archived).not.toHaveBeenCalled();
  });
  it('the charge client does not fall back when the live key is rejected', async () => {
    h.create.mockRejectedValue(authError());
    const { stripe } = await getPartnerStripeChargeClient('p', 'acct_old');
    await expect(stripe.paymentIntents.create({} as never)).rejects.toMatchObject({ type: 'StripeAuthenticationError' });
    expect(h.archived).not.toHaveBeenCalled(); expect(archivedApi.paymentIntents.create).not.toHaveBeenCalled();
  });
});

describe('a client made from a replaced key only reads and stops', () => {
  const replacedApi = () => ({ paymentIntents: { create: vi.fn().mockResolvedValue({ id: 'pi_new' }), confirm: vi.fn().mockResolvedValue({ id: 'pi_1' }),
    cancel: vi.fn().mockResolvedValue({ id: 'pi_1', status: 'canceled' }), retrieve: vi.fn().mockResolvedValue({ id: 'pi_1' }) },
    refunds: { create: vi.fn().mockResolvedValue({ id: 're_1' }) }, paymentMethods: { attach: vi.fn().mockResolvedValue({ id: 'pm_1' }) } });
  const paths = {
    'an archived credential id': async (api: ReturnType<typeof replacedApi>) => {
      h.archived.mockResolvedValue({ stripe: api, partnerId: 'p', stripeAccountId: 'acct_old' });
      return getPartnerStripeClient('p', { archivedCredentialId: 'old' });
    },
    'a disconnected live connection': async (api: ReturnType<typeof replacedApi>) => {
      h.rows = [{ status: 'disconnected', apiKey: null, stripeAccountId: 'acct_old' }];
      h.latest.mockResolvedValue({ id: 'old' });
      h.archived.mockResolvedValue({ stripe: api, partnerId: 'p', stripeAccountId: 'acct_old' });
      return getPartnerStripeClient('p', { reconciliationAccountId: 'acct_old', reason: 'autopay_recovery' });
    },
    'a live connection on another account': async (api: ReturnType<typeof replacedApi>) => {
      h.rows = [{ status: 'connected', apiKey: 'cipher', stripeAccountId: 'acct_new' }];
      h.latest.mockResolvedValue({ id: 'old' });
      h.archived.mockResolvedValue({ stripe: api, partnerId: 'p', stripeAccountId: 'acct_old' });
      return getPartnerStripeClient('p', { reconciliationAccountId: 'acct_old', reason: 'autopay_outcome' });
    },
  };
  it.each(Object.keys(paths) as Array<keyof typeof paths>)('refuses a create, a confirm, a refund and an attach through %s', async path => {
    const api = replacedApi();
    const { stripe } = await paths[path](api);
    const calls = [() => stripe.paymentIntents.create({} as never), () => stripe.paymentIntents.confirm('pi_1'),
      () => stripe.refunds.create({ payment_intent: 'pi_1' }), () => stripe.paymentMethods.attach('pm_1', { customer: 'cus_1' })];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ code: 'REPLACED_CREDENTIAL_READ_ONLY' });
    for (const spy of [api.paymentIntents.create, api.paymentIntents.confirm, api.refunds.create, api.paymentMethods.attach]) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
  it.each(Object.keys(paths) as Array<keyof typeof paths>)('still retrieves and cancels through %s', async path => {
    const api = replacedApi();
    const { stripe } = await paths[path](api);
    await expect(stripe.paymentIntents.retrieve('pi_1')).resolves.toEqual({ id: 'pi_1' });
    await expect(stripe.paymentIntents.cancel('pi_1')).resolves.toMatchObject({ status: 'canceled' });
    expect(api.paymentIntents.retrieve).toHaveBeenCalledWith('pi_1');
    expect(api.paymentIntents.cancel).toHaveBeenCalledWith('pi_1');
  });
});

describe('the live-key fallback retries only what a replaced key may do', () => {
  it('does not retry a stop verb of another resource on the archived key', async () => {
    h.refundCancel.mockRejectedValue(Object.assign(new Error('revoked'), { type: 'StripeAuthenticationError' }));
    const archivedRefundCancel = vi.fn().mockResolvedValue({ id: 're_1', status: 'canceled' });
    h.archived.mockResolvedValue({ stripe: { refunds: { cancel: archivedRefundCancel } }, partnerId: 'p', stripeAccountId: 'acct_old' });
    h.rows = [{ status: 'connected', apiKey: 'cipher', stripeAccountId: 'acct_old' }];
    const { stripe } = await getPartnerStripeClient('p', { reconciliationAccountId: 'acct_old', archivedCredentialId: 'pinned', reason: 'autopay_recovery' });
    await expect(stripe.refunds.cancel('re_1')).rejects.toMatchObject({ type: 'StripeAuthenticationError' });
    expect(h.archived).not.toHaveBeenCalled(); expect(archivedRefundCancel).not.toHaveBeenCalled();
  });
});
