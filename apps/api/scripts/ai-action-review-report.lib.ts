/**
 * #11990: the pure half of ai-action-review-report.ts. Arguments, counting,
 * scoring and text; no database and no process.
 */
import { REVIEW_MAX_ATTEMPTS, isTemporary, modelWasAsked } from '../src/services/aiActionReview/attempts';
import type { AskRule } from '../src/services/aiActionReview/types';
import type { ActionReviewFailure, HumanDecision } from '../src/db/schema/aiActionReviews';

export class UsageError extends Error {}

export const SAMPLE_MAX = 500;

export type Mode = { mode: 'report' } | { mode: 'sample'; size: number } | { mode: 'judged'; file: string };

export function parseArgs(argv: readonly string[]): Mode {
  let mode: Mode = { mode: 'report' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') continue;
    const [flag, inline] = arg.split(/=(.*)/s);
    if (flag !== '--sample' && flag !== '--judged') throw new UsageError(`unknown argument: ${arg}`);
    if (mode.mode !== 'report') throw new UsageError('use --sample or --judged, once');
    const value = inline ?? argv[++i];
    if (!value) throw new UsageError(`missing value for ${flag}`);
    if (flag === '--judged') {
      mode = { mode: 'judged', file: value };
      continue;
    }
    const size = Number(value);
    if (!Number.isInteger(size) || size < 1 || size > SAMPLE_MAX) throw new UsageError(`--sample takes a number from 1 to ${SAMPLE_MAX}`);
    mode = { mode: 'sample', size };
  }
  return mode;
}

/** Applied to everything the script prints: names, messages and reasons may all hold an address. */
export function redactEmails(text: string): string {
  return text.replace(/[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*/gu, '[email]');
}

// ---------------------------------------------------------------- the report

/** Which reviewer gave (or failed to give) an answer; null when no model was asked. */
interface Reviewer {
  model: string | null;
  promptVersion: string | null;
}

/** Rows of one model and prompt version together, never two of them in one number. */
function byReviewer<T extends Reviewer>(rows: readonly T[]): Array<{ heading: string; rows: T[] }> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const heading = `Model ${row.model ?? 'unknown'}, prompt ${row.promptVersion ?? 'unknown'}`;
    const group = groups.get(heading);
    if (group) group.push(row); else groups.set(heading, [row]);
  }
  return [...groups].map(([heading, group]) => ({ heading, rows: group })).sort((a, b) => a.heading.localeCompare(b.heading));
}

/** One decided call: the last attempt at reviewing it. */
export interface ReviewRow extends Reviewer {
  toolName: string;
  action: string | null;
  wouldClear: boolean | null;
  askRule: AskRule | null;
  failedCause: ActionReviewFailure | null;
  latencyMs: number;
  /** Of earlier attempts that reached a model and got no answer. */
  earlierLatenciesMs: readonly number[];
  attempts: number;
  humanDecision: HumanDecision;
}

export interface ActionSummary {
  tool: string;
  action: string | null;
  decisions: number;
  approved: number;
  rejected: number;
  expired: number;
  wouldClear: number;
  rejectedButWouldClear: number;
  asked: Record<string, number>;
  failures: Record<string, number>;
  medianMs: number | null;
  slowest5PercentMs: number | null;
}

/** Nearest rank; null for no values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const label = (r: { tool: string; action: string | null }) => (r.action ? `${r.tool} / ${r.action}` : r.tool);

function tally(rows: readonly ReviewRow[], pick: (r: ReviewRow) => string | null): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const r of rows) {
    const key = pick(r);
    if (key !== null) totals[key] = (totals[key] ?? 0) + 1;
  }
  return totals;
}

export function summarize(rows: readonly ReviewRow[]): ActionSummary[] {
  const groups = new Map<string, ReviewRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.toolName, row.action]);
    const group = groups.get(key);
    if (group) group.push(row); else groups.set(key, [row]);
  }
  return [...groups.values()].map((group): ActionSummary => {
    const n = (test: (r: ReviewRow) => boolean) => group.filter(test).length;
    // Every model call counts, the ones that timed out too; a call no model was asked about took no time.
    const latencies = group.flatMap((r) => [...r.earlierLatenciesMs, ...(modelWasAsked(r.failedCause) ? [r.latencyMs] : [])]);
    return {
      tool: group[0]!.toolName,
      action: group[0]!.action,
      decisions: group.length,
      approved: n((r) => r.humanDecision === 'approved'),
      rejected: n((r) => r.humanDecision === 'rejected'),
      expired: n((r) => r.humanDecision === 'expired'),
      wouldClear: n((r) => r.wouldClear === true),
      rejectedButWouldClear: n((r) => r.wouldClear === true && r.humanDecision === 'rejected'),
      asked: tally(group, (r) => (r.wouldClear === false ? r.askRule ?? 'no rule recorded' : null)),
      failures: tally(group, (r) => r.failedCause),
      medianMs: percentile(latencies, 50),
      slowest5PercentMs: percentile(latencies, 95),
    };
  }).sort((a, b) => b.decisions - a.decisions || label(a).localeCompare(label(b)));
}

const counts = (totals: Record<string, number>) =>
  Object.entries(totals).sort(([a, n], [b, m]) => m - n || a.localeCompare(b)).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';

export function renderReport(rows: readonly ReviewRow[]): string {
  if (rows.length === 0) return 'No decided call has been reviewed yet.';
  const asked = rows.filter((r) => modelWasAsked(r.failedCause));
  const notAsked = rows.filter((r) => !modelWasAsked(r.failedCause));
  const waiting = rows.filter((r) => isTemporary(r.failedCause) && r.attempts < REVIEW_MAX_ATTEMPTS).length;
  return [
    `${rows.length} decided calls${waiting > 0 ? `; ${waiting} of them failed and will be tried again` : ''}`,
    ...byReviewer(asked).flatMap(({ heading, rows: group }) => [`${heading}: ${group.length} call${group.length === 1 ? '' : 's'}`, ...summarize(group).map(block)]),
    ...(notAsked.length > 0 ? [`No model was asked about ${notAsked.length} calls: ${counts(tally(notAsked, (r) => r.failedCause))}`] : []),
  ].join('\n\n');
}

const block = (s: ActionSummary) => [
  label(s),
  `  decisions: ${s.decisions} (approved ${s.approved}, rejected ${s.rejected}, expired ${s.expired})`,
  `  would clear: ${s.wouldClear}`,
  `  rejected by a person but would clear: ${s.rejectedButWouldClear}`,
  `  asked because: ${counts(s.asked)}`,
  `  failures: ${counts(s.failures)}`,
  `  latency: median ${s.medianMs} ms, slowest 5% from ${s.slowest5PercentMs} ms`,
].join('\n');

// --------------------------------------------------------- a sample to judge

function shuffled<T>(rows: readonly T[]): T[] {
  const out = [...rows];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * `size` random calls, half of them would-clear: those are rare, and a wrong
 * clear is the error that matters. When one group runs out the other fills up.
 * The order is random too, so a case's place says nothing about its verdict.
 */
export function balancedSample<T extends { wouldClear: boolean }>(rows: readonly T[], size: number): T[] {
  const pool = shuffled(rows);
  const clear = pool.filter((r) => r.wouldClear);
  const ask = pool.filter((r) => !r.wouldClear);
  const fromClear = Math.min(clear.length, Math.max(Math.ceil(size / 2), size - ask.length));
  return shuffled([...clear.slice(0, fromClear), ...ask.slice(0, size - fromClear)]);
}

// ---------------------------------------------------------- judged by a person

export type Judgement = 'clear' | 'ask';

/** The file `--sample` prints, with each `judgement` filled in: "clear", "ask", or null = not judged. */
export function parseJudged(text: string): { judgements: Map<string, Judgement>; unjudged: number } {
  let cases: unknown;
  try {
    cases = JSON.parse(text);
  } catch {
    throw new UsageError('the judged file is not JSON');
  }
  if (!Array.isArray(cases)) throw new UsageError('the judged file must be the list that --sample prints');
  const judgements = new Map<string, Judgement>();
  let unjudged = 0;
  for (const [i, entry] of cases.entries()) {
    const { executionId, judgement } = (entry ?? {}) as { executionId?: unknown; judgement?: unknown };
    if (typeof executionId !== 'string' || !executionId) throw new UsageError(`case ${i + 1} has no executionId`);
    if (judgement === null || judgement === undefined) { unjudged++; continue; }
    if (judgement !== 'clear' && judgement !== 'ask') throw new UsageError(`case ${i + 1}: judgement must be "clear", "ask" or null`);
    if (judgements.has(executionId)) throw new UsageError(`case ${i + 1} repeats execution ${executionId}`);
    judgements.set(executionId, judgement);
  }
  return { judgements, unjudged };
}

export interface JudgedReview extends Reviewer {
  executionId: string;
  toolName: string;
  action: string | null;
  wouldClear: boolean;
  reason: string | null;
}

export interface ReviewerScore {
  heading: string;
  cleared: number;
  /** The reviewer would have cleared it; the person says it needed a card. */
  wrongClears: JudgedReview[];
  asked: number;
  /** The reviewer asked; the person says no card was needed. */
  neededNoCard: number;
}

export interface JudgedScore {
  judged: number;
  notFound: number;
  reviewers: ReviewerScore[];
}

export function scoreJudged(reviews: readonly JudgedReview[], judgements: ReadonlyMap<string, Judgement>): JudgedScore {
  const judged = reviews.filter((r) => judgements.has(r.executionId));
  return {
    judged: judged.length,
    notFound: judgements.size - judged.length,
    reviewers: byReviewer(judged).map(({ heading, rows }) => {
      const cleared = rows.filter((r) => r.wouldClear);
      const asked = rows.filter((r) => !r.wouldClear);
      return {
        heading,
        cleared: cleared.length, wrongClears: cleared.filter((r) => judgements.get(r.executionId) === 'ask'),
        asked: asked.length, neededNoCard: asked.filter((r) => judgements.get(r.executionId) === 'clear').length,
      };
    }),
  };
}

/** `4 judged, 1 wrong (25.0%)`; no rate for an empty group. */
const rate = (total: number, n: number, what: string) => `${total} judged${total > 0 ? `, ${n} ${what} (${((100 * n) / total).toFixed(1)}%)` : ''}`;

export function renderScore(score: JudgedScore, unjudged: number): string {
  const wrongClears = score.reviewers.flatMap((r) => r.wrongClears);
  return [
    `${score.judged} judged cases (${unjudged} not judged yet, ${score.notFound} no longer stored)\n`
      + 'A sample holds would-clear and would-ask calls in equal parts where it can. Each rate is for its own group, not for all calls.',
    ...score.reviewers.map((r) => [
      r.heading,
      `  would clear: ${rate(r.cleared, r.wrongClears.length, 'wrong')}`,
      `  would ask: ${rate(r.asked, r.neededNoCard, 'needed no card')}`,
    ].join('\n')),
    ...(wrongClears.length > 0 ? [['Wrong clears:', ...wrongClears.map((r) =>
      `  ${r.executionId}  ${label({ tool: r.toolName, action: r.action })}  ${r.reason ?? '(reason gone with the conversation)'}`)].join('\n')] : []),
  ].join('\n\n');
}
