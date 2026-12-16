/**
 * Exhaustive interleaving check of the agent presence lease protocol (#13656
 * W2a review follow-up). The model lives in
 * __tests__/helpers/agentPresenceModel.ts; its script models are proven equal
 * to the real Lua scripts by
 * __tests__/integration/agentPresenceScripts.integration.test.ts.
 *
 * World: one agent, two sockets (A accepted first, then B) on two API
 * processes or on one; events: accept, authorization finishing (in any order:
 * a stall), the first lease write, the DB online write, pong renews, close,
 * error and eviction; environment: one Redis call failing or losing its
 * reply, the first write outliving onOpen's bounded wait, lease TTL expiry,
 * counter expiry (pre-fix only) and a full flush.
 *
 * Invariants:
 *   I1  both sockets live and Redis healthy: within two pong rounds the lease
 *       names the socket accepted last and the other closed `superseded`;
 *   I2  no socket is superseded by one accepted earlier;
 *   I3  no offline write while another socket of the agent is live, except
 *       after a Redis fault, and then repaired by pongs alone (no HTTP
 *       heartbeat in the model);
 *   I4  no state where both stay live after two healthy pong rounds;
 *   I5  one process: the live socket holds the lease and the device is
 *       online; with none left after a close, the device is offline (unless a
 *       release could not reach Redis: the offline detector flips it).
 */
import { describe, expect, it } from 'vitest';

import { exploreModel, replayModel, type ModelOptions, type Topology } from '../__tests__/helpers/agentPresenceModel';

function summary(result: ReturnType<typeof exploreModel>): string {
  return result.violations.slice(0, 3).map((v) => `${v.invariant}: ${v.detail}\n    ${v.trace.join(' ')}`).join('\n');
}

describe('presence protocol model: this PR\'s protocol holds every invariant', () => {
  const cases: Array<ModelOptions & { minStates: number }> = [
    { protocol: 'fixed', topology: 'two-process', envBudget: 1, pongs: 1, minStates: 40_000 },
    { protocol: 'fixed', topology: 'one-process', envBudget: 1, pongs: 1, minStates: 50_000 },
    { protocol: 'fixed', topology: 'two-process', envBudget: 2, pongs: 1, minStates: 150_000 },
    { protocol: 'fixed', topology: 'one-process', envBudget: 2, pongs: 1, minStates: 250_000 },
  ];
  it.each(cases)('$topology, $envBudget environment event(s), $pongs pong(s) per socket', (opts) => {
    const result = exploreModel(opts);
    expect(result.truncated).toBe(false);
    expect(result.states).toBeGreaterThan(opts.minStates);
    expect(result.byInvariant, summary(result)).toEqual({ I1: 0, I2: 0, I3: 0, I4: 0, I5: 0 });
  }, 120_000);
});

describe('presence protocol model: the checker finds the reviewed findings in the pre-fix protocol (bb565217d2)', () => {
  it('two processes: I1, I2, I3 and I4 are violated', () => {
    const result = exploreModel({ protocol: 'prefix', topology: 'two-process', envBudget: 1 });
    expect(result.truncated).toBe(false);
    expect(result.byInvariant.I1).toBeGreaterThan(0);
    expect(result.byInvariant.I2).toBeGreaterThan(0);
    expect(result.byInvariant.I3).toBeGreaterThan(0);
    expect(result.byInvariant.I4).toBeGreaterThan(0);
  }, 120_000);

  it('one process: I5 (and the local I2 and I3) are violated', () => {
    const result = exploreModel({ protocol: 'prefix', topology: 'one-process', envBudget: 1 });
    expect(result.truncated).toBe(false);
    expect(result.byInvariant.I5).toBeGreaterThan(0);
    expect(result.byInvariant.I2).toBeGreaterThan(0);
    expect(result.byInvariant.I3).toBeGreaterThan(0);
  }, 120_000);
});

/** One named interleaving per finding: red on the pre-fix protocol, clean on this PR's. */
const FINDINGS: Array<{ name: string; topology: Topology; invariant: string; prefix: string; fixed: string }> = [
  {
    name: 'finding 1: B opens after A, B\'s first Redis call fails, A keeps renewing',
    topology: 'two-process', invariant: 'I4',
    prefix: 'A:accept A:authorize A:redis A:redis A:db B:accept B:authorize B:redis(error) B:db',
    fixed: 'A:accept A:authorize A:redis A:db B:accept B:authorize B:redis(error) B:db',
  },
  {
    name: 'finding 2: B owns the lease, a flush, A\'s pong lands before B\'s',
    topology: 'two-process', invariant: 'I2',
    prefix: 'A:accept A:authorize A:redis A:redis A:db B:accept B:authorize B:redis B:redis B:db env:flush A:pong A:redis B:pong B:redis',
    fixed: 'A:accept A:authorize A:redis A:db B:accept B:authorize B:redis B:db env:flush A:pong A:redis B:pong B:redis',
  },
  {
    name: 'finding 3: B opens with its first write in flight, A closes and writes offline',
    topology: 'two-process', invariant: 'I3',
    prefix: 'A:accept A:authorize A:redis A:redis A:db B:accept B:authorize B:db A:close A:redis A:db',
    fixed: 'A:accept A:authorize A:redis A:db B:accept B:authorize A:close A:db A:redis A:db B:redis B:db',
  },
  {
    name: 'finding 4: A accepted first stalls in authorization, B accepted later opens first',
    topology: 'two-process', invariant: 'I2',
    prefix: 'A:accept B:accept B:authorize B:redis B:redis B:db A:authorize A:redis A:redis',
    fixed: 'A:accept B:accept B:authorize B:redis B:db A:authorize A:redis',
  },
  {
    name: 'finding 5: one process, B replaces A, B\'s first Redis call fails, B closes',
    topology: 'one-process', invariant: 'I5',
    prefix: 'A:accept A:authorize A:redis A:redis A:db B:accept B:authorize B:redis(error) B:db A:closeEvt B:pong B:redis B:redis B:close B:redis',
    fixed: 'A:accept A:authorize A:redis A:db B:accept B:authorize B:redis(error) B:db A:redis A:closeEvt A:redis B:pong B:redis B:db B:close',
  },
];

describe('presence protocol model: the reviewed interleavings', () => {
  it.each(FINDINGS)('$name: pre-fix violates $invariant', ({ topology, invariant, prefix }) => {
    const violations = replayModel({ protocol: 'prefix', topology }, prefix.split(' '));
    expect(violations.map((v) => v.invariant)).toContain(invariant);
  });

  it.each(FINDINGS)('$name: this PR holds every invariant', ({ topology, fixed }) => {
    const violations = replayModel({ protocol: 'fixed', topology }, fixed.split(' '));
    expect(violations).toEqual([]);
  });

  it('the newer socket closes before the older one it displaced has learned: no offline write, and the older one\'s pong repairs', () => {
    const violations = replayModel({ protocol: 'fixed', topology: 'two-process' },
      'A:accept A:authorize A:redis A:db B:accept B:authorize B:redis B:db B:close B:db B:redis'.split(' '));
    expect(violations).toEqual([]);
  });

  it('a renew whose reply is lost still owes the online repair', () => {
    const violations = replayModel({ protocol: 'fixed', topology: 'two-process', envBudget: 1 },
      'A:accept A:authorize A:redis A:db B:accept B:authorize B:redis B:db B:close B:db B:redis A:pong A:redis(lost)'.split(' '));
    expect(violations).toEqual([]);
  });
});
