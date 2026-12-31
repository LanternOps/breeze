import { describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import { restrictToReplacedCredentialMethods } from './replacedStripeCredential';

const resource = (...methods: string[]) => Object.fromEntries(methods.map(name => [name, vi.fn().mockResolvedValue({ ok: name })]));
function client() {
  return {
    paymentIntents: resource('retrieve', 'list', 'search', 'cancel', 'create', 'confirm'),
    setupIntents: resource('retrieve', 'cancel'),
    checkout: { sessions: resource('retrieve', 'list', 'expire', 'create') },
    paymentMethods: resource('retrieve', 'detach', 'attach'),
    subscriptions: resource('retrieve', 'cancel'),
    refunds: resource('retrieve', 'list', 'cancel'),
    charges: resource('retrieve', 'list', 'search'),
    disputes: resource('retrieve', 'close'),
    customers: resource('retrieve', 'search'),
  };
}

describe('a client made from a replaced credential', () => {
  it('reads any resource and stops only payment and setup intents, sessions and saved methods', async () => {
    const api = client();
    const stripe = restrictToReplacedCredentialMethods(api as unknown as Stripe) as unknown as ReturnType<typeof client>;
    const allowed: Array<[string, () => Promise<unknown>, ReturnType<typeof vi.fn>]> = [
      ['paymentIntents.retrieve', () => stripe.paymentIntents.retrieve!('pi_1'), api.paymentIntents.retrieve!],
      ['paymentIntents.search', () => stripe.paymentIntents.search!({ query: 'x' }), api.paymentIntents.search!],
      ['charges.list', () => stripe.charges.list!(), api.charges.list!],
      ['refunds.retrieve', () => stripe.refunds.retrieve!('re_1'), api.refunds.retrieve!],
      ['customers.search', () => stripe.customers.search!({ query: 'x' }), api.customers.search!],
      ['paymentIntents.cancel', () => stripe.paymentIntents.cancel!('pi_1'), api.paymentIntents.cancel!],
      ['setupIntents.cancel', () => stripe.setupIntents.cancel!('seti_1'), api.setupIntents.cancel!],
      ['checkout.sessions.expire', () => stripe.checkout.sessions.expire!('cs_1'), api.checkout.sessions.expire!],
      ['paymentMethods.detach', () => stripe.paymentMethods.detach!('pm_1'), api.paymentMethods.detach!],
    ];
    for (const [, call, spy] of allowed) {
      await expect(call()).resolves.toBeTruthy();
      expect(spy).toHaveBeenCalledOnce();
    }
  });
  it('refuses a stop verb on any other resource before a request is made', async () => {
    const api = client();
    const stripe = restrictToReplacedCredentialMethods(api as unknown as Stripe) as unknown as ReturnType<typeof client>;
    const refused: Array<[() => Promise<unknown>, ReturnType<typeof vi.fn>]> = [
      [() => stripe.subscriptions.cancel!('sub_1', { invoice_now: true }), api.subscriptions.cancel!],
      [() => stripe.refunds.cancel!('re_1'), api.refunds.cancel!],
      [() => stripe.disputes.close!('dp_1'), api.disputes.close!],
    ];
    for (const [call, spy] of refused) {
      await expect(call()).rejects.toMatchObject({ code: 'REPLACED_CREDENTIAL_READ_ONLY' });
      expect(spy).not.toHaveBeenCalled();
    }
  });
});
