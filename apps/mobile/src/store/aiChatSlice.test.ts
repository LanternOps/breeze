import { describe, expect, it } from 'vitest';

import reducer, {
  reconcileHistory,
  setInFlightTool,
  addPendingAssistantMessage,
  addUserMessage,
  appendDelta,
  appendToolEvent,
  offerInNewChat,
  failAssistantMessage,
  finishAssistantMessage,
  loadHistory,
  resetChat,
  sessionCreated,
  planDecision,
  planNoLongerPending,
  planProposed,
  planStreamEvent,
  setTurnModel,
  catchUpFailed,
  messageNotSent,
  turnRerun,
  userMessageStored,
  type AiChatState,
  type ChatMessage,
} from './aiChatSlice';

const INITIAL: AiChatState = {
  sessionId: null,
  messages: [],
  unsent: [],
  streamingMessageId: null,
  inFlightTool: null,
  status: 'idle',
  error: null,
  sessionOrgId: null,
};

describe('aiChatSlice', () => {
  it('addUserMessage pushes a user-typed message', () => {
    const next = reducer(
      INITIAL,
      addUserMessage({ id: 'u1', content: 'hello', sentAt: '2026-05-07T00:00:00Z' }),
    );
    expect(next.messages).toHaveLength(1);
    const msg = next.messages[0];
    expect(msg.role).toBe('user');
    if (msg.role === 'user') {
      expect(msg.id).toBe('u1');
      expect(msg.content).toBe('hello');
      expect(msg.sentAt).toBe('2026-05-07T00:00:00Z');
    }
  });

  it('addPendingAssistantMessage pushes a streaming assistant placeholder', () => {
    const next = reducer(
      INITIAL,
      addPendingAssistantMessage({ id: 'a1', sentAt: '2026-05-07T00:00:01Z' }),
    );
    expect(next.messages).toHaveLength(1);
    const msg = next.messages[0];
    expect(msg.role).toBe('assistant');
    if (msg.role === 'assistant') {
      expect(msg.content).toBe('');
      expect(msg.toolEvents).toEqual([]);
      expect(msg.isStreaming).toBe(true);
    }
    expect(next.streamingMessageId).toBe('a1');
    expect(next.status).toBe('streaming');
    expect(next.error).toBeNull();
  });

  it('appendDelta concatenates onto the matching assistant message', () => {
    let s = reducer(INITIAL, addPendingAssistantMessage({ id: 'a1', sentAt: 't' }));
    s = reducer(s, appendDelta({ id: 'a1', delta: 'Hel' }));
    s = reducer(s, appendDelta({ id: 'a1', delta: 'lo' }));
    const msg = s.messages.find((m) => m.id === 'a1');
    expect(msg?.role).toBe('assistant');
    if (msg && msg.role === 'assistant') {
      expect(msg.content).toBe('Hello');
    }
  });

  it('appendDelta is a no-op when targeting an unknown id', () => {
    const s = reducer(INITIAL, addPendingAssistantMessage({ id: 'a1', sentAt: 't' }));
    const next = reducer(s, appendDelta({ id: 'does-not-exist', delta: 'x' }));
    const msg = next.messages.find((m) => m.id === 'a1');
    if (msg && msg.role === 'assistant') {
      expect(msg.content).toBe('');
    }
  });

  it('appendToolEvent pushes a new event when toolUseId is unseen', () => {
    let s = reducer(INITIAL, addPendingAssistantMessage({ id: 'a1', sentAt: 't' }));
    s = reducer(
      s,
      appendToolEvent({
        messageId: 'a1',
        event: { toolUseId: 'tu1', toolName: 'list_devices', state: 'started' },
      }),
    );
    const msg = s.messages[0];
    if (msg.role === 'assistant') {
      expect(msg.toolEvents).toHaveLength(1);
      expect(msg.toolEvents[0]).toMatchObject({
        toolUseId: 'tu1',
        toolName: 'list_devices',
        state: 'started',
      });
    }
  });

  it('appendToolEvent merges by toolUseId — existing event is updated, not duplicated', () => {
    let s = reducer(INITIAL, addPendingAssistantMessage({ id: 'a1', sentAt: 't' }));
    s = reducer(
      s,
      appendToolEvent({
        messageId: 'a1',
        event: { toolUseId: 'tu1', toolName: 'list_devices', state: 'started' },
      }),
    );
    s = reducer(
      s,
      appendToolEvent({
        messageId: 'a1',
        event: {
          toolUseId: 'tu1',
          toolName: 'list_devices',
          state: 'completed',
          output: { count: 3 },
          isError: false,
        },
      }),
    );
    const msg = s.messages[0];
    if (msg.role === 'assistant') {
      expect(msg.toolEvents).toHaveLength(1);
      expect(msg.toolEvents[0].state).toBe('completed');
      expect(msg.toolEvents[0].output).toEqual({ count: 3 });
      expect(msg.toolEvents[0].isError).toBe(false);
    }
  });

  it('finishAssistantMessage with failIfEmpty flips an empty message to failed', () => {
    let s = reducer(INITIAL, addPendingAssistantMessage({ id: 'a1', sentAt: 't' }));
    s = reducer(
      s,
      finishAssistantMessage({ id: 'a1', failIfEmpty: { error: 'No content' } }),
    );
    const msg = s.messages[0];
    if (msg.role === 'assistant') {
      expect(msg.isStreaming).toBe(false);
      expect(msg.failed).toBe(true);
    }
    expect(s.streamingMessageId).toBeNull();
    expect(s.status).toBe('error');
    expect(s.error).toBe('No content');
    expect(s.inFlightTool).toBeNull();
  });

  it('finishAssistantMessage with content just clears streaming state', () => {
    let s = reducer(INITIAL, addPendingAssistantMessage({ id: 'a1', sentAt: 't' }));
    s = reducer(s, appendDelta({ id: 'a1', delta: 'done' }));
    s = reducer(
      s,
      finishAssistantMessage({ id: 'a1', failIfEmpty: { error: 'No content' } }),
    );
    const msg = s.messages[0];
    if (msg.role === 'assistant') {
      expect(msg.isStreaming).toBe(false);
      expect(msg.failed).toBeUndefined();
      expect(msg.content).toBe('done');
    }
    expect(s.streamingMessageId).toBeNull();
    expect(s.status).toBe('idle');
    expect(s.error).toBeNull();
  });

  it('finishAssistantMessage clears streaming state when no failIfEmpty was passed even on empty content', () => {
    let s = reducer(INITIAL, addPendingAssistantMessage({ id: 'a1', sentAt: 't' }));
    s = reducer(s, finishAssistantMessage({ id: 'a1' }));
    const msg = s.messages[0];
    if (msg.role === 'assistant') {
      expect(msg.isStreaming).toBe(false);
      expect(msg.failed).toBeUndefined();
    }
    expect(s.status).toBe('idle');
  });

  it('failAssistantMessage flips streaming + sets error', () => {
    let s = reducer(INITIAL, addPendingAssistantMessage({ id: 'a1', sentAt: 't' }));
    s = reducer(s, failAssistantMessage({ id: 'a1', error: 'boom' }));
    const msg = s.messages[0];
    if (msg.role === 'assistant') {
      expect(msg.isStreaming).toBe(false);
      expect(msg.failed).toBe(true);
    }
    expect(s.streamingMessageId).toBeNull();
    expect(s.inFlightTool).toBeNull();
    expect(s.status).toBe('error');
    expect(s.error).toBe('boom');
  });

  it('loadHistory replaces messages and clears streaming/in-flight state', () => {
    const dirty: AiChatState = {
      sessionId: 'old',
      messages: [
        {
          id: 'a-old',
          role: 'assistant',
          content: 'old',
          toolEvents: [],
          sentAt: 't',
          isStreaming: true,
        },
      ],
      unsent: [],
      streamingMessageId: 'a-old',
      inFlightTool: { toolUseId: 'tu', toolName: 'x' },
      status: 'streaming',
      error: 'previous',
      sessionOrgId: 'org-old',
    };
    const fresh: ChatMessage[] = [
      { id: 'u1', role: 'user', content: 'hi', sentAt: 't' },
      {
        id: 'a1',
        role: 'assistant',
        content: 'hello',
        toolEvents: [],
        sentAt: 't',
        isStreaming: false,
      },
    ];
    const next = reducer(dirty, loadHistory({ sessionId: 'sess-new', messages: fresh }));
    expect(next.sessionId).toBe('sess-new');
    expect(next.messages).toEqual(fresh);
    expect(next.streamingMessageId).toBeNull();
    expect(next.inFlightTool).toBeNull();
    expect(next.status).toBe('idle');
    expect(next.error).toBeNull();
    // No org on the payload: the old chat's org must not linger.
    expect(next.sessionOrgId).toBeNull();
  });

  it("tracks the open chat's org from create, history load and catch-up", () => {
    let s = reducer(INITIAL, sessionCreated({ sessionId: 's1', orgId: 'org-a' }));
    expect(s.sessionOrgId).toBe('org-a');
    s = reducer(s, loadHistory({ sessionId: 's2', messages: [], orgId: 'org-b' }));
    expect(s.sessionOrgId).toBe('org-b');
    s = reducer(s, reconcileHistory({ sessionId: 's2', messages: [], complete: true, orgId: 'org-c' }));
    expect(s.sessionOrgId).toBe('org-c');
    s = reducer(s, resetChat());
    expect(s.sessionOrgId).toBeNull();
  });

  it('resetChat returns to initial state', () => {
    let s = reducer(INITIAL, addUserMessage({ id: 'u1', content: 'hi', sentAt: 't' }));
    s = reducer(s, addPendingAssistantMessage({ id: 'a1', sentAt: 't' }));
    s = reducer(s, resetChat());
    expect(s).toEqual(INITIAL);
  });
});

describe('reconcileHistory', () => {
  const started = { toolUseId: 't1', toolName: 'manage_services', state: 'started' as const };

  it('keeps the turn streaming with the running tool captioned when incomplete', () => {
    let s = reducer(INITIAL, addPendingAssistantMessage({ id: 'local-a', sentAt: 't' }));
    s = reducer(
      s,
      reconcileHistory({
        sessionId: 's1',
        messages: [
          { id: 'u1', role: 'user', content: 'restart spooler', sentAt: 't' },
          { id: 'a1', role: 'assistant', content: '', toolEvents: [started], sentAt: 't', isStreaming: false },
        ],
        complete: false,
      }),
    );
    expect(s.sessionId).toBe('s1');
    expect(s.status).toBe('streaming');
    expect(s.streamingMessageId).toBe('a1');
    expect(s.inFlightTool).toEqual({ toolUseId: 't1', toolName: 'manage_services' });
    const last = s.messages[s.messages.length - 1];
    expect(last.role === 'assistant' && last.isStreaming).toBe(true);
    // The local placeholder is replaced by the server transcript, not appended to.
    expect(s.messages.map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  it('settles to idle when the transcript is complete', () => {
    let s = reducer(INITIAL, addPendingAssistantMessage({ id: 'local-a', sentAt: 't' }));
    s = reducer(s, setInFlightTool({ toolUseId: 't1', toolName: 'manage_services' }));
    s = reducer(
      s,
      reconcileHistory({
        sessionId: 's1',
        messages: [
          { id: 'u1', role: 'user', content: 'restart spooler', sentAt: 't' },
          { id: 'a1', role: 'assistant', content: 'Done.', toolEvents: [{ ...started, state: 'completed' }], sentAt: 't', isStreaming: false },
        ],
        complete: true,
      }),
    );
    expect(s.status).toBe('idle');
    expect(s.streamingMessageId).toBeNull();
    expect(s.inFlightTool).toBeNull();
    expect(s.error).toBeNull();
  });
});

describe('aiChatSlice action plans', () => {
  const STEPS = [
    { toolName: 'manage_services', input: {}, reasoning: 'Restart', status: 'pending' },
    { toolName: 'run_script', input: {}, reasoning: 'Clear', status: 'pending' },
  ];

  function streaming(): AiChatState {
    return reducer(INITIAL, addPendingAssistantMessage({ id: 'a1', sentAt: 'now' }));
  }

  function planOf(s: AiChatState) {
    const msg = s.messages.find((m) => m.id === 'a1');
    return msg && msg.role === 'assistant' ? msg.plan : undefined;
  }

  it('planProposed + plan_approval_required build an awaiting plan on the streaming message', () => {
    let s = reducer(streaming(), planProposed({ messageId: 'a1', toolUseId: 'tu-plan' }));
    expect(planOf(s)).toMatchObject({ toolUseId: 'tu-plan', status: 'awaiting', steps: [] });
    s = reducer(s, planStreamEvent({
      messageId: 'a1',
      event: { type: 'plan_approval_required', planId: 'plan-1', steps: STEPS },
    }));
    expect(planOf(s)).toMatchObject({ toolUseId: 'tu-plan', planId: 'plan-1', status: 'awaiting' });
    expect(planOf(s)?.steps).toHaveLength(2);
  });

  it('step events find the plan by planId even when the messageId is stale', () => {
    let s = reducer(streaming(), planStreamEvent({
      messageId: 'a1',
      event: { type: 'plan_approval_required', planId: 'plan-1', steps: STEPS },
    }));
    s = reducer(s, planDecision({ messageId: 'a1', decision: 'approved' }));
    s = reducer(s, planStreamEvent({
      messageId: 'other',
      event: { type: 'plan_step_complete', planId: 'plan-1', stepIndex: 0, isError: false },
    }));
    expect(planOf(s)?.status).toBe('executing');
    expect(planOf(s)?.steps[0]?.status).toBe('completed');
  });

  it('planDecision rejected and planNoLongerPending settle the plan', () => {
    const base = reducer(streaming(), planStreamEvent({
      messageId: 'a1',
      event: { type: 'plan_approval_required', planId: 'plan-1', steps: STEPS },
    }));
    expect(planOf(reducer(base, planDecision({ messageId: 'a1', decision: 'rejected' })))?.status).toBe('rejected');
    expect(planOf(reducer(base, planNoLongerPending({ messageId: 'a1' })))?.status).toBe('expired');
  });

  it('the plan tool_result settles the plan through appendToolEvent', () => {
    let s = reducer(streaming(), appendToolEvent({
      messageId: 'a1',
      event: { toolUseId: 'tu-plan', toolName: 'propose_action_plan', state: 'started' },
    }));
    s = reducer(s, planProposed({ messageId: 'a1', toolUseId: 'tu-plan' }));
    s = reducer(s, appendToolEvent({
      messageId: 'a1',
      event: { toolUseId: 'tu-plan', toolName: 'tool', state: 'completed', output: { result: 'rejected' } },
    }));
    expect(planOf(s)?.status).toBe('rejected');
  });
});

describe('aiChatSlice model provenance (W05)', () => {
  const turnModel = {
    requestedModel: 'm', requestedDisplayName: 'Opus', servedModel: 'm', servedDisplayName: 'Opus',
    fallbackUsed: false, appliedOptions: { effort: 'high' as const }, fastDowngraded: false,
  };

  it('setTurnModel stamps what ran on that assistant message only', () => {
    let s = reducer(INITIAL, addPendingAssistantMessage({ id: 'a1', sentAt: 't' }));
    s = reducer(s, addPendingAssistantMessage({ id: 'a2', sentAt: 't' }));
    s = reducer(s, setTurnModel({ messageId: 'a2', turnModel }));
    const [a1, a2] = s.messages;
    expect(a1.role === 'assistant' && a1.turnModel).toBeFalsy();
    expect(a2.role === 'assistant' && a2.turnModel).toEqual(turnModel);
  });

});

describe('a message is never lost', () => {
  const say = (id: string, content = id) => addUserMessage({ id, content, sentAt: 't' });
  const pulse = (id: string) => addPendingAssistantMessage({ id, sentAt: 't' });
  const u = (id: string, content = id): ChatMessage => ({ id, role: 'user', content, sentAt: 't' });
  const a = (id: string, content = id): ChatMessage =>
    ({ id, role: 'assistant', content, toolEvents: [], sentAt: 't', isStreaming: false });
  const play = (...actions: Parameters<typeof reducer>[1][]) => actions.reduce<AiChatState>(reducer, INITIAL);
  const open = loadHistory({ sessionId: 's1', messages: [u('s-1', 'old'), a('a-1')] });
  const read = (messages: ChatMessage[], complete: boolean) => reconcileHistory({ sessionId: 's1', messages, complete });

  it('a message the server never got stays on screen as not sent', () => {
    let s = play(open, say('m1', 'help'), pulse('m1a'), read([u('s-1', 'old'), a('a-1')], false));
    expect(s.unsent).toMatchObject([{ id: 'm1', content: 'help', state: 'checking', sessionId: 's1' }]);
    expect(s.status).toBe('streaming');
    // The older answer is finished: it must not pulse while the check runs.
    expect(s.messages.at(-1)).toMatchObject({ id: 'a-1', isStreaming: false });
    s = reducer(s, read([u('s-1', 'old'), a('a-1')], true));
    expect(s.unsent).toMatchObject([{ id: 'm1', state: 'not_sent', verify: true }]);
    expect(s.status).toBe('idle');
  });

  it('a message that arrives a moment later joins the conversation', () => {
    const s = play(
      open, say('m1', 'help'), pulse('m1a'),
      read([u('s-1', 'old'), a('a-1')], false),
      read([u('s-1', 'old'), a('a-1'), u('s-2', 'help')], false),
    );
    expect(s.unsent).toEqual([]);
    expect(s.messages.map((m) => m.id)).toEqual(['s-1', 'a-1', 's-2', 'pending-s-2']);
    expect(s.streamingMessageId).toBe('pending-s-2');
  });

  it('a refused message leaves the conversation with its reason', () => {
    const s = play(open, say('m1', 'help'), pulse('m1a'), messageNotSent({ id: 'm1', reason: 'Budget used up.' }));
    expect(s.messages.map((m) => m.id)).toEqual(['s-1', 'a-1']);
    expect(s.unsent).toMatchObject([{ id: 'm1', reason: 'Budget used up.', verify: false }]);
    expect(s).toMatchObject({ status: 'idle', streamingMessageId: null, error: null });
  });

  it('a message without a conversation waits, then belongs to the one that is started next', () => {
    let s = play(say('m1', 'help'), messageNotSent({ id: 'm1', reason: 'Could not start a session.' }));
    expect(s.unsent).toMatchObject([{ id: 'm1', sessionId: null }]);
    s = reducer(s, sessionCreated({ sessionId: 's9' }));
    expect(s.unsent[0].sessionId).toBe('s9');
  });

  it('opening another conversation keeps what was on its way, and finds it again if it arrived', () => {
    let s = play(open, say('m1', 'help'), pulse('m1a'), loadHistory({ sessionId: 's2', messages: [u('x', 'help')] }));
    expect(s.unsent).toMatchObject([{ id: 'm1', sessionId: 's1', verify: true }]);
    s = reducer(s, loadHistory({ sessionId: 's1', messages: [u('s-1', 'old'), a('a-1'), u('s-2', 'help'), a('a-2')] }));
    expect(s.unsent).toEqual([]);
  });

  it('the server being out of reach is not "not sent"', () => {
    const s = play(open, say('m1', 'help'), pulse('m1a'), catchUpFailed({ error: 'x' }));
    expect(s.unsent).toMatchObject([{ id: 'm1', state: 'unknown', verify: true }]);
    expect(s).toMatchObject({ status: 'idle', error: null, streamingMessageId: null });
  });

  it('a stored message whose answer broke off offers the retry on a row of its own', () => {
    const s = play(open, say('m1', 'help'), pulse('m1a'), userMessageStored({ id: 'm1' }), catchUpFailed({ error: 'Lost.' }));
    expect(s.unsent).toEqual([]);
    expect(s.messages.at(-1)).toMatchObject({ id: 'm1a', failed: true, failureCode: 'disconnect', isStreaming: false });
    expect(s).toMatchObject({ status: 'error', error: 'Lost.' });
  });

  it('leaving while a message is being checked leaves a retry, here and when coming back', () => {
    const checking = play(open, say('m1', 'help'), pulse('m1a'), read([u('s-1', 'old'), a('a-1')], false));
    expect(reducer(checking, resetChat()).unsent).toMatchObject([{ id: 'm1', state: 'unknown', verify: true }]);
    let s = reducer(checking, loadHistory({ sessionId: 's2', messages: [] }));
    s = reducer(s, loadHistory({ sessionId: 's1', messages: [u('s-1', 'old'), a('a-1')] }));
    expect(s.unsent).toMatchObject([{ id: 'm1', state: 'unknown', sessionId: 's1' }]);
  });

  it('messages of a conversation that is over come along to the next new one', () => {
    const over = play(
      open, say('m1'), messageNotSent({ id: 'm1', reason: 'x', needsNewChat: true }),
      say('m2'), messageNotSent({ id: 'm2', reason: 'x', needsNewChat: true }),
    );
    let s = reducer(over, resetChat());
    expect(s.unsent).toMatchObject([{ id: 'm1', sessionId: null, needsNewChat: false }, { id: 'm2', sessionId: null }]);
    s = play(open, loadHistory({ sessionId: 's2', messages: [] }));
    s = reducer(reducer(over, loadHistory({ sessionId: 's2', messages: [] })), resetChat());
    s = reducer(s, sessionCreated({ sessionId: 's3' }));
    expect(s.unsent.map((m) => m.sessionId)).toEqual(['s3', 's3']);
  });

  it('a stored message whose conversation is over is offered for a new one, and keeps its place', () => {
    const s = play(
      open, say('m1', 'help'), userMessageStored({ id: 'm1' }), pulse('m1a'), appendDelta({ id: 'm1a', delta: 'half' }),
      failAssistantMessage({ id: 'm1a', error: 'x' }), turnRerun({ userMessageId: 'm1' }), pulse('m1b'),
      offerInNewChat({ userMessageId: 'm1', reason: 'This conversation has ended.' }),
    );
    expect(s.messages.map((m) => m.id)).toEqual(['s-1', 'a-1', 'm1', 'm1a']);
    expect(s.unsent).toMatchObject([{ content: 'help', needsNewChat: true }]);
    expect(s).toMatchObject({ status: 'idle', streamingMessageId: null });
  });

  it('"New chat" keeps a message of a real conversation and discards one that had none', () => {
    const kept = play(open, say('m1'), messageNotSent({ id: 'm1', reason: null }), resetChat());
    expect(kept).toMatchObject({ sessionId: null, messages: [], unsent: [{ id: 'm1', sessionId: 's1' }] });
    const onItsWay = play(open, say('m1'), pulse('m1a'), resetChat());
    expect(onItsWay).toMatchObject({ sessionId: null, messages: [], status: 'idle', unsent: [{ id: 'm1', verify: true }] });
    const dropped = play(say('m1'), messageNotSent({ id: 'm1', reason: null }), resetChat());
    expect(dropped.unsent).toEqual([]);
  });
});

describe('the end of an answer', () => {
  const turn = [
    addUserMessage({ id: 'u', content: 'q', sentAt: 't' }),
    addPendingAssistantMessage({ id: 'a', sentAt: 't' }),
  ].reduce<AiChatState>(reducer, INITIAL);

  it('a failure with a reason is not replaced by "No reply."', () => {
    let s = reducer(turn, failAssistantMessage({ id: 'a', error: 'Monthly AI budget used up.', code: 'budget_exceeded' }));
    s = reducer(s, finishAssistantMessage({ id: 'a', failIfEmpty: { error: 'No reply. Tap to retry.' } }));
    expect(s.error).toBe('Monthly AI budget used up.');
    expect(s.messages.at(-1)).toMatchObject({ failed: true, failureCode: 'budget_exceeded' });
  });

  it('Stop before the first word leaves the question and no error', () => {
    const s = reducer(turn, finishAssistantMessage({ id: 'a', stopped: true, failIfEmpty: { error: 'No reply.' } }));
    expect(s.messages.map((m) => m.id)).toEqual(['u']);
    expect(s).toMatchObject({ status: 'idle', error: null, streamingMessageId: null });
  });

  it('Stop keeps what was written', () => {
    let s = reducer(turn, appendDelta({ id: 'a', delta: 'half' }));
    s = reducer(s, finishAssistantMessage({ id: 'a', stopped: true, failIfEmpty: { error: 'No reply.' } }));
    expect(s.messages.at(-1)).toMatchObject({ content: 'half', isStreaming: false });
    expect((s.messages.at(-1) as { failed?: boolean }).failed).toBeUndefined();
  });

  it('a second run clears the failure and keeps what the first one wrote', () => {
    let s = reducer(turn, appendDelta({ id: 'a', delta: 'half' }));
    s = reducer(s, failAssistantMessage({ id: 'a', error: 'x', code: 'timeout' }));
    s = reducer(s, turnRerun({ userMessageId: 'u' }));
    expect(s.messages).toMatchObject([{ id: 'u' }, { id: 'a', content: 'half' }]);
    expect((s.messages[1] as { failed?: boolean }).failed).toBeUndefined();
    const empty = reducer(reducer(turn, failAssistantMessage({ id: 'a', error: 'x' })), turnRerun({ userMessageId: 'u' }));
    expect(empty.messages.map((m) => m.id)).toEqual(['u']);
  });
});
