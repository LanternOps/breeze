/**
 * Deploy-key alerts (#8318 wave D-2, spec 2026-10-12 §10.5 and "Decided in
 * wave D-2"). The partner is told when:
 *
 *   - `rate_exceeded`: a key's enrollments pass the expected rate, which is
 *     the per-key or per-partner rate bucket (DEPLOY_KEY_RATE) refusing one;
 *   - `key_parked_cap`: a key's own sub-cap (`max_parked`) is reached: the
 *     enrollment that fills it, or one it turns away;
 *   - `partner_parked_cap`: the partner's holding area
 *     (PARKED_DEVICES_PER_PARTNER_MAX) is reached, the same way;
 *   - `expiring`: an active key expires within DEPLOY_KEY_EXPIRY_WARNING_DAYS
 *     (the daily job, jobs/deployKeyExpiryWarning.ts).
 *
 * "Expected rate" is the DEPLOY_KEY_RATE buckets the spec's §14
 * (deploy-key availability) ties the anomaly alert to; "reached" is §10.5's
 * own word.
 *
 * Who is told: the people who can act on it, the partner's full partner
 * admins, i.e. partner users with access to every organization whose role
 * grants devices:write and organizations:write (the gates of the
 * pre-assignment routes). Not technicians limited to selected orgs: they
 * cannot revoke, rotate or expire (§9.2).
 *
 * How: an in-app notification per recipient (user_notifications), partner-
 * wide (org NULL), linking to the key-management tab. The alert-rule engine
 * does not fit: its alerts are about a device in a customer org, and a parked
 * device never raises one. The always-on record of every refusal is the
 * `agent.enroll` audit row the enrollment route already writes.
 *
 * Deduplication, two layers, as services/contractHourBlockAlerts.ts:
 *   1. a Redis marker per (kind, subject, period), claimed with SET NX before
 *      any database work, so an enrollment storm costs one Redis round-trip
 *      per refused request after the first; released again if delivery fails;
 *   2. the notification dedupe key, unique per (user, key), which still holds
 *      when Redis is down.
 * The period is the UTC day for the refusal alerts (at most one notice per
 * key, or per partner for the partner cap and bucket, per day), and the key's
 * expiry instant for `expiring` (once per key; a rotation is a new key).
 *
 * Never throws into its caller: an alert must never fail or delay an
 * enrollment refusal. Callers on the request path use `queueDeployKeyAlert`.
 */
import { and, eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { partnerDeployKeys } from '../../db/schema';
import { PERMISSIONS } from '../permissions';
import { getRedis } from '../redis';
import { captureException } from '../sentry';
import { createNotification } from '../userNotifications';
import { resolvePartnerUsersWithPermission } from '../usersWithPermission';
import { DEPLOY_KEY_RATE, PARKED_DEVICES_PER_PARTNER_MAX } from '../unassignedPool/limits';

/** A warning goes out this many days before a key expires (spec §10.5). */
export const DEPLOY_KEY_EXPIRY_WARNING_DAYS = 30;

/** Where every deploy-key notice links: the key-management tab of the holding area. */
export const DEPLOY_KEY_ALERT_LINK = '/devices/unassigned#deploy-keys';

const DAY_MS = 86_400_000;
const LOG_PREFIX = '[deployKeyAlerts]';

export type DeployKeyAlert =
  | { kind: 'rate_exceeded'; partnerId: string; deployKeyId: string; bucket: 'key' | 'partner' }
  | { kind: 'key_parked_cap'; partnerId: string; deployKeyId: string; parkedCount: number; maxParked: number }
  | { kind: 'partner_parked_cap'; partnerId: string; deployKeyId: string; parkedCount: number }
  | { kind: 'expiring'; partnerId: string; deployKeyId: string; expiresAt: Date };

export type DeployKeyAlertOutcome =
  | { status: 'sent'; recipients: number }
  | { status: 'duplicate' }
  | { status: 'key_not_found' }
  | { status: 'failed' };

interface KeyFacts {
  name: string;
  imageLabel: string;
  expiresAt: Date;
}

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * The subject and period of one alert. The partner-wide refusals (the partner
 * bucket and the partner cap) are one notice per partner, whichever key hit
 * them; the rest are per key.
 */
export function deployKeyAlertDedupeKey(alert: DeployKeyAlert, now: Date): string {
  switch (alert.kind) {
    case 'rate_exceeded':
      return alert.bucket === 'partner'
        ? `deploy-key:rate_exceeded:partner:${alert.partnerId}:${utcDay(now)}`
        : `deploy-key:rate_exceeded:key:${alert.deployKeyId}:${utcDay(now)}`;
    case 'key_parked_cap':
      return `deploy-key:key_parked_cap:${alert.deployKeyId}:${utcDay(now)}`;
    case 'partner_parked_cap':
      return `deploy-key:partner_parked_cap:${alert.partnerId}:${utcDay(now)}`;
    case 'expiring':
      return `deploy-key:expiring:${alert.deployKeyId}:${alert.expiresAt.getTime()}`;
  }
}

/** How long the Redis marker must outlive its period. */
function markerTtlSeconds(alert: DeployKeyAlert, now: Date): number {
  if (alert.kind === 'expiring') {
    return Math.max(3600, Math.ceil((alert.expiresAt.getTime() - now.getTime()) / 1000)) + 86_400;
  }
  return 2 * 86_400;
}

/** true: this call owns the alert. false: already sent. null: Redis unavailable. */
async function claimMarker(key: string, ttlSeconds: number): Promise<boolean | null> {
  const redis = getRedis();
  if (!redis) return null;
  try {
    return (await redis.set(`${key}:marker`, '1', 'EX', ttlSeconds, 'NX')) === 'OK';
  } catch (err) {
    console.warn(`${LOG_PREFIX} marker claim failed; relying on the notification dedupe key`, key, err instanceof Error ? err.message : err);
    return null;
  }
}

async function releaseMarker(key: string): Promise<void> {
  try {
    await getRedis()?.del(`${key}:marker`);
  } catch (err) {
    console.error(`${LOG_PREFIX} failed to release marker`, key, err instanceof Error ? err.message : err);
  }
}

/**
 * The partner's full partner admins: partner users with access to every org
 * (resolvePartnerUsersWithPermission without an org) holding BOTH permissions
 * the pre-assignment routes require.
 */
export async function resolveDeployKeyAlertRecipients(partnerId: string): Promise<string[]> {
  // Sequential: inside a system context both reads share one transaction.
  const devicesWrite = await resolvePartnerUsersWithPermission(partnerId, PERMISSIONS.DEVICES_WRITE);
  const orgsWrite = await resolvePartnerUsersWithPermission(partnerId, PERMISSIONS.ORGS_WRITE);
  const both = new Set(orgsWrite);
  return [...new Set(devicesWrite)].filter((id) => both.has(id)).sort();
}

function quoted(key: KeyFacts): string {
  return `"${key.name}" (image ${key.imageLabel})`;
}

/** English copy, as every server-written notification. */
export function deployKeyAlertText(alert: DeployKeyAlert, key: KeyFacts, now: Date): {
  title: string;
  message: string;
  type: 'security' | 'system';
  priority: 'normal' | 'high';
} {
  switch (alert.kind) {
    case 'rate_exceeded': {
      const rate = alert.bucket === 'partner' ? DEPLOY_KEY_RATE.perPartner : DEPLOY_KEY_RATE.perKey;
      const scope = alert.bucket === 'partner' ? 'your deploy keys together' : `deploy key ${quoted(key)}`;
      return {
        type: 'security',
        priority: 'high',
        title: 'Deploy-key enrollments above the expected rate',
        message: `Enrollments with ${scope} passed ${rate.limit} in ${Math.round(rate.windowSeconds / 60)} minutes, `
          + 'and further ones are being refused. If you are not imaging machines right now, the key may have leaked: '
          + 'revoke it, which also expires every device it parked.',
      };
    }
    case 'key_parked_cap':
      return {
        type: 'security',
        priority: 'normal',
        title: 'A deploy key reached its parked-device limit',
        message: `Deploy key ${quoted(key)} holds ${alert.parkedCount} of its ${alert.maxParked} devices waiting for assignment, `
          + 'so further enrollments with it are refused until some are assigned or expire. '
          + 'Assign or expire the waiting devices, or revoke the key if you do not recognise them.',
      };
    case 'partner_parked_cap':
      return {
        type: 'security',
        priority: 'normal',
        title: 'The holding area is full',
        message: `${alert.parkedCount} of ${PARKED_DEVICES_PER_PARTNER_MAX} devices are waiting for assignment, `
          + `so further enrollments are refused until some are assigned or expire (the last one used deploy key ${quoted(key)}). `
          + 'Assign or expire the waiting devices.',
      };
    case 'expiring': {
      const days = Math.max(0, Math.ceil((alert.expiresAt.getTime() - now.getTime()) / DAY_MS));
      return {
        type: 'system',
        priority: 'normal',
        title: 'A deploy key expires soon',
        message: `Deploy key ${quoted(key)} expires in ${days} ${days === 1 ? 'day' : 'days'} `
          + `(${alert.expiresAt.toISOString().slice(0, 10)} UTC). Machines imaged with it will stop enrolling then. `
          + 'Rotate it and rebuild the image with the new key.',
      };
    }
  }
}

async function readKey(partnerId: string, deployKeyId: string): Promise<KeyFacts | null> {
  const [row] = await db
    .select({ name: partnerDeployKeys.name, imageLabel: partnerDeployKeys.imageLabel, expiresAt: partnerDeployKeys.expiresAt })
    .from(partnerDeployKeys)
    .where(and(eq(partnerDeployKeys.id, deployKeyId), eq(partnerDeployKeys.partnerId, partnerId)))
    .limit(1);
  return row ?? null;
}

/**
 * Raise one alert: claim the marker, resolve the recipients, write one
 * notification each, all in one system context. Never throws.
 */
export async function raiseDeployKeyAlert(alert: DeployKeyAlert, now: Date = new Date()): Promise<DeployKeyAlertOutcome> {
  const dedupeKey = deployKeyAlertDedupeKey(alert, now);
  const claimed = await claimMarker(dedupeKey, markerTtlSeconds(alert, now));
  if (claimed === false) return { status: 'duplicate' };
  try {
    const outcome = await runOutsideDbContext(() => withSystemDbAccessContext(async (): Promise<DeployKeyAlertOutcome> => {
      const key = await readKey(alert.partnerId, alert.deployKeyId);
      if (!key) return { status: 'key_not_found' };
      const recipients = await resolveDeployKeyAlertRecipients(alert.partnerId);
      const text = deployKeyAlertText(alert, key, now);
      let created = 0;
      for (const userId of recipients) {
        const id = await createNotification({
          userId,
          orgId: null,
          type: text.type,
          priority: text.priority,
          title: text.title,
          message: text.message,
          link: DEPLOY_KEY_ALERT_LINK,
          metadata: { kind: alert.kind, partnerId: alert.partnerId, deployKeyId: alert.deployKeyId },
          dedupeKey,
        });
        if (id) created += 1;
      }
      if (recipients.length === 0) {
        console.warn(JSON.stringify({ event: 'deploy_key_alert_zero_recipients', kind: alert.kind, partnerId: alert.partnerId }));
      }
      return created === 0 && recipients.length > 0 ? { status: 'duplicate' } : { status: 'sent', recipients: created };
    }, 'deployKeyAlerts.raise'));
    if (outcome.status === 'key_not_found' && claimed) await releaseMarker(dedupeKey);
    return outcome;
  } catch (err) {
    console.error(`${LOG_PREFIX} ${alert.kind} alert for partner ${alert.partnerId} failed:`, err instanceof Error ? err.message : err);
    captureException(err);
    if (claimed) await releaseMarker(dedupeKey);
    return { status: 'failed' };
  }
}

/**
 * Fire-and-forget form for the enrollment route: the refusal is answered at
 * once, the alert follows on its own. raiseDeployKeyAlert never rejects; the
 * catch is a guard for that contract.
 */
export function queueDeployKeyAlert(alert: DeployKeyAlert): void {
  void raiseDeployKeyAlert(alert).catch((err) => {
    console.error(`${LOG_PREFIX} unexpected rejection:`, err);
  });
}
