/**
 * W05d — boot-time retirement sweep for legacy alerting.
 *
 * Converts whatever the W05c release left unconverted (self-hosters who never
 * pressed "Convert everything"), retires the unconvertible rows with a reason,
 * and then counts what is still unretired so a skipped or failed sweep is loud
 * rather than silent. Mirrors ensureBuiltInMonitorsForAllPartners: called
 * WITHOUT an enclosing DB context, after the HTTP listener is up, one system
 * authorization context per partner so one failure never
 * blocks the rest. Never refuses boot.
 *
 * Several API processes may sweep at once (#13656 W4f). A partner's sweep is a
 * series of transactions owned by the conversion APIs, each of which takes the
 * partner's conversion lock and waits for it. The sweep's own first transaction
 * for a partner takes that same lock. While a retry is still to come it asks
 * without waiting: if the lock is held, another process (or an operator's
 * preview or "Convert everything") has the partner now, and this pass skips it.
 * The last pass has no retry after it, so it waits. A partner still held after
 * LEGACY_ALERTING_FINAL_LOCK_WAIT_MS is reported as not processed. The unretired
 * rows are always counted at the end.
 */
import { eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../../db';
import { configPolicyAlertRules, configPolicyMonitoringWatches, partners } from '../../../db/schema';
import { LockWaitTimeoutError, takeXactLock } from '../../../db/bootSeedLock';
import { captureException } from '../../sentry';
import { createSystemAuthContext } from '../../featureConfigResolver';
import { previewPartnerConversion, convertPartnerLegacy, retireSource, ConversionError } from './index';
import type { AuthContext } from '../../../middleware/auth';
import type { ConversionSourceTable, PartnerConversionPreview } from './types';

export interface RetiredSource { sourceTable: ConversionSourceTable; sourceId: string; name: string; reason: string; policyId: string | null }

export const LEGACY_ALERTING_RETIREMENT_VERSION = 1;
const MARKER_UNCONVERTIBLE_CAP = 200;
// Match Task 6's removed runtimes. Never sweep network checks or future sources.
const RETIRED_RUNTIME_SOURCE_TABLES: ReadonlySet<ConversionSourceTable> = new Set([
  'config_policy_alert_rules', 'config_policy_monitoring_watches', 'alert_templates',
  'automations', 'config_policy_automations',
]);

export interface LegacyAlertingRemaining { configPolicyAlertRules: number; configPolicyMonitoringWatches: number }
export interface RetirementRunResult {
  partners: number; converted: number; retired: number; failed: number; attempts: number;
  /** Partners the last pass could not process: their lock was still held after its bounded wait. */
  skipped: number;
  remaining: LegacyAlertingRemaining;
}

/** Boot retry schedule: a transient DB failure must not leave rules dead until the next restart. */
export const LEGACY_ALERTING_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

/**
 * Longest the last pass waits for one partner's conversion lock. Far longer than
 * a partner preview or conversion takes: the sweep is detached from boot, and
 * giving up leaves the partner's rows to the next boot.
 */
export const LEGACY_ALERTING_FINAL_LOCK_WAIT_MS = 5 * 60_000;

export class LegacyAlertingUnretiredError extends Error {
  constructor(readonly remaining: LegacyAlertingRemaining) {
    super(
      `Legacy alerting rows are still unretired after the startup retirement sweep: ` +
      `${remaining.configPolicyAlertRules} config_policy_alert_rules, ` +
      `${remaining.configPolicyMonitoringWatches} config_policy_monitoring_watches. ` +
      `Nothing evaluates them any more. Check the earlier [legacy-alerting-retirement] errors, ` +
      `then restart the API to re-run the sweep (unset BREEZE_LEGACY_ALERTING_SWEEP if it was ` +
      `set to false), or run the partner "Convert everything" action.`,
    );
    this.name = 'LegacyAlertingUnretiredError';
  }
}

function sweepEnabled(): boolean {
  return process.env.BREEZE_LEGACY_ALERTING_SWEEP !== 'false';
}

/** Partners that still own an unretired legacy source row, on either axis. */
export async function listPartnersWithUnretiredLegacyAlerting(): Promise<string[]> {
  const rows = await db.execute<{ partner_id: string }>(sql`
    SELECT DISTINCT partner_id FROM (
      SELECT COALESCE(cp.partner_id, o.partner_id) AS partner_id
        FROM config_policy_alert_rules r
        JOIN config_policy_feature_links l ON l.id = r.feature_link_id
        JOIN configuration_policies cp ON cp.id = l.config_policy_id
        LEFT JOIN organizations o ON o.id = cp.org_id
       WHERE r.retired_at IS NULL
      UNION ALL
      SELECT COALESCE(cp.partner_id, o.partner_id)
        FROM config_policy_monitoring_watches w
        JOIN config_policy_monitoring_settings s ON s.id = w.settings_id
        JOIN config_policy_feature_links l ON l.id = s.feature_link_id
        JOIN configuration_policies cp ON cp.id = l.config_policy_id
        LEFT JOIN organizations o ON o.id = cp.org_id
       WHERE w.retired_at IS NULL
      UNION ALL
      SELECT COALESCE(ar.partner_id, o.partner_id)
        FROM alert_rules ar
        JOIN alert_templates t ON t.id = ar.template_id AND t.is_built_in = false
        LEFT JOIN organizations o ON o.id = ar.org_id
       WHERE ar.retired_at IS NULL AND ar.managed_by_monitor_id IS NULL
      UNION ALL
      SELECT COALESCE(t.partner_id, o.partner_id)
        FROM alert_templates t LEFT JOIN organizations o ON o.id = t.org_id
       WHERE t.retired_at IS NULL AND t.managed_by_monitor_id IS NULL AND t.is_built_in = false
      UNION ALL
      SELECT COALESCE(cp.partner_id, o.partner_id)
        FROM config_policy_automations a
        JOIN config_policy_feature_links l ON l.id = a.feature_link_id
        JOIN configuration_policies cp ON cp.id = l.config_policy_id
        LEFT JOIN organizations o ON o.id = cp.org_id
       WHERE a.retired_at IS NULL AND a.trigger_type = 'event' AND a.event_type = 'alert.triggered'
      UNION ALL
      SELECT COALESCE(a.partner_id, o.partner_id)
        FROM automations a LEFT JOIN organizations o ON o.id = a.org_id
       WHERE a.retired_at IS NULL AND a.managed_by_monitor_id IS NULL
         AND a.trigger->>'type' = 'event' AND a.trigger->>'eventType' = 'alert.triggered'
         AND (a.trigger->'filter'->>'ruleId' IS NOT NULL
           OR a.trigger->'filter'->>'configPolicyAlertRuleId' IS NOT NULL)
    ) u
    JOIN partners p ON p.id = u.partner_id AND p.deleted_at IS NULL
  `);
  return rows.map((r) => r.partner_id);
}

export async function retirePreviewRefusals(preview: PartnerConversionPreview, auth: AuthContext): Promise<RetiredSource[]> {
  const retired: RetiredSource[] = [];
  for (const item of preview.unconvertible) {
    if (!RETIRED_RUNTIME_SOURCE_TABLES.has(item.sourceTable)) continue;
    // C1 rehomes these workflows and does not return them as refusals.
    // Defensive compatibility with a stale pre-D12 preview; never disable one.
    if (item.reason === 'unconvertible:alert_workflow_kept') continue;
    // Item reasons are ALREADY prefixed. Only C1's bare blockedBy values
    // are prefixed when it builds the partner preview, not here.
    const reason = item.reason ?? 'unconvertible:unknown';
    try {
      await retireSource(item.sourceTable, item.sourceId, reason, auth);
      retired.push({ sourceTable: item.sourceTable, sourceId: item.sourceId,
        name: item.name, reason, policyId: item.policyId });
    } catch (error) {
      if (error instanceof ConversionError && error.code === 'already_converted') continue;
      throw error;
    }
  }
  return retired;
}

interface InactiveLegacySource {
  sourceTable: 'config_policy_alert_rules' | 'config_policy_monitoring_watches'; sourceId: string; name: string; policyId: string;
}

/** The partner's conversion lock, as `lockConversion` in ./convert takes it. */
const conversionLockKeyText = (partnerId: string) => `monitor-conversion:${partnerId}`;

/**
 * Ask for the partner's conversion lock without waiting. False means another
 * transaction has this partner now. Held until the caller's transaction ends.
 */
async function tryPartnerConversionLock(partnerId: string): Promise<boolean> {
  const rows = await db.execute<{ locked: boolean }>(sql`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${conversionLockKeyText(partnerId)}, 0)) AS locked`);
  return rows[0]?.locked !== false;
}

/**
 * Unretired inline rules and watches under a policy that is not `active`. The
 * partner conversion plan only walks active policies, yet nothing evaluates
 * these rows after this release either, so they are retired and listed with
 * `unconvertible:policy_inactive`. Retiring them BEFORE the conversion also
 * keeps an inactive parent from blocking its active children as
 * `parent_unconverted`. Reads in the caller's system context.
 */
export async function listInactivePolicyLegacySources(partnerId: string): Promise<InactiveLegacySource[]> {
  const rows = await db.execute<{
    source_table: 'config_policy_alert_rules' | 'config_policy_monitoring_watches'; source_id: string; name: string; policy_id: string;
  }>(sql`
    SELECT 'config_policy_alert_rules' AS source_table, r.id AS source_id, r.name, cp.id AS policy_id
      FROM config_policy_alert_rules r
      JOIN config_policy_feature_links l ON l.id = r.feature_link_id
      JOIN configuration_policies cp ON cp.id = l.config_policy_id
      LEFT JOIN organizations o ON o.id = cp.org_id
     WHERE r.retired_at IS NULL AND cp.status <> 'active'
       AND COALESCE(cp.partner_id, o.partner_id) = ${partnerId}
    UNION ALL
    SELECT 'config_policy_monitoring_watches', w.id, COALESCE(w.display_name, w.name), cp.id
      FROM config_policy_monitoring_watches w
      JOIN config_policy_monitoring_settings s ON s.id = w.settings_id
      JOIN config_policy_feature_links l ON l.id = s.feature_link_id
      JOIN configuration_policies cp ON cp.id = l.config_policy_id
      LEFT JOIN organizations o ON o.id = cp.org_id
     WHERE w.retired_at IS NULL AND cp.status <> 'active'
       AND COALESCE(cp.partner_id, o.partner_id) = ${partnerId}
     ORDER BY 1, 2
  `);
  return rows.map((r) => ({ sourceTable: r.source_table, sourceId: r.source_id, name: r.name, policyId: r.policy_id }));
}

async function retireInactivePolicySources(sources: InactiveLegacySource[], auth: AuthContext): Promise<RetiredSource[]> {
  const retired: RetiredSource[] = [];
  const reason = 'unconvertible:policy_inactive';
  for (const item of sources) {
    try {
      await retireSource(item.sourceTable, item.sourceId, reason, auth);
      retired.push({ ...item, reason });
    } catch (error) {
      if (error instanceof ConversionError && error.code === 'already_converted') continue;
      throw error;
    }
  }
  return retired;
}

type PartnerSweep = { converted: number; retired: RetiredSource[] };

/**
 * Null when another transaction has this partner now. With `lockWaitMs` it waits
 * for that one instead, and throws LockWaitTimeoutError if it outlasts the bound.
 */
export async function sweepPartnerLegacyAlerting(partnerId: string, lockWaitMs?: number): Promise<PartnerSweep | null> {
  return runOutsideDbContext(async () => {
    // Conversion APIs own their serializable transactions (D30). Only this first
    // read and the marker write below open a sweep-owned system transaction.
    const inactive = await withSystemDbAccessContext(async () => {
      if (lockWaitMs !== undefined) await takeXactLock(conversionLockKeyText(partnerId), lockWaitMs);
      else if (!await tryPartnerConversionLock(partnerId)) return null;
      return listInactivePolicyLegacySources(partnerId);
    });
    if (inactive === null) return null;
    const auth = createSystemAuthContext();
    const retiredInactive = await retireInactivePolicySources(inactive, auth);
    const preview = await previewPartnerConversion(partnerId, auth, { sources: 'retired_runtime_only' });
    const result = await convertPartnerLegacy(partnerId, preview.previewHash, auth, { sources: 'retired_runtime_only' });
    const retired = [...retiredInactive, ...await retirePreviewRefusals(preview, auth)];
    // A later boot that finds nothing to do keeps the first sweep's summary.
    if (result.converted === 0 && retired.length === 0) return { converted: 0, retired };
    const now = new Date().toISOString();
    await withSystemDbAccessContext(() => db
      .update(partners)
      .set({
        settings: sql`COALESCE(${partners.settings}, '{}'::jsonb) || jsonb_build_object('legacyAlertingRetirement', jsonb_build_object(
          'version', ${LEGACY_ALERTING_RETIREMENT_VERSION}::int,
          'sweptAt', ${now}::text,
          'converted', ${result.converted}::int,
          'retired', ${retired.length}::int,
          'unconvertible', ${JSON.stringify(retired.slice(0, MARKER_UNCONVERTIBLE_CAP))}::jsonb
        ))`,
      })
      .where(eq(partners.id, partnerId)));
    return { converted: result.converted, retired };
  });
}

export async function checkLegacyAlertingRetired(): Promise<LegacyAlertingRemaining> {
  const [row] = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({
          rules: sql<number>`(SELECT count(*)::int FROM ${configPolicyAlertRules} WHERE ${configPolicyAlertRules.retiredAt} IS NULL)`,
          watches: sql<number>`(SELECT count(*)::int FROM ${configPolicyMonitoringWatches} WHERE ${configPolicyMonitoringWatches.retiredAt} IS NULL)`,
        })
        .from(sql`(SELECT 1) AS one`),
    ),
  );
  const remaining = { configPolicyAlertRules: row?.rules ?? 0, configPolicyMonitoringWatches: row?.watches ?? 0 };
  if (remaining.configPolicyAlertRules > 0 || remaining.configPolicyMonitoringWatches > 0) {
    const err = new LegacyAlertingUnretiredError(remaining);
    console.error(`[legacy-alerting-retirement] ${err.message}`);
    captureException(err, undefined, { area: 'legacy_alerting_unretired' });
  }
  return remaining;
}

/** What a conversion fails with when someone else changed or converted the partner's rows meanwhile. */
const CONCURRENT_CONVERSION_CODES: ReadonlySet<string> = new Set(['preview_stale', 'conversion_contended', 'already_converted']);

/**
 * After a failed partner: was it another process's work that got in the way?
 * 'held' when someone has the partner now, 'done' when nothing is left to retire
 * in it. Null is a failure to report.
 */
async function lostPartnerToAnotherProcess(partnerId: string, err: unknown): Promise<'held' | 'done' | null> {
  if (!(err instanceof ConversionError) || !CONCURRENT_CONVERSION_CODES.has(err.code)) return null;
  try {
    return await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      if (!await tryPartnerConversionLock(partnerId)) return 'held';
      return (await listPartnersWithUnretiredLegacyAlerting()).includes(partnerId) ? null : 'done';
    }));
  } catch {
    return null; // The conversion failure is the one to report.
  }
}

/** One partner of a pass that has a retry after it. Null leaves the partner to that retry. */
async function sweepPartnerOrLeaveIt(partnerId: string): Promise<PartnerSweep | null> {
  try {
    return await sweepPartnerLegacyAlerting(partnerId);
  } catch (err) {
    if (await lostPartnerToAnotherProcess(partnerId, err)) return null;
    throw err;
  }
}

/**
 * One partner of the last pass: wait for whoever has it. A conversion lost to a
 * transaction still at work is swept once more, after that one ends. Null when
 * another process finished the partner.
 */
async function sweepPartnerWaiting(partnerId: string, lockWaitMs: number): Promise<PartnerSweep | null> {
  try {
    return await sweepPartnerLegacyAlerting(partnerId, lockWaitMs);
  } catch (err) {
    const lost = await lostPartnerToAnotherProcess(partnerId, err);
    if (lost === 'done') return null;
    if (lost === 'held') return sweepPartnerLegacyAlerting(partnerId, lockWaitMs);
    throw err;
  }
}

/** `finalLockWaitMs` is set on the last pass only. */
async function sweepAllPartnersOnce(finalLockWaitMs?: number): Promise<Omit<RetirementRunResult, 'remaining' | 'attempts'>> {
  let swept = 0, converted = 0, retired = 0, failed = 0, skipped = 0;
  let partnerIds: string[];
  try {
    partnerIds = await runOutsideDbContext(() => withSystemDbAccessContext(listPartnersWithUnretiredLegacyAlerting));
  } catch (err) {
    console.error('[legacy-alerting-retirement] listing partners failed:', err);
    captureException(err, undefined, { area: 'legacy_alerting_sweep' });
    return { partners: 0, converted: 0, retired: 0, failed: 1, skipped: 0 };
  }
  for (const partnerId of partnerIds) {
    try {
      const r = await runOutsideDbContext(() => finalLockWaitMs === undefined
        ? sweepPartnerOrLeaveIt(partnerId) : sweepPartnerWaiting(partnerId, finalLockWaitMs));
      if (r === null) {
        if (finalLockWaitMs === undefined) skipped += 1;
        continue;
      }
      swept += 1; converted += r.converted; retired += r.retired.length;
    } catch (err) {
      if (err instanceof LockWaitTimeoutError) {
        skipped += 1;
        console.error(`[legacy-alerting-retirement] partner ${partnerId} was not processed: ` +
          `another transaction still held its conversion lock after ${err.waitedMs / 1000}s`);
        captureException(err, undefined, { area: 'legacy_alerting_sweep', partnerId });
        continue;
      }
      failed += 1;
      console.error(`[legacy-alerting-retirement] partner ${partnerId} failed:`, err);
      captureException(err, undefined, { area: 'legacy_alerting_sweep', partnerId });
    }
  }
  return { partners: swept, converted, retired, failed, skipped };
}

/**
 * Sweep every partner, re-running the whole pass after each delay while any
 * partner (or the partner listing) failed or was left to another process, then
 * run the count check ONCE so an intermediate transient failure never raises
 * the unretired alarm. The last pass waits for a partner that someone has.
 * Totals accumulate across passes; `failed` and `skipped` are the last pass's.
 */
export async function runLegacyAlertingRetirement(
  options: { retryDelaysMs?: readonly number[]; finalLockWaitMs?: number } = {},
): Promise<RetirementRunResult> {
  const delays = options.retryDelaysMs ?? [];
  let partners = 0, converted = 0, retired = 0, failed = 0, skipped = 0, attempts = 0;
  if (!sweepEnabled()) {
    console.warn('[legacy-alerting-retirement] sweep disabled by BREEZE_LEGACY_ALERTING_SWEEP=false; only counting');
  } else {
    for (let i = 0; ; i++) {
      attempts += 1;
      const last = i >= delays.length;
      const pass = await sweepAllPartnersOnce(last ? options.finalLockWaitMs ?? LEGACY_ALERTING_FINAL_LOCK_WAIT_MS : undefined);
      partners += pass.partners; converted += pass.converted; retired += pass.retired;
      failed = pass.failed; skipped = pass.skipped;
      if ((failed === 0 && skipped === 0) || last) break;
      const why = [
        ...(failed > 0 ? [`${failed} failure(s)`] : []),
        ...(skipped > 0 ? [`${skipped} partner(s) left to another process`] : []),
      ].join(', ');
      console.warn(`[legacy-alerting-retirement] ${why}; retrying in ${Math.round(delays[i]! / 1000)}s`);
      await new Promise((resolve) => setTimeout(resolve, delays[i]));
    }
  }
  const remaining = await checkLegacyAlertingRetired();
  return { partners, converted, retired, failed, skipped, attempts, remaining };
}
