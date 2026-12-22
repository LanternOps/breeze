/**
 * The script run a TIMED run check-in is about.
 *
 * Wisp sets a timed check-in instead of a `script_finished` one when a script
 * has only just been approved: `run_script` then answers with the proposal,
 * and the execution id the trigger needs does not exist yet. The instruction
 * names the proposal ("Call get_script_proposal for proposal 2d3e4f5a-…"), but
 * the assessment has no tool for that, and a timed check-in carries no
 * evidence: its answer could only be that it could not read the output. At
 * fire time the execution does exist, so it is looked up here and handed over
 * exactly as an event check-in hands over its trigger's.
 *
 * The instruction is model-written and unreviewed, so an id in it only ever
 * SELECTS among executions the check-in may already read: the check-in's own
 * org, its device when it names one, and then the same ceiling and
 * `scripts:read` check an event check-in passes (`triggerStateOf`).
 */
import { and, desc, eq, gte, or, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { scriptExecutions } from '../../db/schema/scripts';
import type { WispCheckInRow } from '../../db/schema/wispCheckIns';
import type { CheckInSubject } from './assessmentTypes';
import type { CheckInEvidence } from './checkInEvidence';
import { loadTriggerSubject, triggerStateOf } from './checkInTriggers';
import { GrantInactiveError, resolveGrantCeiling, type GrantCeiling } from './grantAuthority';

/** A uuid, or the 8 hex digits Wisp shortens one to. */
const ID_TOKEN = /(?<![\w-])[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?(?![\w-])/giu;
const MAX_IDS = 8;
/** An execution older than this when the check-in was set is not what it follows up on. */
const LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** The ids an instruction names, in the order it names them. Only hex digits and hyphens. */
export function idsNamedIn(instruction: string): string[] {
  return [...new Set((instruction.match(ID_TOKEN) ?? []).map((id) => id.toLowerCase()))].slice(0, MAX_IDS);
}

export async function scriptRunNamedBy(
  row: Pick<WispCheckInRow, 'mode' | 'triggerKind' | 'instruction' | 'orgId' | 'context' | 'createdAt' | 'grantId' | 'grantRevisionId'>,
  now: Date,
): Promise<{ subject: CheckInSubject; evidence: CheckInEvidence | null } | null> {
  if (row.mode !== 'run' || row.triggerKind !== 'time' || row.orgId === null || row.grantRevisionId === null) return null;
  const ids = idsNamedIn(row.instruction);
  if (ids.length === 0) return null;

  const { orgId } = row;
  const deviceId = row.context?.subject?.kind === 'device' ? row.context.subject.id : null;
  const found = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .select({ id: scriptExecutions.id, proposalId: scriptExecutions.proposalId })
    .from(scriptExecutions)
    .where(and(
      eq(scriptExecutions.orgId, orgId),
      ...(deviceId ? [eq(scriptExecutions.deviceId, deviceId)] : []),
      gte(scriptExecutions.createdAt, new Date(row.createdAt.getTime() - LOOKBACK_MS)),
      or(...ids.flatMap((id) => [
        sql`${scriptExecutions.id}::text LIKE ${`${id}%`}`,
        sql`${scriptExecutions.proposalId}::text LIKE ${`${id}%`}`,
      ])),
    ))
    .orderBy(desc(scriptExecutions.createdAt))
    .limit(MAX_IDS * 2), 'wisp-check-in-script-run'));

  // The first one named; its newest execution (a proposal can run on several devices).
  const names = (run: (typeof found)[number], id: string) => run.id.startsWith(id) || (run.proposalId?.startsWith(id) ?? false);
  const run = ids.flatMap((id) => found.filter((f) => names(f, id)))[0];
  if (!run) return null;

  let ceiling: GrantCeiling;
  try {
    ceiling = await resolveGrantCeiling(row.grantId, row.grantRevisionId);
  } catch (err) {
    // The admission that follows refuses such a grant and says why.
    if (err instanceof GrantInactiveError) return null;
    throw err;
  }
  const subject = await loadTriggerSubject('script_finished', run.id);
  const state = triggerStateOf(subject, ceiling, now);
  if (state.state === 'gone' || subject?.orgId !== orgId) return null;
  return { subject: { kind: 'script_finished', id: run.id }, evidence: state.state === 'met' ? state.evidence : null };
}
