/**
 * AI release tests for Breeze-tested third-party catalog entries.
 *
 * There is no queue or background worker here, despite the file name: a test
 * runs only when a platform admin asks for one (POST
 * /third-party-catalog/:id/test). That route settles stranded rows, claims a
 * row for the version (`claimReleaseTest`, which marks it `running`), and
 * starts `executeWingetReleaseTest` once its transaction has committed. The
 * executor runs the SSH + model check outside any transaction and records the
 * verdict.
 *
 * Device patch scans do not start tests (#12962): they used to insert
 * `queued` rows that nothing ever ran. Whether tests should start on their
 * own is an open product decision.
 */
import { and, eq, or, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { thirdPartyReleaseTests, thirdPartyPackageCatalog } from '../db/schema';
import { RELEASE_TEST_MAX_DURATION_MS, runWingetReleaseTest } from '../services/aiPatchTestRunner';

export const RELEASE_TEST_NEVER_STARTED_LOG =
  'Settled without a verdict: this test was queued but never started. Nothing runs queued release tests; start one from the catalog.';
export const RELEASE_TEST_TIMED_OUT_LOG =
  'Settled without a verdict: still marked running after the maximum duration of a release test. The run that owned it ended without recording a result (for example, the API restarted).';

/**
 * When a row's run started; a `running` row without `started_at` counts from
 * its creation. Built per call, not at module load: importing this module must
 * not touch the schema (route tests mock it).
 */
function runStartedAt() {
  return sql`COALESCE(${thirdPartyReleaseTests.startedAt}, ${thirdPartyReleaseTests.createdAt})`;
}

/** The run started longer ago than the maximum duration of a test (`stale`) or not (`fresh`). */
function runAge(now: Date, age: 'stale' | 'fresh') {
  const cutoff = new Date(now.getTime() - RELEASE_TEST_MAX_DURATION_MS).toISOString();
  return age === 'stale'
    ? sql`${runStartedAt()} < ${cutoff}::timestamptz`
    : sql`${runStartedAt()} >= ${cutoff}::timestamptz`;
}

/**
 * Move this catalog entry's tests that nothing is executing to
 * `completed`/`inconclusive`, with the reason in `log`: every `queued` row,
 * and every `running` row older than the maximum duration of a test. Runs in
 * the caller's transaction. Returns the settled ids.
 */
export async function settleStrandedReleaseTests(catalogId: string, now = new Date()): Promise<string[]> {
  const rows = await db
    .update(thirdPartyReleaseTests)
    .set({
      status: 'completed',
      result: 'inconclusive',
      completedAt: now,
      log: sql`CASE WHEN ${thirdPartyReleaseTests.status} = 'queued'
        THEN ${RELEASE_TEST_NEVER_STARTED_LOG} ELSE ${RELEASE_TEST_TIMED_OUT_LOG} END`,
    })
    .where(
      and(
        eq(thirdPartyReleaseTests.catalogId, catalogId),
        or(
          eq(thirdPartyReleaseTests.status, 'queued'),
          and(eq(thirdPartyReleaseTests.status, 'running'), runAge(now, 'stale'))
        )
      )
    )
    .returning({ id: thirdPartyReleaseTests.id });
  return rows.map((r) => r.id);
}

export type ClaimReleaseTestResult =
  | { kind: 'claimed'; testId: string; claimedAt: Date; alreadyExisted: boolean }
  | { kind: 'in_progress'; testId: string }
  | { kind: 'not_testable' };

/**
 * Claim the (catalog entry, version) test row as `running`, in the caller's
 * transaction. Refuses while any test for the entry is running and younger
 * than the maximum duration — call `settleStrandedReleaseTests` first so an
 * older one does not count.
 *
 * Two concurrent claims for the SAME version serialize on the row's unique
 * key: the loser's upsert finds the winner's row `running`, updates nothing,
 * and answers `in_progress`. Two concurrent claims for DIFFERENT versions are
 * not serialized: both can pass the in-flight read before either commits.
 */
export async function claimReleaseTest(
  { catalogId, version }: { catalogId: string; version: string },
  now = new Date()
): Promise<ClaimReleaseTestResult> {
  const [catalog] = await db
    .select({ breezeTested: thirdPartyPackageCatalog.breezeTested })
    .from(thirdPartyPackageCatalog)
    .where(eq(thirdPartyPackageCatalog.id, catalogId))
    .limit(1);
  if (!catalog?.breezeTested) return { kind: 'not_testable' };

  const [inflight] = await db
    .select({ id: thirdPartyReleaseTests.id })
    .from(thirdPartyReleaseTests)
    .where(
      and(
        eq(thirdPartyReleaseTests.catalogId, catalogId),
        eq(thirdPartyReleaseTests.status, 'running'),
        runAge(now, 'fresh')
      )
    )
    .limit(1);
  if (inflight) return { kind: 'in_progress', testId: inflight.id };

  // A finished row for this version is re-run in place (UNIQUE (catalog_id, version)).
  const [claimed] = await db
    .insert(thirdPartyReleaseTests)
    .values({ catalogId, version, status: 'running', startedAt: now })
    .onConflictDoUpdate({
      target: [thirdPartyReleaseTests.catalogId, thirdPartyReleaseTests.version],
      set: { status: 'running', result: null, log: null, startedAt: now, completedAt: null },
      setWhere: eq(thirdPartyReleaseTests.status, 'completed'),
    })
    .returning({ id: thirdPartyReleaseTests.id, updated: sql<boolean>`xmax <> 0` });
  if (claimed) return { kind: 'claimed', testId: claimed.id, claimedAt: now, alreadyExisted: claimed.updated };

  // The upsert matched a row for this version that is not completed: another
  // request claimed it concurrently.
  const [holder] = await db
    .select({ id: thirdPartyReleaseTests.id })
    .from(thirdPartyReleaseTests)
    .where(and(eq(thirdPartyReleaseTests.catalogId, catalogId), eq(thirdPartyReleaseTests.version, version)))
    .limit(1);
  if (!holder) throw new Error(`release test claim for ${catalogId}@${version} matched no row`);
  return { kind: 'in_progress', testId: holder.id };
}

/**
 * Run a claimed (`running`) test and record its verdict. Call it OUTSIDE any
 * request transaction (the route defers it until its transaction commits):
 * each DB step opens its own short system-scope transaction, and the SSH +
 * model run — up to RELEASE_TEST_MAX_DURATION_MS — holds none.
 *
 * `claimedAt` is the claim's `started_at`, and it identifies this run. A
 * finished version is re-run on the same row, so a run that outlived the
 * maximum (its row settled, then claimed again) must not read or settle the
 * newer run's row.
 */
export async function executeWingetReleaseTest(
  { testId, claimedAt }: { testId: string; claimedAt: Date }
): Promise<void> {
  const ownedRunningRow = and(
    eq(thirdPartyReleaseTests.id, testId),
    eq(thirdPartyReleaseTests.status, 'running'),
    eq(thirdPartyReleaseTests.startedAt, claimedAt)
  );
  try {
    const row = await withSystemDbAccessContext(async () => {
      const [found] = await db
        .select({
          catalogId: thirdPartyReleaseTests.catalogId,
          version: thirdPartyReleaseTests.version,
          packageId: thirdPartyPackageCatalog.packageId,
        })
        .from(thirdPartyReleaseTests)
        .innerJoin(
          thirdPartyPackageCatalog,
          eq(thirdPartyReleaseTests.catalogId, thirdPartyPackageCatalog.id)
        )
        .where(ownedRunningRow)
        .limit(1);
      return found;
    });

    if (!row) {
      console.warn('[release-test] claimed run no longer owns a running row; not started', { testId });
      return;
    }

    let runResult: { result: 'pass' | 'fail' | 'inconclusive' | 'skipped'; notes: string; log: string };
    try {
      runResult = await runWingetReleaseTest({ packageId: row.packageId, version: row.version });
    } catch (err) {
      // e.g. the runner's input validation (ValidationError) or a bug in it.
      const message = err instanceof Error ? err.message : String(err);
      console.error('[release-test] runner threw; recording inconclusive', { testId, err: message });
      runResult = { result: 'inconclusive', notes: message, log: '' };
    }

    await withSystemDbAccessContext(async () => {
      const completedAt = new Date();
      const recorded = await db
        .update(thirdPartyReleaseTests)
        .set({
          status: 'completed',
          result: runResult.result,
          log: `${runResult.notes ? runResult.notes + '\n\n' : ''}${runResult.log}`,
          completedAt,
        })
        .where(ownedRunningRow)
        .returning({ id: thirdPartyReleaseTests.id });
      if (recorded.length === 0) {
        // Settled as stranded (and maybe claimed again) while this run was
        // still going, so it outlived RELEASE_TEST_MAX_DURATION_MS. Keep the row.
        console.error('[release-test] run no longer owns its row; verdict not recorded', {
          testId,
          result: runResult.result,
        });
        return;
      }

      await db
        .update(thirdPartyPackageCatalog)
        .set({
          lastTestedAt: completedAt,
          lastTestedVersion: row.version,
          lastTestedResult: runResult.result,
        })
        .where(eq(thirdPartyPackageCatalog.id, row.catalogId));
    });
  } catch (err) {
    // Top-level safety net: a DB error, RLS denial or dropped connection
    // between the read and the final writes would otherwise leave the row
    // `running` until the stale sweep. Mark it inconclusive and rethrow so the
    // caller can log/observe.
    const message = err instanceof Error ? err.message : String(err);
    console.error('[release-test] execute crashed', { testId, err: message });
    try {
      await withSystemDbAccessContext(() =>
        db
          .update(thirdPartyReleaseTests)
          .set({
            status: 'completed',
            result: 'inconclusive',
            log: `worker crashed: ${message}`,
            completedAt: new Date(),
          })
          .where(ownedRunningRow)
      );
    } catch (recoveryErr) {
      console.error('[release-test] failed to mark crashed row inconclusive', {
        testId,
        err: recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr),
      });
    }
    throw err;
  }
}
