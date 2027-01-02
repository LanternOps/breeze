import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { useWispInstructionCaptureStore } from './wispInstructionCaptureStore';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AiStreamEvent } from '@breeze/shared';
import { alreadyDecidedOutcome, processStreamEvent, renderTopologyExplanation, type StreamableState, type ActivePlan } from './processStreamEvent';

function makeState(): StreamableState {
  return {
    messages: [], pendingApproval: null, pendingPlan: null, activePlan: null,
    approvalMode: 'per_step', isPaused: false, isStreaming: true,
    error: null, sessionId: 's1', sessions: [], chatRuns: {},
  };
}

describe('W05 events', () => {
  function harness() {
    const h = { state: { ...makeState() } as StreamableState };
    return {
      get state() { return h.state; },
      set: (fn: (s: StreamableState) => Partial<StreamableState>) => { h.state = { ...h.state, ...fn(h.state) }; },
      get: () => h.state,
    };
  }
  it('thinking_state toggles thinking; done clears it', () => {
    const h = harness();
    processStreamEvent({ type: 'thinking_state', state: 'started' }, h.set, h.get, null);
    expect(h.state.thinking).toBe(true);
    processStreamEvent({ type: 'thinking_state', state: 'stopped' }, h.set, h.get, null);
    expect(h.state.thinking).toBe(false);
    processStreamEvent({ type: 'thinking_state', state: 'started' }, h.set, h.get, null);
    processStreamEvent({ type: 'done' }, h.set, h.get, null);
    expect(h.state.thinking).toBe(false);
  });
  it('approval_mode_changed: a resumed chat that asks at every step is not shown as paused (#11990)', () => {
    const h = harness();
    processStreamEvent({ type: 'approval_mode_changed', mode: 'per_step', paused: true }, h.set, h.get, null);
    expect(h.state.isPaused).toBe(true);
    processStreamEvent({ type: 'approval_mode_changed', mode: 'per_step', paused: false }, h.set, h.get, null);
    expect(h.state).toMatchObject({ approvalMode: 'per_step', isPaused: false });
  });
  it('turn_model records what ran', () => {
    const h = harness();
    const turnModel = { requestedModel: 'a', requestedDisplayName: 'A', servedModel: 'b', servedDisplayName: 'B', fallbackUsed: true, appliedOptions: {}, fastDowngraded: false };
    processStreamEvent({ type: 'turn_model', turnModel }, h.set, h.get, null);
    expect(h.state.turnModel).toEqual(turnModel);
  });
  it('model_refusal records the suggested alternatives for the menu', () => {
    const h = harness();
    processStreamEvent({ type: 'model_refusal', category: 'cyber', alternatives: [{ offeringId: 'x', displayName: 'X' }], docsUrl: 'https://docs' }, h.set, h.get, null);
    expect(h.state.refusalAlternatives).toEqual(['x']);
  });
  it('#15863: a turn that no model answered takes the model of the turn before it away', () => {
    const h = harness();
    const turnModel = { requestedModel: 'a', requestedDisplayName: 'A', servedModel: 'a', servedDisplayName: 'A', fallbackUsed: false, appliedOptions: {}, fastDowngraded: false };
    processStreamEvent({ type: 'turn_model', turnModel }, h.set, h.get, null);
    expect(h.state.turnModel).toEqual(turnModel);
    processStreamEvent({ type: 'turn_model', turnModel: null }, h.set, h.get, null);
    expect(h.state.turnModel).toBeNull();
  });

  it('#7785: a provider-failure error survives the turn_model and done that follow it', () => {
    const h = harness();
    const turnModel = { requestedModel: 'a', requestedDisplayName: 'A', servedModel: 'a', servedDisplayName: 'A', fallbackUsed: false, appliedOptions: {}, fastDowngraded: false };
    const message = 'The AI model is overloaded right now. Try again shortly.';
    processStreamEvent({ type: 'error', message }, h.set, h.get, null);
    processStreamEvent({ type: 'turn_model', turnModel }, h.set, h.get, null);
    processStreamEvent({ type: 'done', usage: { inputTokens: 0, outputTokens: 0, costCents: 0 } }, h.set, h.get, null);
    expect(h.state.error).toBe(message);
    expect(h.state.isStreaming).toBe(false);
  });
  it('#9428: an error records its code and detail and finalizes the half-streamed reply', () => {
    const h = harness();
    h.set(() => ({ messages: [{ id: 'a1', role: 'assistant', content: 'partial', createdAt: new Date(), isStreaming: true }] }));
    processStreamEvent({ type: 'error', message: 'm', code: 'timeout', detail: 'd' }, h.set, h.get, 'a1');
    expect(h.state).toMatchObject({ error: 'm', errorCode: 'timeout', errorDetail: 'd', isStreaming: false });
    expect(h.state.messages[0]!.isStreaming).toBe(false);
  });
  it('#9428: an error from an older server (no code) records null code and detail', () => {
    const h = harness();
    h.set(() => ({ errorDetail: 'stale' }));
    processStreamEvent({ type: 'error', message: 'm' }, h.set, h.get, null);
    expect(h.state).toMatchObject({ error: 'm', errorCode: null, errorDetail: null });
  });
  it('message_start clears stale refusal suggestions', () => {
    const h = harness();
    h.set(() => ({ refusalAlternatives: ['x'] }));
    processStreamEvent({ type: 'message_start', messageId: 'm1' }, h.set, h.get, null);
    expect(h.state.refusalAlternatives).toEqual([]);
  });
});

function makeActivePlan(): ActivePlan {
  return {
    planId: 'plan-1',
    status: 'executing',
    currentStepIndex: 0,
    steps: [
      { toolName: 'file_operations', input: {}, reasoning: 'step 0', status: 'pending' },
      { toolName: 'run_script', input: {}, reasoning: 'step 1', status: 'pending' },
    ],
  };
}

/**
 * #4888 — the run context the server resolved has to survive the store hop.
 *
 * `AiApprovalDialog` renders the row correctly when handed the prop, and the
 * server emits it on the event; this seam is the untested gap between those
 * two facts. Dropping the line would hide the "the assistant chose SYSTEM"
 * warning from the approver with every other test still green — the same
 * value-silently-discarded shape this whole change exists to remove.
 */
describe('approval_resolved (#9431)', () => {
  function harness() {
    const h = { state: { ...makeState() } as StreamableState };
    return {
      get state() { return h.state; },
      set: (fn: (s: StreamableState) => Partial<StreamableState>) => { h.state = { ...h.state, ...fn(h.state) }; },
      get: () => h.state,
    };
  }
  const card: AiStreamEvent = {
    type: 'approval_required', executionId: 'e1', toolName: 'file_operations',
    input: { action: 'delete' }, description: 'Delete a file',
  };

  it.each(['approved', 'not_approved', 'expired', 'ended'] as const)(
    'marks the matching card %s, decided wherever it was decided',
    (outcome) => {
      const h = harness();
      processStreamEvent(card, h.set, h.get, null);
      processStreamEvent({ type: 'approval_resolved', executionId: 'e1', outcome }, h.set, h.get, null);
      expect(h.state.pendingApproval).toMatchObject({ executionId: 'e1', resolution: outcome });
    },
  );

  it('leaves a different card alone', () => {
    const h = harness();
    processStreamEvent(card, h.set, h.get, null);
    processStreamEvent({ type: 'approval_resolved', executionId: 'other', outcome: 'approved' }, h.set, h.get, null);
    expect(h.state.pendingApproval?.resolution).toBeUndefined();
  });

  it('done removes a resolved card but leaves an undecided one', () => {
    const h = harness();
    processStreamEvent(card, h.set, h.get, null);
    processStreamEvent({ type: 'done' }, h.set, h.get, null);
    expect(h.state.pendingApproval?.executionId).toBe('e1');
    processStreamEvent({ type: 'approval_resolved', executionId: 'e1', outcome: 'not_approved' }, h.set, h.get, null);
    processStreamEvent({ type: 'done' }, h.set, h.get, null);
    expect(h.state.pendingApproval).toBeNull();
  });

  it('does not resurrect a card that is already gone', () => {
    const h = harness();
    processStreamEvent({ type: 'approval_resolved', executionId: 'e1', outcome: 'approved' }, h.set, h.get, null);
    expect(h.state.pendingApproval).toBeNull();
  });
});

describe('alreadyDecidedOutcome (#9431, #12079)', () => {
  it.each(['approved', 'not_approved', 'expired', 'ended'] as const)('reads a 409 with outcome %s', (outcome) => {
    expect(alreadyDecidedOutcome(409, { code: 'approval_already_decided', outcome })).toBe(outcome);
  });

  it('ignores an outcome this build does not know, and any other response', () => {
    expect(alreadyDecidedOutcome(409, { code: 'approval_already_decided', outcome: 'something_new' })).toBeNull();
    expect(alreadyDecidedOutcome(404, { code: 'approval_already_decided', outcome: 'expired' })).toBeNull();
    expect(alreadyDecidedOutcome(409, { code: 'other', outcome: 'expired' })).toBeNull();
  });
});

describe('approval_required — scriptRunContext passthrough (#4888)', () => {
  const runContext = {
    effectiveRunAs: 'system' as const,
    scriptDefaultRunAs: 'user' as const,
    chosenByAssistant: true,
    targetSessionId: null,
  };

  it('carries the resolved scriptRunContext into pendingApproval', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'run_script',
        input: { scriptId: 's-1', deviceIds: ['d-1'], runAs: 'system' },
        description: 'Run script s-1 on 1 device(s)',
        intentBacked: true, scriptRunContext: runContext,
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval).toMatchObject({ scriptRunContext: runContext });
  });

  it('normalises an absent scriptRunContext to null for a non-script tool', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'file_operations',
        input: { action: 'read' }, description: 'Read a file',
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval?.scriptRunContext).toBeNull();
  });
});

describe('approval_required — ticketContext passthrough (#11674)', () => {
  it('carries the resolved ticket into pendingApproval so the card can name it', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    const ticketContext = { ticketNumber: 'T-2026-0001', subject: 'X-ray workstation is really slow', requesterName: 'Dana' };
    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'manage_tickets',
        input: { action: 'comment', isPublic: true, content: 'Hi' },
        description: 'Post PUBLIC comment on ticket T-2026-0001',
        ticketContext,
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval?.ticketContext).toEqual(ticketContext);
  });
});

describe('approval_required: askReason passthrough (#11990)', () => {
  it.each([[{ code: 'many_devices' as const, count: 12 }], [undefined]])('carries %j into pendingApproval', (askReason) => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      { type: 'approval_required', executionId: 'e1', toolName: 'run_script', input: {}, description: 'Run', askReason },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval).toMatchObject({ executionId: 'e1' });
    expect(patch.pendingApproval?.askReason).toEqual(askReason);
  });
});

describe('approval_required — deviceList passthrough (#14795)', () => {
  it('carries the named removal devices into pendingApproval so the card can list them', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    const deviceList = {
      orgName: 'Acme Dental', total: 2, notViewable: 1, notFound: 0,
      devices: [{ id: 'd1', displayName: 'Front desk', hostname: 'fd-01' }],
    };
    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'manage_software_inventory',
        input: { action: 'remove', softwareName: 'Zoom', deviceIds: ['d1', 'd2'] },
        description: 'Manage software inventory: remove',
        deviceList,
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval?.deviceList).toEqual(deviceList);
  });
});

describe('approval_required — selfApprovalRequestId passthrough', () => {
  it('carries selfApprovalRequestId into pendingApproval', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'file_operations',
        input: { action: 'read' }, description: 'Read a file',
        intentBacked: true, selfApprovalRequestId: 'ap-1',
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval).toMatchObject({
      executionId: 'e1', intentBacked: true, selfApprovalRequestId: 'ap-1',
    });
  });

  it('leaves selfApprovalRequestId undefined when the event omits it (four-eyes)', () => {
    // The store-layer half of the four-eyes property: in a multi-approver org
    // the server sends no selfApprovalRequestId, and nothing here may invent
    // one — AiApprovalDialog keys its self-approve buttons off exactly this
    // field, so an accidental default would hand a requester the ability to
    // approve their own Tier-3 action.
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'file_operations',
        input: { action: 'read' }, description: 'Read a file',
        intentBacked: true,
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval).toMatchObject({ executionId: 'e1', intentBacked: true });
    expect(patch.pendingApproval?.selfApprovalRequestId).toBeUndefined();
  });
});

/**
 * #5600 — the SSE event carries `approvalScope` ('supervised' | 'four_eyes'),
 * and the card uses it to decide whether a self-approve needs the WebAuthn
 * ceremony at all. Dropping it here silently forces every supervised approve
 * through a passkey prompt the server stopped requiring.
 */
describe('approval_required — pushedToPhone / waitingOn passthrough (#10416)', () => {
  it('carries pushedToPhone and waitingOn into pendingApproval', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'file_operations',
        input: { action: 'read' }, description: 'Read a file',
        pushedToPhone: true, waitingOn: 'other_approvers',
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval).toMatchObject({ pushedToPhone: true, waitingOn: 'other_approvers' });
  });
});

describe('approval_required — standingInstructionConflict passthrough (W06)', () => {
  it('carries standingInstructionConflict into pendingApproval', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'execute_command',
        input: {}, description: 'Reboot PC-01',
        standingInstructionConflict: { text: "don't reboot PC-01" },
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval).toMatchObject({ standingInstructionConflict: { text: "don't reboot PC-01" } });
  });
});

describe('approval_required — approvalScope passthrough (#5600)', () => {
  it('carries approvalScope into pendingApproval', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'file_operations',
        input: { action: 'read' }, description: 'Read a file',
        intentBacked: true, selfApprovalRequestId: 'ap-1', approvalScope: 'supervised',
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval).toMatchObject({ approvalScope: 'supervised' });
  });

  it('leaves approvalScope undefined when the event omits it', () => {
    // An absent scope must never be defaulted to 'supervised': the
    // ceremony-skip branch keys off exactly this value, and inventing one
    // would drop the proof from a four_eyes self-approve.
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'file_operations',
        input: { action: 'read' }, description: 'Read a file', intentBacked: true,
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval?.approvalScope).toBeUndefined();
  });
});

/**
 * #6475 — the org-configured interactive-approval window/deadline has to
 * survive the store hop just like scriptRunContext/approvalScope above:
 * AiApprovalDialog reads these off pendingApproval to widen its countdown
 * past the hard-coded 5 minutes, and a dropped field here would silently
 * revert every org's configured timeout back to 5 minutes in the UI even
 * though the server is enforcing the real one.
 */
describe('approval_required — approvalWindowMs / approvalExpiresAt passthrough (#6475)', () => {
  it('carries approvalWindowMs and approvalExpiresAt into pendingApproval (legacy non-intent path)', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'file_operations',
        input: { action: 'read' }, description: 'Read a file',
        approvalWindowMs: 30 * 60 * 1000, approvalExpiresAt: '2026-09-23T12:30:00.000Z',
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval).toMatchObject({
      approvalWindowMs: 30 * 60 * 1000,
      approvalExpiresAt: '2026-09-23T12:30:00.000Z',
    });
  });

  it('leaves both undefined when the event omits them (older API build)', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'file_operations',
        input: { action: 'read' }, description: 'Read a file',
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval?.approvalWindowMs).toBeUndefined();
    expect(patch.pendingApproval?.approvalExpiresAt).toBeUndefined();
  });
});

describe('plan-mode step sequencing under approval-gated ordering', () => {
  // API sequence for an approval-gated step is now:
  //   approval_required -> (possibly multi-minute wait) -> plan_step_start -> execute -> plan_step_complete
  // or, on deny/timeout/failure:
  //   plan_complete { status: 'aborted' } with NO plan_step_start/plan_step_complete ever firing
  // for that step. These tests pin the properties of processStreamEvent that make that
  // ordering safe to render.

  it('plan_step_start is an absolute assignment of currentStepIndex, not an increment', () => {
    const state = { ...makeState(), activePlan: makeActivePlan() };
    let patch: Partial<StreamableState> = {};
    const set: Parameters<typeof processStreamEvent>[1] = (fn) => {
      patch = { ...patch, ...fn({ ...state, ...patch }) };
    };
    const get = () => ({ ...state, ...patch });

    processStreamEvent(
      { type: 'plan_step_start', planId: 'plan-1', stepIndex: 0, toolName: 'file_operations' },
      set, get, null,
    );
    expect(patch.activePlan?.currentStepIndex).toBe(0);

    // Dispatch the SAME event again (e.g. a duplicate/late delivery). If this were
    // an increment instead of an absolute assignment, the index would drift to 1
    // even though no new step has actually started.
    processStreamEvent(
      { type: 'plan_step_start', planId: 'plan-1', stepIndex: 0, toolName: 'file_operations' },
      set, get, null,
    );
    expect(patch.activePlan?.currentStepIndex).toBe(0);
  });

  it('a plan approved elsewhere (Approvals page, mobile) turns its review card into the progress bar on plan_step_start', () => {
    const steps = makeActivePlan().steps;
    let state: StreamableState = { ...makeState(), pendingPlan: { planId: 'plan-1', steps } };
    const set: Parameters<typeof processStreamEvent>[1] = (fn) => { state = { ...state, ...fn(state) }; };

    processStreamEvent(
      { type: 'plan_step_start', planId: 'plan-1', stepIndex: 0, toolName: 'file_operations' },
      set, () => state, null,
    );

    expect(state.pendingPlan).toBeNull();
    expect(state.activePlan).toMatchObject({ planId: 'plan-1', currentStepIndex: 0, status: 'executing' });
  });

  it('plan_complete for a plan that never started removes its review card', () => {
    const steps = makeActivePlan().steps;
    let state: StreamableState = { ...makeState(), pendingPlan: { planId: 'plan-1', steps } };
    const set: Parameters<typeof processStreamEvent>[1] = (fn) => { state = { ...state, ...fn(state) }; };

    processStreamEvent({ type: 'plan_complete', planId: 'plan-1', status: 'aborted' }, set, () => state, null);

    expect(state.pendingPlan).toBeNull();
  });

  it('plan_step_start for another plan leaves a pending review card alone', () => {
    const steps = makeActivePlan().steps;
    let state: StreamableState = { ...makeState(), pendingPlan: { planId: 'plan-2', steps } };
    const set: Parameters<typeof processStreamEvent>[1] = (fn) => { state = { ...state, ...fn(state) }; };

    processStreamEvent(
      { type: 'plan_step_start', planId: 'plan-1', stepIndex: 0, toolName: 'file_operations' },
      set, () => state, null,
    );

    expect(state.pendingPlan?.planId).toBe('plan-2');
    expect(state.activePlan).toBeNull();
  });

  it('plan_step_complete sets step status and advances currentStepIndex to stepIndex + 1', () => {
    const state = { ...makeState(), activePlan: makeActivePlan() };
    let patch: Partial<StreamableState> = {};
    const set: Parameters<typeof processStreamEvent>[1] = (fn) => {
      patch = { ...patch, ...fn({ ...state, ...patch }) };
    };
    const get = () => ({ ...state, ...patch });

    processStreamEvent(
      { type: 'plan_step_complete', planId: 'plan-1', stepIndex: 0, toolName: 'file_operations', isError: false },
      set, get, null,
    );

    expect(patch.activePlan?.steps[0]?.status).toBe('completed');
    // currentStepIndex must already point at the next (awaiting-approval) step
    // before any plan_step_start for it has arrived.
    expect(patch.activePlan?.currentStepIndex).toBe(1);
  });

  it('a plan_step_start that never arrives is inert — currentStepIndex already reflects the next step', () => {
    const state = { ...makeState(), activePlan: makeActivePlan() };
    let patch: Partial<StreamableState> = {};
    const set: Parameters<typeof processStreamEvent>[1] = (fn) => {
      patch = { ...patch, ...fn({ ...state, ...patch }) };
    };
    const get = () => ({ ...state, ...patch });

    processStreamEvent(
      { type: 'plan_step_complete', planId: 'plan-1', stepIndex: 0, toolName: 'file_operations', isError: false },
      set, get, null,
    );

    // No plan_step_start was ever dispatched for step 1 — the index must already
    // be correct without it.
    expect(patch.activePlan?.currentStepIndex).toBe(1);
  });

  it('plan_complete aborted sets activePlan.status to aborted and leaves an unstarted step pending', () => {
    const state = { ...makeState(), activePlan: makeActivePlan() };
    let patch: Partial<StreamableState> = {};
    const set: Parameters<typeof processStreamEvent>[1] = (fn) => {
      patch = { ...patch, ...fn({ ...state, ...patch }) };
    };
    const get = () => ({ ...state, ...patch });

    // Step 0 never got plan_step_start/plan_step_complete — approval was
    // denied/timed out/failed, so the API jumps straight to plan_complete.
    processStreamEvent(
      { type: 'plan_complete', planId: 'plan-1', status: 'aborted' },
      set, get, null,
    );

    expect(patch.activePlan?.status).toBe('aborted');
    expect(patch.activePlan?.status).not.toBe('completed');
    // The step that never ran must retain its seeded pending status — it must
    // not be marked completed or failed just because the plan ended.
    expect(patch.activePlan?.steps[0]?.status).toBe('pending');
  });

  it('approval_required populates pendingApproval while activePlan.status stays executing', () => {
    const state = { ...makeState(), activePlan: makeActivePlan() };
    let patch: Partial<StreamableState> = {};
    const set: Parameters<typeof processStreamEvent>[1] = (fn) => {
      patch = { ...patch, ...fn({ ...state, ...patch }) };
    };
    const get = () => ({ ...state, ...patch });

    processStreamEvent(
      {
        type: 'approval_required', executionId: 'e1', toolName: 'file_operations',
        input: { action: 'read' }, description: 'Read a file',
      },
      set, get, null,
    );

    // The two must coexist: pendingApproval renders the "awaiting approval" UI
    // while activePlan is still 'executing' rather than looking stalled.
    expect(patch.pendingApproval).toMatchObject({ executionId: 'e1' });
    expect(get().activePlan?.status).toBe('executing');
  });
});

describe('tool_result clears a pendingApproval decided elsewhere', () => {
  // The approval can be decided on the phone (mobile push) rather than via
  // this card. The stream then continues with tool_result for the very tool
  // the card was waiting on; nothing used to clear `pendingApproval`, so the
  // card stayed pinned over a conversation that had already moved on.
  function run(events: Parameters<typeof processStreamEvent>[0][]) {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    let current: string | null = null;
    for (const ev of events) {
      current = processStreamEvent(
        ev,
        (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
        () => ({ ...state, ...patch }),
        current,
      );
    }
    return patch;
  }

  it('clears pendingApproval when the awaited tool reports its result', () => {
    const patch = run([
      { type: 'tool_use_start', toolUseId: 'tu-1', toolName: 'manage_services', input: { action: 'restart' } },
      { type: 'approval_required', executionId: 'e1', toolName: 'manage_services', input: { action: 'restart' }, description: 'Restart Spooler', intentBacked: true },
      { type: 'tool_result', toolUseId: 'tu-1', output: 'ok', isError: false },
    ]);
    expect(patch.pendingApproval).toBeNull();
    expect(patch.messages?.some((m) => m.role === 'tool_result')).toBe(true);
  });

  it('leaves pendingApproval alone for a different tool\'s result', () => {
    const patch = run([
      { type: 'tool_use_start', toolUseId: 'tu-0', toolName: 'get_device_context', input: {} },
      { type: 'approval_required', executionId: 'e1', toolName: 'manage_services', input: {}, description: 'Restart Spooler', intentBacked: true },
      { type: 'tool_result', toolUseId: 'tu-0', output: 'ctx', isError: false },
    ]);
    expect(patch.pendingApproval).toMatchObject({ executionId: 'e1' });
  });
});

/**
 * #5612 W04 — an intent approved at creation by the unattended lane has no
 * approval row. The event replaces the card with an inline note and must
 * clear any pending card left over from an earlier tool call.
 */
describe('unattended_release (#5612 W04)', () => {
  it('appends an inline tool_result note and clears pendingApproval', () => {
    const state = {
      ...makeState(),
      pendingApproval: { executionId: 'stale', toolName: 'run_script', input: {}, description: 'x' } as never,
    };
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      {
        type: 'unattended_release', executionId: 'e9', intentId: 'int-9', toolName: 'run_script',
        description: 'Run script on 1 device(s)',
      },
      (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
      () => ({ ...state, ...patch }),
      null,
    );
    expect(patch.pendingApproval).toBeNull();
    expect(patch.messages).toHaveLength(1);
    expect(patch.messages?.[0]).toMatchObject({
      id: 'unattended-release-int-9',
      role: 'tool_result',
      toolName: 'unattended_release',
      toolOutput: expect.objectContaining({ intentId: 'int-9', executionId: 'e9' }),
    });
  });
});

describe('execution-plane run events (spec §5.5)', () => {
  it('preserves the launch tool name and run output for the live run card without an approval', () => {
    const state = makeState();
    const events: AiStreamEvent[] = [
      { type: 'tool_use_start', toolUseId: 'launch-1', toolName: 'workspace_launch_analysis', input: { goal: 'Analyze inventory' } },
      // Parallel tools can finish out of order: the nearest tool_use is not
      // necessarily the one that produced this result.
      { type: 'tool_use_start', toolUseId: 'query-1', toolName: 'query_devices', input: {} },
      { type: 'tool_result', toolUseId: 'launch-1', output: { runId: 'r1', status: 'queued' }, isError: false },
      { type: 'tool_result', toolUseId: 'query-1', output: { devices: [] }, isError: false },
    ];
    for (const event of events) {
      processStreamEvent(event, (fn) => { Object.assign(state, fn(state)); }, () => state, null);
    }
    expect(state.pendingApproval).toBeNull();
    expect(state.messages.find((m) => m.id === 'result-launch-1')).toMatchObject({
      role: 'tool_result', toolName: 'workspace_launch_analysis', toolUseId: 'launch-1',
      toolOutput: { runId: 'r1', status: 'queued' },
    });
    expect(state.messages.find((m) => m.id === 'result-query-1')).toMatchObject({
      toolName: 'query_devices', toolOutput: { devices: [] },
    });
  });

  it('keeps an unmatched result generic instead of borrowing another tool name', () => {
    const state = makeState();
    const events: AiStreamEvent[] = [
      { type: 'tool_use_start', toolUseId: 'launch-1', toolName: 'workspace_launch_analysis', input: {} },
      { type: 'tool_result', toolUseId: 'unknown', output: { runId: 'r2', status: 'queued' }, isError: false },
    ];
    for (const event of events) {
      processStreamEvent(event, (fn) => { Object.assign(state, fn(state)); }, () => state, null);
    }
    const result = state.messages.find((m) => m.id === 'result-unknown');
    expect(result?.toolName).toBeUndefined();
    expect(result?.toolOutput).toEqual({ runId: 'r2', status: 'queued' });
  });

  it('opens a run entry on the first progress event', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      { type: 'run_progress', runId: 'r1', step: 'export_dataset', label: 'Exported 12,400 rows', ordinal: 1 },
      (fn) => { patch = fn(state); },
      () => state,
      null,
    );
    expect(patch.chatRuns!.r1).toEqual({
      runId: 'r1',
      status: 'running',
      progress: [{ step: 'export_dataset', label: 'Exported 12,400 rows', ordinal: 1 }],
      summary: null,
      artifacts: [],
    });
  });

  it('appends progress in ordinal order and never duplicates an ordinal', () => {
    const state = makeState();
    state.chatRuns = {
      r1: { runId: 'r1', status: 'running', progress: [{ step: 'a', label: 'A', ordinal: 2 }], summary: null, artifacts: [] },
    };
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      { type: 'run_progress', runId: 'r1', step: 'b', label: 'B', ordinal: 1 },
      (fn) => { patch = fn(state); },
      () => state,
      null,
    );
    expect(patch.chatRuns!.r1!.progress.map((p) => p.ordinal)).toEqual([1, 2]);

    // A redelivered event must not duplicate the entry: the bridge is
    // best-effort and BullMQ can redeliver.
    let second: Partial<StreamableState> = {};
    const withBoth = { ...state, chatRuns: patch.chatRuns! };
    processStreamEvent(
      { type: 'run_progress', runId: 'r1', step: 'b', label: 'B', ordinal: 1 },
      (fn) => { second = fn(withBoth); },
      () => withBoth,
      null,
    );
    expect(second.chatRuns!.r1!.progress).toHaveLength(2);
  });

  it('never downgrades a terminal run back to running on a late progress event', () => {
    const state = makeState();
    state.chatRuns = {
      r1: { runId: 'r1', status: 'completed', progress: [], summary: 'done', artifacts: [] },
    };
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      { type: 'run_progress', runId: 'r1', step: 'late', label: 'Late', ordinal: 9 },
      (fn) => { patch = fn(state); },
      () => state,
      null,
    );
    expect(patch.chatRuns!.r1!.status).toBe('completed');
    expect(patch.chatRuns!.r1!.summary).toBe('done');
  });

  it('records the result, its artifacts and the terminal status', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      {
        type: 'run_result', runId: 'r1', status: 'completed',
        summary: 'Three accounts failed logon from outside the office.',
        artifacts: [{ handle: 'a1', name: 'failed-logons.csv', bytes: 40112, contentType: 'text/csv' }],
      },
      (fn) => { patch = fn(state); },
      () => state,
      null,
    );
    expect(patch.chatRuns!.r1).toMatchObject({
      status: 'completed',
      summary: 'Three accounts failed logon from outside the office.',
    });
    expect(patch.chatRuns!.r1!.artifacts[0]!.name).toBe('failed-logons.csv');
  });

  it('carries an awaiting_approval result and its pending count onto the run', () => {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      { type: 'run_result', runId: 'r1', status: 'awaiting_approval', summary: 'needs approval', artifacts: [], pendingIntentCount: 2 },
      (fn) => { patch = fn(state); },
      () => state,
      null,
    );
    expect(patch.chatRuns!.r1).toMatchObject({ status: 'awaiting_approval', pendingIntentCount: 2 });
  });

  it('a run_progress after an awaiting_approval result keeps the status and pending count', () => {
    const state = makeState();
    state.chatRuns = {
      r1: { runId: 'r1', status: 'awaiting_approval', progress: [], summary: null, artifacts: [], pendingIntentCount: 2 },
    };
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      { type: 'run_progress', runId: 'r1', step: 'late', label: 'Late', ordinal: 3 },
      (fn) => { patch = fn(state); },
      () => state,
      null,
    );
    expect(patch.chatRuns!.r1).toMatchObject({ status: 'awaiting_approval', pendingIntentCount: 2 });
    expect(patch.chatRuns!.r1!.progress).toHaveLength(1);
  });

  it('keeps the progress already collected when the result arrives', () => {
    const state = makeState();
    state.chatRuns = {
      r1: { runId: 'r1', status: 'running', progress: [{ step: 'a', label: 'A', ordinal: 1 }], summary: null, artifacts: [] },
    };
    let patch: Partial<StreamableState> = {};
    processStreamEvent(
      { type: 'run_result', runId: 'r1', status: 'failed', summary: null, artifacts: [] },
      (fn) => { patch = fn(state); },
      () => state,
      null,
    );
    expect(patch.chatRuns!.r1!.progress).toHaveLength(1);
    expect(patch.chatRuns!.r1!.status).toBe('failed');
  });
});

/**
 * Sweep E6 — `tool_use_start`'s `input` is always `{}` (the SDK hasn't
 * finished streaming the tool's real arguments at content_block_start).
 * `tool_use_input` arrives once they're known and must patch the SAME
 * message row in place, not append a new one — the label/verb computation
 * (`aiToolLabel`) reads `toolInput` off that row.
 */
describe('tool_use_input backfills the tool_use row (sweep E6)', () => {
  function run(events: Parameters<typeof processStreamEvent>[0][]) {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    let current: string | null = null;
    for (const ev of events) {
      current = processStreamEvent(
        ev,
        (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; },
        () => ({ ...state, ...patch }),
        current,
      );
    }
    return patch;
  }

  it('fills in the real input on the matching tool_use message, without adding a row', () => {
    const patch = run([
      { type: 'tool_use_start', toolUseId: 'tu-1', toolName: 'manage_alerts', input: {} },
      { type: 'tool_use_input', toolUseId: 'tu-1', input: { action: 'list' } },
    ]);

    expect(patch.messages).toHaveLength(1);
    expect(patch.messages?.[0]).toMatchObject({
      role: 'tool_use',
      toolUseId: 'tu-1',
      toolInput: { action: 'list' },
    });
  });

  it('does not touch an unrelated tool_use row', () => {
    const patch = run([
      { type: 'tool_use_start', toolUseId: 'tu-1', toolName: 'manage_alerts', input: {} },
      { type: 'tool_use_start', toolUseId: 'tu-2', toolName: 'get_device_context', input: {} },
      { type: 'tool_use_input', toolUseId: 'tu-1', input: { action: 'list' } },
    ]);

    const other = patch.messages?.find((m) => m.toolUseId === 'tu-2');
    expect(other?.toolInput).toBeUndefined();
  });
});

describe('processStreamEvent exhaustiveness', () => {
  it('has a default arm that type-errors on an unhandled event type', () => {
    // The switch had no `default:` before this wave, so an event type added to
    // the shared union and forgotten here did nothing at all — and "did
    // nothing" is indistinguishable from "never arrived". This pins the guard's
    // presence so nobody deletes it to get past a compile error.
    // Read by repo-relative path, not `new URL(..., import.meta.url)`: under
    // the jsdom environment `import.meta.url` is an http:// URL, and readFileSync
    // rejects it ("The URL must be of scheme file").
    const source = readFileSync(join(process.cwd(), 'src/stores/processStreamEvent.ts'), 'utf8');
    expect(source).toContain('const _exhaustive: never = event;');
  });

  it('drops an unknown event without throwing or mutating state', () => {
    // The compile-time half is the real guard; this is the runtime half, for an
    // event hand-built by an older client that the types cannot see.
    const state = makeState();
    let called = false;
    expect(() =>
      processStreamEvent(
        { type: 'not_a_real_event' } as unknown as AiStreamEvent,
        () => { called = true; },
        () => state,
        null,
      ),
    ).not.toThrow();
    expect(called).toBe(false);
  });
});

/**
 * Topology M4 (#6000): a topology turn streams no text. The store shows the
 * server-validated explanation (never raw model output) and keeps the
 * structured answer on the message for the Explain panel.
 */
describe('topology investigation events (M4)', () => {
  const explanation = {
    schemaVersion: 1 as const, status: 'partial' as const,
    findings: [
      { kind: 'finding' as const, claim: 'health' as const, text: 'The uplink reports failed checks.', citationIds: ['r1'] },
      { kind: 'hypothesis' as const, claim: 'cause' as const, text: 'A loop may be flooding the switch.', citationIds: [] },
    ],
    missingData: ['No LLDP from host-aa.'], nextChecks: [{ recipeId: 'gateway_basic' as const, rationale: 'Check the gateway.', citationIds: [] }],
    citationIds: ['r1'], citations: [], reasons: ['causal_claim_demoted'],
  };

  function run(events: AiStreamEvent[]) {
    const state = makeState();
    let patch: Partial<StreamableState> = {};
    let current: string | null = null;
    for (const event of events) {
      current = processStreamEvent(event, (fn) => { patch = { ...patch, ...fn({ ...state, ...patch }) }; }, () => ({ ...state, ...patch }), current);
    }
    return { ...state, ...patch };
  }

  it('renders the validated explanation into the assistant message and keeps the structured answer', () => {
    const state = run([
      { type: 'message_start', messageId: 'm1' },
      { type: 'topology_progress', phase: 'gathering_evidence' },
      { type: 'topology_explanation', explanation },
    ]);
    const message = state.messages.find((m) => m.role === 'assistant')!;
    expect(message.topologyExplanation).toEqual(explanation);
    expect(message.content).toContain('The uplink reports failed checks.');
    expect(message.content).toContain('Hypothesis: A loop may be flooding the switch.');
    expect(message.content).toContain('Missing data: No LLDP from host-aa.');
  });

  it('treats progress phases as status only, never as message text', () => {
    const state = run([{ type: 'message_start', messageId: 'm1' }, { type: 'topology_progress', phase: 'analyzing' }]);
    expect(state.messages.find((m) => m.role === 'assistant')?.content ?? '').toBe('');
  });
});

/**
 * §9.1a (W03 #7601): the refusal explanation already streamed as ordinary
 * message events; the structured `model_refusal` twin must not add a second
 * (blank) bubble or touch the transcript.
 */
describe('model_refusal is inert for the transcript', () => {
  it('leaves messages and streaming state unchanged and keeps the current assistant id', () => {
    const state: StreamableState = {
      ...makeState(),
      messages: [
        { id: 'u1', role: 'user', content: 'hi', createdAt: new Date(0) },
        { id: 'a1', role: 'assistant', content: 'I can\'t help with that.', createdAt: new Date(0), isStreaming: false },
      ],
    };
    const before = JSON.stringify(state);
    let calls = 0;
    let patched: StreamableState = state;
    const next = processStreamEvent(
      {
        type: 'model_refusal', category: 'cyber',
        alternatives: [{ offeringId: 'off-2', displayName: 'Haiku' }], docsUrl: 'https://example.com/refusals',
      },
      (fn) => { calls += 1; patched = { ...patched, ...fn(patched) }; },
      () => patched,
      'a1',
    );
    expect(next).toBe('a1');
    // Task 13 (W05): the only state it may touch is the suggestion list for the
    // model menu; the transcript and streaming state stay exactly as they were.
    expect(calls).toBe(1);
    expect(patched.refusalAlternatives).toEqual(['off-2']);
    expect(JSON.stringify({ ...patched, refusalAlternatives: undefined })).toBe(before);
    expect(patched.messages).toHaveLength(2);
  });
});

describe('turn_model staleness', () => {
  it("message_start clears the previous turn's what-ran so a missing turn_model never shows it", () => {
    const h = { state: { ...makeState(), turnModel: { requestedModel: 'a' } as never } as StreamableState };
    const set = (fn: (s: StreamableState) => Partial<StreamableState>) => { h.state = { ...h.state, ...fn(h.state) }; };
    processStreamEvent({ type: 'message_start', messageId: 'm2' } as AiStreamEvent, set, () => h.state, null);
    expect(h.state.turnModel).toBeNull();
  });
});

describe('wisp instruction capture (done)', () => {
  function harness() {
    const h = { state: { ...makeState() } as StreamableState };
    return {
      set: (fn: (s: StreamableState) => Partial<StreamableState>) => { h.state = { ...h.state, ...fn(h.state) }; },
      get: () => h.state,
    };
  }
  it('tracks the capture on done when the event carries one', async () => {
    const spy = vi.spyOn(useWispInstructionCaptureStore.getState(), 'trackCapture').mockImplementation(() => {});
    const h = harness();
    processStreamEvent({ type: 'done', wispInstructionCapture: { captureId: 'c-9' } }, h.set, h.get, null);
    await vi.waitFor(() => expect(spy).toHaveBeenCalledWith('s1', 'c-9'));
    spy.mockRestore();
  });
  it('does not track on a plain done', async () => {
    const spy = vi.spyOn(useWispInstructionCaptureStore.getState(), 'trackCapture').mockImplementation(() => {});
    const h = harness();
    processStreamEvent({ type: 'done' }, h.set, h.get, null);
    await new Promise((r) => setTimeout(r, 20));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('#11676: a turn the technician stopped', () => {
  function harness(messages: StreamableState['messages']) {
    const h = { state: { ...makeState(), messages } as StreamableState };
    return {
      get state() { return h.state; },
      set: (fn: (s: StreamableState) => Partial<StreamableState>) => { h.state = { ...h.state, ...fn(h.state) }; },
      get: () => h.state,
    };
  }
  const at = new Date('2026-11-14T10:00:00Z');

  it('done with stopped keeps the partial reply, marks it stopped, and sets no error', () => {
    const h = harness([
      { id: 'a0', role: 'assistant', content: 'Earlier answer', createdAt: at },
      { id: 'u1', role: 'user', content: 'Write me a checklist', createdAt: at },
      { id: 'a1', role: 'assistant', content: 'Step 1: confirm', isStreaming: true, createdAt: at },
    ]);
    processStreamEvent({ type: 'done', stopped: true }, h.set, h.get, 'a1');
    expect(h.state.error).toBeNull();
    expect(h.state.isStreaming).toBe(false);
    const a1 = h.state.messages.find((m) => m.id === 'a1');
    expect(a1).toMatchObject({ content: 'Step 1: confirm', stopped: true, isStreaming: false });
    // Only this turn's reply is marked, never an earlier one.
    expect(h.state.messages.find((m) => m.id === 'a0')?.stopped).toBeUndefined();
  });

  it('a stop before any reply text marks nothing from an earlier turn', () => {
    const h = harness([
      { id: 'a0', role: 'assistant', content: 'Earlier answer', createdAt: at },
      { id: 'u1', role: 'user', content: 'Write me a checklist', createdAt: at },
    ]);
    processStreamEvent({ type: 'done', stopped: true }, h.set, h.get, null);
    expect(h.state.messages.some((m) => m.stopped)).toBe(false);
    expect(h.state.error).toBeNull();
  });

  it('a done without stopped marks nothing', () => {
    const h = harness([
      { id: 'u1', role: 'user', content: 'hi', createdAt: at },
      { id: 'a1', role: 'assistant', content: 'Hello', isStreaming: true, createdAt: at },
    ]);
    processStreamEvent({ type: 'done' }, h.set, h.get, 'a1');
    expect(h.state.messages.find((m) => m.id === 'a1')?.stopped).toBeUndefined();
  });
});

describe('the explanation of a topology in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('words what is a guess, what is missing and what to check', () => {
    const text = renderTopologyExplanation({
      findings: [{ kind: 'hypothesis', text: 'A loop.' }, { kind: 'observation', text: 'The uplink fails.' }],
      missingData: ['No LLDP.'],
      nextChecks: [{ recipeId: 'ping', rationale: 'Is it up?' }],
    } as never);
    expect(text.split('\n')).toEqual(['Hypothese: A loop.', 'The uplink fails.', 'Fehlende Daten: No LLDP.', 'Vorgeschlagene Prüfung (ping): Is it up?']);
  });
});
