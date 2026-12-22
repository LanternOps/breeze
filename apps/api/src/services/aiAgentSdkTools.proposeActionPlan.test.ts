import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * #3087 follow-up (code-review finding, IMPORTANT): `propose_action_plan`
 * guarded on `session.auth.orgId`, which is null for partner-scope logins —
 * exactly the population #3087 narrows tool execution for via
 * `session.toolAuth`/`session.orgId`. That guard hard-failed every plan
 * proposal ("Action plans require an organization context") for a
 * partner-scope tech running a device-bound session in hybrid_plan/
 * action_plan approval mode, even though `session.orgId` (the canonical,
 * always-set session org) was available the whole time. Every other DB write
 * in this handler's file already keys off `session.orgId` — this tool was
 * the odd one out.
 *
 * Covers the fix in aiAgentSdkTools.ts's `propose_action_plan` handler:
 * `const orgId = session.orgId` (not `session.auth.orgId`).
 */

const { dbInsertMock, dbUpdateMock, withDbAccessContextMock, capturedDbCtx } = vi.hoisted(() => {
  const capturedDbCtx: unknown[] = [];
  return {
    dbInsertMock: vi.fn(),
    // `.returning` for the pending → approved CAS on the plan row.
    dbUpdateMock: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => Object.assign(Promise.resolve(), {
          returning: vi.fn(() => Promise.resolve([{ id: 'plan-1' }])),
        })),
      })),
    })),
    withDbAccessContextMock: vi.fn((ctx: unknown, fn: () => unknown) => {
      capturedDbCtx.push(ctx);
      return fn();
    }),
    capturedDbCtx,
  };
});

vi.mock('../db', () => ({
  db: { insert: dbInsertMock, update: dbUpdateMock },
  withDbAccessContext: withDbAccessContextMock,
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

// Auto-approve so the handler runs its full success path (plan row insert +
// 'executing' status update), rather than stopping at the intermediate
// "awaiting approval" state — that keeps the assertions below about the
// FINAL result content meaningful.
vi.mock('./aiAgent', () => ({ waitForPlanApproval: vi.fn(() => Promise.resolve(true)) }));

vi.mock('./aiSessionAutoFlag', async (importOriginal) => ({
  ...await importOriginal<typeof import('./aiSessionAutoFlag')>(),
  recordToolOutcomeForAutoFlag: vi.fn(async () => undefined),
}));

// The plan's approval request (covered by chatPlanApproval's own tests and the
// approve-plan integration suite); here it only has to be offered.
const { openPlanApprovalMock } = vi.hoisted(() => ({
  openPlanApprovalMock: vi.fn(async (input: { planId: string; riskTier: string }) => ({
    planId: input.planId,
    executionId: 'exec-plan-1',
    approvalRequestId: 'req-plan-1',
    riskTier: input.riskTier,
  })),
}));
vi.mock('./approvals/chatPlanApproval', async (importOriginal) => ({
  ...await importOriginal<typeof import('./approvals/chatPlanApproval')>(),
  classifyPlanSteps: vi.fn(async () => [{ allowed: true, tier: 1, secretBearing: false }]),
  openPlanApproval: openPlanApprovalMock,
}));

vi.mock('./aiToolsM365', async (importOriginal) => ({
  ...await importOriginal<typeof import('./aiToolsM365')>(),
  m365LookupUserHandler: vi.fn(),
  m365RecentSigninsHandler: vi.fn(),
  m365ListGroupMembershipsHandler: vi.fn(),
  m365DisableUserHandler: vi.fn(),
  m365ResetPasswordHandler: vi.fn(),
}));

vi.mock('./aiToolsGoogle', async (importOriginal) => ({
  ...await importOriginal<typeof import('./aiToolsGoogle')>(),
  googleLookupUserHandler: vi.fn(),
  googleResetPasswordHandler: vi.fn(),
  googleSuspendUserHandler: vi.fn(),
  googleRestoreUserHandler: vi.fn(),
  googleSignOutHandler: vi.fn(),
  googleSetForwardingHandler: vi.fn(),
  googleDisableForwardingHandler: vi.fn(),
  googleSetVacationHandler: vi.fn(),
  googleUpdateUserHandler: vi.fn(),
  googleShareCalendarHandler: vi.fn(),
  googleOffboardUserHandler: vi.fn(),
  googleWipeMobileDeviceHandler: vi.fn(),
  googleSecurityDriftHandler: vi.fn(),
  googleEmailReportHandler: vi.fn(),
  googleListUserGroupsHandler: vi.fn(),
  googleAddToGroupHandler: vi.fn(),
  googleRemoveFromGroupHandler: vi.fn(),
  googleMoveOuHandler: vi.fn(),
  googleRenameUserHandler: vi.fn(),
  googleResetTwoSvHandler: vi.fn(),
  googleAddMailDelegateHandler: vi.fn(),
  googleRemoveMailDelegateHandler: vi.fn(),
  googleListLicensesHandler: vi.fn(),
  googleAssignLicenseHandler: vi.fn(),
  googleRemoveLicenseHandler: vi.fn(),
}));

import { createBreezeMcpServer, POST_TOOL_USE_TIMEOUT_MS } from './aiAgentSdkTools';
import { waitForPlanApproval } from './aiAgent';
import { recordToolOutcomeForAutoFlag } from './aiSessionAutoFlag';
import { noteStreamedToolUse, takeDroppedToolUse } from './aiToolUseCorrelation';
import { aiMessages, aiToolExecutions } from '../db/schema';
import type { ActiveSession } from './streamingSessionManager';
import type { AuthContext } from '../middleware/auth';

/** Partner-scope login: orgId is null (partner tokens never carry one). */
const partnerAuth = {
  scope: 'partner',
  orgId: null,
  partnerId: 'partner-1',
  accessibleOrgIds: ['session-org', 'sibling-org'],
  user: { id: 'user-1', email: 'tech@msp.example' },
} as unknown as AuthContext;

function getRegisteredHandler(name: string) {
  const session = {
    breezeSessionId: 'sess-123',
    orgId: 'session-org', // canonical session org — always set, unlike auth.orgId
    auth: partnerAuth,
    toolAuth: partnerAuth,
    approvalMode: 'action_plan',
    activePlanId: null,
    approvedPlanSteps: new Map(),
    currentPlanStepIndex: 0,
    eventBus: { publish: vi.fn() },
    toolUseIdQueue: [],
    toolUseNames: new Map(),
    resultedToolUseIds: new Set(),
    resultedWithoutIdByName: new Map(),
  } as unknown as ActiveSession;

  const mcpServer = createBreezeMcpServer(
    () => session.toolAuth,
    undefined,
    undefined,
    () => session,
  );
  // The SDK's tool() handlers are registered on the real (unmocked)
  // @modelcontextprotocol/sdk McpServer instance; `_registeredTools` is its
  // internal registry (see node_modules/@modelcontextprotocol/sdk/dist/esm/
  // server/mcp.js) — the only place the callback is reachable outside the
  // wire protocol.
  const registered = (mcpServer.instance as unknown as {
    _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<unknown> }>;
  })._registeredTools[name];
  if (!registered) throw new Error(`tool '${name}' not registered`);
  return { handler: registered.handler, session };
}

describe('propose_action_plan — org resolution (#3087 follow-up)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedDbCtx.length = 0;
  });

  it('creates the plan under session.orgId for a partner-scope login (auth.orgId is null), not a hard failure', async () => {
    const returning = vi.fn().mockResolvedValue([{ id: 'plan-1' }]);
    const values = vi.fn().mockReturnValue({ returning });
    dbInsertMock.mockReturnValue({ values });

    const { handler, session } = getRegisteredHandler('propose_action_plan');

    const result = await handler(
      {
        title: 'Patch and reboot',
        steps: [{ toolName: 'query_devices', input: {}, reasoning: 'find target devices' }],
      },
      {},
    ) as { content: Array<{ type: string; text: string }>; isError?: boolean };

    // Must NOT be the "Action plans require an organization context" refusal
    // that fired when the guard read `session.auth.orgId` (null here).
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.content)).not.toContain('organization context');

    // The plan row is inserted under the canonical session org.
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess-123',
      orgId: 'session-org',
      status: 'pending',
    }));

    // The RLS DB access context for the insert is scoped to the session org too.
    expect(capturedDbCtx).toContainEqual(expect.objectContaining({
      scope: 'organization',
      orgId: 'session-org',
      accessibleOrgIds: ['session-org'],
    }));

    // waitForPlanApproval is mocked to auto-approve, so the handler runs
    // through to its final "approved" result — proving the whole plan
    // lifecycle (not just the initial insert) works under a partner login.
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ result: 'approved', planId: 'plan-1' });
    expect(session.activePlanId).toBe('plan-1');
    // The plan is offered on an approval request under the session org.
    expect(openPlanApprovalMock).toHaveBeenCalledWith(expect.objectContaining({
      planId: 'plan-1',
      riskTier: 'low',
      session: expect.objectContaining({ orgId: 'session-org' }),
    }));
  });

  it('marks the held approval as granted only once the plan has started', async () => {
    const returning = vi.fn().mockResolvedValue([{ id: 'plan-1' }]);
    dbInsertMock.mockReturnValue({ values: vi.fn().mockReturnValue({ returning }) });

    const { handler, session } = getRegisteredHandler('propose_action_plan');
    await handler({ title: 'Patch', steps: [{ toolName: 'query_devices', input: {}, reasoning: 'r' }] }, {});

    expect((session as { planApproval?: { approved?: boolean } }).planApproval).toMatchObject({ planId: 'plan-1', approved: true });
  });

  it('reports an approved plan that could not be recorded as not started, never as rejected', async () => {
    const returning = vi.fn().mockResolvedValue([{ id: 'plan-1' }]);
    dbInsertMock.mockReturnValue({ values: vi.fn().mockReturnValue({ returning }) });
    // The pending → approved CAS on the plan row matches nothing (an abort won).
    dbUpdateMock.mockImplementation(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => Object.assign(Promise.resolve(), { returning: vi.fn(() => Promise.resolve([])) })),
      })),
    }));

    const { handler, session } = getRegisteredHandler('propose_action_plan');
    const result = await handler(
      { title: 'Patch', steps: [{ toolName: 'query_devices', input: {}, reasoning: 'r' }] },
      {},
    ) as { content: Array<{ type: string; text: string }> };

    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ result: 'not_started' });
    expect(session.activePlanId).toBeNull();
    expect(session.approvedPlanSteps.size).toBe(0);
    expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({ type: 'plan_complete', planId: 'plan-1', status: 'aborted' }));
  });

  it('does not offer a plan whose approval request could not be written', async () => {
    const returning = vi.fn().mockResolvedValue([{ id: 'plan-1' }]);
    dbInsertMock.mockReturnValue({ values: vi.fn().mockReturnValue({ returning }) });
    openPlanApprovalMock.mockResolvedValueOnce(null as never);

    const { handler, session } = getRegisteredHandler('propose_action_plan');
    const result = await handler(
      { title: 'Patch', steps: [{ toolName: 'query_devices', input: {}, reasoning: 'r' }] },
      {},
    ) as { content: Array<{ type: string; text: string }>; isError?: boolean };

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text).error).toMatch(/could not be offered for approval/);
    expect(session.activePlanId).toBeNull();
    // No plan card: the only event is the call's own (error) tool result.
    expect(session.eventBus.publish).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'plan_approval_required' }));
  });
});

/**
 * #12938: the plan tool returned its result without recording it, so its
 * tool_use id stayed pending and the dropped-call fallback (#3094) recorded a
 * decided plan as "rejected before the MCP handler ran": a red Failed row, an
 * error transcript row and a tool-failure flag on the session.
 */
describe('propose_action_plan — records its own tool result (#12938)', () => {
  const TOOL_USE_ID = 'toolu_plan_1';
  const extra = { _meta: { 'claudecode/toolUseId': TOOL_USE_ID } };
  const planArgs = { title: 'Ack alerts', steps: [{ toolName: 'query_devices', input: {}, reasoning: 'r' }] };

  beforeEach(() => {
    vi.clearAllMocks();
    const returning = vi.fn().mockResolvedValue([{ id: 'plan-1' }]);
    dbInsertMock.mockImplementation(() => ({
      values: vi.fn(() => Object.assign(Promise.resolve(), { returning })),
    }));
    // An earlier test leaves the plan row's pending → approved CAS matching nothing.
    dbUpdateMock.mockImplementation(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => Object.assign(Promise.resolve(), {
          returning: vi.fn(() => Promise.resolve([{ id: 'plan-1' }])),
        })),
      })),
    }));
  });

  function publishedToolResults(session: ActiveSession) {
    return (session.eventBus.publish as ReturnType<typeof vi.fn>).mock.calls
      .map(([event]) => event as { type: string; toolUseId?: string; isError?: boolean; output?: Record<string, unknown> })
      .filter((event) => event.type === 'tool_result');
  }

  function insertedTables() {
    return dbInsertMock.mock.calls.map(([table]) => table);
  }

  function transcriptRows() {
    return dbInsertMock.mock.calls.flatMap(([table], i) => {
      if (table !== aiMessages) return [];
      const values = (dbInsertMock.mock.results[i]!.value as { values: ReturnType<typeof vi.fn> }).values;
      return values.mock.calls.map(([row]) => row as Record<string, unknown>);
    });
  }

  it('an approved plan publishes a non-error tool_result and leaves nothing pending for the dropped-call fallback', async () => {
    const { handler, session } = getRegisteredHandler('propose_action_plan');
    // The stream event for the call is seen before the handler runs.
    expect(noteStreamedToolUse(session, TOOL_USE_ID, 'propose_action_plan')).toBe(true);

    const result = await handler(planArgs, extra) as { content: Array<{ text: string }>; isError?: boolean };
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ result: 'approved', planId: 'plan-1' });

    const toolResults = publishedToolResults(session);
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toMatchObject({
      type: 'tool_result',
      toolUseId: TOOL_USE_ID,
      isError: false,
      output: { result: 'approved', planId: 'plan-1', stepCount: 1 },
    });
    expect(takeDroppedToolUse(session, TOOL_USE_ID)).toBeUndefined();

    // The transcript row carries the tool's real output under its own id.
    expect(transcriptRows()).toEqual([expect.objectContaining({
      sessionId: 'sess-123',
      role: 'tool_result',
      toolName: 'propose_action_plan',
      toolUseId: TOOL_USE_ID,
      toolOutput: expect.objectContaining({ result: 'approved', planId: 'plan-1' }),
    })]);
    // No execution row of its own: the plan's one row is its approval's.
    expect(insertedTables()).not.toContain(aiToolExecutions);
    expect(recordToolOutcomeForAutoFlag).toHaveBeenCalledWith(session, 'propose_action_plan', expect.objectContaining({ isError: false }));
  });

  it('a rejected plan publishes a non-error tool_result and leaves nothing pending', async () => {
    vi.mocked(waitForPlanApproval).mockResolvedValueOnce(false);
    const { handler, session } = getRegisteredHandler('propose_action_plan');
    noteStreamedToolUse(session, TOOL_USE_ID, 'propose_action_plan');

    const result = await handler(planArgs, extra) as { content: Array<{ text: string }>; isError?: boolean };
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ result: 'rejected' });

    expect(publishedToolResults(session)).toEqual([expect.objectContaining({
      toolUseId: TOOL_USE_ID,
      isError: false,
      output: expect.objectContaining({ result: 'rejected' }),
    })]);
    expect(takeDroppedToolUse(session, TOOL_USE_ID)).toBeUndefined();
    expect(transcriptRows()).toEqual([expect.objectContaining({ toolUseId: TOOL_USE_ID, toolOutput: expect.objectContaining({ result: 'rejected' }) })]);
    expect(insertedTables()).not.toContain(aiToolExecutions);
    expect(recordToolOutcomeForAutoFlag).toHaveBeenCalledWith(session, 'propose_action_plan', expect.objectContaining({ isError: false }));
  });

  it('a result recorded before its stream event keeps that event out of the pending set', async () => {
    const { handler, session } = getRegisteredHandler('propose_action_plan');

    await handler(planArgs, extra);

    expect(noteStreamedToolUse(session, TOOL_USE_ID, 'propose_action_plan')).toBe(false);
    expect(takeDroppedToolUse(session, TOOL_USE_ID)).toBeUndefined();
  });

  it('a real failure (an unknown tool in the plan) is recorded as an error result', async () => {
    const { handler, session } = getRegisteredHandler('propose_action_plan');
    noteStreamedToolUse(session, TOOL_USE_ID, 'propose_action_plan');

    const result = await handler(
      { title: 'Bad', steps: [{ toolName: 'no_such_tool', input: {}, reasoning: 'r' }] },
      extra,
    ) as { isError?: boolean };
    expect(result.isError).toBe(true);

    expect(publishedToolResults(session)).toEqual([expect.objectContaining({
      toolUseId: TOOL_USE_ID,
      isError: true,
      output: { error: 'Unknown tool in plan: no_such_tool' },
    })]);
    expect(takeDroppedToolUse(session, TOOL_USE_ID)).toBeUndefined();
    expect(recordToolOutcomeForAutoFlag).toHaveBeenCalledWith(session, 'propose_action_plan', expect.objectContaining({
      isError: true,
      errorMsg: expect.stringContaining('Unknown tool in plan'),
    }));
  });

  // Feature maturity registry: a step naming a hidden feature's tool is refused exactly like an
  // unknown name (no existence oracle). Fixture index: no hidden feature owns a tool yet.
  it('a step naming a hidden feature\'s tool is refused like an unknown tool', async () => {
    const { _setAiToolFeatureIndexForTest } = await import('./aiToolEnvGates');
    _setAiToolFeatureIndexForTest(new Map([['list_organizations', 'asset_circuits']]));
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    try {
      const { handler, session } = getRegisteredHandler('propose_action_plan');
      noteStreamedToolUse(session, TOOL_USE_ID, 'propose_action_plan');
      const result = await handler(
        { title: 'Hidden', steps: [{ toolName: 'list_organizations', input: {}, reasoning: 'r' }] },
        extra,
      ) as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text)).toEqual({ error: 'Unknown tool in plan: list_organizations' });
      expect(openPlanApprovalMock).not.toHaveBeenCalled();
    } finally {
      _setAiToolFeatureIndexForTest(null);
      vi.unstubAllEnvs();
    }
  });

  it('a transcript write that fails still leaves the call recorded and returns the result', async () => {
    const { handler, session } = getRegisteredHandler('propose_action_plan');
    noteStreamedToolUse(session, TOOL_USE_ID, 'propose_action_plan');
    const planReturning = vi.fn().mockResolvedValue([{ id: 'plan-1' }]);
    dbInsertMock.mockImplementation((table: unknown) => ({
      values: vi.fn(() => (table === aiMessages
        ? Promise.reject(new Error('db down'))
        : Object.assign(Promise.resolve(), { returning: planReturning }))),
    }));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await handler(planArgs, extra) as { content: Array<{ text: string }> };

    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ result: 'approved' });
    expect(publishedToolResults(session)).toEqual([expect.objectContaining({ toolUseId: TOOL_USE_ID, isError: false })]);
    expect(takeDroppedToolUse(session, TOOL_USE_ID)).toBeUndefined();
    expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
    errSpy.mockRestore();
  });

  it('an approved plan that could not start is a non-error result, not left pending', async () => {
    const { handler, session } = getRegisteredHandler('propose_action_plan');
    noteStreamedToolUse(session, TOOL_USE_ID, 'propose_action_plan');
    // The pending → approved CAS on the plan row matches nothing (an abort won).
    dbUpdateMock.mockImplementation(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => Object.assign(Promise.resolve(), { returning: vi.fn(() => Promise.resolve([])) })),
      })),
    }));

    const result = await handler(planArgs, extra) as { content: Array<{ text: string }>; isError?: boolean };

    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ result: 'not_started' });
    expect(publishedToolResults(session)).toEqual([expect.objectContaining({
      toolUseId: TOOL_USE_ID,
      isError: false,
      output: expect.objectContaining({ result: 'not_started' }),
    })]);
    expect(takeDroppedToolUse(session, TOOL_USE_ID)).toBeUndefined();
    expect(insertedTables()).not.toContain(aiToolExecutions);
  });

  it('a plan that could not be offered for approval is recorded as an error result', async () => {
    openPlanApprovalMock.mockResolvedValueOnce(null as never);
    const { handler, session } = getRegisteredHandler('propose_action_plan');
    noteStreamedToolUse(session, TOOL_USE_ID, 'propose_action_plan');

    await handler(planArgs, extra);

    expect(publishedToolResults(session)).toEqual([expect.objectContaining({
      toolUseId: TOOL_USE_ID,
      isError: true,
      output: { error: expect.stringMatching(/could not be offered for approval/) },
    })]);
    expect(takeDroppedToolUse(session, TOOL_USE_ID)).toBeUndefined();
  });

  it('a transcript write that hangs is cut off by the timeout, and the call is already claimed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { handler, session } = getRegisteredHandler('propose_action_plan');
      noteStreamedToolUse(session, TOOL_USE_ID, 'propose_action_plan');
      const planReturning = vi.fn().mockResolvedValue([{ id: 'plan-1' }]);
      dbInsertMock.mockImplementation((table: unknown) => ({
        values: vi.fn(() => (table === aiMessages
          ? new Promise(() => undefined)
          : Object.assign(Promise.resolve(), { returning: planReturning }))),
      }));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const pending = handler(planArgs, extra) as Promise<{ content: Array<{ text: string }> }>;
      await vi.advanceTimersByTimeAsync(POST_TOOL_USE_TIMEOUT_MS + 1);
      const result = await pending;

      expect(JSON.parse(result.content[0]!.text)).toMatchObject({ result: 'approved' });
      expect(takeDroppedToolUse(session, TOOL_USE_ID)).toBeUndefined();
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Recording the propose_action_plan result failed'), expect.stringContaining('timed out'));
      errSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a plan that throws is recorded as an error result, not left pending', async () => {
    vi.mocked(waitForPlanApproval).mockRejectedValueOnce(new Error('wait exploded'));
    const { handler, session } = getRegisteredHandler('propose_action_plan');
    noteStreamedToolUse(session, TOOL_USE_ID, 'propose_action_plan');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await handler(planArgs, extra) as { content: Array<{ text: string }>; isError?: boolean };

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text).error).toMatch(/Nothing was run/);
    expect(publishedToolResults(session)).toEqual([expect.objectContaining({ toolUseId: TOOL_USE_ID, isError: true })]);
    expect(takeDroppedToolUse(session, TOOL_USE_ID)).toBeUndefined();
    errSpy.mockRestore();
  });

  it('bookkeeping that throws never replaces the result, and the call stays claimed', async () => {
    const { handler, session } = getRegisteredHandler('propose_action_plan');
    noteStreamedToolUse(session, TOOL_USE_ID, 'propose_action_plan');
    vi.mocked(recordToolOutcomeForAutoFlag).mockRejectedValueOnce(new Error('flag write exploded'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await handler(planArgs, extra) as { content: Array<{ text: string }>; isError?: boolean };

    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ result: 'approved' });
    expect(takeDroppedToolUse(session, TOOL_USE_ID)).toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Recording the propose_action_plan result failed'), 'flag write exploded');
    errSpy.mockRestore();
  });
});
