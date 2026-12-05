import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { AiAgentRunStatus } from '@breeze/shared';
import { aiAgentRuns } from '../../db/schema';
import { computeRunVerdict } from './runLoop';
import {
  effectiveRunVerdict,
  runVerdictSql,
  withHonestRunVerdict,
} from './runVerdict';

const dialect = new PgDialect();

const NOTHING = { executedActions: [], proposedActions: [] };

describe('effectiveRunVerdict (#13285)', () => {
  it('keeps no_action only for a run that actually finished its review', () => {
    expect(effectiveRunVerdict('completed', 'no_action')).toBe('no_action');
    expect(effectiveRunVerdict('awaiting_approval', 'no_action')).toBe('no_action');
  });

  it.each(['failed', 'cancelled', 'expired', 'skipped', 'blocked', 'queued', 'running'] as AiAgentRunStatus[])(
    'a %s run never carries "no_action" (nothing was reviewed)',
    (status) => {
      expect(effectiveRunVerdict(status, 'no_action')).toBeNull();
    },
  );

  it('keeps verdicts that describe real executed work on a failed run', () => {
    expect(effectiveRunVerdict('failed', 'needs_attention')).toBe('needs_attention');
    expect(effectiveRunVerdict('failed', 'partial')).toBe('partial');
  });

  it('passes null and unknown values through as null', () => {
    expect(effectiveRunVerdict('failed', null)).toBeNull();
    expect(effectiveRunVerdict('completed', 'garbage')).toBeNull();
  });
});

describe('withHonestRunVerdict (the write-path chokepoint)', () => {
  it('drops a no_action verdict from a failed run outcome without mutating the input', () => {
    const outcome = { runVerdict: 'no_action', toolExecutionCount: 0 };
    const out = withHonestRunVerdict('failed', outcome);
    expect(out).toEqual({ toolExecutionCount: 0 });
    expect(outcome.runVerdict).toBe('no_action');
  });

  it('leaves a completed no_action outcome and a failed needs_attention outcome alone', () => {
    const done = { runVerdict: 'no_action' };
    const bad = { runVerdict: 'needs_attention' };
    expect(withHonestRunVerdict('completed', done)).toBe(done);
    expect(withHonestRunVerdict('failed', bad)).toBe(bad);
  });

  it('tolerates a missing outcome', () => {
    expect(withHonestRunVerdict('failed', undefined)).toBeUndefined();
    expect(withHonestRunVerdict('failed', null)).toBeNull();
  });
});

describe('computeRunVerdict across outcomes', () => {
  it('an outcome with no acted-on actions rolls up no_action (status is applied later)', () => {
    expect(computeRunVerdict(NOTHING)).toBe('no_action');
  });

  it('a failed dispatch is needs_attention, a clean one remediated', () => {
    const base = { tool: 'x', args: {}, actOpKey: 'k' } as never;
    expect(computeRunVerdict({
      proposedActions: [],
      executedActions: [{ ...(base as object), execution: 'failed', verification: 'skipped' } as never],
    })).toBe('needs_attention');
    expect(computeRunVerdict({
      proposedActions: [],
      executedActions: [{ ...(base as object), execution: 'succeeded', verification: 'passed' } as never],
    })).toBe('remediated');
  });

  it('end to end: the SAME no-action outcome reads differently per terminal status', () => {
    const verdict = computeRunVerdict(NOTHING);
    expect(effectiveRunVerdict('completed', verdict)).toBe('no_action');
    expect(effectiveRunVerdict('failed', verdict)).toBeNull();
    expect(effectiveRunVerdict('cancelled', verdict)).toBeNull();
  });
});

describe('runVerdictSql (the list-path read guard for pre-existing rows)', () => {
  it('compiles to a status-gated read of outcome->>runVerdict', () => {
    const { sql: text } = dialect.sqlToQuery(runVerdictSql(aiAgentRuns.outcome, aiAgentRuns.status));
    expect(text).toContain(`->>'runVerdict'`);
    expect(text).toContain(`'no_action'`);
    expect(text).toContain(`'completed'`);
    expect(text).toContain(`'awaiting_approval'`);
    // Branch ORDER matters: unfinished + no_action -> null, otherwise the stored value.
    expect(text).toMatch(/case when .*->>'runVerdict' = 'no_action' and .*::text not in \('completed', 'awaiting_approval'\) then null else .*->>'runVerdict' end/);
  });
});
