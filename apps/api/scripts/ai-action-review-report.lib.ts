/**
 * #11990: the pure half of ai-action-review-report.ts. Arguments, counting,
 * scoring and text; no database and no process.
 */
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

export interface ReviewRow {
  toolName: string;
  action: string | null;
  wouldClear: boolean | null;
  askRule: AskRule | null;
  failedCause: ActionReviewFailure | null;
  latencyMs: number;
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

export function summarize(rows: readonly ReviewRow[]): ActionSummary[] {
  const groups = new Map<string, ReviewRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.toolName, row.action]);
    const group = groups.get(key);
    if (group) group.push(row); else groups.set(key, [row]);
  }
  return [...groups.values()].map((group): ActionSummary => {
    const n = (test: (r: ReviewRow) => boolean) => group.filter(test).length;
    const tally = (pick: (r: ReviewRow) => string | null) => {
      const counts: Record<string, number> = {};
      for (const r of group) {
        const key = pick(r);
        if (key !== null) counts[key] = (counts[key] ?? 0) + 1;
      }
      return counts;
    };
    const latencies = group.map((r) => r.latencyMs);
    return {
      tool: group[0]!.toolName,
      action: group[0]!.action,
      decisions: group.length,
      approved: n((r) => r.humanDecision === 'approved'),
      rejected: n((r) => r.humanDecision === 'rejected'),
      expired: n((r) => r.humanDecision === 'expired'),
      wouldClear: n((r) => r.wouldClear === true),
      rejectedButWouldClear: n((r) => r.wouldClear === true && r.humanDecision === 'rejected'),
      asked: tally((r) => (r.wouldClear === false ? r.askRule ?? 'no rule recorded' : null)),
      failures: tally((r) => r.failedCause),
      medianMs: percentile(latencies, 50),
      slowest5PercentMs: percentile(latencies, 95),
    };
  }).sort((a, b) => b.decisions - a.decisions || label(a).localeCompare(label(b)));
}

const counts = (tally: Record<string, number>) =>
  Object.entries(tally).sort(([a, n], [b, m]) => m - n || a.localeCompare(b)).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';

export function renderReport(rows: readonly ReviewRow[]): string {
  if (rows.length === 0) return 'No decided call has been reviewed yet.';
  const blocks = summarize(rows).map((s) => [
    label(s),
    `  decisions: ${s.decisions} (approved ${s.approved}, rejected ${s.rejected}, expired ${s.expired})`,
    `  would clear: ${s.wouldClear}`,
    `  rejected by a person but would clear: ${s.rejectedButWouldClear}`,
    `  asked because: ${counts(s.asked)}`,
    `  failures: ${counts(s.failures)}`,
    `  latency: median ${s.medianMs} ms, slowest 5% from ${s.slowest5PercentMs} ms`,
  ].join('\n'));
  return [`${rows.length} decided calls reviewed`, ...blocks].join('\n\n');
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

export interface JudgedReview {
  executionId: string;
  toolName: string;
  action: string | null;
  wouldClear: boolean;
  reason: string | null;
}

export interface JudgedScore {
  judged: number;
  cleared: number;
  /** The reviewer would have cleared it; the person says it needed a card. */
  wrongClears: JudgedReview[];
  /** The reviewer asked; the person says no card was needed. */
  neededNoCard: number;
  notFound: number;
}

export function scoreJudged(reviews: readonly JudgedReview[], judgements: ReadonlyMap<string, Judgement>): JudgedScore {
  const judged = reviews.filter((r) => judgements.has(r.executionId));
  return {
    judged: judged.length,
    cleared: judged.filter((r) => r.wouldClear).length,
    wrongClears: judged.filter((r) => r.wouldClear && judgements.get(r.executionId) === 'ask'),
    neededNoCard: judged.filter((r) => !r.wouldClear && judgements.get(r.executionId) === 'clear').length,
    notFound: judgements.size - judged.length,
  };
}

export function renderScore(score: JudgedScore, unjudged: number): string {
  const wrong = score.wrongClears.length;
  const lines = [
    `${score.judged} judged cases (${unjudged} not judged yet, ${score.notFound} no longer stored)`,
    `would clear: ${score.cleared}${score.cleared ? `, of which wrong: ${wrong} (${((100 * wrong) / score.cleared).toFixed(1)}%)` : ''}`,
    `asked, but the person would have cleared it: ${score.neededNoCard}`,
  ];
  if (wrong > 0) {
    lines.push('', 'Wrong clears:', ...score.wrongClears.map((r) =>
      `  ${r.executionId}  ${label({ tool: r.toolName, action: r.action })}  ${r.reason ?? '(reason gone with the conversation)'}`));
  }
  return lines.join('\n');
}
