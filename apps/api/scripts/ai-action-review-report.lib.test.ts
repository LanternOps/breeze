import { describe, expect, it } from 'vitest';
import {
  UsageError, balancedSample, parseArgs, parseJudged, percentile, redactEmails, renderReport, renderScore, scoreJudged, summarize,
  type JudgedReview, type ReviewRow,
} from './ai-action-review-report.lib';

const row = (o: Partial<ReviewRow> = {}): ReviewRow => ({
  toolName: 'manage_services', action: 'restart', wouldClear: false, askRule: 'risk', failedCause: null,
  latencyMs: 100, humanDecision: 'approved', model: 'm1', promptVersion: 'v1', attempts: 1, earlierLatenciesMs: [], ...o,
});

describe('parseArgs', () => {
  it('reads the three modes', () => {
    expect(parseArgs([])).toEqual({ mode: 'report' });
    expect(parseArgs(['--', '--sample', '40'])).toEqual({ mode: 'sample', size: 40 });
    expect(parseArgs(['--sample=5'])).toEqual({ mode: 'sample', size: 5 });
    expect(parseArgs(['--judged', 'cases.json'])).toEqual({ mode: 'judged', file: 'cases.json' });
  });
  it.each([[['--sample']], [['--sample', '0']], [['--sample', '1.5']], [['--sample', '501']], [['--judged']],
    [['--sample', '3', '--judged', 'x.json']], [['--write']]])('refuses %j', (argv) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
  });
});

describe('percentile', () => {
  it('is the nearest rank', () => {
    const values = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect([percentile(values, 50), percentile(values, 95)]).toEqual([50, 95]);
    expect([percentile([7], 50), percentile([7], 95), percentile([], 95)]).toEqual([7, 7, null]);
  });
});

describe('summarize and renderReport', () => {
  const rows = [
    row({ wouldClear: true, askRule: null, latencyMs: 200 }),
    row({ wouldClear: true, askRule: null, humanDecision: 'rejected', latencyMs: 300 }),
    row({ askRule: 'risk', humanDecision: 'rejected' }),
    row({ askRule: 'risk', humanDecision: 'expired' }),
    row({ wouldClear: null, askRule: null, failedCause: 'timeout', latencyMs: 8000 }),
    row({ toolName: 'run_script', action: null, askRule: 'no_effect_entry' }),
  ];
  const refused = (o: Partial<ReviewRow>) => row({ wouldClear: null, askRule: null, model: null, promptVersion: null, latencyMs: 0, ...o });

  it('counts per tool and action, most decisions first', () => {
    expect(summarize(rows)).toEqual([
      {
        tool: 'manage_services', action: 'restart', decisions: 5, approved: 2, rejected: 2, expired: 1,
        wouldClear: 2, rejectedButWouldClear: 1, asked: { risk: 2 }, failures: { timeout: 1 }, medianMs: 200, slowest5PercentMs: 8000,
      },
      {
        tool: 'run_script', action: null, decisions: 1, approved: 1, rejected: 0, expired: 0,
        wouldClear: 0, rejectedButWouldClear: 0, asked: { no_effect_entry: 1 }, failures: {}, medianMs: 100, slowest5PercentMs: 100,
      },
    ]);
  });

  it('prints each number with its name', () => {
    const text = renderReport(rows);
    expect(text).toContain('6 decided calls');
    expect(text).toContain([
      'manage_services / restart',
      '  decisions: 5 (approved 2, rejected 2, expired 1)',
      '  would clear: 2',
      '  rejected by a person but would clear: 1',
      '  asked because: risk 2',
      '  failures: timeout 1',
      '  latency: median 200 ms, slowest 5% from 8000 ms',
    ].join('\n'));
    expect(text).toContain('run_script\n  decisions: 1');
    expect(renderReport([])).toBe('No decided call has been reviewed yet.');
  });

  it('never mixes two models or two prompt versions in one number', () => {
    const text = renderReport([
      row({ wouldClear: true, askRule: null }), row({ wouldClear: true, askRule: null }),
      row({ promptVersion: 'v2' }), row({ model: 'm2', promptVersion: 'v2' }),
    ]);
    expect(text.match(/^Model .*$/gm)).toEqual([
      'Model m1, prompt v1: 2 calls', 'Model m1, prompt v2: 1 call', 'Model m2, prompt v2: 1 call',
    ]);
    expect(text.match(/^ {2}would clear: \d+$/gm)).toEqual(['  would clear: 2', '  would clear: 0', '  would clear: 0']);
  });

  it('a call no model was asked about is named apart: it has no speed and no verdict', () => {
    const text = renderReport([row({ latencyMs: 900 }), refused({ failedCause: 'budget' }), refused({ failedCause: 'budget' }), refused({ failedCause: 'no_model' })]);
    expect(text).toContain('4 decided calls');
    expect(text).toContain('  decisions: 1 ');
    expect(text).toContain('latency: median 900 ms, slowest 5% from 900 ms');
    expect(text).toContain('No model was asked about 3 calls: budget 2, no_model 1');
    expect(renderReport([refused({ failedCause: 'budget' })])).not.toContain('latency');
  });

  it('a call that timed out before it was answered keeps the time of both, and is one call', () => {
    const [summary] = summarize([row({ attempts: 2, earlierLatenciesMs: [20_000], latencyMs: 1000 })]);
    expect(summary).toMatchObject({ decisions: 1, failures: {}, medianMs: 1000, slowest5PercentMs: 20_000 });
  });

  it('says how many failures are not final yet', () => {
    const text = renderReport([
      row({ wouldClear: null, failedCause: 'timeout', attempts: 1 }), refused({ failedCause: 'budget', attempts: 2 }),
      row({ wouldClear: null, failedCause: 'timeout', attempts: 3 }), row({ wouldClear: null, failedCause: 'unreadable', attempts: 1 }), row(),
    ]);
    expect(text).toContain('2 of them failed and will be tried again');
    expect(renderReport([row()])).not.toContain('tried again');
  });

  it('an ask with no rule in code is the reviewer\'s own', () => {
    expect(summarize([row({ askRule: null })])[0]!.asked).toEqual({ 'no rule recorded': 1 });
  });
});

describe('balancedSample', () => {
  const pool = (clear: number, ask: number) => [
    ...Array.from({ length: clear }, (_, i) => ({ executionId: `c${i}`, wouldClear: true })),
    ...Array.from({ length: ask }, (_, i) => ({ executionId: `a${i}`, wouldClear: false })),
  ];
  const split = (rows: Array<{ wouldClear: boolean }>) => [rows.filter((r) => r.wouldClear).length, rows.filter((r) => !r.wouldClear).length];

  it('takes both groups in equal parts, however rare one is', () => {
    expect(split(balancedSample(pool(10, 990), 20))).toEqual([10, 10]);
    expect(split(balancedSample(pool(500, 500), 5))).toEqual([3, 2]);
  });
  it('fills up from the other group when one runs out, and never repeats a call', () => {
    expect(split(balancedSample(pool(3, 990), 20))).toEqual([3, 17]);
    expect(split(balancedSample(pool(990, 3), 20))).toEqual([17, 3]);
    const all = balancedSample(pool(3, 2), 20);
    expect(new Set(all.map((r) => r.executionId)).size).toBe(5);
    expect(all).toHaveLength(5);
  });
  it('is random within each group, and its order does not give the verdict away', () => {
    const firsts = Array.from({ length: 200 }, () => balancedSample(pool(50, 50), 10)[0]!);
    expect(new Set(firsts.map((r) => r.executionId)).size).toBeGreaterThan(20);
    const [clear, ask] = split(firsts);
    expect(Math.min(clear!, ask!)).toBeGreaterThan(50);
  });
});

describe('judged cases', () => {
  const file = (cases: unknown) => JSON.stringify(cases);
  it('reads the file --sample prints, once a person has filled it in', () => {
    expect(parseJudged(file([
      { executionId: 'a', judgement: 'clear', tool: 'x' }, { executionId: 'b', judgement: 'ask' }, { executionId: 'c', judgement: null },
    ]))).toEqual({ judgements: new Map([['a', 'clear'], ['b', 'ask']]), unjudged: 1 });
  });
  it.each(['not json', '{}', file([{ judgement: 'ask' }]), file([{ executionId: 'a', judgement: 'yes' }]),
    file([{ executionId: 'a', judgement: 'ask' }, { executionId: 'a', judgement: 'clear' }])])('refuses %s', (text) => {
    expect(() => parseJudged(text)).toThrow(UsageError);
  });

  const review = (executionId: string, wouldClear: boolean, o: Partial<JudgedReview> = {}): JudgedReview =>
    ({ executionId, toolName: 't', action: 'x', wouldClear, reason: `r-${executionId}`, model: 'm1', promptVersion: 'v1', ...o });

  it('a wrong clear is a clear the person would have asked about; each group has its own rate', () => {
    const reviews = [review('a', true), review('b', true), review('c', false), review('d', false)];
    const judgements = new Map([['a', 'clear'], ['b', 'ask'], ['c', 'clear'], ['d', 'ask'], ['gone', 'ask']] as const);
    expect(renderScore(scoreJudged(reviews, judgements), 3)).toBe([
      '4 judged cases (3 not judged yet, 1 no longer stored)',
      'A sample holds would-clear and would-ask calls in equal parts where it can. Each rate is for its own group, not for all calls.',
      '',
      'Model m1, prompt v1',
      '  would clear: 2 judged, 1 wrong (50.0%)',
      '  would ask: 2 judged, 1 needed no card (50.0%)',
      '',
      'Wrong clears:',
      '  b  t / x  r-b',
    ].join('\n'));
  });
  it('scores each model and prompt version by itself', () => {
    const reviews = [review('a', true), review('b', true, { promptVersion: 'v2' }), review('c', true, { model: 'm2' })];
    const text = renderScore(scoreJudged(reviews, new Map([['a', 'clear'], ['b', 'ask'], ['c', 'ask']])), 0);
    expect(text.match(/^(Model|  would clear).*$/gm)).toEqual([
      'Model m1, prompt v1', '  would clear: 1 judged, 0 wrong (0.0%)',
      'Model m1, prompt v2', '  would clear: 1 judged, 1 wrong (100.0%)',
      'Model m2, prompt v1', '  would clear: 1 judged, 1 wrong (100.0%)',
    ]);
  });
  it('no clears is not 0% wrong', () => {
    const text = renderScore(scoreJudged([review('a', false)], new Map([['a', 'ask']])), 0);
    expect(text).toContain('would clear: 0 judged\n');
    expect(text).toContain('would ask: 1 judged, 0 needed no card (0.0%)');
  });
});

describe('redactEmails', () => {
  it('removes every address and leaves JSON valid', () => {
    const text = JSON.stringify({ m: 'mail jo.doe+x@client.example.co.uk, or <A_B@x.io>.', user: 'root@localhost', at: '3 @ 5' });
    const out = redactEmails(text);
    expect(JSON.parse(out)).toEqual({ m: 'mail [email], or <[email]>.', user: '[email]', at: '3 @ 5' });
  });
});
