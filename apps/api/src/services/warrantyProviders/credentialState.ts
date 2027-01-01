import { sendOpsAlert } from '../opsAlerts';
import { getRedis } from '../redis';
import type { WarrantyProvider } from './types';

/**
 * Whether a vendor rejects this deployment's warranty credentials (#12931).
 *
 * That is a fault of the deployment, not of a device, so it is kept once for
 * all processes, in Redis. Losing it costs one more vendor request and at most
 * one more alert. Without Redis nothing is remembered and every lookup asks the
 * vendor, as before.
 *
 *   state   set while the vendor rejects the credentials; gone after a lookup it answered
 *   probe   held for an hour after a try, so a rejected vendor is asked at most once an hour
 *   alert   'sent' while the operator knows about it; an undelivered alert is tried again
 */
export interface CredentialRejection {
  status: number;
  since: string;
}

const PROBE_INTERVAL_S = 60 * 60;
const ALERT_CLAIM_S = 10 * 60;
const key = (provider: string, what: 'state' | 'probe' | 'alert') => `warranty:credentials:${provider}:${what}`;

type RedisClient = NonNullable<ReturnType<typeof getRedis>>;

async function withRedis<T>(fallback: T, fn: (redis: RedisClient) => Promise<T>): Promise<T> {
  const redis = getRedis();
  if (!redis) return fallback;
  try {
    return await fn(redis);
  } catch (err) {
    console.warn('[WarrantyCredentials] Redis error:', err instanceof Error ? err.message : err);
    return fallback;
  }
}

/** 401 and 403 speak about the credentials; any other status about the request or the vendor. */
export const isCredentialStatus = (status: number): boolean => status === 401 || status === 403;

export function readCredentialRejection(provider: string): Promise<CredentialRejection | null> {
  return withRedis(null, async (redis) => {
    const raw = await redis.get(key(provider, 'state'));
    return raw ? (JSON.parse(raw) as CredentialRejection) : null;
  });
}

/** False while the vendor rejects the credentials and was tried within the last hour. */
export function mayAskVendor(provider: string): Promise<boolean> {
  return withRedis(true, async (redis) => {
    if (!(await redis.get(key(provider, 'state')))) return true;
    return (await redis.set(key(provider, 'probe'), '1', 'EX', PROBE_INTERVAL_S, 'NX')) === 'OK';
  });
}

export function recordCredentialsRejected(provider: string, status: number): Promise<void> {
  return withRedis(undefined, async (redis) => {
    const rejection: CredentialRejection = { status, since: new Date().toISOString() };
    // NX keeps the time of the first rejection.
    await redis.set(key(provider, 'state'), JSON.stringify(rejection), 'NX');
    await redis.set(key(provider, 'probe'), '1', 'EX', PROBE_INTERVAL_S);
  });
}

/**
 * Only for a lookup the vendor answered. A token alone is not enough: the
 * lookup behind it can still be refused, which would alert again every hour.
 */
export function recordCredentialsAccepted(provider: string): Promise<void> {
  return withRedis(undefined, async (redis) => {
    if (await redis.get(key(provider, 'state'))) {
      await redis.del(key(provider, 'state'), key(provider, 'probe'));
    }
  });
}

/** After a restart the credentials may be new, so the next lookup may try them at once. */
export function allowCredentialProbe(providers: readonly WarrantyProvider[]): Promise<void> {
  return withRedis(undefined, async (redis) => {
    for (const { name } of providers) await redis.del(key(name, 'probe'));
  });
}

/**
 * Tells the operator what changed: one alert when a vendor starts to reject the
 * credentials, one message when it accepts them again. Sends mail or a webhook,
 * so it must run outside a DB context. Never throws.
 */
export function announceCredentialChanges(providers: readonly WarrantyProvider[]): Promise<void> {
  return withRedis(undefined, async (redis) => {
    for (const { name, credentials } of providers) {
      if (!credentials) continue;
      const alertKey = key(name, 'alert');
      if (!credentials.present()) {
        await redis.del(key(name, 'state'), key(name, 'probe'), alertKey);
        continue;
      }
      const rejection = await readCredentialRejection(name);
      if (rejection) {
        if ((await redis.set(alertKey, 'sending', 'EX', ALERT_CLAIM_S, 'NX')) !== 'OK') continue;
        const delivered = await sendOpsAlert({
          title: `${credentials.label} rejects the warranty lookup credentials`,
          body: [
            `Provider: ${credentials.label}`,
            `HTTP status: ${rejection.status}`,
            `Since: ${rejection.since}`,
            `Settings to check: ${credentials.settings}`,
            'Lookups with these credentials are paused and tried again at most once an hour. Warranty dates that are already stored stay as they are.',
          ].join('\n'),
        });
        if (delivered) await redis.set(alertKey, 'sent');
        else await redis.del(alertKey);
      } else if ((await redis.get(alertKey)) === 'sent' && (await redis.del(alertKey)) === 1) {
        await sendOpsAlert({
          title: `${credentials.label} accepts the warranty lookup credentials again`,
          body: `Provider: ${credentials.label}\nWarranty lookups are running again.`,
        });
      }
    }
  });
}
