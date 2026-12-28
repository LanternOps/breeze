/**
 * AI-run helpdesk loop W04 (#4176, #12387) — the ticket_work run inside
 * `createAgentRunPreToolUse` / `createAgentRunPostToolUse`: the floor backstop
 * (no ticket write), the device pin, device-scoped approval cards capped at 3,
 * read-tool recording and findings capture. Harness copied from
 * runLoop.troubleshoot.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../../middleware/auth';
import type { AgentRunOutcome } from './runLoopTypes';

const ORG_ID = '00000000-0000-4000-8000-00000000f101';
const AGENT_ID = '00000000-0000-4000-8000-00000000f102';
const RUN_ID = '00000000-0000-4000-8000-00000000f103';
const DEVICE_ID = '00000000-0000-4000-8000-00000000f105';
const OTHER_DEVICE_ID = '00000000-0000-4000-8000-00000000f1ff';
const SITE_ID = '00000000-0000-4000-8000-00000000f106';

vi.mock('../fixMemory/runMemory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fixMemory/runMemory')>()),
  loadProvenFixesForRun: vi.fn(async () => null),
}));

vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  return {
    ...actual,
    db: {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
      insert: () => ({ values: async () => [] }),
      update: () => ({ set: () => ({ where: async () => [] }) }),
    },
    withDbAccessContext: async (_ctx: unknown, fn: () => unknown) => fn(),
    runOutsideDbContext: async (fn: () => unknown) => fn(),
    withSystemDbAccessContext: async (fn: () => unknown) => fn(),
  };
});

vi.mock('../permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../permissions')>();
  return { ...actual, getUserPermissions: vi.fn(async () => null) };
});

const grantMocks = vi.hoisted(() => ({ resolveGrantCeiling: vi.fn() }));
vi.mock('../wisp/grantAuthority', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../wisp/grantAuthority')>();
  return { ...actual, resolveGrantCeiling: grantMocks.resolveGrantCeiling };
});

const intentMocks = vi.hoisted(() => ({ createActionIntent: vi.fn() }));
vi.mock('../actionIntents/intentService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../actionIntents/intentService')>()),
  createActionIntent: intentMocks.createActionIntent,
}));

const gateMocks = vi.hoisted(() => ({ evaluateStandingInstructions: vi.fn() }));
vi.mock('../wisp/standingInstructionGate', () => ({
  evaluateStandingInstructions: gateMocks.evaluateStandingInstructions,
  standingConflictDescription: (text: string, description: string) => `Conflicts with a remembered instruction: '${text}'. ${description}`,
  STANDING_CHECK_UNAVAILABLE_MESSAGE: "Couldn't check remembered instructions; try again.",
}));

const progressMocks = vi.hoisted(() => ({ emitRunProgress: vi.fn(async () => undefined) }));
vi.mock('./runProgress', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./runProgress')>()),
  emitRunProgress: progressMocks.emitRunProgress,
}));

import { TOOL_TIERS } from '../aiAgentSdkTools';
import type { GrantCeiling } from '../wisp/grantAuthority';
import { createAgentRunCallPairing, createAgentRunPostToolUse, createAgentRunPreToolUse, PROPOSAL_RECORDED_TEXT } from './runLoop';
import { TICKET_WORK_MAX_ACTIONS_PER_RUN, ticketWorkToolAllowlist } from './ticketWorkProfile';

const TICKET_ID = '00000000-0000-4000-8000-00000000f107';
const AGENT_ALLOWLIST = ['execute_command', 'run_script', 'set_device_context'];

function makeOutcome(): AgentRunOutcome {
  return { proposedActions: [], executedActions: [], deniedActions: [], toolExecutionCount: 0 };
}

function ceiling(): GrantCeiling {
  return {
    assessmentAutonomy: { pinned: null, live: 'ask' },
    grantId: 'g1', revisionId: 'r1', partnerId: 'p1', grantorUserId: 'u1', scopeOrgId: null, partnerWide: true,
    orgIds: new Set([ORG_ID]), siteIds: null, permissionKeys: new Set(['*:*']), toolAllowlist: null,
    deniedTools: new Set(), orgTerms: new Map(), status: 'active',
  };
}

const run = {
  id: RUN_ID, orgId: ORG_ID, agentId: AGENT_ID, profile: 'ticket_work' as const,
  deviceId: DEVICE_ID, ticketId: TICKET_ID, triggerKind: 'ticket' as const, modeAtStart: 'shadow' as const,
  taskId: null, taskStepKey: null, taskAttemptOrdinal: null, grantId: null, grantRevisionId: null,
};

function makeHooks(outcome: AgentRunOutcome, intentIds: string[] = []) {
  const pairing = createAgentRunCallPairing();
  const pre = createAgentRunPreToolUse({
    run,
    agentName: 'Helpdesk',
    agentAuth: { user: { id: AGENT_ID } } as unknown as AuthContext,
    agentKind: 'helpdesk',
    guardrailPolicy: {
      enabled: true, mode: 'shadow', toolAllowlist: ticketWorkToolAllowlist(AGENT_ALLOWLIST),
      protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
      deviceId: DEVICE_ID, deviceSiteId: SITE_ID,
    } as never,
    outcome,
    intentIds,
    sessionId: null,
    pairing,
    actReservation: { count: 0 },
    runTargets: [],
    stagedBytesRemaining: 256 * 1024 * 1024,
    deadlineMs: Date.now() + 600_000,
  } as never);
  const post = createAgentRunPostToolUse({ outcome, pairing, run, agentUserId: AGENT_ID } as never);
  return { pre, post };
}

let intentSeq = 0;
beforeEach(() => {
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  grantMocks.resolveGrantCeiling.mockReset().mockResolvedValue(ceiling());
  progressMocks.emitRunProgress.mockClear();
  gateMocks.evaluateStandingInstructions.mockReset().mockResolvedValue({ action: 'none' });
  intentSeq = 0;
  intentMocks.createActionIntent.mockReset().mockImplementation(async () => ({
    id: `intent-${++intentSeq}`, status: 'pending_approval', errorCode: null,
  }));
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('ticket_work pre-tool hook (#12387)', () => {
  it('(a) a ticket write is refused by the floor; no intent is created', async () => {
    const outcome = makeOutcome();
    const { pre } = makeHooks(outcome);
    const result = await pre('manage_tickets', { action: 'comment', ticketId: TICKET_ID, content: 'hi', isPublic: true });
    expect(result).toEqual({ allowed: false, error: 'manage_tickets is not available to ticket_work runs' });
    expect(outcome.deniedActions).toEqual([{ tool: 'manage_tickets', reason: 'manage_tickets is not available to ticket_work runs' }]);
    expect(intentMocks.createActionIntent).not.toHaveBeenCalled();
  });

  it('(a) a proposable tool the agent does not allow is outside the floor too', async () => {
    const { pre } = makeHooks(makeOutcome());
    const result = await pre('registry_operations', { action: 'set_value', deviceId: DEVICE_ID });
    expect(result).toEqual({ allowed: false, error: 'registry_operations is not available to ticket_work runs' });
    expect(intentMocks.createActionIntent).not.toHaveBeenCalled();
  });

  it('(b) a call naming another device is refused before anything is proposed', async () => {
    const outcome = makeOutcome();
    const { pre } = makeHooks(outcome);
    const result = await pre('execute_command', { deviceId: OTHER_DEVICE_ID, commandType: 'script', payload: { command: 'whoami' } });
    expect(result.allowed).toBe(false);
    expect((result as { error: string }).error).toMatch(/a ticket_work run is pinned to its device/);
    expect(outcome.proposedActions).toEqual([]);
    expect(intentMocks.createActionIntent).not.toHaveBeenCalled();
  });

  it('(b) a read naming another device is refused too', async () => {
    const { pre } = makeHooks(makeOutcome());
    const result = await pre('get_device_health', { deviceId: OTHER_DEVICE_ID });
    expect(result.allowed).toBe(false);
    expect((result as { error: string }).error).toMatch(/pinned to its device/);
  });

  it('(b) a read that can span devices must name the target device', async () => {
    const { pre } = makeHooks(makeOutcome());
    const range = { start: '2026-12-01T00:00:00Z', end: '2026-12-02T00:00:00Z' };
    const omitted = await pre('search_logs', { timeRange: range });
    expect(omitted.allowed).toBe(false);
    expect((omitted as { error: string }).error).toMatch(/search_logs must name the target device in a ticket_work run/);
    const empty = await pre('search_logs', { timeRange: range, deviceIds: [] });
    expect(empty.allowed).toBe(false);
    const other = await pre('search_logs', { timeRange: range, deviceIds: [DEVICE_ID, OTHER_DEVICE_ID] });
    expect((other as { error: string }).error).toMatch(/pinned to its device/);
  });

  it('(b) the same read naming the target device passes the pin checks', async () => {
    const { pre } = makeHooks(makeOutcome());
    const range = { start: '2026-12-01T00:00:00Z', end: '2026-12-02T00:00:00Z' };
    const result = await pre('search_logs', { timeRange: range, deviceIds: [DEVICE_ID] });
    expect(result.allowed).toBe(true);
  });

  it('(b) a change that omits its device is refused before anything is proposed', async () => {
    const { pre } = makeHooks(makeOutcome());
    const result = await pre('execute_command', { command: 'whoami', commandType: 'script' });
    expect(result.allowed).toBe(false);
    expect((result as { error: string }).error).toMatch(/execute_command must name the target device/);
    expect(intentMocks.createActionIntent).not.toHaveBeenCalled();
  });

  it('(b) a non-string device id is another device', async () => {
    const { pre } = makeHooks(makeOutcome());
    const result = await pre('get_device_health', { deviceId: 42 });
    expect(result.allowed).toBe(false);
    expect((result as { error: string }).error).toMatch(/pinned to its device/);
  });

  it('(c) a Tier-2 change on the pinned device mints one device-scoped card with no ticket scope', async () => {
    expect(TOOL_TIERS.set_device_context).toBe(2);
    const outcome = makeOutcome();
    const intentIds: string[] = [];
    const { pre } = makeHooks(outcome, intentIds);
    const result = await pre('set_device_context', { deviceId: DEVICE_ID, contextType: 'issue', summary: 'Spooler keeps stopping' });
    expect(result).toEqual({ allowed: false, error: PROPOSAL_RECORDED_TEXT });
    expect(intentMocks.createActionIntent).toHaveBeenCalledTimes(1);
    const [, input] = intentMocks.createActionIntent.mock.calls[0]!;
    expect(input).toMatchObject({ toolName: 'set_device_context', source: 'ai_agent', orgId: ORG_ID, input: { deviceId: DEVICE_ID } });
    expect(input).not.toHaveProperty('scope');
    expect(JSON.stringify(input)).not.toContain(TICKET_ID);
    expect(intentIds).toEqual(['intent-1']);
  });

  it('(d) the fourth proposal is refused without a card', async () => {
    expect(TICKET_WORK_MAX_ACTIONS_PER_RUN).toBe(3);
    const outcome = makeOutcome();
    const intentIds: string[] = [];
    const { pre } = makeHooks(outcome, intentIds);
    for (let i = 0; i < 3; i++) {
      await pre('execute_command', { deviceId: DEVICE_ID, commandType: 'kill_process', payload: { pid: 1000 + i } });
    }
    expect(intentIds).toHaveLength(3);
    const result = await pre('execute_command', { deviceId: DEVICE_ID, commandType: 'kill_process', payload: { pid: 1004 } });
    expect(result.allowed).toBe(false);
    expect((result as { error: string }).error).toMatch(/already raised 3 approval requests/);
    expect(intentMocks.createActionIntent).toHaveBeenCalledTimes(3);
  });
});

describe('ticket_work post-tool hook (#12387)', () => {
  const HEALTH = { deviceId: DEVICE_ID };

  it('(e) a successful read is allowed without a card and recorded once per name', async () => {
    const outcome = makeOutcome();
    const { pre, post } = makeHooks(outcome);
    for (const id of ['tu-1', 'tu-2']) {
      expect((await pre('get_device_health', HEALTH, undefined, id)).allowed).toBe(true);
      await post('get_device_health', HEALTH, '{"ok":true}', false, 3, undefined, undefined, id);
    }
    expect(intentMocks.createActionIntent).not.toHaveBeenCalled();
    expect(outcome.ticketWorkReadTools).toEqual(['get_device_health']);
  });

  it('(e) an errored read is not recorded', async () => {
    const outcome = makeOutcome();
    const { pre, post } = makeHooks(outcome);
    expect((await pre('get_device_health', HEALTH, undefined, 'tu-1')).allowed).toBe(true);
    await post('get_device_health', HEALTH, 'boom', true, 3, undefined, undefined, 'tu-1');
    expect(outcome.ticketWorkReadTools ?? []).toEqual([]);
  });

  it('(f) submit_ticket_findings is captured into outcome.ticketWorkFindings', async () => {
    const outcome = makeOutcome();
    const { post } = makeHooks(outcome);
    const findings = {
      summary: 'Spooler service stopped twice today.',
      checked: ['service state'],
      findings: [{ claim: 'Spooler is stopped', basis: 'observed', evidenceTool: 'get_device_health' }],
    };
    await post('submit_ticket_findings', findings, '{"status":"recorded"}', false, 2);
    expect(outcome.ticketWorkFindings).toEqual(findings);
    expect(outcome.toolExecutionCount).toBe(0);
  });
});
