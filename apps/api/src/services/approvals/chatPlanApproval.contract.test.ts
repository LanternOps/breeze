/**
 * Every way to approve an action plan goes through the decide core.
 *
 * Rule: approving an action plan applies the organization's approval policy,
 * evaluated once per plan against its highest-risk step, in the one place the
 * policy is evaluated (`decideApprovalRequest`). These tests pin the pieces:
 *
 *  - every route that approves a plan (`.../approve-plan`) hands the approve
 *    to `decideChatToolExecution` on the plan's approval request, returns its
 *    refusal, and never records the plan as approved itself;
 *  - only the plan tool's own `recordPlanApproved` marks a plan row approved,
 *    and only the plan tool fills a session's approved steps;
 *  - `waitForPlanApproval` starts a plan only on an approval the decide core
 *    recorded: the in-memory signal can end the wait as not approved, never
 *    approve it.
 *
 * Adding another way to approve a plan? Route it through
 * `decideChatToolExecution` on `session.planApproval.executionId`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  waitForApprovalSettle: null as ((approved: boolean) => void) | null,
  waitForApprovalSignal: null as AbortSignal | null,
  executionStatus: 'pending' as string,
}));

vi.mock('../../db', () => {
  const chain: Record<string, unknown> = {};
  for (const step of ['from', 'where', 'orderBy']) chain[step] = () => chain;
  chain.limit = () => Promise.resolve([{ status: mocks.executionStatus }]);
  return {
    db: { select: () => chain },
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    runAfterDbContextCommit: (fn: () => unknown) => fn(),
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withDbAccessContext: (_ctx: unknown, fn: () => unknown) => fn(),
  };
});

const API_SRC = resolve(__dirname, '../..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(path);
  }
  return out;
}

/** Each route registration whose path approves a plan, with its handler source. */
function approvePlanEntries(): Array<{ file: string; path: string; handler: string }> {
  const entries: Array<{ file: string; path: string; handler: string }> = [];
  for (const file of sources(join(API_SRC, 'routes'))) {
    const src = readFileSync(file, 'utf8');
    for (const match of src.matchAll(/\.(post|put|patch)\(\s*'([^']*approve-plan[^']*)'/g)) {
      const start = match.index!;
      const end = src.indexOf('\n);', start);
      entries.push({ file: relative(join(API_SRC, 'routes'), file), path: match[2]!, handler: src.slice(start, end === -1 ? undefined : end) });
    }
  }
  return entries;
}

describe('plan approve routes decide through the decide core', () => {
  it('finds the known approve-plan routes (the scan is not vacuous)', () => {
    expect(approvePlanEntries().map((e) => `${e.file} ${e.path}`)).toEqual(['ai.ts /sessions/:id/approve-plan']);
  });

  it.each(approvePlanEntries())('$file $path hands the approve to decideChatToolExecution on the plan approval request', ({ handler }) => {
    expect(handler).toMatch(/decideChatToolExecution\(\{\s*executionId: planApproval\.executionId,\s*approved: true/);
    // A refusal is returned to the client, never swallowed into a success.
    expect(handler).toMatch(/outcome === 'refused'/);
    // The route never records the plan as approved, nor fills its steps.
    expect(handler).not.toMatch(/status:\s*approved\s*\?/);
    expect(handler).not.toMatch(/status:\s*'approved'/);
    expect(handler).not.toMatch(/approvedPlanSteps/);
  });
});

describe('only the plan tool starts a plan', () => {
  const files = sources(API_SRC).map((file) => ({ file: relative(API_SRC, file), src: readFileSync(file, 'utf8') }));

  it('marks a plan row approved only in recordPlanApproved', () => {
    const writers: string[] = [];
    for (const { file, src } of files) {
      for (const match of src.matchAll(/\.update\(\s*aiActionPlans\s*\)/g)) {
        const tail = src.slice(match.index!, src.indexOf('.where(', match.index!));
        if (/'approved'|approved \?/.test(tail)) {
          const enclosing = [...src.slice(0, match.index!).matchAll(/\bfunction (\w+)/g)].pop();
          writers.push(`${file}:${enclosing?.[1] ?? '?'}`);
        }
      }
    }
    expect(writers).toEqual(['services/aiAgentSdkTools.ts:recordPlanApproved']);
  });

  it('fills a session\'s approved plan steps only in the plan tool, after its approval wait', () => {
    const fillers = files.filter(({ src }) => /approvedPlanSteps\.set\(/.test(src)).map(({ file }) => file);
    expect(fillers).toEqual(['services/aiAgentSdkTools.ts']);
    const tool = files.find(({ file }) => file === 'services/aiAgentSdkTools.ts')!.src;
    const wait = tool.indexOf('approved = await waitForPlanApproval(');
    const recorded = tool.indexOf('await recordPlanApproved(', wait);
    const fill = tool.indexOf('approvedPlanSteps.set(', wait);
    expect(wait).toBeGreaterThan(-1);
    expect(recorded).toBeGreaterThan(wait);
    expect(fill).toBeGreaterThan(recorded);
  });
});

vi.mock('./decideApprovalRequest', () => ({}));

describe('waitForPlanApproval starts a plan only on an approval the decide core recorded', () => {
  beforeEach(() => {
    mocks.waitForApprovalSettle = null;
    mocks.waitForApprovalSignal = null;
    mocks.executionStatus = 'pending';
  });

  async function start() {
    // The real poll on the plan's approval execution row, over the mocked db.
    const aiAgent = await import('../aiAgent');
    const session = { planApprovalResolver: null } as { planApprovalResolver: ((a: boolean) => void) | null };
    return { aiAgent, session };
  }

  it('the in-memory signal alone does not approve', async () => {
    const { aiAgent, session } = await start();
    let outcome: boolean | 'waiting' = 'waiting';
    void aiAgent.waitForPlanApproval(session as never, 'exec-1', 60_000).then((v) => { outcome = v; });
    expect(session.planApprovalResolver).toBeTypeOf('function');

    session.planApprovalResolver!(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(outcome).toBe('waiting');

    session.planApprovalResolver!(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(outcome).toBe(false);
  });

  it('the in-memory signal starts the plan once the execution row reads approved', async () => {
    const { aiAgent, session } = await start();
    let outcome: boolean | 'waiting' = 'waiting';
    void aiAgent.waitForPlanApproval(session as never, 'exec-1', 60_000).then((v) => { outcome = v; });

    mocks.executionStatus = 'approved';
    session.planApprovalResolver!(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(outcome).toBe(true);
    expect(session.planApprovalResolver).toBeNull();
  });
});
