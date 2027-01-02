import { and, asc, eq, gt, or, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { patchJobs } from '../db/schema';
import { patchRunPolicyStands } from '../services/patchRunPolicy';
import { installTakesPlace, PATCH_INSTALLS_PER_SITE, PATCH_RUN_LONGEST_MS, patchRunEndsAt } from '../services/patchSiteInstalls';
import { captureException } from '../services/sentry';
import { PG_UUID_REGEX } from '../utils/uuid';
import {
  countDevicesWithoutRow,
  enqueuePatchJobDevice,
  INTERRUPTED_AFTER_MS,
  PATCH_RUN_START_LIMIT_MS,
  patchRunLookedAfterAt,
  RECONCILE_MIN_AGE_MS,
  stopPatchRun,
} from './patchJobExecutor';

/**
 * Gives the devices of running patch jobs their turn, once a minute, as a part
 * of the patch scheduler's tick.
 *
 * A device waits for its turn when its site has PATCH_INSTALLS_PER_SITE installs
 * at work (services/patchSiteInstalls.ts). It has no queue job then and no row:
 * a target of a running job without a result row and without an install command
 * is what "waiting" means, whatever became of its queue job. The pass counts the
 * free places of each site and queues as many of its waiting devices. The device's
 * own job decides everything again, the place included, so two passes at once, or
 * a pass beside a run that has just started, send nothing twice and never more
 * than the site takes.
 *
 * Whose turn it is: at a site, the run that has the fewest installs at work there
 * (then the older run). The order of a run's devices changes every few minutes, so
 * that some whose preparation always fails do not keep the places from the others.
 * A device that went offline meanwhile takes no place and has its turn at once: its
 * install is written down for its return, or it is left out, as the policy says. In the queue, which all sites share, the organizations
 * take turns, and the runs of one organization do.
 *
 * How long: until the run ends (`patchRunEndsAt`). A run that no pass looked
 * after for INTERRUPTED_AFTER_MS was interrupted: it goes on only when its policy
 * stands as it was at the run's time, and after PATCH_RUN_START_LIMIT_MS not at
 * all. The same holds for a run that an earlier version started, counted from its
 * last install, also when queue jobs of it are left. Its installs under way keep
 * their own results; the other devices are recorded as not sent.
 */
export interface PatchTurnsResult {
  queued: number;
  stoppedRuns: number;
}

/** How long the devices of a run keep their order. */
const SAME_ORDER_MS = 10 * 60_000;
const LOG = '[PatchRunTurns]';

const system = <T>(fn: () => Promise<T>, label: string): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn, label));

function report(what: string, error: unknown, tags?: Record<string, string>): void {
  console.error(`${LOG} ${what}:`, error instanceof Error ? error.message : error);
  captureException(error instanceof Error ? error : new Error(String(error)), undefined, tags, { fingerprint: ['patch-run-turns'] });
}

const STARTED_AT_SQL = sql`COALESCE(${patchJobs.startedAt}, ${patchJobs.scheduledAt}, ${patchJobs.createdAt})`;

/** The running jobs that can still start installs. `devices_failed`: a version without turns counts waiting devices there. */
function readOpenRuns(now: number) {
  return system(() => db
    .select({
      id: patchJobs.id,
      orgId: patchJobs.orgId,
      targets: patchJobs.targets,
      configPolicyId: patchJobs.configPolicyId,
      startedAt: patchJobs.startedAt,
      scheduledAt: patchJobs.scheduledAt,
      createdAt: patchJobs.createdAt,
      turnsCheckedAt: patchJobs.turnsCheckedAt,
    })
    .from(patchJobs)
    .where(and(
      eq(patchJobs.status, 'running'),
      or(gt(patchJobs.devicesPending, 0), gt(patchJobs.devicesFailed, 0)),
      sql`${STARTED_AT_SQL} < ${new Date(now - RECONCILE_MIN_AGE_MS).toISOString()}`,
      sql`${STARTED_AT_SQL} > ${new Date(now - PATCH_RUN_LONGEST_MS).toISOString()}`,
    ))
    .orderBy(asc(patchJobs.startedAt), asc(patchJobs.id)), 'patchRunTurns.runs');
}
type OpenRun = Awaited<ReturnType<typeof readOpenRuns>>[number];

export type PatchTurn = { runId: string; orgId: string; deviceId: string };

/**
 * One statement for all runs and sites. `taken` and `waiting` are read first and
 * apart: row security hides the statistics of these tables, and in one step the
 * planner can choose to read every command there ever was.
 */
export const patchTurnsQuery = (runIds: readonly string[], now: number) => sql`
  WITH run AS MATERIALIZED (
    SELECT id, org_id, started_at,
           CASE WHEN jsonb_typeof(targets->'deviceIds') = 'array' THEN targets->'deviceIds' ELSE '[]'::jsonb END AS device_ids
    FROM patch_jobs WHERE id = ANY(${`{${runIds.join(',')}}`}::uuid[])
  ), target AS MATERIALIZED (
    SELECT DISTINCT run.id AS run_id, run.org_id, run.started_at,
           CASE WHEN e.id ~* ${PG_UUID_REGEX.source} THEN e.id::uuid END AS device_id
    FROM run CROSS JOIN LATERAL jsonb_array_elements_text(run.device_ids) AS e(id)
  ), waiting AS MATERIALIZED (
    SELECT t.run_id, t.org_id, t.started_at, t.device_id, d.site_id, d.status = 'online' AS needs_place
    FROM target t JOIN devices d ON d.id = t.device_id AND d.org_id = t.org_id
    WHERE NOT EXISTS (SELECT 1 FROM patch_job_results r WHERE r.device_id = t.device_id AND r.job_id = t.run_id)
      AND NOT EXISTS (SELECT 1 FROM device_commands c WHERE c.device_id = t.device_id AND c.type = 'install_patches'
        AND c.payload->>'patchJobId' = t.run_id::text)
  ), taken AS MATERIALIZED (
    SELECT devices.site_id, device_commands.payload->>'patchJobId' AS run_id, count(*) AS installs
    FROM device_commands JOIN devices ON devices.id = device_commands.device_id
    WHERE device_commands.status IN ('pending', 'sent') AND ${installTakesPlace()}
    GROUP BY 1, 2
  ), turn AS (
    SELECT w.*, COALESCE(own.installs, 0) + row_number() OVER (
      PARTITION BY w.site_id, w.run_id, w.needs_place
      ORDER BY hashtextextended(w.device_id::text, ${Math.floor(now / SAME_ORDER_MS)}::bigint), w.device_id
    ) AS share
    FROM waiting w LEFT JOIN taken own ON own.site_id = w.site_id AND own.run_id = w.run_id::text
  ), placed AS (
    SELECT turn.*, row_number() OVER (PARTITION BY site_id, needs_place ORDER BY share, started_at, run_id) AS place FROM turn
  ), given AS (
    SELECT p.*, row_number() OVER (PARTITION BY run_id ORDER BY place, device_id) AS of_run
    FROM placed p
    WHERE NOT p.needs_place OR p.place <= ${PATCH_INSTALLS_PER_SITE} - COALESCE((SELECT sum(installs) FROM taken WHERE taken.site_id = p.site_id), 0)
  )
  SELECT run_id AS "runId", org_id AS "orgId", device_id AS "deviceId",
         (row_number() OVER (PARTITION BY org_id ORDER BY of_run, started_at, run_id))::int AS "rank"
  FROM given
  ORDER BY "rank", org_id`;

export async function givePatchTurns(now = Date.now()): Promise<PatchTurnsResult> {
  const result: PatchTurnsResult = { queued: 0, stoppedRuns: 0 };
  try {
    const going: string[] = [];
    for (const run of await readOpenRuns(now)) {
      try {
        // Its end is recorded by the pass over unfinished runs (jobs/patchRunRecovery.ts).
        if (now >= patchRunEndsAt(run).getTime()) continue;
        const silentMs = now - (run.turnsCheckedAt ?? await system(() => patchRunLookedAfterAt(run, now), 'patchRunTurns.lookedAfter')).getTime();
        if (silentMs >= INTERRUPTED_AFTER_MS) {
          // Only its installs are left: nobody waits, and nobody looks after it.
          if (await system(() => countDevicesWithoutRow(run), 'patchRunTurns.open') === 0) continue;
          const minutes = Math.floor(silentMs / 60_000);
          if (silentMs >= PATCH_RUN_START_LIMIT_MS) {
            await stopPatchRun(run.id);
            result.stoppedRuns += 1;
            console.warn(`${LOG} patch job ${run.id} was interrupted for ${minutes} minutes; its devices without an install are recorded as not sent`);
            continue;
          }
          if (!await system(() => patchRunPolicyStands(run), 'patchRunTurns.policy')) {
            // Not stamped then, so it stays interrupted and ends as one.
            console.warn(`${LOG} patch job ${run.id} was interrupted for ${minutes} minutes and its policy is not as it was; it does not go on`);
            continue;
          }
        }
        going.push(run.id);
      } catch (error) {
        report(`patch job ${run.id} could not be looked after`, error, { org_id: run.orgId });
      }
    }
    if (going.length === 0) return result;

    const turns = await system(async () => {
      const given = await db.execute(patchTurnsQuery(going, now)) as unknown as Array<PatchTurn & { rank: number }>;
      await db.update(patchJobs).set({ turnsCheckedAt: sql`now()` })
        .where(sql`${patchJobs.id} = ANY(${`{${going.join(',')}}`}::uuid[]) AND ${patchJobs.status} = 'running'`);
      return [...given];
    }, 'patchRunTurns.turns');
    const failures: unknown[] = [];
    for (const { runId, orgId, deviceId, rank } of turns) {
      try {
        if (await enqueuePatchJobDevice({ patchJobId: runId, deviceId, orgId, turn: true }, rank)) result.queued += 1;
      } catch (error) {
        // It still waits: the next pass takes it again.
        failures.push(error);
      }
    }
    if (failures.length > 0) report(`${failures.length} of ${turns.length} device(s) could not be queued`, failures[0]);
  } catch (error) {
    report('the pass failed', error);
  }
  return result;
}
