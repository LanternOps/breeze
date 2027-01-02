import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, gt, isNotNull, isNull, lte, sql } from 'drizzle-orm';

import { ipClassifyProvider } from '../config/env';
import { partnerTrustMode } from '../config/partnerTrustMode';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { devices, organizations, partners } from '../db/schema';
import { classifyIp, type IpClassification, type IpClassifyTarget } from '../services/ipClassify';
import { offlineBaselineComplete, offlineDataRefreshedAt } from '../services/ipClassifyOffline';
import {
  IP_CLASS_SOURCE_NONE,
  IP_CLASS_SOURCE_OFFLINE_PARTIAL,
  classifierFor,
  isNonPublicAddress,
  isOfflineBaselineClear,
} from '../services/ipClassifyOfflineData';
import { partnerForDevice } from '../services/partnerTrust.repo';
import { createSuspendedAbuseSetCache, restrictOnHardDeny, tryAutoPromote } from '../services/partnerTrustPromotion';
import { runBillingFraudFlagSweep } from '../services/partnerTrustFraudFlags';
import { billingFraudFlagsEnabled } from '../config/env';
import { IP_CLASSIFY_BACKFILL_JOB, runIpClassifyBackfill, scheduleIpClassifyBackfill } from './ipClassifyBackfill';
import { jobSchedule } from './scheduleRegistry';

export const IP_CLASSIFY_JOB = 'ip-classify';
export const PARTNER_TRUST_PROMOTE_JOB = 'partner-trust-promote';
const PROMOTE_REPEAT_ID = 'partner-trust-promote-repeat';
/** billing#51: pulls billing fraud flags and restricts the flagged partners. */
export const PARTNER_TRUST_FRAUD_FLAGS_JOB = 'partner-trust-fraud-flags';
const FRAUD_FLAGS_REPEAT_ID = 'partner-trust-fraud-flags-repeat';
// Sub-hourly tick, so `every` rather than a scheduleRegistry cron slot.
const FRAUD_FLAGS_EVERY_MS = 2 * 60 * 1_000;

/**
 * Minimum gap between signup-IP classification attempts for one partner. The
 * promote job runs every 15 minutes; without this bound a provider outage
 * would hammer the classification API once per partner per run.
 */
const IP_BACKFILL_RETRY_MS = 60 * 60 * 1_000;

type ProbationPartner = {
  id: string;
  signupIp: string | null;
  signupIpClass: string;
  signupIpClassifiedAt: Date | null;
  signupIpClassSource: string | null;
};

/**
 * Signup IPs are classified once, at email verification. A deployment that
 * configures a provider afterwards would otherwise leave every existing
 * partner on `signup_ip_class='unknown'` forever — which
 * `promotionDecision` blocks as `signup_ip_unclassified`, so auto-promotion
 * could never fire. Backfill those partners here, bounded by
 * IP_BACKFILL_RETRY_MS. A failed lookup yields `unknown` again (preserved, not
 * upgraded); partners with no recorded signup IP stay blocked for manual
 * review.
 *
 * With no keyed provider the offline baseline (#11698) classifies instead.
 * Its "checked, nothing found" (`unknown` + source `offline`) is left alone
 * while it is still valid: younger than OFFLINE_CLEAR_MAX_AGE_MS and newer
 * than the last refresh of the offline data. Otherwise it is re-checked, as
 * is a partial (Tor-only/stale-data) result or a row classified before the
 * source was recorded.
 */
async function backfillSignupIpClass(partner: ProbationPartner): Promise<void> {
  if (!partner.signupIp || partner.signupIpClass !== 'unknown') return;
  const classifier = classifierFor(ipClassifyProvider());
  const classifiedAt = partner.signupIpClassifiedAt;
  if (isOfflineBaselineClear(partner.signupIpClass, partner.signupIpClassSource, classifier, classifiedAt, new Date())) {
    const refreshedAt = offlineDataRefreshedAt();
    const superseded = refreshedAt !== null && classifiedAt !== null && classifiedAt < refreshedAt;
    if (!superseded) return;
  }
  const lastAttempt = partner.signupIpClassifiedAt?.getTime();
  if (lastAttempt !== undefined && Date.now() - lastAttempt < IP_BACKFILL_RETRY_MS) return;

  const classification = await classifyIp(partner.signupIp);
  await runOutsideDbContext(() => withSystemDbAccessContext(() => db.update(partners).set({
    signupIpClass: classification.ipClass,
    signupIpAsn: classification.asn,
    // Stamped even when the result is still `unknown`: this column is what
    // bounds the retry cadence above.
    signupIpClassifiedAt: new Date(),
    signupIpClassSource: classification.provider,
  // Only while still unknown: the ip-classify job may have written a real
  // class while this lookup waited on the offline data.
  }).where(and(eq(partners.id, partner.id), eq(partners.signupIpClass, 'unknown'))), 'partnerTrustJobs.backfillSignupIpClass'));
}

/** Sorts before every random id. */
const LOWEST_ID = '00000000-0000-0000-0000-000000000000';

/** Devices of one partner whose enrolment address is judged per run; the rest follow 15 minutes later. */
const DEVICE_ADDRESSES_PER_RUN = 25;

/** Lookups without an answer in a row after which a run goes on with the next partner. */
const MAX_UNANSWERED_ADDRESSES = 3;
/** Partners in a row that got no answer at all after which a run stops asking: the classifier is away. */
const MAX_UNANSWERED_PARTNERS = 3;
/** How long a run asks for device addresses. The jobs that judge new sign-ups wait behind it in the same queue. */
const DEVICE_ADDRESSES_MAX_MS = 5 * 60 * 1000;

/**
 * Whether the answer settles the address. "Nothing found" does so only when the
 * classifier really looked: not after a failed lookup, and not from offline
 * lists that were missing or out of date at that moment.
 */
function wasJudged(ip: string, classification: IpClassification): boolean {
  if (classification.ipClass !== 'unknown' || isNonPublicAddress(ip)) return true;
  if (classification.provider === IP_CLASS_SOURCE_NONE) return false;
  return classification.provider !== IP_CLASS_SOURCE_OFFLINE_PARTIAL || offlineBaselineComplete();
}

/** Store a device's class, unless its address changed since. Returns whether a row was written. */
async function storeDeviceClass(deviceId: string, ip: string, classification: IpClassification): Promise<boolean> {
  const updated = await runOutsideDbContext(() => withSystemDbAccessContext(() => db.update(devices).set({
    enrollmentIpClass: classification.ipClass,
    enrollmentIpAsn: classification.asn,
    enrollmentIpClassifiedAt: new Date(),
  }).where(and(eq(devices.id, deviceId), eq(devices.enrollmentIp, ip)))
    .returning({ id: devices.id }), 'partnerTrustJobs.storeDeviceClass'));
  return updated.length > 0;
}

/**
 * Judges the enrolment addresses of a probation partner's devices that have no
 * answer yet. The `ip-classify` job normally did so at enrolment; this finds the
 * work in the device rows when that job never ran or got no answer. An address
 * without an answer stays unjudged and holds the promotion of its own partner
 * (`device_ip_unclassified`); staff see it in the trust queue and are told once
 * nothing else holds the partner back (services/partnerTrustPromotion.ts).
 *
 * The order is random, so an address that never gets an answer cannot keep the
 * ones behind it from being asked. Returns whether the classifier answered for
 * this partner at all, or `nothing` when it was not asked.
 */
async function classifyUnjudgedDeviceAddresses(partnerId: string): Promise<'answered' | 'unanswered' | 'nothing'> {
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .select({ id: devices.id, ip: devices.enrollmentIp })
    .from(devices)
    .innerJoin(organizations, eq(devices.orgId, organizations.id))
    .where(and(
      eq(organizations.partnerId, partnerId),
      isNotNull(devices.enrollmentIp),
      eq(devices.enrollmentIpClass, 'unknown'),
      isNull(devices.enrollmentIpClassifiedAt),
    ))
    .orderBy(sql`random()`)
    .limit(DEVICE_ADDRESSES_PER_RUN), 'partnerTrustJobs.unjudgedDevices'));
  if (rows.length === 0) return 'nothing';
  let answered = false;
  let missesInARow = 0;
  const answers = new Map<string, IpClassification>();
  for (const row of rows) {
    if (!row.ip) continue;
    const known = answers.get(row.ip);
    const classification = known ?? await classifyIp(row.ip);
    answers.set(row.ip, classification);
    if (wasJudged(row.ip, classification)) {
      answered = true;
      missesInARow = 0;
      await storeDeviceClass(row.id, row.ip, classification);
      continue;
    }
    if (known) continue;
    missesInARow += 1;
    if (missesInARow >= MAX_UNANSWERED_ADDRESSES) break;
  }
  return answered ? 'answered' : 'unanswered';
}

/**
 * Evaluates every probation partner once. The run starts behind a random id and
 * wraps around, so when it has to stop asking the classifier it is not always
 * the same partners that come last. `startAfter` is for tests.
 */
export async function runPartnerTrustPromote(
  options: { startAfter?: string } = {},
): Promise<{ processed: number; promoted: number }> {
  const startAfter = options.startAfter ?? randomUUID();
  let cursor = startAfter;
  let wrapped = false;
  let processed = 0;
  let promoted = 0;
  let partnersUnanswered = 0;
  const askUntil = Date.now() + DEVICE_ADDRESSES_MAX_MS;
  // The suspended-for-abuse side of the hard-deny check is the same for every
  // partner, so it is built once and shared, and rebuilt when it is older than
  // SUSPENDED_SET_MAX_AGE_MS (#11560).
  const suspendedSets = createSuspendedAbuseSetCache();
  for (;;) {
    const batch = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
      .select({
        id: partners.id,
        signupIp: partners.signupIp,
        signupIpClass: partners.signupIpClass,
        signupIpClassifiedAt: partners.signupIpClassifiedAt,
        signupIpClassSource: partners.signupIpClassSource,
      })
      .from(partners)
      .where(and(
        eq(partners.trustState, 'probation'),
        gt(partners.id, cursor),
        wrapped ? lte(partners.id, startAfter) : undefined,
      ))
      .orderBy(asc(partners.id))
      .limit(200), 'partnerTrustJobs.promote'));
    for (const partner of batch) {
      processed += 1;
      try {
        try {
          await backfillSignupIpClass(partner);
        } catch (error) {
          // The backfill is an enhancement: on failure the partner keeps
          // `signup_ip_class='unknown'`, which promotionDecision still blocks
          // as `signup_ip_unclassified`. Don't skip the hard-deny evaluation
          // that tryAutoPromote performs just because the lookup failed.
          console.warn(`[partnerTrustJobs] signup-IP backfill failed for partner ${partner.id}`, error);
        }
        try {
          if (partnersUnanswered < MAX_UNANSWERED_PARTNERS && Date.now() < askUntil) {
            const outcome = await classifyUnjudgedDeviceAddresses(partner.id);
            if (outcome === 'answered') partnersUnanswered = 0;
            if (outcome === 'unanswered') partnersUnanswered += 1;
            if (partnersUnanswered === MAX_UNANSWERED_PARTNERS) {
              console.warn('[partnerTrustJobs] the IP classifier gives no answer; device addresses stay open until the next run');
            }
          }
        } catch (error) {
          // The addresses stay unjudged, which holds the promotion below.
          console.warn(`[partnerTrustJobs] device address classification failed for partner ${partner.id}`, error);
        }
        // tryAutoPromote evaluates hard denies itself (and restricts when one
        // matches), so this is the single evaluation per partner — a failure
        // anywhere in it, including building the suspended set, skips this
        // partner rather than aborting the batch, and never falls through to
        // a promotion we couldn't justify.
        const suspendedSet = await suspendedSets.get();
        if (await tryAutoPromote(partner.id, { suspendedSet })) promoted += 1;
      } catch (error) {
        console.warn(`[partnerTrustJobs] promotion evaluation failed for partner ${partner.id}`, error);
        continue;
      }
    }
    if (batch.length === 200) {
      cursor = batch.at(-1)!.id;
      continue;
    }
    if (wrapped) break;
    wrapped = true;
    cursor = LOWEST_ID;
  }
  return { processed, promoted };
}

export async function processPartnerTrustJob(
  job: { name: string; data: unknown },
): Promise<unknown | undefined> {
  if (job.name === PARTNER_TRUST_FRAUD_FLAGS_JOB) {
    // The sweep checks its own gates (flag, enforce mode, billing URL) so a
    // repeatable left over from an earlier configuration is a no-op.
    return runBillingFraudFlagSweep();
  }
  if (job.name === PARTNER_TRUST_PROMOTE_JOB) {
    if (partnerTrustMode() === 'off') return { skipped: true };
    return runPartnerTrustPromote();
  }
  if (job.name === IP_CLASSIFY_BACKFILL_JOB) {
    if (partnerTrustMode() === 'off') return { skipped: true };
    return runIpClassifyBackfill();
  }
  if (job.name !== IP_CLASSIFY_JOB) return undefined;
  if (partnerTrustMode() === 'off') return { skipped: true };

  const target = parseIpClassifyTarget(job.data);
  if (!target) return { skipped: true, reason: 'invalid_target' };
  return classifyStoredIp(target);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseIpClassifyTarget(data: unknown): IpClassifyTarget | null {
  if (!data || typeof data !== 'object') return null;
  const value = data as Record<string, unknown>;
  if (typeof value.ip !== 'string' || value.ip.length === 0 || value.ip.length > 45) return null;
  if (value.kind === 'partner' && typeof value.partnerId === 'string' && UUID_RE.test(value.partnerId)) {
    return { kind: 'partner', partnerId: value.partnerId, ip: value.ip };
  }
  if (value.kind === 'device' && typeof value.deviceId === 'string' && UUID_RE.test(value.deviceId)) {
    return { kind: 'device', deviceId: value.deviceId, ip: value.ip };
  }
  return null;
}

/**
 * The job names WHICH row to classify; the address classified is the one the
 * server stored on it. A job whose IP is not that row's stored IP, or (for a
 * partner) whose signup IP already has a class, changes nothing — the same
 * guards the promote sweep's backfill applies. The write repeats both checks,
 * and hard denies are re-evaluated only when this job's write landed.
 */
async function classifyStoredIp(target: IpClassifyTarget): Promise<unknown> {
  const inSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

  if (target.kind === 'partner') {
    const [stored] = await inSystem(() => db
      .select({ signupIp: partners.signupIp, signupIpClass: partners.signupIpClass })
      .from(partners)
      .where(eq(partners.id, target.partnerId))
      .limit(1));
    if (!stored || stored.signupIp !== target.ip || stored.signupIpClass !== 'unknown') {
      return { skipped: true, reason: 'not_the_stored_unclassified_ip' };
    }
    const classification = await classifyIp(target.ip);
    const updated = await inSystem(() => db.update(partners).set({
      signupIpClass: classification.ipClass,
      signupIpAsn: classification.asn,
      signupIpClassifiedAt: new Date(),
      signupIpClassSource: classification.provider,
    }).where(and(
      eq(partners.id, target.partnerId),
      eq(partners.signupIp, target.ip),
      eq(partners.signupIpClass, 'unknown'),
    )).returning({ id: partners.id }));
    if (updated.length > 0) await evaluateHardDenies(target.partnerId);
    return classification;
  }

  const [stored] = await inSystem(() => db
    .select({ enrollmentIp: devices.enrollmentIp })
    .from(devices)
    .where(eq(devices.id, target.deviceId))
    .limit(1));
  if (!stored || stored.enrollmentIp !== target.ip) {
    return { skipped: true, reason: 'not_the_stored_ip' };
  }
  // A re-enrolment from a new address re-classifies the device, so the class
  // is not required to be unknown here; the address must still be the stored one.
  const classification = await classifyIp(target.ip);
  // No answer: the row stays unjudged and the promotion run asks again.
  if (!wasJudged(target.ip, classification)) return classification;
  if (await storeDeviceClass(target.deviceId, target.ip, classification)) {
    const partnerId = await partnerForDevice(target.deviceId);
    if (partnerId) await evaluateHardDenies(partnerId);
  }
  return classification;
}

async function evaluateHardDenies(partnerId: string): Promise<void> {
  try {
    await restrictOnHardDeny(partnerId);
  } catch (error) {
    // Same as runPartnerTrustPromote: a hard-deny evaluation failure must
    // not fail the ip-classify job itself — the classification above is
    // still valid and should be returned.
    console.warn(`[partnerTrustJobs] hard-deny evaluation failed for partner ${partnerId}`, error);
  }
}

export async function schedulePartnerTrustJobs(queue: Queue): Promise<void> {
  const existing = await queue.getRepeatableJobs();
  // Billing fraud flags (billing#51): always clear an earlier repeatable so a
  // region that turns the flag off stops pulling; add it back only when on.
  for (const job of existing) {
    if (job.name === PARTNER_TRUST_FRAUD_FLAGS_JOB) await queue.removeRepeatableByKey(job.key);
  }
  if (billingFraudFlagsEnabled() && partnerTrustMode() === 'enforce') {
    await queue.add(PARTNER_TRUST_FRAUD_FLAGS_JOB, {}, {
      jobId: FRAUD_FLAGS_REPEAT_ID,
      repeat: { every: FRAUD_FLAGS_EVERY_MS },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 25 },
    });
  }
  if (partnerTrustMode() === 'off') return;
  for (const job of existing) {
    if (job.name === PARTNER_TRUST_PROMOTE_JOB) await queue.removeRepeatableByKey(job.key);
  }
  await queue.add(PARTNER_TRUST_PROMOTE_JOB, {}, {
    jobId: PROMOTE_REPEAT_ID,
    repeat: { pattern: jobSchedule('partner-trust-promote') },
    removeOnComplete: { count: 10 },
    removeOnFail: { count: 25 },
  });
  try {
    await scheduleIpClassifyBackfill(queue);
  } catch (error) {
    // The backfill is a one-off catch-up; failing to enqueue it must not stop
    // the worker from booting. The next boot tries again.
    console.warn('[partnerTrustJobs] could not enqueue the IP-classification backfill', error);
  }
}
