import type { Redis } from 'ioredis';
import { rateLimiter, refundRateLimitEntries } from '../rate-limit';
import { EdrProviderRequestError, type EdrCapabilities, type EdrRateLimiter } from './types';

type Window = { name: string; limit: number; seconds: number };

function windowsOf(b: { perSecond?: number; perMinute?: number; perHour?: number; perDay?: number } | undefined): Window[] {
  if (!b) return [];
  const out: Window[] = [];
  if (b.perSecond) out.push({ name: 's', limit: b.perSecond, seconds: 1 });
  if (b.perMinute) out.push({ name: 'm', limit: b.perMinute, seconds: 60 });
  if (b.perHour) out.push({ name: 'h', limit: b.perHour, seconds: 3600 });
  if (b.perDay) out.push({ name: 'd', limit: b.perDay, seconds: 86400 });
  return out;
}

/**
 * Redis sliding-window budget shared by every connection holding the same
 * credential (key = credential fingerprint, spec 4.4). Fails CLOSED when Redis
 * is unavailable: an unthrottled vendor call could get the customer's key
 * banned. Must run outside a held DB context (the rateLimiter tripwire).
 *
 * With a `providerBudget` (opt-in, #8169) a call must also fit windows keyed by
 * the provider alone, shared by every connection of that vendor on this
 * deployment. A pass one window refuses then gives back what the others took, so
 * waiting for the shared window does not spend the connection's own budget.
 */
export function createEdrRateLimiter(o: {
  redis: Redis | null;
  fingerprint: string;
  budget: EdrCapabilities['requestBudget'];
  operationBudgets?: EdrCapabilities['operationBudgets'];
  /** Required with `providerBudget`: the adapter key its windows are shared under. */
  providerKey?: string;
  providerBudget?: EdrCapabilities['providerBudget'];
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Share of the credential-wide and provider-wide windows held back for response actions
   * (spec §4.4, W03). Applies only when the adapter declares an `actions`
   * operation class: every other class is admitted while usage is below
   * `floor(limit * (1 - reserve))` (never below 1); `actions` may use the full
   * limit. The `actions` class's own window caps actions, so they cannot
   * starve polling either (the polling floor). That cap is per credential: it
   * is no floor in the provider-wide windows, which many credentials share.
   */
  actionReserveFraction?: number;
}): EdrRateLimiter {
  const maxWaitMs = o.maxWaitMs ?? 60_000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const reserve = o.operationBudgets?.actions ? (o.actionReserveFraction ?? 0.2) : 0;
  const sharedLimit = (limit: number, operationClass: string | undefined): number =>
    operationClass === 'actions' || reserve <= 0 ? limit : Math.max(1, Math.floor(limit * (1 - reserve)));

  const providerWindows = windowsOf(o.providerBudget);
  if (providerWindows.length > 0 && !o.providerKey) throw new Error('providerBudget needs a providerKey');

  return {
    async acquire(operationClass?: string): Promise<void> {
      if (!o.redis) {
        throw new EdrProviderRequestError('Rate-limit store unavailable; refusing an unthrottled vendor call', {
          code: 'rate_budget_exhausted',
          reauth: false,
          scope: 'connection',
        });
      }
      const checks: Array<{ key: string; w: Window; shared?: true }> = windowsOf(o.budget).map((w) => ({
        key: `edr:${o.fingerprint}:${w.name}`,
        w: { ...w, limit: sharedLimit(w.limit, operationClass) },
      }));
      if (operationClass) {
        for (const w of windowsOf(o.operationBudgets?.[operationClass])) {
          checks.push({ key: `edr:${o.fingerprint}:${w.name}:${operationClass}`, w });
        }
      }
      // Last, so a call the connection's own budget refuses never touches the shared key.
      for (const w of providerWindows) {
        checks.push({ key: `edr:provider:${o.providerKey}:${w.name}`, w: { ...w, limit: sharedLimit(w.limit, operationClass) }, shared: true });
      }

      let waited = 0;
      for (;;) {
        let retryAfterMs = 0;
        let refusedByShared = false;
        const charged: Array<{ key: string; entries: readonly string[] }> = [];
        for (const { key, w, shared } of checks) {
          const res = await rateLimiter(o.redis, key, w.limit, w.seconds, 1, { refundOnReject: true });
          if (!res.allowed) {
            retryAfterMs = Math.max(retryAfterMs, res.resetAt.getTime() - Date.now(), 50);
            refusedByShared = shared === true;
            break;
          }
          if (providerWindows.length > 0) charged.push({ key, entries: res.entries ?? [] });
        }
        if (retryAfterMs === 0) return;
        for (const { key, entries } of charged) await refundRateLimitEntries(o.redis, key, entries);
        if (waited + retryAfterMs > maxWaitMs) {
          // An operator must be able to tell their own key's limit from everyone's.
          throw new EdrProviderRequestError(refusedByShared
            ? 'Vendor request budget shared by all connections of this provider exhausted'
            : 'Vendor request budget exhausted', {
            code: 'rate_budget_exhausted',
            reauth: false,
            scope: 'connection',
            retryAfterMs,
          });
        }
        waited += retryAfterMs;
        await sleep(retryAfterMs);
      }
    },
  };
}
