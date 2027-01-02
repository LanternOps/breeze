/**
 * "Generate now" for a saved report definition: the Reports page
 * (routes/reports/runs.ts) and the assistant's `generate_report` tool
 * (services/aiToolsFleet.ts) both end here, so a run that one of them starts is
 * also finished by it (#15334). The caller has already authorized the
 * definition and resolved the authority the run executes under.
 */
import { and, eq, isNull, lt, or } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { reportRuns, reports } from '../db/schema';
import { generateReport, previousBaselineFor, UnsupportedReportScopeError } from './reportGenerationService';
import { ReportDeviceGroupUnavailableError } from './reportErrors';
import { reportRunOwnerColumns } from './reportRunOwner';
import { reportScopeFromAuthority } from './reportScope';
import { persistedSiteScopeValues, type ReportExecutionAuthority, type ReportOwner } from './siteScope';

export type ReportRunNowOutcome =
  | { status: 'completed'; runId: string; rowCount: number }
  /** The run row carries the reason; `error` lets the caller choose its answer. */
  | { status: 'failed'; runId: string; error: unknown };

/** The stable reason stored on a failed run (the schedule worker records the same ones). */
function failureReason(err: unknown): string {
  // #3198
  if (err instanceof UnsupportedReportScopeError) return 'unsupported_report_scope';
  // #13138
  if (err instanceof ReportDeviceGroupUnavailableError) return 'scope_group_unavailable';
  return err instanceof Error ? err.message : 'Failed to generate report';
}

/** Returns null only when the run row could not be created. */
export async function runSavedReportNow(params: {
  report: {
    id: string;
    type: Parameters<typeof generateReport>[0];
    schedule: string | null;
    orgId: string | null;
    partnerId: string | null;
  };
  owner: ReportOwner;
  config: Record<string, unknown>;
  authority: ReportExecutionAuthority;
  requestedByUserId: string;
}): Promise<ReportRunNowOutcome | null> {
  const { report, owner, config, authority } = params;

  // Multi-org series W01 (spec §3.2): this path never emails, so a manual run
  // of a SCHEDULED definition is recorded as 'not_scheduled' — distinct from
  // the schedule's own deliveries, which the list's latest-delivery warning
  // reads. A one-time definition has no schedule to contrast with and stays NULL.
  const deliveryStatus = report.schedule && report.schedule !== 'one_time'
    ? ('not_scheduled' as const)
    : null;
  const startedAt = new Date();
  const [run] = await db
    .insert(reportRuns)
    .values({
      reportId: report.id,
      ...reportRunOwnerColumns(report),
      status: 'pending',
      startedAt,
      requestedByKind: 'user',
      requestedByUserId: params.requestedByUserId,
      requestedByPortalUserId: null,
      deliveryStatus,
      ...persistedSiteScopeValues(authority),
    })
    .returning();
  if (!run) return null;

  try {
    // Partner owner: the org list is resolved LIVE, in this request's DB
    // context (runInReportScope, ruling P6). A mismatch between the owner
    // axis and the authority throws ReportScopeMismatchError — recorded on
    // the run below like any other failure.
    // One savepoint around generation and the completed update: if report SQL
    // fails, it rolls back so the mark-failed update in the catch can still run
    // in a live transaction (#11203).
    const rowCount = await withDbTransaction(async () => {
      const scope = await reportScopeFromAuthority(owner, authority);
      const result = await generateReport(
        report.type,
        scope,
        config,
        authority,
        // "Generate now" on a saved definition: see ReportRunOrigin (#12048).
        { origin: 'on_demand' },
      );
      const previous = await previousBaselineFor(report.id, authority.fingerprint);
      if (previous) result.previous = previous;
      const rows = result.rowCount ?? (Array.isArray(result.rows) ? result.rows.length : 0);
      const completedAt = new Date();
      await db
        .update(reportRuns)
        .set({
          status: 'completed',
          completedAt,
          outputUrl: `/api/reports/runs/${run.id}/download`,
          result,
          rowCount: rows,
        })
        .where(eq(reportRuns.id, run.id));
      // Only a run that finished moves "last generated", and it moves to the
      // run's START: the schedule compares it with the scheduled minute
      // (isDue), so the end of a run that crosses that minute would count as
      // the scheduled report, and its email would not be sent. Never backwards:
      // the schedule or a later run may have moved it while this one ran.
      await db
        .update(reports)
        .set({ lastGeneratedAt: startedAt, updatedAt: completedAt })
        .where(and(
          eq(reports.id, report.id),
          or(isNull(reports.lastGeneratedAt), lt(reports.lastGeneratedAt, startedAt)),
        ));
      return rows;
    });
    return { status: 'completed', runId: run.id, rowCount };
  } catch (error) {
    await db
      .update(reportRuns)
      .set({ status: 'failed', completedAt: new Date(), errorMessage: failureReason(error) })
      .where(eq(reportRuns.id, run.id));
    return { status: 'failed', runId: run.id, error };
  }
}
