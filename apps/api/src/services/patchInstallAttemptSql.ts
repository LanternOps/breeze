/**
 * "The latest install attempt at this (device, patch) failed", as one SQL
 * condition (feature #13852 W6a). The Patches compliance page
 * (`loadFailedInstallPairs`) and the device list's `patch` projection both use
 * it, so the two cannot disagree on which outstanding patches failed.
 *
 * An attempt is either
 * - a `patch_job_results` row (any age) whose job belongs to the device's
 *   current organization, or
 * - a per-device `install_patches` command (no `patchJobId` in its payload)
 *   naming the patch, in an attempt status (`cancelled` is not one: the user
 *   withdrew it), created in the last {@link INSTALL_COMMAND_LOOKBACK_DAYS}
 *   days, submitted by the device's current organization, or a legacy row
 *   with no provenance (`submitted_org_id` and `deliver_by` both null; a null
 *   organization with `deliver_by` set means the submitting organization was
 *   erased).
 *
 * Each source's newest attempt by `(created_at, id)` is taken first; across
 * the two, the one that moved last (`completed_at`, else `created_at`) wins,
 * and a job wins a tie (as `loadLatestAttempts` merges them).
 *
 * Only the winning attempt's outcome is read. A job attempt failed when its
 * status is `failed`. A command attempt failed when it timed out, or, once
 * `completed` or `failed`, when its result's per-patch entry (the first entry
 * of `stdout.results` whose `id` or `patchId` is the patch) has status
 * `failed` or `success: false`; with no entry, when the command itself
 * failed. `stdout` is a JSON object, or a string holding one; a string that is
 * not valid `jsonb` has no entries. This is `deviceCommandOutcome`'s rule,
 * which the device Patches tab still uses for its error text.
 *
 * Two readers share the rule's parts below: `latestInstallAttemptFailedSql`
 * answers for one (device, patch) pair, and `failedInstallAttemptPatchesSql`
 * lists a device's failed patches in one read of its attempts, for a statement
 * over many of a device's patches.
 *
 * Every argument is a correlated SQL expression (`dp.device_id`, ...): the
 * condition reads only rows of that one device. `device_commands` is the
 * agents' system-scoped command queue, so its tenant scoping here comes from
 * the device correlation: every device argument is a device the caller's
 * statement already reads under its own row security.
 */
import { sql, type SQL } from 'drizzle-orm';
import { deviceCommands, patchJobResults, patchJobs } from '../db/schema';

/**
 * How far back a per-device `install_patches` command still counts as an
 * attempt (days). `device_commands` retention never runs a shorter window
 * (`DEVICE_INSTALL_LOOKBACK_DAYS`, `jobs/deviceCommandRetention.ts`).
 */
export const INSTALL_COMMAND_LOOKBACK_DAYS = 90;

/** `device_commands.status` values that are an install attempt. */
const COMMAND_ATTEMPT_STATUSES = sql.raw(`'pending', 'sent', 'completed', 'failed', 'timeout'`);
/**
 * The `device_commands` rows (`dc`) of one device that are an install attempt
 * of its current organization.
 *
 * `type = 'install_patches'` stays a literal so the partial index
 * idx_device_commands_install_patches_device_created matches.
 */
const isCommandAttempt = (deviceSql: SQL, orgSql: SQL): SQL => sql`dc.device_id = ${deviceSql}
           AND dc.type = 'install_patches'
           AND dc.payload ->> 'patchJobId' IS NULL
           AND dc.status IN (${COMMAND_ATTEMPT_STATUSES})
           AND dc.created_at >= (now() AT TIME ZONE 'UTC') - make_interval(days => ${INSTALL_COMMAND_LOOKBACK_DAYS})
           AND (dc.submitted_org_id = ${orgSql} OR (dc.submitted_org_id IS NULL AND dc.deliver_by IS NULL))`;

/** A job attempt's outcome and when it last moved. */
const jobOutcome = (): SQL => sql`(pjr.status = 'failed') AS failed, coalesce(pjr.completed_at, pjr.created_at) AS at, 0 AS source_rank`;

/**
 * The per-patch entry of a command's stored result: the first object of
 * `stdout.results` that names the patch. `stdout` is an object, or a string
 * holding a JSON object; anything else has no per-patch entries.
 */
function commandEntry(result: SQL, patchSql: SQL): SQL {
  const stdout = sql`${result} -> 'stdout'`;
  const summary = sql`(CASE jsonb_typeof(${stdout})
      WHEN 'object' THEN ${stdout}
      WHEN 'string' THEN (CASE WHEN pg_input_is_valid(${stdout} #>> '{}', 'jsonb') THEN (${stdout} #>> '{}')::jsonb END)
    END)`;
  return sql`(
    SELECT e.value
      FROM (SELECT ${summary} AS summary) s
      CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(s.summary -> 'results') = 'array' THEN s.summary -> 'results' ELSE '[]'::jsonb END)
           WITH ORDINALITY AS e(value, ord)
     WHERE jsonb_typeof(e.value) = 'object'
       AND (e.value ->> 'id' = (${patchSql})::text OR e.value ->> 'patchId' = (${patchSql})::text)
     ORDER BY e.ord
     LIMIT 1
  )`;
}

/** Whether a command attempt (`c.status`, its per-patch `c.entry`) failed. */
const commandFailed = (): SQL => sql`(CASE
              WHEN c.status = 'timeout' THEN true
              WHEN c.status IN ('completed', 'failed') THEN (CASE
                WHEN c.entry IS NULL THEN c.status = 'failed'
                ELSE (jsonb_typeof(c.entry -> 'status') = 'string' AND c.entry ->> 'status' = 'failed')
                     OR c.entry -> 'success' = 'false'::jsonb
              END)
              ELSE false
            END)`;

/**
 * True when the latest install attempt of `patchSql` on `deviceSql`, counting
 * only attempts of organization `orgSql` (the device's current one), failed.
 * False when it did not fail or there is none.
 */
export function latestInstallAttemptFailedSql(deviceSql: SQL, patchSql: SQL, orgSql: SQL): SQL<boolean> {
  const jobAttempt = sql`(
    SELECT ${jobOutcome()}
      FROM ${patchJobResults} pjr
      JOIN ${patchJobs} pj ON pj.id = pjr.job_id
     WHERE pjr.device_id = ${deviceSql}
       AND pjr.patch_id = ${patchSql}
       AND pj.org_id = ${orgSql}
     ORDER BY pjr.created_at DESC, pjr.id DESC
     LIMIT 1
  )`;

  const commandAttempt = sql`(
    SELECT ${commandFailed()} AS failed, c.at, 1 AS source_rank
      FROM (
        SELECT dc.status::text AS status, coalesce(dc.completed_at, dc.created_at) AS at, ${commandEntry(sql`dc.result`, patchSql)} AS entry
          FROM ${deviceCommands} dc
         WHERE ${isCommandAttempt(deviceSql, orgSql)}
           AND dc.payload -> 'patchIds' @> jsonb_build_array((${patchSql})::text)
         ORDER BY dc.created_at DESC, dc.id DESC
         LIMIT 1
      ) c
  )`;

  return sql<boolean>`coalesce((
    SELECT latest.failed
      FROM (${jobAttempt} UNION ALL ${commandAttempt}) latest
     ORDER BY latest.at DESC, latest.source_rank ASC
     LIMIT 1
  ), false)`;
}

/**
 * A subquery of the patches (`patch_id`, each once, never NULL) whose latest
 * install attempt on `deviceSql` failed: for every patch `counts` accepts, the
 * same answer as {@link latestInstallAttemptFailedSql}, from one read of the
 * device's attempts.
 *
 * `counts` limits which patches matter (those still outstanding). It is tested
 * per attempt, before the attempt's job is looked up. It must be a
 * condition the planner keeps as a test on the attempt, not one it can turn
 * into the side the attempts are joined from: a scalar subquery or
 * `= ANY (ARRAY(...))`, not `EXISTS`.
 *
 * A statement that joins the result to a device's rows puts it in a
 * `MATERIALIZED` CTE (the `patch` projection's lateral does): the planner may
 * otherwise run the whole pass again for each of those rows (#15466). Read as
 * a scalar subquery or by `NOT IN`, it runs once per device.
 *
 * A command names a patch with the exact text of its id, as the pair rule's
 * containment test does. A `patchIds` value that is not an array, and an entry
 * that is not a patch id, name none.
 */
export function failedInstallAttemptPatchesSql(deviceSql: SQL, orgSql: SQL, counts: (patchSql: SQL) => SQL): SQL {
  const jobAttempts = sql`(
    SELECT DISTINCT ON (pjr.patch_id) pjr.patch_id, ${jobOutcome()}
      FROM (SELECT r.* FROM ${patchJobResults} r
             WHERE r.device_id = ${deviceSql} AND r.patch_id IS NOT NULL AND ${counts(sql`r.patch_id`)}) pjr
      JOIN ${patchJobs} pj ON pj.id = pjr.job_id
     WHERE pj.org_id = ${orgSql}
     ORDER BY pjr.patch_id, pjr.created_at DESC, pjr.id DESC
  )`;

  const commandAttempts = sql`(
    SELECT c.patch_id, ${commandFailed()} AS failed, c.at, 1 AS source_rank
      FROM (
        SELECT n.patch_id, n.status, n.at, ${commandEntry(sql`n.result`, sql`n.patch_id`)} AS entry
          FROM (
            SELECT DISTINCT ON (named.patch_id) named.patch_id, dc.status::text AS status, dc.result,
                   coalesce(dc.completed_at, dc.created_at) AS at
              FROM ${deviceCommands} dc
              CROSS JOIN LATERAL jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(dc.payload -> 'patchIds') = 'array' THEN dc.payload -> 'patchIds' ELSE '[]'::jsonb END) AS entry(id)
              CROSS JOIN LATERAL (SELECT (CASE WHEN pg_input_is_valid(entry.id, 'uuid') THEN entry.id::uuid END) AS patch_id) named
             WHERE ${isCommandAttempt(deviceSql, orgSql)}
               AND entry.id = named.patch_id::text
               AND ${counts(sql`named.patch_id`)}
             ORDER BY named.patch_id, dc.created_at DESC, dc.id DESC
          ) n
        -- A fence: each entry is parsed once per patch, not once per use in the outcome (#14489).
        OFFSET 0
      ) c
  )`;

  return sql`(
    SELECT newest.patch_id
      FROM (
        SELECT DISTINCT ON (attempt.patch_id) attempt.patch_id, attempt.failed
          FROM (${jobAttempts} UNION ALL ${commandAttempts}) attempt
         ORDER BY attempt.patch_id, attempt.at DESC, attempt.source_rank ASC
      ) newest
     WHERE newest.failed
  )`;
}
