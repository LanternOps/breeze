import type Stripe from 'stripe';

/**
 * The calls a replaced Stripe credential may still serve: reading what happened on any
 * resource, and stopping what is open on the four resources that hold an open payment or
 * setup. Creating, confirming, refunding, attaching, cancelling anything else (a
 * subscription, a refund) or changing anything is refused before any request is made.
 */
const READ_METHODS: ReadonlySet<PropertyKey> = new Set(['retrieve', 'list', 'search']);
const STOP_CALLS: ReadonlySet<string> = new Set([
  'paymentIntents.cancel', 'setupIntents.cancel', 'checkout.sessions.expire', 'paymentMethods.detach',
]);
/** True when a replaced credential may make this call (`path` is the resource, `key` the method). */
export function isReplacedCredentialCall(path: readonly PropertyKey[], key: PropertyKey): boolean {
  return READ_METHODS.has(key) || STOP_CALLS.has([...path, key].map(String).join('.'));
}

export class ReplacedStripeCredentialError extends Error {
  readonly code = 'REPLACED_CREDENTIAL_READ_ONLY';
  constructor(call: string) {
    super(`A replaced Stripe credential only reads and stops payments; ${call} is not allowed`);
    this.name = 'ReplacedStripeCredentialError';
  }
}

const RESTRICTED = Symbol('replacedStripeCredential');

/** Wraps a client built from a replaced (archived or superseded) credential so that only
 * the calls `isReplacedCredentialCall` allows reach Stripe. Allowed calls return Stripe's own result
 * unchanged (list auto-pagination keeps working). */
export function restrictToReplacedCredentialMethods(stripe: Stripe): Stripe {
  if ((stripe as unknown as Record<symbol, unknown>)[RESTRICTED]) return stripe;
  function wrap<T extends object>(resource: T, path: string[]): T {
    return new Proxy(resource, {
      get(target, key) {
        if (key === RESTRICTED) return true;
        const value = Reflect.get(target, key);
        if (typeof value === 'function') {
          if (isReplacedCredentialCall(path, key)) return (...args: unknown[]) => Reflect.apply(value, target, args);
          return () => Promise.reject(new ReplacedStripeCredentialError([...path, String(key)].join('.')));
        }
        return value && typeof value === 'object' ? wrap(value, [...path, String(key)]) : value;
      },
    });
  }
  return wrap(stripe, []);
}
