import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { wispAssessmentTriggerKey } from '@breeze/shared';
import { actionIntents } from '../../db/schema/actionIntents';
import { aiAgentRuns } from '../../db/schema/aiAgents';
import { canonicalizeArguments, computeArgumentDigest } from './canonicalize';

const RUN = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';
const PARTNER = '44444444-4444-4444-8444-444444444444';
const DEV = '55555555-5555-4555-8555-555555555555';
const GRANT = '66666666-6666-4666-8666-666666666666';
const CONCERN = '77777777-7777-4777-8777-777777777777';

const h = vi.hoisted(() => ({
  runRow: null as Record<string, unknown> | null,
  inserted: null as unknown as Record<string, unknown>,
  insertCount: 0,
  otherInserts: [] as unknown[],
  lastOnConflictTarget: null as string[] | null,
  lastOnConflictWhere: null as unknown,
  onConflictReturnsNothing: false,
  existingByIdentity: null as Record<string, unknown> | null,
  replayWhere: null as unknown,
  systemDepth: 0,
  outsideCalls: 0,
  insertedInsideSystem: false,
  recordActionIntentEvent: vi.fn(),
  tables: { actionIntents: null as unknown, aiAgentRuns: null as unknown },
}));

vi.mock('../../db', () => {
  function selectChain(table: unknown) {
    const result = () => {
      if (table === h.tables.aiAgentRuns) return h.runRow ? [h.runRow] : [];
      if (table === h.tables.actionIntents) return h.existingByIdentity ? [h.existingByIdentity] : [];
      return [];
    };
    const chain: Record<string, unknown> = {
      innerJoin: vi.fn(() => chain),
      leftJoin: vi.fn(() => chain),
      where: vi.fn((w: unknown) => {
        if (table === h.tables.actionIntents) h.replayWhere = w;
        return chain;
      }),
      limit: vi.fn(() => chain),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result()).then(res, rej),
    };
    return chain;
  }
  return {
    db: {
      select: vi.fn(() => ({ from: vi.fn((table: unknown) => selectChain(table)) })),
      insert: vi.fn((table: unknown) => ({
        values: vi.fn((values: Record<string, unknown>) => {
          if (table !== h.tables.actionIntents) {
            h.otherInserts.push({ table, values });
            return { onConflictDoNothing: () => ({ returning: async () => [] }), returning: async () => [] };
          }
          h.insertCount += 1;
          h.inserted = values;
          h.insertedInsideSystem = h.systemDepth > 0 && h.outsideCalls > 0;
          return {
            onConflictDoNothing: vi.fn((cfg: { target: Array<{ name: string }>; where?: unknown }) => {
              h.lastOnConflictTarget = cfg.target.map((c) => c.name);
              h.lastOnConflictWhere = cfg.where;
              return { returning: vi.fn(async () => (h.onConflictReturnsNothing ? [] : [{ id: 'new-1' }])) };
            }),
          };
        }),
      })),
    },
    runOutsideDbContext: vi.fn(<T,>(fn: () => T): T => {
      h.outsideCalls += 1;
      return fn();
    }),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
      h.systemDepth += 1;
      try {
        return await fn();
      } finally {
        h.systemDepth -= 1;
      }
    }),
    getCurrentDbAccessContext: vi.fn(() => null),
  };
});

vi.mock('./metrics', () => ({ recordActionIntentEvent: h.recordActionIntentEvent }));

// W02 (wave map C7): the identity and the effect guard run against real
// Postgres in wispEffectGuard.integration.test.ts; here they are seams.
const EFFECT_KEY = `sha256:${'e'.repeat(64)}`;
const g = vi.hoisted(() => ({
  resolveWispProposalIdentity: vi.fn(),
  runWispEffectGuard: vi.fn(),
}));
vi.mock('./wispEffectGuard', () => ({
  resolveWispProposalIdentity: g.resolveWispProposalIdentity,
  runWispEffectGuard: g.runWispEffectGuard,
}));

// intentService drags in the whole tool registry; only the error class is used
// here (the established pattern, see aiOperator/effectDispatch.test.ts).
vi.mock('./intentService', () => ({
  ActionIntentError: class ActionIntentError extends Error {
    constructor(message: string, public code: string) {
      super(message);
      this.name = 'ActionIntentError';
    }
  },
}));

import {
  CLOSED_PROPOSAL_LIFECYCLE,
  FAULT_ERROR_CODES,
  REFUSAL_ERROR_CODES,
  classifyCreateError,
  closedProposalLifecycle,
  recordRefusedProposal,
} from './closedProposal';
import { ActionIntentError } from './intentService';
import type { AuthContext } from '../../middleware/auth';

h.tables.actionIntents = actionIntents;
h.tables.aiAgentRuns = aiAgentRuns;

const dialect = new PgDialect();
const render = (w: unknown) => dialect.sqlToQuery(w as SQL);

const agentAuth = {
  principal: { kind: 'ai_agent', agentId: AGENT, runId: RUN },
  orgId: ORG,
  partnerId: PARTNER,
} as unknown as AuthContext;

type Input = Parameters<typeof recordRefusedProposal>[0];
const input: Input = {
  agentAuth,
  run: { id: RUN, orgId: ORG, agentId: AGENT },
  partnerId: PARTNER,
  ordinal: 0,
  toolName: 'manage_services',
  input: { action: 'restart', serviceName: 'x', deviceId: DEV },
  reason: 'The service stopped',
  tier: 3,
  refusal: 'agent_policy_denied',
  level: 'ask',
  levelReason: 'grant_live:ask',
  concernId: CONCERN,
  target: { deviceId: DEV, displayName: 'KIOSK-01' },
};

beforeEach(() => {
  h.runRow = { id: RUN, agentId: AGENT, orgId: ORG, profile: 'assessment', grantId: GRANT, partnerId: PARTNER, agentName: 'Wisp' };
  h.inserted = null as unknown as Record<string, unknown>;
  h.insertCount = 0;
  h.otherInserts = [];
  h.lastOnConflictTarget = null;
  h.lastOnConflictWhere = null;
  h.onConflictReturnsNothing = false;
  h.existingByIdentity = null;
  h.replayWhere = null;
  h.systemDepth = 0;
  h.outsideCalls = 0;
  h.insertedInsideSystem = false;
  h.recordActionIntentEvent.mockReset();
  g.resolveWispProposalIdentity.mockReset();
  g.resolveWispProposalIdentity.mockResolvedValue({ ok: true, opKey: 'manage_services:restart', effectKey: EFFECT_KEY, rule: 'case_insensitive' });
  g.runWispEffectGuard.mockReset();
  g.runWispEffectGuard.mockResolvedValue({ kind: 'free' });
});

describe('recordRefusedProposal', () => {
  it('writes one closed row with no executable payload', async () => {
    const out = await recordRefusedProposal({
      ...input,
      ordinal: 3,
      input: { action: 'restart', serviceName: 'x', deviceId: DEV },
      refusal: 'agent_policy_denied',
    });
    expect(out).toEqual({ id: 'new-1', replayed: false });
    expect(h.insertCount).toBe(1);
    expect(h.inserted).toMatchObject({
      status: 'cancelled', errorCode: 'wisp_refused:agent_policy_denied', policyDecisionState: 'human_required',
      arguments: { action: 'restart' }, effectDigest: null, result: null,
      triggerKind: 'wisp_assessment', triggerRefId: RUN, triggerKey: wispAssessmentTriggerKey(CONCERN),
      assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask',
      source: 'ai_agent', originPrincipalKind: 'ai_agent', originPrincipalId: AGENT, requestingAgentRunId: RUN,
      requestedByUserId: null,
      idempotencyKey: `wisp-proposal:${RUN}:3`,
      orgId: ORG, partnerId: PARTNER,
      actionName: 'manage_services',
      scopeKind: 'device', scopeDeviceId: DEV,
      targetSummary: 'KIOSK-01',
      impactSummary: 'Not sent for approval: agent_policy_denied',
      riskTier: 3,
      requestingClientLabel: 'Wisp',
      // The operation key column is task-only (action_intents_task_link_chk).
      operationKey: null, taskId: null, taskStepKey: null,
    });
    // Exact: toMatchObject above treats nested objects as subsets.
    expect(h.inserted.arguments).toEqual({ action: 'restart' });
    expect(h.inserted.argumentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(h.inserted.argumentDigest).toBe(computeArgumentDigest(canonicalizeArguments({ action: 'restart' })));
    expect(h.inserted.correlationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.lastOnConflictTarget).toEqual(['org_id', 'requesting_agent_run_id', 'idempotency_key']);
    // The arbiter predicate must match action_intents_wisp_proposal_uq exactly.
    const where = render(h.lastOnConflictWhere);
    expect(where.sql).toBe('"action_intents"."trigger_kind" = $1');
    expect(where.params).toEqual(['wisp_assessment']);
    expect(h.insertedInsideSystem).toBe(true);
    expect(h.otherInserts).toHaveLength(0);
  });

  // #12956 W03b (D2): a refusal under an Act-within-policy resolution records that level, not a lower one.
  it('records an act_within_policy resolution as such', async () => {
    await recordRefusedProposal({ ...input, level: 'act_within_policy', levelReason: 'grant_live:act_within_policy' });
    expect(h.insertCount).toBe(1);
    expect(h.inserted).toMatchObject({
      status: 'cancelled', assessmentAutonomy: 'act_within_policy', assessmentAutonomyReason: 'grant_live:act_within_policy',
    });
  });

  it('stamps every lifecycle column of a closed proposal at insert time', async () => {
    const before = Date.now();
    await recordRefusedProposal(input);
    const decidedAt = h.inserted.decidedAt as Date;
    expect(decidedAt).toBeInstanceOf(Date);
    expect(decidedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(h.inserted.expiresAt).toEqual(decidedAt);
    expect(h.inserted.approvalExpiresAt).toEqual(decidedAt);
    expect(h.inserted).toMatchObject({
      policyAuthorizationKey: null, policySnapshotDigest: null, policyClassificationVersion: null,
      policyReservationId: null, policyKillEpoch: null,
      decidedByUserId: null, decidedVia: null, decidedAssuranceLevel: null, releaseBy: null,
    });
  });

  it('a correlation id is fresh on every insert', async () => {
    await recordRefusedProposal(input);
    const first = h.inserted.correlationId;
    await recordRefusedProposal(input);
    expect(h.inserted.correlationId).not.toBe(first);
  });

  it('without a resolved target the row is unscoped and says so', async () => {
    await recordRefusedProposal({ ...input, target: null, concernId: null });
    expect(h.inserted).toMatchObject({
      scopeKind: null, scopeDeviceId: null, targetSummary: 'Target not resolved', triggerKey: null,
    });
  });

  it.each([
    ['a path', '../x'],
    ['an uppercase action', 'Restart'],
    ['a 70-character action', 'a'.repeat(70)],
    ['a non-string action', 5],
    ['a leading digit', '1restart'],
  ])('drops %s', async (_label, action) => {
    await recordRefusedProposal({ ...input, input: { action } });
    expect(h.inserted.arguments).toEqual({});
    expect(h.inserted.argumentDigest).toBe(computeArgumentDigest(canonicalizeArguments({})));
  });

  it('keeps a 64-character identifier action', async () => {
    const action = `a${'b'.repeat(63)}`;
    await recordRefusedProposal({ ...input, input: { action, script: 'rm -rf /' } });
    expect(h.inserted.arguments).toEqual({ action });
  });

  it.each([[0, 1], [-3, 1], [1, 1], [4, 4], [7, 4], [2.6, 2]])('tier %s is stored as %s', async (tier, stored) => {
    await recordRefusedProposal({ ...input, tier });
    expect(h.inserted.riskTier).toBe(stored);
  });

  it('returns the existing row when the identity already has one', async () => {
    h.onConflictReturnsNothing = true;
    h.existingByIdentity = { id: 'card-1', status: 'pending_approval' };
    expect(await recordRefusedProposal(input)).toEqual({ id: 'card-1', replayed: true });
    const replay = render(h.replayWhere);
    expect(replay.params).toEqual(expect.arrayContaining([ORG, RUN, `wisp-proposal:${RUN}:0`, 'wisp_assessment']));
    expect(h.recordActionIntentEvent).not.toHaveBeenCalled();
  });

  it('audits a real insert once, as cancelled with its error code', async () => {
    await recordRefusedProposal({ ...input, refusal: 'target_unresolved', target: null });
    expect(h.recordActionIntentEvent).toHaveBeenCalledTimes(1);
    expect(h.recordActionIntentEvent).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG,
      intentId: 'new-1',
      actionName: 'manage_services',
      argumentDigest: h.inserted.argumentDigest,
      source: 'ai_agent',
      outcome: 'cancelled',
      actorType: 'ai_agent',
      details: expect.objectContaining({
        errorCode: 'wisp_refused:target_unresolved',
        agentId: AGENT,
        agentRunId: RUN,
        triggerKind: 'wisp_assessment',
        triggerRefId: RUN,
      }),
    }));
  });

  it('a replay that finds no row is a fault, not a silent success', async () => {
    h.onConflictReturnsNothing = true;
    h.existingByIdentity = null;
    await expect(recordRefusedProposal(input)).rejects.toMatchObject({ code: 'idempotency_race' });
    expect(h.recordActionIntentEvent).not.toHaveBeenCalled();
  });

  describe('only the ai_agent principal of an assessment run with a grant', () => {
    const cases: Array<[string, () => Input]> = [
      ['a user principal', () => ({ ...input, agentAuth: { ...agentAuth, principal: { kind: 'user_session' } } as unknown as AuthContext })],
      ['a principal of another run', () => ({ ...input, agentAuth: { ...agentAuth, principal: { kind: 'ai_agent', agentId: AGENT, runId: GRANT } } as unknown as AuthContext })],
      ['a principal of another agent', () => ({ ...input, agentAuth: { ...agentAuth, principal: { kind: 'ai_agent', agentId: GRANT, runId: RUN } } as unknown as AuthContext })],
      ['a missing run', () => { h.runRow = null; return input; }],
      ['a non-assessment run', () => { h.runRow = { ...h.runRow, profile: 'full' }; return input; }],
      ['a run without a grant', () => { h.runRow = { ...h.runRow, grantId: null }; return input; }],
      ['a run in another org', () => { h.runRow = { ...h.runRow, orgId: PARTNER }; return input; }],
      ['a run of another agent', () => { h.runRow = { ...h.runRow, agentId: GRANT }; return input; }],
      ['a partner that is not the org\'s', () => ({ ...input, partnerId: GRANT })],
      ['a negative ordinal', () => ({ ...input, ordinal: -1 })],
      ['a fractional ordinal', () => ({ ...input, ordinal: 1.5 })],
      ['an unknown refusal code', () => ({ ...input, refusal: 'nope' as Input['refusal'] })],
      ['an unknown level', () => ({ ...input, level: 'max' as Input['level'] })],
      ['a level that is not built (full_auto)', () => ({ ...input, level: 'full_auto' as Input['level'] })],
      ['an over-long level reason', () => ({ ...input, levelReason: 'x'.repeat(201) })],
      ['an empty level reason', () => ({ ...input, levelReason: '' })],
      ['a non-finite tier', () => ({ ...input, tier: Number.NaN })],
    ];
    it.each(cases)('%s is wisp_input_invalid with no insert', async (_label, build) => {
      const err = await recordRefusedProposal(build()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ActionIntentError);
      expect(err).toMatchObject({ code: 'wisp_input_invalid' });
      expect(h.insertCount).toBe(0);
      expect(h.recordActionIntentEvent).not.toHaveBeenCalled();
    });
  });

  it('touches no approval, outbox, exposure or notification surface', () => {
    const src = readFileSync(resolve(import.meta.dirname, 'closedProposal.ts'), 'utf8');
    for (const forbidden of [
      'approvalRequests', 'intentOutbox', 'aiUnattendedExposure', 'notifyUser', 'createNotification',
      'triggerPolicyDecisionAttempt', 'runHumanFanout', 'expoPush',
    ]) {
      expect(src, forbidden).not.toContain(forbidden);
    }
  });
});

describe('recordRefusedProposal — identity and the effect guard (W02)', () => {
  it('keys the FULL input under the resolved device and stamps both keys', async () => {
    await recordRefusedProposal(input);
    expect(g.resolveWispProposalIdentity).toHaveBeenCalledWith({
      orgId: ORG, deviceId: DEV, toolName: 'manage_services', fullArgs: input.input,
    });
    expect(h.inserted).toMatchObject({ wispOpKey: 'manage_services:restart', wispEffectKey: EFFECT_KEY });
    // The stored arguments stay redacted.
    expect(h.inserted.arguments).toEqual({ action: 'restart' });
  });

  it('a resolved target is guarded, as a refusal (never Record only), reading its own row first', async () => {
    await recordRefusedProposal(input);
    expect(g.runWispEffectGuard).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG, deviceId: DEV, effectKey: EFFECT_KEY, rule: 'case_insensitive', newIsRecordOnly: false,
    }));
    const { readOwn } = g.runWispEffectGuard.mock.calls[0]![0] as { readOwn: () => Promise<unknown> };
    h.existingByIdentity = { id: 'mine' };
    expect(await readOwn()).toEqual({ id: 'mine' });
    expect(render(h.replayWhere).params).toEqual(expect.arrayContaining([ORG, RUN, `wisp-proposal:${RUN}:0`, 'wisp_assessment']));
  });

  it('guarded: stores nothing and returns the holder', async () => {
    g.runWispEffectGuard.mockResolvedValue({ kind: 'guarded', holder: { intentId: 'holder', status: 'executing' } });
    expect(await recordRefusedProposal(input)).toEqual({
      id: 'holder', replayed: true, effectGuardedBy: { intentId: 'holder', status: 'executing' },
    });
    expect(h.insertCount).toBe(0);
    expect(h.recordActionIntentEvent).not.toHaveBeenCalled();
  });

  it('its own row under the lock: a replay, no insert', async () => {
    g.runWispEffectGuard.mockResolvedValue({ kind: 'own', own: { id: 'mine' } });
    expect(await recordRefusedProposal(input)).toEqual({ id: 'mine', replayed: true });
    expect(h.insertCount).toBe(0);
    expect(h.recordActionIntentEvent).not.toHaveBeenCalled();
  });

  it('no resolved target: not guarded, still keyed (exact rule: no device)', async () => {
    await recordRefusedProposal({ ...input, target: null });
    expect(g.resolveWispProposalIdentity).toHaveBeenCalledWith(expect.objectContaining({ deviceId: null }));
    expect(g.runWispEffectGuard).not.toHaveBeenCalled();
    expect(h.inserted).toMatchObject({ wispOpKey: 'manage_services:restart', wispEffectKey: EFFECT_KEY });
  });

  it('an unkeyable input is stored with no keys and not guarded', async () => {
    g.resolveWispProposalIdentity.mockResolvedValue({ ok: false, reason: 'op_key_too_long' });
    expect(await recordRefusedProposal({ ...input, refusal: 'create_refused' })).toEqual({ id: 'new-1', replayed: false });
    expect(g.runWispEffectGuard).not.toHaveBeenCalled();
    expect(h.inserted).toMatchObject({ wispOpKey: null, wispEffectKey: null, errorCode: 'wisp_refused:create_refused' });
  });

  it('a guard that throws is a fault: rethrown, nothing stored', async () => {
    g.runWispEffectGuard.mockRejectedValue(new Error('lock wait'));
    await expect(recordRefusedProposal(input)).rejects.toThrow('lock wait');
    expect(h.insertCount).toBe(0);
    expect(h.recordActionIntentEvent).not.toHaveBeenCalled();
  });
});

describe('closed proposal lifecycle', () => {
  it('holds the C1 lifecycle values', () => {
    expect(CLOSED_PROPOSAL_LIFECYCLE).toEqual({
      status: 'cancelled',
      policyDecisionState: 'human_required',
      policyAuthorizationKey: null,
      policySnapshotDigest: null,
      policyClassificationVersion: null,
      policyReservationId: null,
      policyKillEpoch: null,
      decidedByUserId: null,
      decidedVia: null,
      decidedAssuranceLevel: null,
      releaseBy: null,
      result: null,
    });
    expect(Object.isFrozen(CLOSED_PROPOSAL_LIFECYCLE)).toBe(true);
  });

  it('adds the insert-time columns', () => {
    const now = new Date('2027-02-02T12:00:00.000Z');
    expect(closedProposalLifecycle(now)).toEqual({
      ...CLOSED_PROPOSAL_LIFECYCLE,
      decidedAt: now,
      expiresAt: now,
      approvalExpiresAt: now,
    });
  });
});

describe('classifyCreateError (wave map C1b)', () => {
  it.each([
    ['agent_policy_denied', 'agent_policy_denied'], ['tool_blocked', 'tool_blocked'], ['coordinator_carrier_only', 'tool_blocked'],
    ['tool_not_tier3', 'not_tier3'], ['site_ceiling', 'outside_ceiling'], ['scope_device_invalid', 'target_not_in_org'],
    ['org_argument_mismatch', 'target_not_in_org'], ['topology_site_mismatch', 'target_not_in_org'],
    ['scope_argument_mismatch', 'scope_argument_mismatch'], ['effect_digest_unresolvable', 'effect_unpinnable'],
    ['proposal_not_runnable', 'script_not_runnable'],
    // W02 (wave map C7): an op key over 200 characters cannot be keyed for the effect guard.
    ['wisp_effect_unkeyable', 'create_refused'],
    // W02 review A1: a Linux name with another unit suffix (or empty) cannot be sent as that service.
    ['wisp_service_name_unsupported', 'create_refused'],
    // W02 review A2/B5: a device scope on a tool outside the complete-target set.
    ['wisp_target_indirect', 'target_indirect'],
    // W03a review B-1: a Wisp promotion asked for by a tool call, not the promote route.
    ['wisp_promotion_route_only', 'tool_blocked'],
  ])('%s is a refusal → %s', (code, out) =>
    expect(classifyCreateError(new ActionIntentError('x', code))).toEqual({ kind: 'refusal', code: out }));

  it.each(['fanout_failed', 'idempotency_race', 'idempotency_conflict', 'agent_run_invalid', 'agent_target_invalid',
    'org_resolution_failed', 'connection_unavailable', 'operation_replay', 'too_many_pending_actions',
    'wisp_input_invalid', 'idempotency_key_reserved', 'something_new', ''])('%s is a fault', (code) =>
    expect(classifyCreateError(new ActionIntentError('x', code))).toEqual({ kind: 'fault' }));

  it('a code inherited from Object.prototype is still a fault', () => {
    expect(classifyCreateError(new ActionIntentError('x', 'constructor'))).toEqual({ kind: 'fault' });
    expect(classifyCreateError(new ActionIntentError('x', 'toString'))).toEqual({ kind: 'fault' });
  });

  it('the two lists are disjoint', () => {
    const refusal = new Set<string>(REFUSAL_ERROR_CODES);
    expect(FAULT_ERROR_CODES.filter((c) => refusal.has(c))).toEqual([]);
  });

  // Reads createActionIntent's body in intentService.ts and collects the code
  // of every `new ActionIntent*Error(...)`: the last quoted literal argument,
  // or the fixed code a subclass passes to super(). A new code fails here until
  // it is classified in closedProposal.ts.
  const INTENT_SERVICE = resolve(import.meta.dirname, 'intentService.ts');

  function createActionIntentBody(src: string): string {
    const start = src.indexOf('export async function createActionIntent(');
    expect(start).toBeGreaterThan(-1);
    const rest = src.slice(start + 1);
    const next = rest.search(/\nexport (?:async )?function /);
    expect(next).toBeGreaterThan(-1);
    return rest.slice(0, next);
  }

  function fixedSubclassCodes(src: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const m of src.matchAll(/class (ActionIntent\w*Error) extends ActionIntentError \{([\s\S]*?)\n\}/g)) {
      const fixed = /super\([^)]*?,\s*'([a-z0-9_]+)'\s*\)/.exec(m[2]!);
      if (fixed) out.set(m[1]!, fixed[1]!);
    }
    return out;
  }

  function collectThrownCodes(src: string): { codes: Set<string>; passThrough: string[] } {
    const fixed = fixedSubclassCodes(src);
    const body = createActionIntentBody(src);
    const codes = new Set<string>();
    const passThrough: string[] = [];
    const re = /new (ActionIntent\w*Error)\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body))) {
      let i = re.lastIndex;
      let depth = 1;
      let quote: string | null = null;
      while (i < body.length && depth > 0) {
        const c = body[i]!;
        if (quote) {
          if (c === '\\') i += 1;
          else if (c === quote) quote = null;
        } else if (c === "'" || c === '"' || c === '`') quote = c;
        else if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        i += 1;
      }
      const args = body.slice(re.lastIndex, i - 1);
      const literals = [...args.matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1]!);
      const code = fixed.get(m[1]!) ?? literals.at(-1);
      if (code) codes.add(code);
      else passThrough.push(args.trim());
    }
    return { codes, passThrough };
  }

  // The two non-literal throws re-wrap a helper error's own code. Their code
  // lists are read from the helpers' sources, so a new code fails here until
  // it is classified.
  const TOPOLOGY_PROPOSAL = resolve(import.meta.dirname, '../topology/aiDiagnosticApproval.ts');
  const TOPOLOGY_GATE = resolve(import.meta.dirname, '../topology/aiToolGate.ts');
  const RUN_SCRIPT_GROUP_TARGET = resolve(import.meta.dirname, 'runScriptGroupTarget.ts');

  function unionMembers(src: string, typeName: string): string[] {
    const m = new RegExp(`export type ${typeName} =([^;]+);`).exec(src);
    expect(m, typeName).not.toBeNull();
    return [...m![1]!.matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1]!);
  }

  function topologyProposalCodes(): string[] {
    const proposal = readFileSync(TOPOLOGY_PROPOSAL, 'utf8');
    const table = /const PROPOSAL_REFUSALS[^{]*\{([\s\S]*?)\n\};/.exec(proposal);
    expect(table).not.toBeNull();
    const keys = [...table![1]!.matchAll(/^\s*([a-z0-9_]+):/gm)].map((x) => x[1]!);
    const literals = [...proposal.matchAll(/refuseProposal\('([a-z0-9_]+)'\)/g)].map((x) => x[1]!);
    // `refuseProposal(gate.code)` passes every gate refusal code through.
    expect(proposal).toContain('refuseProposal(gate.code)');
    const gate = unionMembers(readFileSync(TOPOLOGY_GATE, 'utf8'), 'TopologyAiGateCode');
    return [...new Set([...keys, ...literals, ...gate])].sort();
  }

  function runScriptGroupTargetCodes(): string[] {
    return unionMembers(readFileSync(RUN_SCRIPT_GROUP_TARGET, 'utf8'), 'RunScriptGroupTargetErrorCode').sort();
  }

  it('a run_script group-target refusal is deterministic for the proposal: target_unresolved', () => {
    const codes = runScriptGroupTargetCodes();
    expect(codes.length).toBeGreaterThanOrEqual(6);
    for (const code of codes) {
      expect(classifyCreateError(new ActionIntentError('x', code)), code).toEqual({ kind: 'refusal', code: 'target_unresolved' });
    }
  });

  it('a diagnose_connectivity proposal refusal is deterministic: create_refused (a site mismatch stays target_not_in_org)', () => {
    const codes = topologyProposalCodes();
    expect(codes.length).toBeGreaterThanOrEqual(10);
    for (const code of codes) {
      const expected = code === 'topology_site_mismatch' ? 'target_not_in_org' : 'create_refused';
      expect(classifyCreateError(new ActionIntentError('x', code)), code).toEqual({ kind: 'refusal', code: expected });
    }
  });

  it('classifies every ActionIntentError code createActionIntent can throw', () => {
    const thrown = collectThrownCodes(readFileSync(INTENT_SERVICE, 'utf8'));
    const passThrough = thrown.passThrough;
    // The pass-through families' codes are thrown by createActionIntent too.
    const codes = new Set([...thrown.codes, ...topologyProposalCodes(), ...runScriptGroupTargetCodes()]);
    // Guard against a vacuous pass: the collector must actually see the throws.
    expect(codes.size).toBeGreaterThanOrEqual(40);
    const classified = new Set<string>([...REFUSAL_ERROR_CODES, ...FAULT_ERROR_CODES]);
    const unclassified = [...codes].filter((c) => !classified.has(c)).sort();
    expect(unclassified).toEqual([]);
    // Every refusal entry is a code createActionIntent really throws (no stale keys).
    expect(REFUSAL_ERROR_CODES.filter((c) => !codes.has(c))).toEqual([]);
    // The only non-literal throws re-wrap a helper's own error code (the
    // diagnose_connectivity proposal and run_script group resolution), whose
    // code lists are read from source above. A new non-literal throw fails here.
    expect(passThrough).toEqual(['err.message, err.code', 'err.message, err.code']);
  });
});
