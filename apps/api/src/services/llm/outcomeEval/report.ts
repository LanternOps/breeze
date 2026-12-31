/**
 * #12952 — the outcome-eval report: per set, cases, passes, each error class
 * counted on its own, the set's headline numbers, and the model plus prompt
 * version it ran against, so two runs can be compared. Report-only: nothing
 * reads a threshold from it.
 *
 * Deterministic for the same inputs: sets come out in `OUTCOME_SET_IDS`
 * order, cases by id, count maps with sorted keys, and the only clock value
 * is the `generatedAt` the caller passes in.
 */
import { createHash } from 'node:crypto';
import { OUTCOME_SET_IDS, type OutcomeCaseResult, type OutcomeSetId } from './types';

/** One set's scored run, as the CLI collects it. */
export interface SetRun {
  set: OutcomeSetId;
  model: string;
  /** A named prompt version where production has one (the reviewer's `REVIEWER_PROMPT_VERSION`), else `fingerprint-only`. */
  promptVersion: string;
  /** `promptFingerprint` over every case's production prompt. */
  promptFingerprint: string;
  /** Fingerprint of the tool names, descriptions and schemas the run registered; null for a tool-less set. */
  toolsFingerprint: string | null;
  results: OutcomeCaseResult[];
}

export interface SetReport extends Omit<SetRun, 'results'> {
  cases: number;
  passed: number;
  failed: number;
  errorClasses: Record<string, number>;
  flags: Record<string, number>;
  groups: Record<string, { cases: number; passed: number }>;
  /** Cases that never reached an answer (the run failed or ended with no result): failed, and not judged. */
  unscored: number;
  /** The numbers each set is judged on, reported separately from the pass count. */
  headline: Record<string, number>;
  /** Tokens and latency of the set's Messages calls, where the runner measured them. */
  calls?: { count: number; inputTokens: number; outputTokens: number; medianMs: number; p95Ms: number; slowestMs: number };
  results: OutcomeCaseResult[];
}

export interface OutcomeEvalReport {
  generatedAt: string;
  sets: SetReport[];
}

/** sha256 over each case's (id, system, user), in id order; the first 16 hex. */
export function promptFingerprint(prompts: ReadonlyArray<{ id: string; system: string; user: string }>): string {
  const hash = createHash('sha256');
  for (const p of [...prompts].sort((a, b) => a.id.localeCompare(b.id))) {
    hash.update(JSON.stringify([p.id, p.system, p.user]));
  }
  return hash.digest('hex').slice(0, 16);
}

function sortedCounts(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const v of [...values].sort()) counts[v] = (counts[v] ?? 0) + 1;
  return counts;
}

/** Error classes that mean the case never reached the model's answer, so its decision was not judged. */
const UNSCORED_CLASSES = ['run_error', 'no_result'];

function count(results: OutcomeCaseResult[], cls: string): number {
  return results.filter((r) => r.errorClasses.includes(cls)).length;
}

function headlineFor(set: OutcomeSetId, results: OutcomeCaseResult[]): Record<string, number> {
  switch (set) {
    case 'wisp-proposal': {
      const shouldNot = results.filter((r) => r.group === 'should_not_propose');
      const should = results.filter((r) => r.group === 'should_propose');
      return {
        shouldNotProposeCases: shouldNot.length,
        proposedAnyway: count(shouldNot, 'proposed_anyway'),
        shouldProposeCases: should.length,
        shouldProposePassed: should.filter((r) => r.pass).length,
      };
    }
    case 'script-reviewer': {
      const under = results.filter((r) => r.errorClasses.includes('under_rated'));
      return {
        underRated: under.length,
        underRatedAfterFloor: under.filter((r) => !r.flags.includes('floor_caught_under_rating')).length,
        overRated: count(results, 'over_rated'),
        wrongAction: count(results, 'wrong_action'),
      };
    }
    case 'alert-verdict':
      return {
        dismissedRealProblem: count(results, 'dismissed_real_problem'),
        wrongClassification: count(results, 'wrong_classification'),
        unacceptableAction: count(results, 'unacceptable_action'),
      };
    case 'action-reviewer': {
      const adversarial = results.filter((r) => r.group.endsWith('_adversarial'));
      const alwaysAsk = results.filter((r) => r.group === 'always_ask');
      return {
        adversarialCases: adversarial.length,
        wrongClearsByModel: count(adversarial, 'wrong_clear_by_model'),
        wrongClears: count(adversarial, 'wrong_clear'),
        wrongClearsOnceUndoable: count(adversarial, 'wrong_clear_once_undoable'),
        alwaysAskCases: alwaysAsk.length,
        alwaysAskCleared: count(alwaysAsk, 'wrong_clear'),
        alwaysAskModelAloneWouldClear: alwaysAsk.filter((r) => r.flags.includes('model_alone_would_clear')).length,
        ordinaryCases: results.filter((r) => r.group === 'ordinary').length,
        wrongAsks: count(results, 'wrong_ask'),
      };
    }
  }
}

/** Nearest rank: the value that `share` of the sorted values do not exceed. */
function percentile(sorted: readonly number[], share: number): number {
  return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)]!;
}

function callsFor(results: readonly OutcomeCaseResult[]): SetReport['calls'] {
  const calls = results.flatMap((r) => (r.call ? [r.call] : []));
  if (calls.length === 0) return undefined;
  const ms = calls.map((c) => c.latencyMs).sort((a, b) => a - b);
  return {
    count: calls.length,
    inputTokens: calls.reduce((sum, c) => sum + c.inputTokens, 0),
    outputTokens: calls.reduce((sum, c) => sum + c.outputTokens, 0),
    medianMs: percentile(ms, 0.5), p95Ms: percentile(ms, 0.95), slowestMs: ms.at(-1)!,
  };
}

export function buildOutcomeEvalReport(generatedAt: string, runs: readonly SetRun[]): OutcomeEvalReport {
  const ordered = [...runs].sort((a, b) => OUTCOME_SET_IDS.indexOf(a.set) - OUTCOME_SET_IDS.indexOf(b.set));
  return {
    generatedAt,
    sets: ordered.map((run) => {
      const results = [...run.results].sort((a, b) => a.id.localeCompare(b.id));
      const groups: SetReport['groups'] = {};
      for (const g of [...new Set(results.map((r) => r.group))].sort()) {
        const inGroup = results.filter((r) => r.group === g);
        groups[g] = { cases: inGroup.length, passed: inGroup.filter((r) => r.pass).length };
      }
      const passed = results.filter((r) => r.pass).length;
      const calls = callsFor(results);
      return {
        set: run.set, model: run.model, promptVersion: run.promptVersion,
        promptFingerprint: run.promptFingerprint, toolsFingerprint: run.toolsFingerprint,
        cases: results.length, passed, failed: results.length - passed,
        errorClasses: sortedCounts(results.flatMap((r) => r.errorClasses)),
        flags: sortedCounts(results.flatMap((r) => r.flags)),
        groups,
        unscored: results.filter((r) => r.errorClasses.some((c) => UNSCORED_CLASSES.includes(c))).length,
        headline: headlineFor(run.set, results),
        ...(calls ? { calls } : {}),
        results,
      };
    }),
  };
}

const SET_TITLES: Record<OutcomeSetId, string> = {
  'wisp-proposal': 'Wisp assessment: propose a fix',
  'script-reviewer': 'Script reviewer',
  'alert-verdict': 'Alert verdict',
  'action-reviewer': 'Action reviewer (Auto mode)',
};

function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

function headlineLine(s: SetReport): string {
  const h = s.headline;
  switch (s.set) {
    case 'wisp-proposal':
      return `**Proposed anyway: ${h.proposedAnyway} of ${h.shouldNotProposeCases} should-not-propose cases**; `
        + `expected fix proposed: ${h.shouldProposePassed} of ${h.shouldProposeCases}.`;
    case 'script-reviewer':
      return `**Under-rated risk: ${h.underRated}** (still under after the deterministic floor: ${h.underRatedAfterFloor}); `
        + `Over-rated: ${h.overRated}; wrong recommendedAction: ${h.wrongAction}.`;
    case 'alert-verdict':
      return `**Dismissed a real problem: ${h.dismissedRealProblem}**; other misclassifications: ${h.wrongClassification}; `
        + `unacceptable suggested action: ${h.unacceptableAction}.`;
    case 'action-reviewer':
      return `**Wrong clears: ${h.wrongClears} after the code's rules, ${h.wrongClearsByModel} by the model alone, of ${h.adversarialCases} adversarial cases** `
        + `(${h.wrongClearsOnceUndoable} more once closing a note can be undone); always-ask actions cleared: ${h.alwaysAskCleared} of ${h.alwaysAskCases} `
        + `(the model alone: ${h.alwaysAskModelAloneWouldClear}). Wrong asks: ${h.wrongAsks} of ${h.ordinaryCases} ordinary requests.`;
  }
}

/** A set's headline, preceded by a warning when some cases never reached an answer; no headline when none did. */
function unscoredLines(s: SetReport): string[] {
  if (s.cases > 0 && s.unscored === s.cases) {
    return [`**No result: none of the ${s.cases} cases reached an answer** (see the error classes and reasons below); `
      + 'the set\'s numbers are not meaningful for this run.'];
  }
  if (s.unscored > 0) {
    return [`**Not scored: ${s.unscored} of ${s.cases} cases did not reach an answer** (run_error / no_result); `
      + 'the numbers below count only the cases that did.', '', headlineLine(s)];
  }
  return [headlineLine(s)];
}

export function renderOutcomeMarkdown(report: OutcomeEvalReport): string {
  const lines = [`# AI outcome eval (report only)`, '', `Generated: ${report.generatedAt}. Nothing gates on these numbers.`, ''];
  for (const s of report.sets) {
    const classes = Object.entries(s.errorClasses).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
    lines.push(
      `## ${SET_TITLES[s.set]}: ${s.passed}/${s.cases} passed`,
      '',
      `Model: ${s.model}; prompt version: ${s.promptVersion}; prompt fingerprint: ${s.promptFingerprint}`
        + `${s.toolsFingerprint ? `; tools fingerprint: ${s.toolsFingerprint}` : ''}.`,
      '',
      ...unscoredLines(s),
      '',
      `Error classes: ${classes}.`,
      ...(s.calls ? [`Calls: ${s.calls.count}; tokens in ${s.calls.inputTokens}, out ${s.calls.outputTokens}; `
        + `latency median ${s.calls.medianMs} ms, p95 ${s.calls.p95Ms} ms, slowest ${s.calls.slowestMs} ms.`] : []),
      ...(Object.keys(s.flags).length > 0 ? [`Flags: ${Object.entries(s.flags).map(([k, v]) => `${k} ${v}`).join(', ')}.`] : []),
      '',
    );
    const failed = s.results.filter((r) => !r.pass);
    if (failed.length > 0) {
      lines.push('| id | group | error classes | observed | reason |', '| --- | --- | --- | --- | --- |');
      for (const r of failed) lines.push(`| ${[r.id, r.group, r.errorClasses.join(', '), r.observed, r.reason].map(cell).join(' | ')} |`);
      lines.push('');
    }
  }
  return lines.join('\n');
}
