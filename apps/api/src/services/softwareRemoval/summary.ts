/**
 * Removal progress per inventory title (#8959 W3b), for the titles row:
 * `POST /software-inventory/removals/summary`. Request path, under the
 * caller's DB context (RLS applies on top of the organization filter).
 *
 * Two statements whatever the number of titles: one grouped read of the runs
 * and targets, one read of the Default Blocklist rules.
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
 */
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import {
  softwareRemovalTitleKey,
  type SoftwareRemovalSummary,
  type SoftwareRemovalTargetStatus,
} from '@breeze/shared';
import { db } from '../../db';
import { softwarePolicies, softwareRemovalRuns } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { DEFAULT_BLOCKLIST_NAME } from '../softwareInventoryDefaultLists';
import type { RemovalTitle } from './scope';

/** Failed, expired or still present within this window count as recent failures. */
export const SOFTWARE_REMOVAL_RECENT_FAILURE_HOURS = 24;

const FAILURE_STATUSES: readonly SoftwareRemovalTargetStatus[] = ['failed', 'expired', 'still_present'];

const rows = <T>(result: unknown): T[] =>
  (Array.isArray(result) ? result : ((result as { rows?: T[] } | null)?.rows ?? [])) as T[];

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
    summary[key] = { activeRunIds: [], counts: {}, keepRemoving: false, recentFailures: 0 };
    titles.push(t);
  }
  if (titles.length === 0) return summary;
  const keyOf = (idx: number) => softwareRemovalTitleKey(titles[idx]!.name, titles[idx]!.vendor);

  const runOrg = params.orgId ? eq(softwareRemovalRuns.orgId, params.orgId) : auth.orgCondition(softwareRemovalRuns.orgId);
  const policyOrg = params.orgId ? eq(softwarePolicies.orgId, params.orgId) : auth.orgCondition(softwarePolicies.orgId);
  const noDevices = allowedSiteIds !== null && allowedSiteIds.length === 0;

  if (!noDevices) {
    const inSites = allowedSiteIds
      ? sql`(d.site_id IS NOT NULL AND d.site_id IN (${sql.join(allowedSiteIds.map((id) => sql`${id}::uuid`), sql`, `)}))`
      : sql`true`;
    const grouped = rows<{
      idx: number;
      run_id: string;
      run_status: string;
      target_status: SoftwareRemovalTargetStatus;
      in_sites: number;
      recent_in_sites: number;
      all_in_sites: boolean;
    }>(await db.execute(sql`
      WITH titles(idx, lname, lvendor) AS (VALUES ${titleValues(titles)}),
      runs AS (
        SELECT titles.idx, ${softwareRemovalRuns.id} AS id, ${softwareRemovalRuns.status} AS status
        FROM titles
        JOIN ${softwareRemovalRuns}
          ON lower(${softwareRemovalRuns.softwareName}) = titles.lname
         AND lower(coalesce(${softwareRemovalRuns.vendor}, '')) = coalesce(titles.lvendor, '')
         AND (titles.lvendor IS NOT NULL OR ${softwareRemovalRuns.vendor} IS NULL)
        ${runOrg ? sql`WHERE ${runOrg}` : sql``}
      )
      SELECT runs.idx, runs.id AS run_id, runs.status AS run_status, t.status AS target_status,
             count(*) FILTER (WHERE ${inSites})::int AS in_sites,
             count(*) FILTER (WHERE ${inSites}
               AND t.completed_at > now() - make_interval(hours => ${SOFTWARE_REMOVAL_RECENT_FAILURE_HOURS}))::int AS recent_in_sites,
             bool_and(${inSites}) AS all_in_sites
      FROM runs
      JOIN software_removal_run_targets t ON t.run_id = runs.id
      LEFT JOIN devices d ON d.id = t.target_device_uuid
      WHERE runs.status = 'running'
         OR t.completed_at > now() - make_interval(hours => ${SOFTWARE_REMOVAL_RECENT_FAILURE_HOURS})
      GROUP BY runs.idx, runs.id, runs.status, t.status`));

    // A run counts as active only when every one of its devices is in the caller's sites.
    const runInSites = new Map<string, boolean>();
    for (const row of grouped) {
      if (row.run_status !== 'running') continue;
      runInSites.set(row.run_id, (runInSites.get(row.run_id) ?? true) && row.all_in_sites);
    }
    for (const row of grouped) {
      const entry = summary[keyOf(row.idx)]!;
      if (row.run_status === 'running' && row.in_sites > 0) {
        entry.counts[row.target_status] = (entry.counts[row.target_status] ?? 0) + row.in_sites;
      }
      if (FAILURE_STATUSES.includes(row.target_status)) entry.recentFailures += row.recent_in_sites;
    }
    for (const row of grouped) {
      const entry = summary[keyOf(row.idx)]!;
      if (runInSites.get(row.run_id) && !entry.activeRunIds.includes(row.run_id)) entry.activeRunIds.push(row.run_id);
    }
    for (const entry of Object.values(summary)) entry.activeRunIds.sort();
  }

  // Keep removing: the organization's Default Blocklist (the one the inventory
  // writes; never one generated from a config policy) has the title's literal
  // rule with `autoRemove: true`. With every organization in view, any of them.
  const keep = rows<{ idx: number }>(await db.execute(sql`
    WITH titles(idx, lname, lvendor) AS (VALUES ${titleValues(titles)})
    SELECT DISTINCT titles.idx
    FROM titles
    JOIN ${softwarePolicies} ON ${and(
      eq(softwarePolicies.name, DEFAULT_BLOCKLIST_NAME),
      eq(softwarePolicies.mode, 'blocklist'),
      eq(softwarePolicies.isActive, true),
      isNull(softwarePolicies.managedByLinkId),
      policyOrg,
    )}
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(${softwarePolicies.rules} -> 'software') = 'array'
           THEN ${softwarePolicies.rules} -> 'software' ELSE '[]'::jsonb END
    ) AS rule
    WHERE jsonb_typeof(rule) = 'object'
      AND rule -> 'autoRemove' = 'true'::jsonb
      AND lower(rule ->> 'name') = titles.lname
      AND lower(coalesce(rule ->> 'vendor', '')) = coalesce(titles.lvendor, '')
      AND (strpos(rule ->> 'name', '*') = 0 OR rule -> 'literalName' = 'true'::jsonb)`));
  for (const row of keep) summary[keyOf(row.idx)]!.keepRemoving = true;

  return summary;
}
