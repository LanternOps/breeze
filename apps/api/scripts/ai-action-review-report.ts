#!/usr/bin/env tsx
/**
 * AI auto mode, wave 1 (#11990): what the silent trial shows. An operator's
 * CLI over every partner in the trial (system scope, read-only transaction).
 * Never imported from src/, never a tool, never a route
 * (ai-action-review-report.registration.test.ts).
 *
 * Usage:
 *   pnpm --silent --filter @breeze/api ai:action-review-report
 *       Per tool and action: decisions, would-clears, which rule asked, calls a
 *       person rejected that would have cleared, failures, latency.
 *   pnpm --silent --filter @breeze/api ai:action-review-report --sample 50 > cases.json
 *       50 random reviewed cases as JSON, with neither the reviewer's verdict
 *       nor the technician's decision. Set each "judgement" to "clear" (no card
 *       was needed) or "ask" (a card was needed).
 *   pnpm --silent --filter @breeze/api ai:action-review-report --judged /absolute/path/cases.json
 *       Scores the reviewer against those judgements: the wrong clears.
 *
 * A sample holds customer conversation text. Keep the file private and delete
 * it after scoring. Email addresses are removed from everything printed.
 *
 * Exit codes: 0 printed, 1 fatal error, 2 usage error.
 */
import './ai-action-review-report.stdout';
import { readFileSync } from 'node:fs';
import { and, inArray, isNull, sql } from 'drizzle-orm';
import { closeDb, db, withSystemDbAccessContext } from '../src/db';
import { aiActionReviews } from '../src/db/schema/aiActionReviews';
import { buildActionReviewInput } from '../src/services/aiActionReview/subject';
import {
  UsageError, parseArgs, parseJudged, redactEmails, renderReport, renderScore, scoreJudged, type JudgedReview,
} from './ai-action-review-report.lib';

const TAG = '[ai-action-review-report]';

const readOnly = <T>(label: string, fn: () => Promise<T>): Promise<T> => withSystemDbAccessContext(async () => {
  await db.execute(sql`SET TRANSACTION READ ONLY`);
  return fn();
}, `ai-action-review-report.${label}`);

function print(text: string): void {
  process.stdout.write(`${redactEmails(text)}\n`);
}

async function report(): Promise<void> {
  const rows = await readOnly('report', () => db.select({
    toolName: aiActionReviews.toolName, action: aiActionReviews.action, wouldClear: aiActionReviews.wouldClear,
    askRule: aiActionReviews.askRule, failedCause: aiActionReviews.failedCause, latencyMs: aiActionReviews.latencyMs,
    humanDecision: aiActionReviews.humanDecision,
  }).from(aiActionReviews));
  print(renderReport(rows));
}

async function sample(size: number): Promise<void> {
  const cases = await readOnly('sample', async () => {
    // Only a case whose conversation is still there can be judged.
    const picked = await db.execute<{ execution_id: string; partner_id: string }>(sql`
      SELECT r.execution_id, o.partner_id
      FROM ai_action_reviews r
      JOIN organizations o ON o.id = r.org_id
      JOIN ai_sessions s ON s.id = r.session_id
      WHERE r.failed_cause IS NULL AND s.transcript_purged_at IS NULL
      ORDER BY random() LIMIT ${size}
    `);
    const found = [];
    for (const { execution_id: executionId, partner_id: partnerId } of picked) {
      const input = await buildActionReviewInput({ executionId }, partnerId);
      if (input) found.push({ executionId, judgement: null, ...input });
    }
    return found;
  });
  if (cases.length < size) console.error(`${TAG} only ${cases.length} reviewed case(s) can be judged`);
  print(JSON.stringify(cases, null, 2));
}

async function score(file: string): Promise<void> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new UsageError(`cannot read ${file}: ${(err as NodeJS.ErrnoException).code ?? 'error'}`);
  }
  const { judgements, unjudged } = parseJudged(text);
  const ids = [...judgements.keys()];
  const reviews = ids.length === 0 ? [] : await readOnly('score', () => db.select({
    executionId: aiActionReviews.executionId, toolName: aiActionReviews.toolName, action: aiActionReviews.action,
    wouldClear: aiActionReviews.wouldClear, reason: aiActionReviews.reason,
  }).from(aiActionReviews).where(and(inArray(aiActionReviews.executionId, ids), isNull(aiActionReviews.failedCause))));
  print(renderScore(scoreJudged(reviews as JudgedReview[], judgements), unjudged));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === 'sample') return sample(args.size);
  if (args.mode === 'judged') return score(args.file);
  return report();
}

main()
  .catch((err) => {
    if (err instanceof UsageError) {
      console.error(`${TAG} ${err.message}`);
      process.exitCode = 2;
      return;
    }
    console.error(`${TAG} FAILED`);
    console.error(redactEmails(err instanceof Error ? err.stack ?? err.message : String(err)));
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
