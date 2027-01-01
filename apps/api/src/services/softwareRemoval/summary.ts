/**
 * Removal progress per inventory title (#8959 W3b), for the titles row:
 * `POST /software-inventory/removals/summary`. Request path, under the
 * caller's DB context (RLS applies on top of the organization filter).
 *
 * Three statements whatever the number of titles: one grouped read of the runs
 * and targets, one of the automatic uninstalls (`automatic.ts`), one of the
 * rules of the default lists.
 *
 * A title matches a run by lowercased name, and by lowercased vendor when the
 * title has one; a title without a vendor matches runs without one (the rule
 * `GET /removals` applies).
 *
 * Site is an app-layer axis: for a caller with a site ceiling, counts and
 * failures cover only devices whose CURRENT site is one of theirs (a device
 * that is gone or has no site is outside), and a run is listed as active only
 * when every device it targets is in their sites, as stop requires. Under a
 * site (`siteId`, #14786) the route passes that one site as `allowedSiteIds`,
 * so the counts cover only devices whose current site is that one, and a run
 * that also reaches another site is not offered to stop from it.
 *
 * #14796, so the line matches what is on the devices:
 * - a removed target whose device reports the title now counts as `found_again`,
 *   and not at all once a later run names the device;
 * - a stopped run's unsettled targets stay counted (`stoppedCounts`) until they
 *   settle, and so do a completed run's that wait for inventory
 *   (`finishedCounts`, #14840). One that cannot settle any more (its device
 *   left the organization or was decommissioned) is not, nor one whose device a
 *   later run names (the drawer shows each device's newest target, a skipped
 *   one included);
 * - automatic uninstalls count only on devices that report the title (name and
 *   vendor: the command itself names no vendor), the devices the drawer lists.
 *   Only when some are queued are the held ones read (#14841) and the count
 *   repeated with them apart.
 */
import { and, eq, sql, type SQL } from 'drizzle-orm';
import {
  softwareRemovalTitleKey,
  type SoftwareRemovalAutomaticState,
  type SoftwareRemovalDeviceState,
  type SoftwareRemovalSummary,
} from '@breeze/shared';
import { db, withDbTransaction } from '../../db';
import { devices, softwareComplianceStatus, softwareInventory, softwarePolicies, softwareRemovalRuns, softwareRemovalRunTargets } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { DEFAULT_BLOCKLIST_NAME, defaultListsByMode } from '../softwareInventoryDefaultLists';
import {
  failedAutomaticName,
  failedAutomaticUninstalls,
  isFailedAutomaticUninstall,
  heldUntil,
  HELD_DISPLAY_MAX_DEVICES,
  isHeldDevice,
  isOpenAutomaticUninstall,
  openAutomaticName,
  openAutomaticUninstalls,
  readHeldDevices,
  SOFTWARE_REMOVAL_RECENT_FAILURE_HOURS,
  type HeldDevices,
} from './automatic';
import type { TypeHoldRow } from '../commandClaimEligibility';
import type { RemovalTitle } from './scope';
import { removalTitleRefusal } from './titleRefusal';

/** A target not settled yet: `uninstalled` waits for the next complete inventory report. */
const UNSETTLED = sql`('queued', 'running', 'uninstalled')`;

const FAILURE_STATUSES: readonly SoftwareRemovalDeviceState[] = ['failed', 'expired', 'still_present'];

const rows = <T>(result: unknown): T[] =>
  (Array.isArray(result) ? result : ((result as { rows?: T[] } | null)?.rows ?? [])) as T[];

/** A later run of the title in the same organization names the target's device, so the drawer shows that one. */
const superseded = (): SQL => sql`EXISTS (
                   SELECT 1 FROM runs newer
                   JOIN ${softwareRemovalRunTargets} nt ON nt.run_id = newer.id
                   WHERE newer.idx = runs.idx AND newer.org_id = runs.org_id
                     AND (newer.created_at, newer.id) > (runs.created_at, runs.id)
                     AND nt.target_device_uuid = t.target_device_uuid)`;

/** Whether the device reports the title now, compared as the drawer's `software` projection compares it. */
const reportsTitle = (deviceId: SQL, lname: SQL, lvendor: SQL): SQL => sql`EXISTS (
        SELECT 1 FROM ${softwareInventory} si
        WHERE si.device_id = ${deviceId} AND lower(btrim(si.name)) = ${lname}
          AND lower(btrim(coalesce(si.vendor, ''))) = coalesce(${lvendor}, ''))`;

function titleValues(titles: readonly RemovalTitle[]): SQL {
  return sql.join(
    titles.map((t, idx) => sql`(${idx}::int, ${t.name.trim().toLowerCase()}::text, ${t.vendor ? t.vendor.trim().toLowerCase() : null}::text)`),
    sql`, `,
  );
}

export async function summarizeRemovals(params: {
  auth: AuthContext;
  allowedSiteIds: string[] | null;
  orgId?: string;
  titles: readonly RemovalTitle[];
}): Promise<SoftwareRemovalSummary> {
  const { auth, allowedSiteIds } = params;
  const summary: SoftwareRemovalSummary = {};
  // One entry per key: titles that differ only in case or spacing are one
  // title, and reading them twice would count their runs twice.
  const titles: RemovalTitle[] = [];
  for (const t of params.titles) {
    const key = softwareRemovalTitleKey(t.name, t.vendor);
    if (summary[key]) continue;
    summary[key] = {
      activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {},
      keepRemoving: false, recentFailures: 0, refusal: removalTitleRefusal(t.name),
    };
    titles.push(t);
  }
  if (titles.length === 0) return summary;
  const keyOf = (idx: number) => softwareRemovalTitleKey(titles[idx]!.name, titles[idx]!.vendor);

  const runOrg = params.orgId ? eq(softwareRemovalRuns.orgId, params.orgId) : auth.orgCondition(softwareRemovalRuns.orgId);
  const policyOrg = params.orgId ? eq(softwarePolicies.orgId, params.orgId) : auth.orgCondition(softwarePolicies.orgId);
  const noDevices = allowedSiteIds !== null && allowedSiteIds.length === 0;
  const siteIn = (siteId: SQL): SQL => {
    if (!allowedSiteIds) return sql`true`;
    if (allowedSiteIds.length === 0) return sql`false`;
    return sql`(${siteId} IS NOT NULL AND ${siteId} IN (${sql.join(allowedSiteIds.map((id) => sql`${id}::uuid`), sql`, `)}))`;
  };
  const deviceOrg = params.orgId ? eq(devices.orgId, params.orgId) : auth.orgCondition(devices.orgId);
  const inScope = sql`${devices.status} <> 'decommissioned' AND ${siteIn(sql`${devices.siteId}`)}${deviceOrg ? sql` AND ${deviceOrg}` : sql``}`;

  if (!noDevices) {
    const inSites = siteIn(sql`targets.site_id`);
    const grouped = rows<{
      idx: number;
      run_id: string;
      run_status: string;
      /** Null: removed, reported again, and named by a later run. */
      target_status: SoftwareRemovalDeviceState | null;
      in_sites: number;
      recent_in_sites: number;
      waiting_in_sites: number;
      all_in_sites: boolean;
    }>(await db.execute(sql`
      WITH titles(idx, lname, lvendor) AS (VALUES ${titleValues(titles)}),
      runs AS (
        SELECT titles.idx, titles.lname, titles.lvendor, ${softwareRemovalRuns.id} AS id,
               ${softwareRemovalRuns.orgId} AS org_id, ${softwareRemovalRuns.status} AS status,
               ${softwareRemovalRuns.createdAt} AS created_at
        FROM titles
        JOIN ${softwareRemovalRuns}
          ON lower(${softwareRemovalRuns.softwareName}) = titles.lname
         AND lower(coalesce(${softwareRemovalRuns.vendor}, '')) = coalesce(titles.lvendor, '')
         AND (titles.lvendor IS NOT NULL OR ${softwareRemovalRuns.vendor} IS NULL)
        ${runOrg ? sql`WHERE ${runOrg}` : sql``}
      ),
      targets AS (
        SELECT runs.idx, runs.id AS run_id, runs.status AS run_status, t.completed_at, d.site_id,
               CASE WHEN runs.status = 'running' AND t.status = 'removed' AND d.org_id = runs.org_id
                         AND ${reportsTitle(sql`d.id`, sql`runs.lname`, sql`runs.lvendor`)}
                    THEN CASE WHEN ${superseded()} THEN NULL ELSE 'found_again' END
                    ELSE t.status END AS target_status,
               (runs.status IN ('stopped', 'completed') AND t.status IN ${UNSETTLED}
                 AND d.org_id = runs.org_id AND d.status <> 'decommissioned'
                 AND NOT ${superseded()}) IS TRUE AS waiting
        FROM runs
        JOIN ${softwareRemovalRunTargets} t ON t.run_id = runs.id
        LEFT JOIN ${devices} d ON d.id = t.target_device_uuid
        WHERE runs.status = 'running'
           OR (runs.status IN ('stopped', 'completed') AND t.status IN ${UNSETTLED})
           OR t.completed_at > now() - make_interval(hours => ${SOFTWARE_REMOVAL_RECENT_FAILURE_HOURS})
      )
      SELECT targets.idx, targets.run_id, targets.run_status, targets.target_status,
             count(*) FILTER (WHERE ${inSites})::int AS in_sites,
             count(*) FILTER (WHERE ${inSites}
               AND targets.completed_at > now() - make_interval(hours => ${SOFTWARE_REMOVAL_RECENT_FAILURE_HOURS}))::int AS recent_in_sites,
             count(*) FILTER (WHERE ${inSites} AND targets.waiting)::int AS waiting_in_sites,
             bool_and(${inSites}) AS all_in_sites
      FROM targets
      GROUP BY targets.idx, targets.run_id, targets.run_status, targets.target_status`));

    // A run counts as active only when every one of its devices is in the caller's sites.
    const runInSites = new Map<string, boolean>();
    for (const row of grouped) {
      if (row.run_status !== 'running') continue;
      runInSites.set(row.run_id, (runInSites.get(row.run_id) ?? true) && row.all_in_sites);
    }
    for (const row of grouped) {
      if (row.target_status === null) continue;
      const entry = summary[keyOf(row.idx)]!;
      if (row.run_status === 'running' && row.in_sites > 0) {
        entry.counts[row.target_status] = (entry.counts[row.target_status] ?? 0) + row.in_sites;
      }
      if (row.waiting_in_sites > 0) {
        const waiting = row.run_status === 'completed' ? entry.finishedCounts : entry.stoppedCounts;
        waiting[row.target_status] = (waiting[row.target_status] ?? 0) + row.waiting_in_sites;
      }
      if (FAILURE_STATUSES.includes(row.target_status)) entry.recentFailures += row.recent_in_sites;
    }
    for (const row of grouped) {
      const entry = summary[keyOf(row.idx)]!;
      if (runInSites.get(row.run_id) && !entry.activeRunIds.includes(row.run_id)) entry.activeRunIds.push(row.run_id);
    }
    for (const entry of Object.values(summary)) entry.activeRunIds.sort();

    // One state per device and title: running over waiting over queued over failed.
    const readAutomatic = async (held: HeldDevices) => rows<{ idx: number; state: SoftwareRemovalAutomaticState; n: number; until?: string | null }>(await db.execute(sql`
      WITH titles(idx, lname, lvendor) AS (VALUES ${titleValues(titles)}),
      uninstalls AS (
        SELECT c.device_id, ${openAutomaticName} AS lname, CASE WHEN c.status = 'sent' THEN 4 WHEN ${isHeldDevice(sql`c.device_id`, held)} THEN 3 ELSE 2 END AS rank
        FROM ${openAutomaticUninstalls()} JOIN ${devices} ON ${devices.id} = c.device_id
        WHERE ${isOpenAutomaticUninstall(sql`${devices.orgId}`)} AND ${inScope}
        UNION ALL
        SELECT s.device_id, ${failedAutomaticName}, 1
        FROM ${failedAutomaticUninstalls()} JOIN ${devices} ON ${devices.id} = s.device_id
        WHERE ${isFailedAutomaticUninstall(sql`${devices.orgId}`)} AND ${inScope}
      ),
      latest AS (
        SELECT titles.idx, u.device_id, max(u.rank) AS rank
        FROM uninstalls u JOIN titles ON titles.lname = u.lname
        WHERE ${reportsTitle(sql`u.device_id`, sql`titles.lname`, sql`titles.lvendor`)}
        GROUP BY titles.idx, u.device_id
      )
      SELECT idx, CASE rank WHEN 4 THEN 'running' WHEN 3 THEN 'waiting' WHEN 2 THEN 'queued' ELSE 'failed' END AS state,
             count(*)::int AS n,
             CASE WHEN rank = 3 AND count(until) = count(*) AND min(until) = max(until) THEN min(until) END AS until
      FROM (SELECT latest.*, ${heldUntil(sql`latest.device_id`, held)} AS until FROM latest) devices_of_title
      GROUP BY idx, rank`));
    let automatic = await readAutomatic({});
    if (automatic.some((row) => row.state === 'queued')) {
      const readHeld = async () => readHeldDevices(rows<TypeHoldRow>(await db.execute(sql`
        SELECT c.id, c.device_id AS "deviceId", c.type, c.payload, c.created_by AS "createdBy"
        FROM ${openAutomaticUninstalls()} JOIN ${devices} ON ${devices.id} = c.device_id
        WHERE c.status = 'pending' AND ${isOpenAutomaticUninstall(sql`${devices.orgId}`)} AND ${inScope}
          AND ${openAutomaticName} IN (${sql.join(titles.map((t) => sql`${t.name.trim().toLowerCase()}`), sql`, `)})
        ORDER BY c.device_id
        LIMIT ${HELD_DISPLAY_MAX_DEVICES * 4}`)));
      let held: HeldDevices = {};
      try {
        held = await withDbTransaction(readHeld);
      } catch (err) {
        console.error('[softwareRemoval summary] the held automatic uninstalls could not be read; they count as queued', err);
      }
      if (Object.keys(held).length > 0) automatic = await readAutomatic(held);
    }
    for (const row of automatic) {
      const entry = summary[keyOf(row.idx)]!;
      entry.automatic[row.state] = row.n;
      if (row.state === 'waiting') entry.automaticWaitingUntil = row.until ?? null;
    }
  }

  // Keep removing: a default list of the organization (one the inventory
  // writes; never one generated from a config policy) has the title's literal
  // denial with `autoRemove: true`: in `software` of the Default Blocklist, in
  // `denied` of the Default Allowlist. With every organization in view, any of them.
  // A deactivated list still holds the title, and removes nothing until it is active again.
  // A list that enforces also says on how many devices it gave up; the counter
  // is one per device and list, so only devices that report the title count.
  const keep = rows<{ idx: number; active: boolean; enforced: boolean; gave_up: number; lists?: string[] }>(await db.execute(sql`
    WITH titles(idx, lname, lvendor) AS (VALUES ${titleValues(titles)}),
    kept AS (
    SELECT DISTINCT titles.idx, titles.lname, titles.lvendor,
           ${softwarePolicies.id} AS policy_id, ${softwarePolicies.name} AS list, ${softwarePolicies.isActive} AS active,
           (${softwarePolicies.isActive} AND ${softwarePolicies.enforceMode}) AS enforced
    FROM titles
    JOIN ${softwarePolicies} ON ${and(defaultListsByMode(), policyOrg)}
    CROSS JOIN LATERAL (
      SELECT CASE WHEN ${softwarePolicies.mode} = 'allowlist' THEN ${softwarePolicies.rules} -> 'denied' ELSE ${softwarePolicies.rules} -> 'software' END AS items
    ) AS denials
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(denials.items) = 'array' THEN denials.items ELSE '[]'::jsonb END
    ) AS rule
    WHERE jsonb_typeof(rule) = 'object'
      AND rule -> 'autoRemove' = 'true'::jsonb
      AND lower(rule ->> 'name') = titles.lname
      AND lower(coalesce(rule ->> 'vendor', '')) = coalesce(titles.lvendor, '')
      AND (strpos(rule ->> 'name', '*') = 0 OR rule -> 'literalName' = 'true'::jsonb)
    )
    SELECT kept.idx, bool_or(kept.active) AS active, bool_or(kept.enforced) AS enforced, coalesce(sum(given_up.n), 0)::int AS gave_up,
           array_agg(DISTINCT kept.list::text) AS lists
    FROM kept
    LEFT JOIN LATERAL (
      SELECT count(*) AS n
      FROM ${softwareComplianceStatus} JOIN ${devices} ON ${devices.id} = ${softwareComplianceStatus.deviceId}
      WHERE ${softwareComplianceStatus.policyId} = kept.policy_id
        AND ${softwareComplianceStatus.remediationStatus} = 'gave_up'
        AND ${inScope}
        AND ${reportsTitle(sql`${devices.id}`, sql`kept.lname`, sql`kept.lvendor`)}
    ) AS given_up ON kept.enforced
    GROUP BY kept.idx`));
  for (const row of keep) {
    const entry = summary[keyOf(row.idx)]!;
    entry.keepRemoving = true;
    entry.keepRemovingInactive = !row.active;
    entry.keepRemovingEnforced = row.enforced;
    entry.keepRemovingGaveUp = row.gave_up;
    if (row.lists?.some((name) => name !== DEFAULT_BLOCKLIST_NAME)) entry.keepRemovingLists = row.lists;
  }

  return summary;
}
