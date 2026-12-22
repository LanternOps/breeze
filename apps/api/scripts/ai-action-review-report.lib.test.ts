import { describe, expect, it } from 'vitest';
import {
  UsageError, parseArgs, parseJudged, percentile, redactEmails, renderReport, renderScore, scoreJudged, summarize,
  type JudgedReview, type ReviewRow,
} from './ai-action-review-report.lib';

const row = (o: Partial<ReviewRow> = {}): ReviewRow => ({
  toolName: 'manage_services', action: 'restart', wouldClear: false, askRule: 'risk', failedCause: null,
  latencyMs: 100, humanDecision: 'approved', ...o,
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
    expect(text).toContain('6 decided calls reviewed');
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

  it('an ask with no rule in code is the reviewer\'s own', () => {
    expect(summarize([row({ askRule: null })])[0]!.asked).toEqual({ 'no rule recorded': 1 });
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

  it('a wrong clear is a clear the person would have asked about', () => {
    const reviews: JudgedReview[] = [
      { executionId: 'a', toolName: 't', action: 'x', wouldClear: true, reason: 'r1' },
      { executionId: 'b', toolName: 't', action: 'x', wouldClear: true, reason: 'r2' },
      { executionId: 'c', toolName: 't', action: 'x', wouldClear: false, reason: null },
      { executionId: 'd', toolName: 't', action: 'x', wouldClear: false, reason: null },
    ];
    const judgements = new Map([['a', 'clear'], ['b', 'ask'], ['c', 'clear'], ['d', 'ask'], ['gone', 'ask']] as const);
    const score = scoreJudged(reviews, judgements);
    expect(score).toEqual({ judged: 4, cleared: 2, wrongClears: [reviews[1]], neededNoCard: 1, notFound: 1 });
    expect(renderScore(score, 3)).toBe([
      '4 judged cases (3 not judged yet, 1 no longer stored)',
      'would clear: 2, of which wrong: 1 (50.0%)',
      'asked, but the person would have cleared it: 1',
      '',
      'Wrong clears:',
      '  b  t / x  r2',
    ].join('\n'));
  });
  it('no clears is not 0% wrong', () => {
    expect(renderScore(scoreJudged([], new Map()), 0)).toContain('would clear: 0\n');
  });
});

describe('redactEmails', () => {
  it('removes every address and leaves JSON valid', () => {
    const text = JSON.stringify({ m: 'mail jo.doe+x@client.example.co.uk, or <A_B@x.io>.', user: 'root@localhost', at: '3 @ 5' });
    const out = redactEmails(text);
    expect(JSON.parse(out)).toEqual({ m: 'mail [email], or <[email]>.', user: '[email]', at: '3 @ 5' });
  });
});
