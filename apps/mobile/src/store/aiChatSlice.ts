import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

import {
  applyPlanEvent,
  applyPlanInput,
  applyPlanToolResult,
  planDecided,
  planGone,
  proposedPlan,
  type ChatPlan,
  type PlanDecision,
  type PlanStreamEvent,
} from '../screens/chat/planState';
import type { AiTurnModel } from '../screens/chat/modelPicker';
import { matchStored, waitingMessages } from '../screens/chat/turnState';

export type ChatStatus = 'idle' | 'creating-session' | 'streaming' | 'error';

export interface ToolEvent {
  toolUseId: string;
  toolName: string;
  state: 'started' | 'completed';
  output?: unknown;
  isError?: boolean;
  /**
   * Server-asserted approval handoff (#5107) — copied straight off the SSE
   * `tool_result` event, never derived from `output`, which the tool controls.
   * See `toolIndicatorLogic.toolRowStatus` for why the distinction matters.
   */
  handoff?: string;
  /**
   * The tool call's arguments, off the SSE `tool_use_start` event (#5170).
   * Lets the row read `input.action` to tell a read-only call (`list`,
   * `get`, …) apart from a mutation with the same leading verb — see
   * `aiToolLabel`. Only ever set once, at `tool_use_start`.
   */
  input?: Record<string, unknown>;
}

export type ChatMessage =
  | {
      id: string;
      role: 'user';
      content: string;
      sentAt: string;
      /** Sent, but nothing has shown yet that the server stored it. */
      unconfirmed?: boolean;
    }
  | {
      id: string;
      role: 'assistant';
      content: string;
      toolEvents: ToolEvent[];
      sentAt: string;
      isStreaming: boolean;
      failed?: boolean;
      /** Why it failed, as the server names it; decides what a retry does (`retryStep`). */
      failureCode?: string;
      /** The stored conversation before a second run whose fate is unknown (`retryStep`). */
      beforeRerun?: string;
      /**
       * The action plan this turn proposed (`propose_action_plan`, plan-first
       * approval modes). The tool call also stays in `toolEvents` so turn
       * completeness still sees it running while the server waits.
       */
      plan?: ChatPlan;
      /**
       * What actually answered this turn (`turn_model` SSE event, W05). After a
       * history reload only the LAST turn has one: the server persists just
       * `ai_sessions.last_turn_model`, not a per-message record.
       */
      turnModel?: AiTurnModel;
    };

/**
 * A message that did not go out. It is not part of the conversation (the
 * server has no such row), so reading the conversation again never removes it.
 */
export interface UnsentMessage {
  id: string;
  content: string;
  sentAt: string;
  /** The conversation it was written for; null when none could be started. */
  sessionId: string | null;
  /**
   * `checking`: the stored conversation is being read. `not_sent`: the server
   * does not have it. `unknown`: the server could not be asked.
   */
  state: 'checking' | 'not_sent' | 'unknown';
  reason: string | null;
  /** The connection broke, so it may have arrived after all: read before sending again. */
  verify: boolean;
  /** Stored user messages that are certainly older than this one. */
  seenUserRows: number;
  /** Its conversation takes no more messages: retry starts a new one. */
  needsNewChat: boolean;
}

export interface AiChatState {
  sessionId: string | null;
  messages: ChatMessage[];
  /** Messages that did not go out, for every conversation (see `UnsentMessage.sessionId`). */
  unsent: UnsentMessage[];
  // The id of the assistant message currently being streamed (if any).
  // Lets the UI render a streaming pulse on the right row without scanning.
  streamingMessageId: string | null;
  // Tracks the in-flight tool name for the mid-stream caption ("CHECKING FLEET").
  inFlightTool: { toolUseId: string; toolName: string; input?: Record<string, unknown> } | null;
  status: ChatStatus;
  error: string | null;
  /**
   * The open chat's org. A partner-scope token has no org of its own, so
   * org-keyed reads (the approval mode on `GET /ai/usage`) need this one.
   */
  sessionOrgId: string | null;
}

type AssistantMessage = Extract<ChatMessage, { role: 'assistant' }>;

/**
 * The rows of one live reply turn (#8888). A turn is several model messages
 * (text -> tool_use, the tool result, then the next message); the server
 * persists one assistant row per message, so the live stream keeps one row
 * per `message_start` too. The turn is addressed by its first row's id (what
 * HomeScreen holds), and its rows are that row plus the assistant rows after
 * it — a new turn always starts with a user row.
 */
function turnRows(state: AiChatState, turnId: string): AssistantMessage[] {
  const start = state.messages.findIndex((m) => m.id === turnId);
  const rows: AssistantMessage[] = [];
  for (let i = start; i >= 0 && i < state.messages.length; i++) {
    const m = state.messages[i];
    if (m.role !== 'assistant') break;
    rows.push(m);
  }
  return rows;
}

/** The row the turn is streaming into now: its newest. */
function liveRow(state: AiChatState, turnId: string): AssistantMessage | undefined {
  const rows = turnRows(state, turnId);
  return rows[rows.length - 1];
}

function rowIsEmpty(m: AssistantMessage): boolean {
  return !m.content && m.toolEvents.length === 0 && !m.plan;
}

/** Take a turn's rows (its user message and the answer after it) out of the conversation. */
function removeTurn(state: AiChatState, userMessageId: string): ChatMessage | undefined {
  const start = state.messages.findIndex((m) => m.id === userMessageId);
  if (start === -1) return undefined;
  let end = start + 1;
  while (end < state.messages.length && state.messages[end].role === 'assistant') end++;
  const removed = state.messages.splice(start, end - start);
  if (removed.some((m) => m.id === state.streamingMessageId)) state.streamingMessageId = null;
  return removed[0];
}

const confirmedCount = (messages: ChatMessage[]) =>
  messages.filter((m) => m.role === 'user' && !m.unconfirmed).length;

/** Put messages of a conversation that leaves the screen where they can be found and sent again. */
function settleUnsent(state: AiChatState) {
  if (state.sessionId === null) return;
  setAsideUnconfirmed(state, { state: 'unknown', reason: null });
  for (const m of state.unsent) {
    if (m.sessionId !== state.sessionId) continue;
    // The check ends with the conversation on screen; Retry does it again.
    if (m.state === 'checking') m.state = 'unknown';
    // History does not list a conversation that is over: its messages wait for the next new one.
    if (m.needsNewChat) {
      m.sessionId = null;
      m.needsNewChat = false;
    }
  }
}

/** Keep every message whose fate is unknown when its conversation leaves the screen or cannot be read. */
function setAsideUnconfirmed(state: AiChatState, next: Pick<UnsentMessage, 'state' | 'reason'>) {
  const seenUserRows = confirmedCount(state.messages);
  for (const m of state.messages.filter((row) => row.role === 'user' && row.unconfirmed)) {
    removeTurn(state, m.id);
    state.unsent.push({
      id: m.id, content: m.content, sentAt: m.sentAt, sessionId: state.sessionId, ...next,
      verify: state.sessionId !== null, seenUserRows, needsNewChat: false,
    });
  }
}

const initialState: AiChatState = {
  sessionId: null,
  messages: [],
  unsent: [],
  streamingMessageId: null,
  inFlightTool: null,
  status: 'idle',
  error: null,
  sessionOrgId: null,
};

const aiChatSlice = createSlice({
  name: 'aiChat',
  initialState,
  reducers: {
    sessionCreated(state, action: PayloadAction<{ sessionId: string; orgId?: string | null }>) {
      state.sessionId = action.payload.sessionId;
      state.sessionOrgId = action.payload.orgId ?? null;
      // Messages that waited for a conversation belong to this one now.
      for (const m of state.unsent) if (m.sessionId === null) m.sessionId = action.payload.sessionId;
    },
    addUserMessage(state, action: PayloadAction<{ id: string; content: string; sentAt: string }>) {
      state.messages.push({
        id: action.payload.id,
        role: 'user',
        content: action.payload.content,
        sentAt: action.payload.sentAt,
        unconfirmed: true,
      });
    },
    /** The server has this message: its stream opened. */
    userMessageStored(state, action: PayloadAction<{ id: string }>) {
      const msg = state.messages.find((m) => m.id === action.payload.id);
      if (msg?.role === 'user') delete msg.unconfirmed;
    },
    /** The server refused this message, or never saw it: it leaves the conversation and stays on screen as "Not sent". */
    messageNotSent(
      state,
      action: PayloadAction<{ id: string; reason: string | null; needsNewChat?: boolean }>,
    ) {
      const msg = removeTurn(state, action.payload.id);
      if (!msg) return;
      state.unsent.push({
        id: msg.id, content: msg.content, sentAt: msg.sentAt, sessionId: state.sessionId,
        state: 'not_sent', reason: action.payload.reason, verify: false, seenUserRows: 0,
        needsNewChat: action.payload.needsNewChat ?? false,
      });
      state.inFlightTool = null;
      state.status = 'idle';
      state.error = null;
    },
    /** A stored message whose conversation takes no second run: offer its text for a new one. */
    offerInNewChat(state, action: PayloadAction<{ userMessageId: string; reason: string }>) {
      const msg = state.messages.find((m) => m.id === action.payload.userMessageId);
      if (!msg) return;
      const rows = turnRows(state, state.messages[state.messages.indexOf(msg) + 1]?.id ?? '');
      for (const r of rows) r.isStreaming = false;
      const empty = new Set(rows.filter(rowIsEmpty).map((r) => r.id));
      state.messages = state.messages.filter((m) => !empty.has(m.id));
      state.unsent.push({
        id: `again-${msg.id}`, content: msg.content, sentAt: msg.sentAt, sessionId: state.sessionId,
        state: 'not_sent', reason: action.payload.reason, verify: false, seenUserRows: 0, needsNewChat: true,
      });
      state.streamingMessageId = null;
      state.inFlightTool = null;
      state.status = 'idle';
      state.error = null;
    },
    unsentChanged(state, action: PayloadAction<{ id: string; state: UnsentMessage['state']; reason: string | null }>) {
      const msg = state.unsent.find((m) => m.id === action.payload.id);
      if (!msg) return;
      msg.state = action.payload.state;
      msg.reason = action.payload.reason;
    },
    unsentRemoved(state, action: PayloadAction<{ id: string }>) {
      state.unsent = state.unsent.filter((m) => m.id !== action.payload.id);
    },
    /** A stored message runs again: its failed answer stops offering a retry. */
    turnRerun(state, action: PayloadAction<{ userMessageId: string }>) {
      const start = state.messages.findIndex((m) => m.id === action.payload.userMessageId);
      if (start === -1) return;
      const rows = turnRows(state, state.messages[start + 1]?.id ?? '');
      for (const r of rows) {
        delete r.failed;
        delete r.failureCode;
        delete r.beforeRerun;
      }
      const empty = new Set(rows.filter(rowIsEmpty).map((r) => r.id));
      if (empty.size > 0) state.messages = state.messages.filter((m) => !empty.has(m.id));
    },
    addPendingAssistantMessage(state, action: PayloadAction<{ id: string; sentAt: string }>) {
      state.messages.push({
        id: action.payload.id,
        role: 'assistant',
        content: '',
        toolEvents: [],
        sentAt: action.payload.sentAt,
        isStreaming: true,
      });
      state.streamingMessageId = action.payload.id;
      state.status = 'streaming';
      state.error = null;
    },
    /**
     * SSE `message_start`: the turn's next model message begins, so it gets
     * its own row — the same row a history reload builds from the server's
     * per-message `ai_messages` row. Text from two messages therefore never
     * runs together, and lands on the same side of a tool or plan card live
     * as it does after a reload (#8888). A message that starts before the
     * turn has produced anything reuses the pending row.
     */
    assistantMessageStarted(state, action: PayloadAction<{ turnId: string; sentAt: string }>) {
      const rows = turnRows(state, action.payload.turnId);
      const current = rows[rows.length - 1];
      if (!current || rowIsEmpty(current)) return;
      current.isStreaming = false;
      const id = `${action.payload.turnId}-${rows.length}`;
      state.messages.push({
        id,
        role: 'assistant',
        content: '',
        toolEvents: [],
        sentAt: action.payload.sentAt,
        isStreaming: true,
      });
      if (state.streamingMessageId && rows.some((r) => r.id === state.streamingMessageId)) {
        state.streamingMessageId = id;
      }
    },
    appendDelta(state, action: PayloadAction<{ id: string; delta: string }>) {
      const msg = liveRow(state, action.payload.id);
      if (msg) msg.content += action.payload.delta;
    },
    setInFlightTool(
      state,
      action: PayloadAction<{ toolUseId: string; toolName: string; input?: Record<string, unknown> } | null>,
    ) {
      state.inFlightTool = action.payload;
    },
    appendToolEvent(state, action: PayloadAction<{ messageId: string; event: ToolEvent }>) {
      // A result belongs on the row holding its call, even if a later message
      // of the turn has already started.
      const rows = turnRows(state, action.payload.messageId);
      const msg = rows.find((r) => r.toolEvents.some((t) => t.toolUseId === action.payload.event.toolUseId))
        ?? rows[rows.length - 1];
      if (msg) {
        const existing = msg.toolEvents.find((t) => t.toolUseId === action.payload.event.toolUseId);
        if (existing) {
          existing.state = action.payload.event.state;
          if (action.payload.event.output !== undefined) existing.output = action.payload.event.output;
          if (action.payload.event.isError !== undefined) existing.isError = action.payload.event.isError;
          if (action.payload.event.handoff !== undefined) existing.handoff = action.payload.event.handoff;
          if (action.payload.event.input !== undefined) existing.input = action.payload.event.input;
        } else {
          msg.toolEvents.push(action.payload.event);
        }
        if (
          action.payload.event.state === 'completed'
          && msg.plan
          && msg.plan.toolUseId === action.payload.event.toolUseId
        ) {
          msg.plan = applyPlanToolResult(msg.plan, action.payload.event.output);
        }
      }
    },
    /** A `propose_action_plan` call started on this message (live `tool_use_start`). */
    planProposed(state, action: PayloadAction<{ messageId: string; toolUseId: string }>) {
      const msg = liveRow(state, action.payload.messageId);
      if (msg) {
        msg.plan = proposedPlan(action.payload.toolUseId, undefined);
      }
    },
    /** Live `tool_use_input` for the plan tool call: brings the plan title. */
    planInput(state, action: PayloadAction<{ messageId: string; toolUseId: string; input: unknown }>) {
      const msg = turnRows(state, action.payload.messageId).find((r) => r.plan?.toolUseId === action.payload.toolUseId);
      if (msg) {
        msg.plan = applyPlanInput(msg.plan, action.payload.toolUseId, action.payload.input);
      }
    },
    /**
     * A `plan_*` SSE event. `plan_approval_required` lands on the streaming
     * message; step/complete events follow the plan by id wherever it is.
     */
    planStreamEvent(state, action: PayloadAction<{ messageId: string; event: PlanStreamEvent }>) {
      const { event } = action.payload;
      const msg = event.type === 'plan_approval_required'
        // The turn's row that proposed the plan (the newest row with one).
        ? (turnRows(state, action.payload.messageId).filter((r) => r.plan).pop()
          ?? liveRow(state, action.payload.messageId))
        : state.messages.find((m) => m.role === 'assistant' && m.plan?.planId === event.planId);
      if (msg && msg.role === 'assistant') {
        msg.plan = applyPlanEvent(msg.plan, event);
      }
    },
    /** The server accepted the user's approve/reject. */
    planDecision(state, action: PayloadAction<{ messageId: string; decision: PlanDecision }>) {
      const msg = state.messages.find((m) => m.id === action.payload.messageId);
      if (msg && msg.role === 'assistant' && msg.plan) {
        msg.plan = planDecided(msg.plan, action.payload.decision);
      }
    },
    /** The server no longer holds this plan open (timed out, aborted, decided elsewhere). */
    planNoLongerPending(state, action: PayloadAction<{ messageId: string }>) {
      const msg = state.messages.find((m) => m.id === action.payload.messageId);
      if (msg && msg.role === 'assistant' && msg.plan) {
        msg.plan = planGone(msg.plan);
      }
    },
    finishAssistantMessage(
      state,
      action: PayloadAction<{ id: string; failIfEmpty?: { error: string }; stopped?: boolean }>,
    ) {
      let rows = turnRows(state, action.payload.id);
      const turnIds = new Set([action.payload.id, ...rows.map((r) => r.id)]);
      // A last message that produced nothing leaves no row, as in history —
      // unless the stream failed on it: that row carries the retry.
      const trailing = rows[rows.length - 1];
      if (rows.length > 1 && rowIsEmpty(trailing) && !trailing.failed) {
        state.messages = state.messages.filter((m) => m.id !== trailing.id);
        rows = rows.slice(0, -1);
        if (trailing.turnModel) rows[rows.length - 1].turnModel = trailing.turnModel;
      }
      const msg = rows[rows.length - 1];
      if (msg) {
        for (const r of rows) r.isStreaming = false;
        const empty = rows.every((r) => !r.content && r.toolEvents.length === 0);
        // A failure that already has its reason keeps it.
        const failed = rows.some((r) => r.failed);
        if (empty && !failed && action.payload.stopped) {
          // Stopped before the first word: there is no answer to show.
          state.messages = state.messages.filter((m) => m.id !== msg.id);
          state.status = 'idle';
        } else if (empty && !failed && action.payload.failIfEmpty) {
          msg.failed = true;
          msg.failureCode = 'no_reply';
          state.status = 'error';
          state.error = action.payload.failIfEmpty.error;
        } else if (state.status !== 'error') {
          state.status = 'idle';
        }
      }
      if (state.streamingMessageId && turnIds.has(state.streamingMessageId)) {
        state.streamingMessageId = null;
      }
      state.inFlightTool = null;
    },
    failAssistantMessage(
      state,
      action: PayloadAction<{ id: string; error: string; code?: string; beforeRerun?: string }>,
    ) {
      const rows = turnRows(state, action.payload.id);
      for (const r of rows) r.isStreaming = false;
      const msg = rows[rows.length - 1];
      if (msg) {
        msg.failed = true;
        msg.failureCode = action.payload.code;
        msg.beforeRerun = action.payload.beforeRerun;
      }
      if (
        state.streamingMessageId
        && (state.streamingMessageId === action.payload.id || rows.some((r) => r.id === state.streamingMessageId))
      ) {
        state.streamingMessageId = null;
      }
      state.inFlightTool = null;
      state.status = 'error';
      state.error = action.payload.error;
    },
    setTurnModel(state, action: PayloadAction<{ messageId: string; turnModel: AiTurnModel }>) {
      // On the turn's last row, where a history reload puts it.
      const msg = liveRow(state, action.payload.messageId);
      if (msg) msg.turnModel = action.payload.turnModel;
    },
    setStatus(state, action: PayloadAction<ChatStatus>) {
      state.status = action.payload;
    },
    setError(state, action: PayloadAction<string | null>) {
      state.error = action.payload;
      if (action.payload) state.status = 'error';
    },
    clearError(state) {
      state.error = null;
      if (state.status === 'error') state.status = 'idle';
    },
    resetChat(state) {
      // "New chat" on a chat that never started discards what it holds; text
      // written for a real conversation waits there.
      settleUnsent(state);
      Object.assign(state, {
        ...initialState,
        unsent: state.sessionId === null ? state.unsent.filter((m) => m.sessionId !== null) : state.unsent,
      });
    },
    loadHistory(
      state,
      action: PayloadAction<{ sessionId: string; messages: ChatMessage[]; orgId?: string | null }>,
    ) {
      settleUnsent(state);
      setAsideUnconfirmed(state, { state: 'not_sent', reason: null });
      // A message that did arrive in the meantime is part of this conversation now.
      const stored = matchStored([], waitingMessages({ ...state, messages: [] }, action.payload.sessionId), action.payload.messages);
      state.unsent = state.unsent.filter((m) => !stored.has(m.id));
      state.sessionId = action.payload.sessionId;
      state.sessionOrgId = action.payload.orgId ?? null;
      state.messages = action.payload.messages;
      state.streamingMessageId = null;
      state.inFlightTool = null;
      state.status = 'idle';
      state.error = null;
    },
    /**
     * Replace the transcript with the server's persisted rows for a turn whose
     * live stream was lost (app suspended, socket dropped during an approval).
     * The server keeps running the turn and writing rows regardless, so this
     * is the phone catching up. `complete: false` keeps the streaming pulse
     * and the RUNNING caption on the last assistant row so the UI reads as
     * "still working" rather than "silently finished with a stub".
     *
     * A message the server does not have is never dropped: it moves to
     * `unsent`, as `checking` until `complete`, then as `not_sent`.
     */
    reconcileHistory(
      state,
      action: PayloadAction<{ sessionId: string; messages: ChatMessage[]; complete: boolean; orgId?: string | null }>,
    ) {
      // Same chat: an absent org keeps the one already known.
      if (action.payload.orgId) state.sessionOrgId = action.payload.orgId;
      const { sessionId, messages, complete } = action.payload;
      if (state.sessionId === sessionId) {
        const stored = matchStored(state.messages, waitingMessages(state, sessionId), messages);
        for (const m of state.messages) if (m.role === 'user' && stored.has(m.id)) delete m.unconfirmed;
        state.unsent = state.unsent.filter((m) => !stored.has(m.id));
        setAsideUnconfirmed(state, { state: 'checking', reason: null });
        const seenUserRows = confirmedCount(messages);
        for (const m of state.unsent) {
          if (m.sessionId !== sessionId || m.state !== 'checking') continue;
          m.seenUserRows = seenUserRows;
          if (complete) m.state = 'not_sent';
        }
      }
      state.sessionId = sessionId;
      state.messages = messages;
      state.error = null;
      const last = state.messages[state.messages.length - 1];
      // While a message is being checked, the last answer is an older one.
      const checking = state.unsent.some((m) => m.sessionId === sessionId && m.state === 'checking');
      if (complete || checking || !last) {
        state.streamingMessageId = null;
        state.inFlightTool = null;
        state.status = complete ? 'idle' : 'streaming';
        return;
      }
      if (last.role !== 'assistant') {
        // Stored, no answer yet: the pulse shows the work, and a later failure
        // has a row that offers the retry.
        const id = `pending-${last.id}`;
        state.messages = [
          ...messages,
          { id, role: 'assistant', content: '', toolEvents: [], sentAt: last.sentAt, isStreaming: true },
        ];
        state.streamingMessageId = id;
        state.inFlightTool = null;
        state.status = 'streaming';
        return;
      }
      last.isStreaming = true;
      state.streamingMessageId = last.id;
      const running = last.toolEvents.find((t) => t.state === 'started');
      state.inFlightTool = running
        ? { toolUseId: running.toolUseId, toolName: running.toolName, input: running.input }
        : null;
      state.status = 'streaming';
    },
    /**
     * The stored conversation could not be read, or stayed unfinished. A
     * message that may not have arrived is offered again as such; an answer
     * that broke off offers its retry.
     */
    catchUpFailed(state, action: PayloadAction<{ error: string; code?: string; beforeRerun?: string }>) {
      const { error, code = 'disconnect', beforeRerun } = action.payload;
      const before = state.unsent.length;
      setAsideUnconfirmed(state, { state: 'unknown', reason: 'The server cannot be reached.' });
      let waiting = state.unsent.length > before;
      for (const m of state.unsent) {
        if (m.sessionId !== state.sessionId || m.state !== 'checking') continue;
        m.state = 'unknown';
        m.reason = 'The server cannot be reached.';
        waiting = true;
      }
      state.streamingMessageId = null;
      state.inFlightTool = null;
      for (const m of state.messages) if (m.role === 'assistant') m.isStreaming = false;
      if (waiting) {
        state.status = 'idle';
        state.error = null;
        return;
      }
      const last = state.messages[state.messages.length - 1];
      if (last?.role === 'assistant') {
        last.failed = true;
        last.failureCode = code;
        last.beforeRerun = beforeRerun;
      } else if (last) {
        state.messages.push({
          id: `failed-${last.id}`, role: 'assistant', content: '', toolEvents: [], sentAt: last.sentAt,
          isStreaming: false, failed: true, failureCode: code, beforeRerun,
        });
      }
      state.status = 'error';
      state.error = error;
    },
  },
});

export const {
  sessionCreated,
  addUserMessage,
  userMessageStored,
  messageNotSent,
  unsentChanged,
  unsentRemoved,
  turnRerun,
  addPendingAssistantMessage,
  assistantMessageStarted,
  appendDelta,
  setInFlightTool,
  appendToolEvent,
  planProposed,
  planInput,
  planStreamEvent,
  planDecision,
  planNoLongerPending,
  finishAssistantMessage,
  failAssistantMessage,
  setTurnModel,
  offerInNewChat,
  setStatus,
  setError,
  clearError,
  resetChat,
  loadHistory,
  reconcileHistory,
  catchUpFailed,
} = aiChatSlice.actions;

export default aiChatSlice.reducer;
