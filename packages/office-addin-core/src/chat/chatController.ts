/**
 * Framework-free chat state machine (D6): owns the thread, streaming buffer,
 * banners, composer draft, and tool routing. React renders snapshots via
 * subscribe()/getState() (useSyncExternalStore). The session is created
 * lazily on the first send; the SSE stream opens in the same step.
 */
import {
  ApiError,
  createSession,
  flagSession,
  getSession,
  isChatGone,
  listSessions,
  postToolResult,
  sendMessage,
  stopSession,
  streamEvents,
  type StreamCallbacks,
  type StreamHandle,
} from '../api/client';
import { ApprovalStore } from '../approval/approvalStore';
import { sessionOwner } from '../auth/session';
import {
  CHAT_ENDED,
  errorSentence,
  isBareCode,
  isChatEnded,
  isSignInError,
  isReconnecting,
  isSignInLost,
  isTooLong,
  MAX_QUESTION_LENGTH,
  SIGN_IN_AGAIN,
  TOO_LONG,
  withLocalTimes,
} from './chatErrors';
import { ResultSender } from './resultSender';
import { isAnotherItem, noteSent, type SentContext } from './sentContext';
import { answeredToolIds, HISTORY_LIMIT, isUnsent, markUnanswered, stillUnsent, threadFromHistory, turnOf } from './threadHistory';
import type { HostAdapter } from '../host/types';
import type {
  ClientAiStreamEvent,
  ClientHost,
  CreateSessionBody,
  SendMessageAccepted,
  SendMessageBody,
  SessionCreated,
  SessionHistory,
  SessionListItem,
  SessionStopped,
  ToolCompletedStatus,
  ToolExecutor,
  ToolResultBody,
  TurnUsage,
  WorkbookContext,
  WorkbookContextKind,
  WriteApproval,
} from '../api/types';

/** One tool_request event off the SSE stream (host-neutral discriminant). */
type ToolRequest = Extract<ClientAiStreamEvent, { type: 'tool_request' }>;

/**
 * Max time the first send() waits for the SSE stream to confirm open before
 * sending anyway. The server's eager ping normally arrives in well under this;
 * the cap only guards against a missing/slow open signal hanging the message.
 */
const STREAM_OPEN_TIMEOUT_MS = 2000;

/**
 * Max time a question waits for the document, and for its name, to be read. Office can hold a read
 * back for as long as it likes (a cell in edit mode, an open window).
 */
const CAPTURE_LIMIT_MS = 10_000;

/**
 * After a lost connection, when neither the history nor a new event says whether
 * Breeze still works on the answer: the pauses before the history is read again,
 * after about 3, 10 and 30 seconds. Then Send comes back. Too early does no harm:
 * Breeze refuses a second question while it answers the first.
 */
const LOOK_AGAIN_MS = [3_000, 7_000, 20_000];

/**
 * The history says that an answer runs, and no event of it comes: look again. Breeze can say so for
 * a moment after the end of an answer, and nothing else would end that one here.
 */
const STILL_RUNNING_MS = 30_000;

/** Max time for reading the history; a half-open connection would else hold Send for minutes. */
const HISTORY_TIMEOUT_MS = 15_000;

/** Breeze waits up to 10 seconds for the assistant before it answers a Stop. */
const STOP_TIMEOUT_MS = 20_000;

const NOT_STOPPED = 'The answer could not be stopped. Try again.';
const NO_STOP_HERE = 'Stopping an answer is not available yet. This answer goes on.';
const WAS_STOPPED = 'Answer stopped';

const NOT_IN_TIME = 'This change was not applied in time. Ask again if you still want it.';
const CLOSED_BY_BREEZE = 'This change was not applied: Breeze no longer waits for it.';

/** What is true when the result of an action did not reach Breeze. */
const NOT_TOLD: Record<ToolResultBody['status'], string> = {
  success: 'The change is in your document. Breeze was not told.',
  rejected: 'Nothing was changed. Breeze was not told that you rejected the change.',
  error: 'Breeze could not be reached.',
};
const READ_NOT_TOLD = 'Breeze could not be reached.';

/** Whether Breeze may have taken the question although sending it failed: only the confirmation was lost. */
function mayHaveArrived(err: unknown): boolean {
  if (isSignInError(err)) return false;
  if (!(err instanceof ApiError)) return true;
  // Without a code of Breeze (`http_504`) it was a proxy that answered.
  return err.status === 408 || (err.status >= 500 && err.code.startsWith('http_'));
}

/**
 * What the pane says about a request that did not go through. Nothing when the sign-in ended or the
 * access is gone: the sign-in or blocked screen lies over the pane, and a banner would outlive it.
 */
function bannerOf(err: unknown): ChatState['banner'] {
  if (isReconnecting(err)) return { kind: 'notice', text: errorSentence(err) };
  return isSignInLost(err) ? null : { kind: 'error', text: errorSentence(err) };
}

/** Rejects when `promise` takes longer, as fetch does for a lost connection. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new TypeError('timeout')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Host-neutral tool runner: invokes one executor from the host's tool layer and
 * never throws — executor failures collapse to { status: 'error' } so the model
 * can react. Mirrors the Excel dispatcher's executeTool, but bound to whatever
 * tool layer the injected host supplies (no static Excel import).
 */
async function runTool(
  toolName: string,
  input: Record<string, unknown>,
  executors: Record<string, ToolExecutor>,
): Promise<{ status: 'success' | 'error'; output: unknown }> {
  const executor = executors[toolName];
  if (!executor) return { status: 'error', output: { error: `Unknown tool: ${toolName}` } };
  try {
    return { status: 'success', output: await executor(input) };
  } catch (err) {
    return { status: 'error', output: { error: err instanceof Error ? err.message : String(err) } };
  }
}

export type ChatApi = {
  createSession: (body?: CreateSessionBody) => Promise<SessionCreated>;
  /** Resolves with the 202 body; test doubles may resolve undefined. */
  sendMessage: (sessionId: string, body: SendMessageBody) => Promise<SendMessageAccepted | void>;
  postToolResult: (sessionId: string, result: ToolResultBody) => Promise<void>;
  streamEvents: (sessionId: string, callbacks: StreamCallbacks) => StreamHandle;
  getSession: (sessionId: string) => Promise<SessionHistory>;
  listSessions: (host?: ClientHost) => Promise<SessionListItem[]>;
  flagSession: (sessionId: string, reason?: string) => Promise<void>;
  stopSession: (sessionId: string, which?: { turnId?: string; signal?: AbortSignal }) => Promise<SessionStopped>;
};

const realApi: ChatApi = {
  createSession,
  sendMessage,
  postToolResult,
  streamEvents,
  getSession,
  listSessions,
  flagSession,
  stopSession,
};

export type ThreadMessage =
  | {
      kind: 'user';
      id: number;
      text: string;
      /** What went with it; absent while the document is read, or when the history does not say. */
      sent?: SentContext;
      /**
       * Absent: it was sent. 'failed': it was not. 'unanswered': it was sent, the
       * connection broke, and Breeze did not say what became of the answer.
       */
      delivery?: 'sending' | 'failed' | 'unanswered';
      /** It was not sent and cannot be: the person has to shorten it. */
      tooLong?: boolean;
    }
  | { kind: 'assistant'; id: number; text: string }
  | {
      kind: 'tool';
      id: number;
      toolUseId: string | null;
      toolName: string;
      /**
       * From the history also 'open' (no result yet) and 'unknown' (Breeze does not
       * know, or an older one does not say, how it ended).
       */
      status: ToolCompletedStatus | 'open' | 'unknown';
      redactions: number;
      blockReason: string | null;
    };

type Question = Extract<ThreadMessage, { kind: 'user' }>;

export type ChatState = {
  thread: ThreadMessage[];
  streamingText: string;
  busy: boolean;
  /**
   * After a lost connection: 'unsure' while nothing says whether the answer is
   * still being written (the pane offers "Ask again"), 'asking' while it asks.
   */
  waiting: 'unsure' | 'asking' | null;
  /** An answer is known to run, so Stop can be pressed. Never true when nothing is under way. */
  canStop: boolean;
  /** Stop was pressed and Breeze has not answered it yet: `busy` holds until then. */
  stopping: boolean;
  /** Said once by a screen reader when a stopped answer has ended; '' else. */
  announcement: string;
  /** Breeze does not keep this chat any more: only a new chat goes on. */
  ended: boolean;
  /** Changes when the thread becomes another one (new chat, chat opened from the history). */
  threadKey: number;
  /** 'notice': something the user should know that is not a failure (a change not applied, a policy change). */
  banner: { kind: 'error' | 'blocked' | 'notice'; text: string } | null;
  draft: string;
  contextKind: WorkbookContextKind;
  usage: TurnUsage | null;
  /**
   * Org write-approval policy as the server last reported it (session create,
   * history, each turn's start, each tool request; 'ask' until the session is
   * created). The pane enforces it and only shows the Auto/Ask toggle when
   * this is 'allow_auto'.
   */
  writeApproval: WriteApproval;
  /** Mirror of approvals.isAutoApply() for the toggle UI. */
  autoApply: boolean;
  /** True once the end user has flagged this conversation (Feature 2). */
  flagged: boolean;
};

export type ChatControllerDeps = {
  api?: ChatApi;
  /**
   * The concrete host. REQUIRED — the controller is host-neutral and routes all
   * capture/preview/tool execution through this adapter. The composition root
   * (ChatPane) injects the Excel adapter; tests inject a fake.
   */
  host: HostAdapter;
  /**
   * Which Office host this pane runs inside (distinct from the `host` adapter
   * above — this is the wire discriminant, not the object-model seam). Threaded
   * to the server on createSession/listSessions so it serves the matching tool
   * registry + system prompt. Defaults to 'excel' for back-compat: without it
   * the server defaults to 'excel' too, so an unthreaded pane would silently get
   * Excel tools.
   */
  clientHost?: ClientHost;
  /**
   * Direct overrides for the context-capture seams. Take precedence over the
   * host adapter so existing tests that inject these keep working; production
   * leaves them unset and the host adapter supplies them.
   */
  captureContext?: (kind: WorkbookContextKind) => Promise<WorkbookContext | undefined>;
  captureName?: () => Promise<string | undefined>;
};

export class ChatController {
  readonly approvals: ApprovalStore;
  private state: ChatState = {
    thread: [],
    streamingText: '',
    busy: false,
    waiting: null,
    canStop: false,
    stopping: false,
    announcement: '',
    ended: false,
    threadKey: 0,
    banner: null,
    draft: '',
    contextKind: 'selection',
    usage: null,
    writeApproval: 'ask',
    autoApply: false,
    flagged: false,
  };
  private listeners = new Set<() => void>();
  private sessionId: string | null = null;
  private stream: StreamHandle | null = null;
  // Resolves when the current stream is confirmed open (server subscriber
  // registered). The first send() awaits this so the opening turn never streams
  // before anyone is listening. Re-armed by every openStream().
  private streamReady: Promise<void> = Promise.resolve();
  private nextId = 1;
  /**
   * Number of the chat in the pane. Everything that waits notes it first; what
   * comes back under an older number is dropped.
   */
  private chat = 0;
  /** A question is on its way; whether the turn already ended meanwhile. */
  private sending = false;
  private endedWhileSending = false;
  /** Raised by every question and event, so that a history read before it is not taken for newer. */
  private epoch = 0;
  /**
   * Events may have been missed: read the history once the answer is complete. Also when the
   * history had the whole answer already: the rest of it may still wait in the stream.
   */
  private missed = false;
  /** The chat whose answer is over and whose history is being read for it (see endTurnAfterGap). */
  private endingChat: number | null = null;
  /** Questions marked "Not sent" that may have arrived (only the confirmation was lost). */
  private maybeSent = new Set<number>();
  /** Why the history could not be read the last time. */
  private historyError: unknown = null;
  private lookAgainTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Stop in the answer that runs. 'pressed': whatever else it asks for is not done.
   * 'confirmed': Breeze ends it. 'refused': this Breeze cannot stop an answer.
   */
  private stopped: 'no' | 'pressed' | 'confirmed' | 'refused' = 'no';
  /** What Breeze calls the answer that runs; undefined when it did not say. */
  private turnId: string | undefined;
  /** The answer ended while Stop was on its way. */
  private endedWhileStopping = false;
  /** What the answer that runs has asked for, and what it asked for after Stop was pressed. */
  private asked = new Set<string>();
  private heldRequests: ToolRequest[] = [];
  /** Actions of answers that were stopped: Breeze does not take their results, and that is no news. */
  private ofStoppedAnswer = new Set<string>();
  private results: ResultSender;
  private api: ChatApi;
  private host: HostAdapter;
  private clientHost: ClientHost;
  private capture: (kind: WorkbookContextKind) => Promise<WorkbookContext | undefined>;
  private captureName: () => Promise<string | undefined>;

  constructor(deps: ChatControllerDeps) {
    this.api = deps.api ?? realApi;
    this.host = deps.host;
    this.clientHost = deps.clientHost ?? 'excel';
    this.capture = deps.captureContext ?? this.host.captureContext;
    this.captureName = deps.captureName ?? this.host.captureName;
    const host = this.host;
    this.results = new ResultSender({
      post: (sessionId, result) => this.api.postToolResult(sessionId, result),
      onFailed: (result, willRetry) => this.showNotTold(result, willRetry),
      onArrived: ({ toolUseId }) => this.clearNotTold(toolUseId),
      onNoLongerWanted: (result) => this.resultCameTooLate(result),
    });
    this.approvals = new ApprovalStore({
      postToolResult: async (result) => {
        if (!this.sessionId) throw new Error('No active session for tool result');
        await this.api.postToolResult(this.sessionId, result);
      },
      buildPreview: host.buildPreview,
      // Bind execution to the host's tool layer so apply/auto-apply/revert use
      // the same executors as the dispatcher.
      execute: (toolName, input) => runTool(toolName, input, host.toolExecutors),
      // A failed Apply/Reject/auto-apply post must NOT vanish: say what is
      // true and send the result again, instead of letting the model's parked
      // turn hang until the bridge timeout.
      reportPostError: (err, result) => {
        if (this.sessionId) this.results.failed(err, this.sessionId, result);
      },
      onExpired: () => {
        this.update({ banner: { kind: 'notice', text: NOT_IN_TIME } });
        // Breeze did not say so itself: its turn may be gone, and nothing else would end it here.
        if (this.state.busy && !this.sending) void this.settle();
      },
      onTargetMoved: (reason) =>
        this.update({ banner: { kind: 'notice', text: `Change not applied. ${reason}` } }),
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(): ChatState {
    return this.state;
  }

  private update(patch: Partial<ChatState>): void {
    const next = { ...this.state, ...patch };
    if (next.stopping && !next.busy) {
      // The answer ended before Breeze answered Stop: Send waits for both.
      this.endedWhileStopping = true;
      next.busy = true;
    }
    if (!next.busy || next.waiting) next.canStop = false;
    if (next.busy) next.announcement = '';
    else if (this.state.busy) {
      if (this.stopped === 'confirmed') next.announcement = WAS_STOPPED;
      // There is nothing left to stop.
      if (next.banner && [NOT_STOPPED, NO_STOP_HERE].includes(next.banner.text)) next.banner = null;
      this.forgetStop();
    }
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }

  /** The next answer starts without the Stop of this one. */
  private forgetStop(): void {
    this.stopped = 'no';
    this.turnId = undefined;
    this.endedWhileStopping = false;
    this.asked.clear();
    this.heldRequests = [];
  }

  /**
   * "Stop answer". The open cards go before Breeze is asked, and nothing else that the answer
   * asks for is done. A change that is being made already stays. The answer itself ends as every
   * answer does, by `turn_complete`.
   */
  async stop(): Promise<void> {
    const { sessionId, chat } = this;
    if (!sessionId || !this.state.canStop || this.state.stopping) return;
    this.stopped = 'pressed';
    for (const id of this.asked) this.ofStoppedAnswer.add(id);
    const withdrawn = this.approvals.getOpen();
    this.approvals.withdrawAll();
    this.update({ stopping: true, ...(this.state.banner?.text === NOT_STOPPED ? { banner: null } : {}) });
    let outcome: SessionStopped | null = null;
    let failure: unknown;
    const request = new AbortController();
    try {
      outcome = await within(STOP_TIMEOUT_MS, this.api.stopSession(sessionId, {
        ...(this.turnId ? { turnId: this.turnId } : {}),
        signal: request.signal,
      }));
    } catch (err) {
      failure = err;
      request.abort(); // given up: it must not arrive later and stop the next answer
    }
    if (chat !== this.chat) return;
    if (outcome?.stopped) this.stopped = 'confirmed';
    if (this.endedWhileStopping) {
      this.update({ stopping: false, busy: false });
      return;
    }
    this.update({ stopping: false });
    if (outcome) {
      if (outcome.stopped) this.watchAnswer();
      else {
        await this.settle();
        // Another answer runs than the one that was meant.
        if (chat === this.chat && this.state.canStop) this.update({ banner: { kind: 'error', text: NOT_STOPPED } });
      }
      return;
    }
    this.watchAnswer();
    if (failure instanceof ApiError && failure.status === 404) {
      this.goOnWithoutStop(sessionId, withdrawn);
      return;
    }
    // A lost sign-in has a screen of its own.
    if (!isSignInLost(failure)) this.update({ banner: { kind: 'error', text: NOT_STOPPED } });
  }

  /** This Breeze cannot stop an answer. It still waits for what was not done meanwhile. */
  private goOnWithoutStop(sessionId: string, withdrawn: string[]): void {
    this.stopped = 'refused';
    this.update({ canStop: false, banner: { kind: 'notice', text: NO_STOP_HERE } });
    for (const toolUseId of withdrawn)
      void this.results.send(sessionId, {
        toolUseId,
        status: 'rejected',
        output: { reason: 'The user pressed Stop. Nothing was changed.' },
      });
    const held = this.heldRequests;
    this.heldRequests = [];
    for (const request of held) void this.handleToolRequest(request);
  }

  setDraft(text: string): void {
    this.update({ draft: text });
  }

  /** Template picker → composer (spec §10: templates land in the input, not auto-sent). */
  insertTemplate(body: string): void {
    this.update({ draft: this.state.draft ? `${this.state.draft}\n\n${body}` : body });
  }

  setContextKind(kind: WorkbookContextKind): void {
    this.update({ contextKind: kind });
  }

  dismissBanner(): void {
    this.update({ banner: null });
  }

  /**
   * Auto/Ask toggle (Feature 1). Hard-gated on the org policy: a request to
   * enable auto-apply is IGNORED unless writeApproval === 'allow_auto'. The
   * approval is a control in this pane: the server owns the setting and tells
   * the pane the policy, but it does not refuse a write the pane applied
   * without a card. This gate, and applyWriteApproval below, are what keep
   * Auto off under Ask.
   */
  setAutoApply(value: boolean): void {
    const allowed = value && this.state.writeApproval === 'allow_auto';
    const next = value ? allowed : false;
    this.approvals.setAutoApply(next);
    this.update({ autoApply: this.approvals.isAutoApply() });
  }

  /**
   * Adopt the write policy the server reported: at session create, resume,
   * reconnect, each turn's start and each tool request. Any policy other than
   * 'allow_auto' switches Auto-apply off (and the store does not run a write
   * it accepted under Auto that has not run yet), so an Auto choice never
   * outlives a change to Ask. The user is told once, when Auto goes off.
   */
  private applyWriteApproval(writeApproval: WriteApproval): void {
    const wasAuto = this.approvals.isAutoApply();
    if (writeApproval !== 'allow_auto') this.approvals.setAutoApply(false);
    const autoApply = this.approvals.isAutoApply();
    this.update({
      writeApproval,
      autoApply,
      ...(wasAuto && !autoApply
        ? {
            banner: {
              kind: 'notice' as const,
              text: 'Your organization now asks you to approve each change. Auto-apply is off.',
            },
          }
        : {}),
    });
  }

  /**
   * Flag this conversation for the MSP admin to review (Feature 2). No-op
   * before a session exists (nothing to flag). On success sets flagged=true so
   * the action can render as done; on failure surfaces an error banner and
   * leaves flagged false so the user can retry.
   */
  async flagConversation(reason?: string): Promise<void> {
    if (!this.sessionId) return;
    const chat = this.chat;
    try {
      await this.api.flagSession(this.sessionId, reason);
      if (chat === this.chat) this.update({ flagged: true });
    } catch (err) {
      if (chat === this.chat) this.update({ banner: bannerOf(err) });
    }
  }

  /**
   * The session of this chat; null when the pane moved to another chat meanwhile.
   * `owner`: who asked. A conversation is never started as anybody else.
   */
  private async ensureSession(chat: number, owner: string | null): Promise<string | null> {
    if (this.sessionId) {
      // The stream is gone after a sign-in that ended; without one no answer would show.
      if (!this.stream) {
        this.openStream(this.sessionId);
        await this.streamReady;
      }
      return chat === this.chat ? this.sessionId : null;
    }
    let workbookName: string | undefined;
    try {
      workbookName = await within(CAPTURE_LIMIT_MS, this.captureName());
    } catch {
      workbookName = undefined; // workbook-name capture must never block session creation
    }
    if (chat !== this.chat || this.isAnotherPerson(owner)) return null;
    const created = await this.api.createSession({
      host: this.clientHost,
      ...(workbookName ? { workbookName } : {}),
    });
    if (chat !== this.chat) return null;
    this.sessionId = created.sessionId;
    // Surface the effective org write policy so the pane can render (or hide)
    // the Auto/Ask toggle. Auto is impossible unless the org opted in.
    this.applyWriteApproval(created.writeApproval);
    this.openStream(created.sessionId);
    // Gate the first message on the subscription being live (see streamReady).
    await this.streamReady;
    return chat === this.chat ? created.sessionId : null;
  }

  /**
   * Another person signed in while the document or its name was read. Nothing that was read for one
   * person goes out as another: the pane starts empty. Returns true then.
   */
  private isAnotherPerson(owner: string | null): boolean {
    if (sessionOwner() === owner) return false;
    this.startNewSession();
    this.update({ draft: '' });
    return true;
  }

  private openStream(sessionId: string): void {
    // Re-arm the readiness gate for this connection. onOpen fires when the
    // server's eager ping arrives; a timeout and a permanent-error both release
    // the gate so a missing signal can never hang the first send — it just falls
    // back to the prior (send-immediately) behavior.
    let release = () => {};
    this.streamReady = new Promise<void>((resolve) => {
      release = resolve;
    });
    let isLate = false;
    const timer = setTimeout(() => {
      isLate = true;
      release();
    }, STREAM_OPEN_TIMEOUT_MS);
    const markReady = () => {
      clearTimeout(timer);
      release();
    };
    const chat = this.chat;
    this.stream = this.api.streamEvents(sessionId, {
      onOpen: () => {
        markReady();
        if (!isLate || chat !== this.chat) return;
        // The question went without waiting: what was answered before now did not come here.
        isLate = false;
        this.missed = true;
        void this.settle();
      },
      onEvent: (event) => {
        if (chat === this.chat) this.handleEvent(event);
      },
      onReconnect: async () => {
        if (chat !== this.chat) return;
        this.missed = true;
        await this.settle();
      },
      onPermanentError: (err) => {
        markReady(); // unblock any pending first send so it can surface the error
        if (chat !== this.chat) return;
        this.stream?.stop();
        this.stream = null;
        if (isChatGone(err)) {
          void this.endChat();
          return;
        }
        // A question still on its way ends with an error of its own.
        const waited = this.state.busy && !this.sending;
        this.endTurn({ banner: { kind: 'error', text: `The connection to Breeze was lost. ${SIGN_IN_AGAIN}` } });
        if (waited) this.update({ thread: markUnanswered(this.state.thread) });
      },
    });
  }

  /** Breeze does not keep this chat any more. What it has of the answer is read once; then nothing runs. */
  private async endChat(): Promise<void> {
    const chat = this.chat;
    this.update({ ended: true });
    if (this.state.busy && !this.sending) await this.resync();
    if (chat === this.chat) this.endTurn({ banner: { kind: 'notice', text: CHAT_ENDED } });
  }

  /** History list (per-user, workbook-tagged) for the resume picker. */
  listSessions(): Promise<SessionListItem[]> {
    return this.api.listSessions(this.clientHost);
  }

  /** Leaves the chat in the pane: its stream, its cards, and everything still under way. */
  private leaveChat(sessionId: string | null): void {
    this.chat += 1;
    this.epoch += 1;
    this.stream?.stop();
    this.stream = null;
    this.sessionId = sessionId;
    this.sending = false;
    this.missed = false;
    this.maybeSent.clear();
    this.notTold.clear();
    this.stopLooking();
    this.forgetStop();
    this.ofStoppedAnswer.clear();
    this.results.stop();
    // Cards proposed in the chat that is left can no longer be applied.
    this.approvals.discardPending();
    this.update({
      thread: [],
      threadKey: this.state.threadKey + 1,
      streamingText: '',
      busy: false,
      stopping: false,
      announcement: '',
      ended: false,
      waiting: null,
      banner: null,
      usage: null,
      flagged: false,
    });
  }

  /**
   * "New chat" — tear down the current session/stream and reset the thread. The typed text stays.
   * When this chat has ended, what it refused goes along: it cannot be sent anywhere else.
   */
  startNewSession(): void {
    const { ended, thread, draft } = this.state;
    const refused = ended ? thread.flatMap((m) => (m.kind === 'user' && isUnsent(m) ? [m.text] : [])) : [];
    this.leaveChat(null);
    this.update({ draft: [...refused, ...(draft.trim() ? [draft] : [])].join('\n\n') });
  }

  /**
   * Resume a past session: tear down any current stream, adopt the chosen id,
   * rehydrate the thread from server history (already redacted), and reopen the
   * live SSE stream so new turns flow. An answer may still be running in it.
   */
  async resumeSession(sessionId: string): Promise<void> {
    this.leaveChat(sessionId);
    const chat = this.chat;
    // Until the history says otherwise an answer may be running: Send is off.
    this.update({ busy: true });
    const turn = await this.resync();
    if (chat !== this.chat) return;
    this.update({ threadKey: this.state.threadKey + 1 });
    if (turn === 'failed') {
      // Without the history the write policy is unknown too: fall back to Ask
      // rather than keep the previous session's.
      this.applyWriteApproval('ask');
      this.update({
        busy: false,
        banner: { kind: 'error', text: 'The messages of this chat could not be loaded. Open it again from History.' },
      });
    } else if (turn === 'unknown') this.becomeUnsure();
    this.openStream(sessionId);
    await this.streamReady;
    // The answer may have ended after the history was read and before the stream was open.
    if (chat === this.chat && this.state.busy && !this.sending) await this.settle();
  }

  /** Changes one question of the thread. */
  private patchQuestion(id: number, patch: Pick<Question, 'delivery' | 'sent' | 'tooLong'>): void {
    this.update({
      thread: this.state.thread.map((m) => (m.id === id && m.kind === 'user' ? { ...m, ...patch } : m)),
    });
  }

  private removeItem(id: number): void {
    this.update({ thread: this.state.thread.filter((m) => m.id !== id) });
  }

  /** Reads what the person chose to share; undefined when that fails or takes too long. */
  private async readContext(kind: WorkbookContextKind): Promise<WorkbookContext | undefined> {
    try {
      return await within(CAPTURE_LIMIT_MS, this.capture(kind));
    } catch {
      return undefined; // context capture must never block sending
    }
  }

  /**
   * Sends the text field, or `content` (a suggestion, which leaves what stands
   * in the field alone). Send is off from the first press on.
   */
  async send(content?: string): Promise<void> {
    const text = (content ?? this.state.draft).trim();
    if (!text || this.state.busy) return;
    this.update({ busy: true, banner: null, ...(content === undefined ? { draft: '' } : {}) });
    await this.submit(text, this.state.contextKind);
  }

  /**
   * "Try again" on a question that was not sent, "Ask again" on one without an
   * answer. It goes with what was chosen for it then, not with what is chosen now.
   */
  async retry(id: number): Promise<void> {
    const item = this.state.thread.find((m) => m.id === id);
    if (this.state.busy || this.state.ended || item?.kind !== 'user') return;
    const { delivery } = item;
    if ((delivery !== 'failed' && delivery !== 'unanswered') || item.tooLong) return;
    const chat = this.chat;
    this.update({ busy: true, banner: null });
    const mayBeThere = delivery === 'failed' ? this.maybeSent.has(id) : this.lastQuestion()?.id === id;
    if (this.sessionId && mayBeThere) {
      // The question or its answer may have arrived after all: look first.
      const turn = await this.resync();
      if (chat !== this.chat) return;
      if (turn === 'failed') {
        this.update({ busy: false, banner: bannerOf(this.historyError) });
        return;
      }
      if (delivery === 'failed' && !this.state.thread.some((m) => m.id === id)) {
        if (turn === 'unknown') this.becomeUnsure();
        return;
      }
      if (delivery === 'unanswered' && (turn === 'running' || (turn === 'done' && !this.isUnanswered()))) return;
      this.update({ busy: true });
    }
    if (delivery === 'failed') this.removeItem(id);
    await this.submitAgain(item, delivery === 'unanswered');
  }

  /**
   * "Ask again" while nothing says whether the answer still runs: take the
   * answer when it is there by now, else send the question once more. Breeze
   * refuses that while it still works on the first one; then the wait goes on.
   */
  async askAgain(): Promise<void> {
    if (this.state.waiting !== 'unsure') return;
    const chat = this.chat;
    this.stopLooking();
    this.update({ waiting: 'asking', banner: null });
    const turn = await this.resync();
    // An event or the history has answered meanwhile.
    if (chat !== this.chat || !(this.isAsking() || (turn === 'done' && this.isUnanswered()))) return;
    if (turn === 'failed') {
      this.becomeUnsure();
      this.update({ banner: bannerOf(this.historyError) });
      return;
    }
    const question = this.lastQuestion();
    if (!question) {
      this.update({ busy: false, waiting: null });
      return;
    }
    this.update({ busy: true, waiting: null });
    await this.submitAgain(question, true);
  }

  private async submitAgain(question: Question, again: boolean): Promise<void> {
    this.update({
      thread: this.state.thread.map((m) =>
        m.kind === 'user' && m.delivery === 'unanswered' ? { ...m, delivery: undefined } : m,
      ),
    });
    await this.submit(question.text, question.sent?.kind ?? 'none', { again, before: question.sent });
  }

  /** Takes a question that is too long out of the thread, back into the text field. */
  takeBack(id: number): void {
    const item = this.state.thread.find((m) => m.id === id);
    if (item?.kind !== 'user' || item.delivery !== 'failed') return;
    this.removeItem(id);
    const { draft, banner } = this.state;
    this.update({
      draft: draft.trim() ? `${item.text}\n\n${draft}` : item.text,
      banner: banner?.text === TOO_LONG ? null : banner,
    });
  }

  private isUnanswered(): boolean {
    return this.lastQuestion()?.delivery === 'unanswered';
  }

  private isAsking(): boolean {
    return this.state.busy && this.state.waiting === 'asking';
  }

  private lastQuestion(): Question | undefined {
    return this.state.thread
      .filter((m) => m.kind === 'user')
      .filter((m) => m.delivery !== 'failed')
      .at(-1);
  }

  /**
   * Puts a question into the thread and sends it. The caller has set `busy`.
   * `again`: an answer to it may still be running, so a 409 means "wait".
   * `before`: what went with its first try.
   */
  private async submit(
    text: string,
    kind: WorkbookContextKind,
    { again = false, before }: { again?: boolean; before?: SentContext } = {},
  ): Promise<void> {
    const owner = sessionOwner();
    const chat = this.chat;
    const id = this.nextId++;
    if (text.length > MAX_QUESTION_LENGTH) {
      this.update({
        thread: [...this.state.thread, { kind: 'user', id, text, delivery: 'failed', tooLong: true }],
        busy: false,
        banner: { kind: 'error', text: TOO_LONG },
      });
      return;
    }
    this.sending = true;
    this.endedWhileSending = false;
    this.epoch += 1;
    this.update({ thread: [...this.state.thread, { kind: 'user', id, text, delivery: 'sending' }] });
    const context = await this.readContext(kind);
    if (chat !== this.chat || this.isAnotherPerson(owner)) return;
    const sent = noteSent(kind, context);
    const another = isAnotherItem(before, sent);
    this.patchQuestion(id, { sent: another ? { ...sent, another } : sent });
    if (another) {
      const name = sent.title ? `: "${sent.title}"` : '';
      this.update({
        banner: { kind: 'notice', text: `Another ${this.host.documentNoun ?? 'document'} is open now${name}. It goes with your question.` },
      });
    }
    try {
      const sessionId = await this.ensureSession(chat, owner);
      if (sessionId === null) return;
      const { tooLarge: _large, title: _title, itemId: _itemId, ...workbookContext } = context ?? {};
      const accepted = await this.api.sendMessage(sessionId, {
        content: text,
        ...(context ? { workbookContext: workbookContext as WorkbookContext } : {}),
      });
      if (chat !== this.chat) return;
      this.sending = false;
      this.patchQuestion(id, { delivery: undefined });
      this.turnId = accepted?.turnId;
      this.update(this.endedWhileSending ? { busy: false } : { canStop: true });
      // The turn's start carries the org's current write policy.
      if (accepted?.writeApproval) this.applyWriteApproval(accepted.writeApproval);
    } catch (err) {
      if (chat !== this.chat) return;
      this.sending = false;
      if (isChatEnded(err)) this.update({ ended: true });
      if (again && err instanceof ApiError && err.status === 409) {
        this.removeItem(id);
        this.becomeUnsure();
        this.update({ banner: { kind: 'notice', text: errorSentence(err) } });
        return;
      }
      if (mayHaveArrived(err)) this.maybeSent.add(id);
      this.patchQuestion(id, { delivery: 'failed', ...(isTooLong(err) ? { tooLong: true } : {}) });
      if (this.endedWhileSending && this.maybeSent.has(id)) {
        // An answer came and ended meanwhile. If it was the one to this question, only the
        // confirmation was lost.
        const turn = await this.resync();
        if (chat !== this.chat) return;
        if (!this.state.thread.some((m) => m.id === id)) {
          if (turn === 'unknown') this.becomeUnsure();
          return;
        }
      }
      // A data rule is also told over the stream, with the full sentence: keep that one.
      const told = this.state.banner && isBareCode(err, 'dlp_blocked');
      this.update({
        busy: false,
        ...(told ? {} : { banner: bannerOf(err) }),
      });
    }
  }

  /** Breeze shows that it works on the answer: the wait has no limit any more. */
  private signOfLife(): void {
    this.epoch += 1;
    // A question marked "Not sent" is being answered: its confirmation was lost.
    if (this.maybeSent.size > 0) this.missed = true;
    const canStop = !this.sending && this.stopped !== 'refused';
    if (this.state.busy && !this.state.waiting) {
      if (canStop && !this.state.canStop) this.update({ canStop });
      return;
    }
    this.stopLooking();
    this.update({
      busy: true,
      waiting: null,
      canStop,
      thread: this.state.thread.map((m) =>
        m.kind === 'user' && m.delivery === 'unanswered' ? { ...m, delivery: undefined } : m,
      ),
    });
  }

  /**
   * The answer is over. Its open cards go: the next answer may propose the same
   * change again, and both could be applied.
   */
  private endTurn(patch: Partial<ChatState>): void {
    this.epoch += 1;
    this.stopLooking();
    if (this.sending) this.endedWhileSending = true;
    this.update(patch);
    this.closeCards(patch.banner?.text);
    this.flushStreaming();
    this.update({ busy: this.sending, waiting: null });
  }

  /** `error`: what ended the answer; both sentences stand together then. */
  private closeCards(error?: string): void {
    if (!this.approvals.withdrawAll()) return;
    this.update({
      banner: error
        ? { kind: 'error', text: `${error.replace(/([^.!?…])$/, '$1.')} ${CLOSED_BY_BREEZE}` }
        : { kind: 'notice', text: CLOSED_BY_BREEZE },
    });
  }

  /**
   * The same when events were missed: what was streamed since is only the rest
   * of the answer. The history is read first, so that the whole enters the
   * thread once (a screen reader would read the rest and then all of it).
   */
  private async endTurnAfterGap(patch: Partial<ChatState>): Promise<void> {
    if (this.sending) {
      this.endTurn(patch);
      return;
    }
    const chat = this.chat;
    if (this.endingChat === chat) {
      // Breeze sends an error and then the end for one failed answer. The read under way serves both.
      this.update(patch);
      return;
    }
    this.endingChat = chat;
    const rest = this.state.streamingText;
    this.epoch += 1;
    this.stopLooking();
    this.update({ ...patch, waiting: null });
    this.closeCards(patch.banner?.text);
    const turn = await this.resync();
    if (chat !== this.chat) return;
    this.endingChat = null;
    let text = this.state.streamingText;
    // An earlier history had the whole answer already, and this one did not come.
    if (turn === 'failed' && this.isShown(text)) text = '';
    // The history came, but not with the answer: the rest is better than nothing.
    const last = this.state.thread.filter((m) => m.kind !== 'tool' && !isUnsent(m)).at(-1);
    if (!text && last?.kind === 'user') {
      text = rest;
      if (rest) this.patchQuestion(last.id, { delivery: undefined });
    }
    // Questions that were not sent stand last: the answer belongs above them.
    const { thread } = this.state;
    const end = thread.map(isUnsent).lastIndexOf(false) + 1;
    const said: ThreadMessage[] = text ? [{ kind: 'assistant', id: this.nextId++, text }] : [];
    this.update({ streamingText: '', thread: [...thread.slice(0, end), ...said, ...thread.slice(end)] });
    this.endTurn({});
  }

  /** Whether the answer in the thread ends with `rest`. */
  private isShown(rest: string): boolean {
    const thread = this.state.thread.filter((m) => !isUnsent(m));
    const answer = thread.slice(thread.map((m) => m.kind).lastIndexOf('user') + 1);
    return answer
      .flatMap((m) => (m.kind === 'assistant' ? [m.text] : []))
      .join('\n\n')
      .trimEnd()
      .endsWith(rest.trimEnd());
  }

  /** The end of an answer that runs may have been missed: without an event, look again. */
  private watchAnswer(): void {
    const { chat, epoch } = this;
    this.stopLooking();
    this.lookAgainTimer = setTimeout(() => {
      // An event shows that the stream brings this answer, and so its end.
      if (chat === this.chat && epoch === this.epoch) void this.settle();
    }, STILL_RUNNING_MS);
  }

  private stopLooking(): void {
    clearTimeout(this.lookAgainTimer);
    this.lookAgainTimer = undefined;
  }

  /** Nothing says whether the answer still runs: keep Send off, but not for good. */
  private becomeUnsure(looks = 0): void {
    this.stopLooking();
    this.update({ busy: true, waiting: 'unsure' });
    const timer = setTimeout(() => void this.lookAgain(timer, looks + 1), LOOK_AGAIN_MS[looks]);
    this.lookAgainTimer = timer;
  }

  private async lookAgain(timer: ReturnType<typeof setTimeout>, looks: number): Promise<void> {
    await this.resync();
    // The history, an event or "Ask again" has settled it, or the pane is in another chat.
    if (timer !== this.lookAgainTimer || this.state.waiting !== 'unsure') return;
    if (looks < LOOK_AGAIN_MS.length) {
      this.becomeUnsure(looks);
      return;
    }
    const question = this.lastQuestion();
    if (question) this.patchQuestion(question.id, { delivery: 'unanswered' });
    this.update({ busy: false, waiting: null });
  }

  /** After a gap: read the history, and find out whether the turn is still running. */
  private async settle(): Promise<void> {
    const chat = this.chat;
    const turn = await this.resync();
    if (chat !== this.chat || !this.state.busy || this.state.waiting === 'asking') return;
    if (turn !== 'unknown' && turn !== 'failed') return;
    // A card in the pane is a sign of its own: Breeze waits for the person.
    if (this.approvals.getPending().length === 0) this.becomeUnsure();
  }

  /** Moves any streamed text into the thread, optionally appending one more item. */
  private flushStreaming(extra?: ThreadMessage): void {
    const thread = [...this.state.thread];
    if (this.state.streamingText)
      thread.push({ kind: 'assistant', id: this.nextId++, text: this.state.streamingText });
    if (extra) thread.push(extra);
    this.update({ thread, streamingText: '' });
  }

  handleEvent(event: ClientAiStreamEvent): void {
    switch (event.type) {
      case 'message_delta':
        this.signOfLife();
        this.update({ streamingText: this.state.streamingText + event.text });
        break;
      case 'turn_complete':
        if (this.missed) void this.endTurnAfterGap({ usage: event.usage });
        else this.endTurn({ usage: event.usage });
        break;
      case 'tool_request':
        this.signOfLife();
        // The person does not want any more of this answer.
        if (this.stopped === 'pressed' || this.stopped === 'confirmed') this.heldRequests.push(event);
        else void this.handleToolRequest(event);
        break;
      case 'tool_completed': {
        // It can also come after the end of the turn, which it does not start again.
        if (this.state.busy) this.signOfLife();
        const row: ThreadMessage = {
          kind: 'tool',
          id: this.nextId++,
          toolUseId: event.toolUseId,
          toolName: event.toolName,
          // Breeze closed it with the answer, but the change was being made and stands in the document.
          status: this.isMadeAfterStop(event.toolUseId) ? 'success' : event.status,
          redactions: event.redactions.reduce((n, r) => n + r.count, 0),
          blockReason: event.blockReason,
        };
        const shown = this.state.thread.some((m) => m.kind === 'tool' && m.toolUseId === event.toolUseId);
        if (shown)
          this.update({
            thread: this.state.thread.map((m) =>
              m.kind === 'tool' && m.toolUseId === event.toolUseId ? { ...row, id: m.id } : m,
            ),
          });
        else if (this.missed && this.state.streamingText)
          // The beginning of this text is missing: it waits for the history (see endTurnAfterGap).
          this.update({ thread: [...this.state.thread, row], streamingText: `${this.state.streamingText}\n\n` });
        else this.flushStreaming(row);
        if (event.status === 'success') this.wasToldAfterAll();
        // Breeze no longer waits for this change: its card must not stay.
        if (this.approvals.withdraw(event.toolUseId))
          this.update({
            banner: { kind: 'notice', text: event.status === 'timeout' ? NOT_IN_TIME : CLOSED_BY_BREEZE },
          });
        if (event.blockReason)
          this.update({
            banner: {
              kind: 'blocked',
              text: `Blocked by your IT provider's data policy${ruleOf(event.blockReason)}.`,
            },
          });
        break;
      }
      case 'session_error': {
        // Also closes the half sentence, or the next answer would be glued to it.
        const patch = { banner: { kind: 'error' as const, text: withLocalTimes(event.message) } };
        if (this.missed) void this.endTurnAfterGap(patch);
        else this.endTurn(patch);
        break;
      }
      case 'ping':
        break; // server keepalive — nothing to do
    }
  }

  private isMadeAfterStop(toolUseId: string): boolean {
    return this.ofStoppedAnswer.has(toolUseId) && this.approvals.wasApplied(toolUseId);
  }

  private async handleToolRequest(request: ToolRequest): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) return; // events only flow on an open stream, which implies a session
    this.asked.add(request.toolUseId);
    // Defense-in-depth: the server flag is OR-ed with the host's local set so a
    // server bug can never auto-execute a write.
    const mutating = request.mutating || this.host.mutatingTools.has(request.toolName);
    // Each tool request carries the org's current write policy: adopt it
    // before deciding whether this write may run without a card. A write
    // request that carries no policy is treated as 'ask', so an earlier
    // 'allow_auto' never decides a write the server did not vouch for.
    if (request.writeApproval) this.applyWriteApproval(request.writeApproval);
    else if (mutating) this.applyWriteApproval('ask');
    if (mutating) {
      await this.approvals.enqueue(request);
      return;
    }
    const chat = this.chat;
    const { status, output } = await runTool(request.toolName, request.input, this.host.toolExecutors);
    if (chat !== this.chat) return;
    // A non-mutating tool result posts directly (no approval card), under the
    // session that asked for it. A failed post is handled as for a card.
    await this.results.send(sessionId, { toolUseId: request.toolUseId, status, output });
  }

  /** What the pane said about each result that did not reach Breeze. */
  private notTold = new Map<string, string>();

  private sayNotTold(toolUseId: string, kind: 'error' | 'notice', text: string): void {
    this.notTold.set(toolUseId, text);
    this.update({ banner: { kind, text } });
  }

  private showNotTold(result: ToolResultBody, willRetry: boolean): void {
    // 'success' of a read changed nothing.
    const text = this.approvals.wasApplied(result.toolUseId) || result.status === 'rejected'
      ? NOT_TOLD[result.status]
      : READ_NOT_TOLD;
    this.sayNotTold(result.toolUseId, 'error', willRetry ? `${text} Sending it again…` : text);
  }

  /** Takes the sentence of one result away when it still stands there; that of another one stays. */
  private clearNotTold(toolUseId: string): void {
    const text = this.notTold.get(toolUseId);
    this.notTold.delete(toolUseId);
    if (!text || this.state.banner?.text !== text) return;
    const other = [...this.notTold.values()].at(-1);
    this.update({ banner: other ? { ...this.state.banner, text: other } : null });
  }

  private hasArrived(toolUseId: string): boolean {
    return this.state.thread.some((m) => m.kind === 'tool' && m.toolUseId === toolUseId && m.status === 'success');
  }

  /** Breeze has the result: only the confirmation was lost. */
  private wasToldAfterAll(): void {
    for (const id of [...this.notTold.keys()]) if (this.hasArrived(id)) this.clearNotTold(id);
  }

  /** Breeze does not wait for this result: it stopped waiting, or it has the result already. */
  private resultCameTooLate({ toolUseId }: ToolResultBody): void {
    if (this.ofStoppedAnswer.has(toolUseId)) {
      // Stop closed it. A change that was made all the same is shown as made.
      this.clearNotTold(toolUseId);
      if (this.approvals.wasApplied(toolUseId))
        this.update({
          thread: this.state.thread.map((m) =>
            m.kind === 'tool' && m.toolUseId === toolUseId ? { ...m, status: 'success' } : m,
          ),
        });
      return;
    }
    if (this.approvals.wasApplied(toolUseId) && !this.hasArrived(toolUseId))
      this.sayNotTold(toolUseId, 'notice', NOT_TOLD.success);
    else this.clearNotTold(toolUseId);
    // When Breeze never said that it closed the request, the turn itself may be
    // gone (Breeze was restarted), and nothing else would end it here.
    if (this.state.busy && !this.sending && !this.approvals.isClosed(toolUseId)) void this.settle();
  }

  /**
   * Replaces the local thread by the server history (already redacted), adopts
   * the session's current write policy, and ends the turn here when the history
   * shows that it is over. After a question or an event that is newer than the
   * history, only the policy is taken; the thread is read again at the end of
   * the turn.
   */
  private async resync(): Promise<'done' | 'running' | 'unknown' | 'failed'> {
    const { sessionId, chat, epoch, turnId } = this;
    if (!sessionId) return 'failed';
    let history: SessionHistory;
    try {
      history = await within(HISTORY_TIMEOUT_MS, this.api.getSession(sessionId));
    } catch (err) {
      this.historyError = err;
      if (chat === this.chat && isChatEnded(err)) this.update({ ended: true });
      return 'failed'; // keep the local thread — better stale than empty
    }
    if (chat !== this.chat) return 'failed';
    this.applyWriteApproval(history.writeApproval === 'allow_auto' ? 'allow_auto' : 'ask');
    // Another window may have asked since. A question of this pane that Breeze took meanwhile is newer.
    if (history.running && history.turnId && this.state.busy && !this.sending && turnId === this.turnId)
      this.turnId = history.turnId;
    if (this.sending || epoch !== this.epoch) {
      this.missed = true;
      return 'running';
    }
    // Cards that were answered for the person while the connection was gone.
    let closed = false;
    for (const id of answeredToolIds(history.messages)) closed = this.approvals.withdraw(id) || closed;
    if (closed) this.update({ banner: { kind: 'notice', text: CLOSED_BY_BREEZE } });

    const turn = turnOf(history);
    if (turn === 'done') this.closeCards();
    const known = this.state.thread;
    // A full page holds the oldest rows: it must not replace a thread that has the newest.
    if (history.messages.length < HISTORY_LIMIT || known.length === 0) {
      const pending = new Set(this.approvals.getPending().map((p) => p.toolUseId));
      const thread = threadFromHistory(history.messages, known, () => this.nextId++);
      this.update({
        thread: [
          ...thread.filter((m) => !(m.kind === 'tool' && m.status === 'open' && pending.has(m.toolUseId ?? ''))),
          ...stillUnsent(known, thread, (id) => this.maybeSent.has(id)),
        ],
        streamingText: '',
      });
    }
    if (turn === 'done') this.update({ thread: markUnanswered(this.state.thread) });
    // Only the end of the answer on the stream clears it (endTurnAfterGap).
    this.missed = turn !== 'done' || (this.missed && this.state.busy && this.endingChat !== chat);
    if (this.state.busy && turn === 'done') {
      this.stopLooking();
      this.update({ busy: false, waiting: null });
    } else if (turn === 'running') {
      this.turnId = history.turnId;
      this.update({ busy: true, waiting: null, canStop: this.stopped !== 'refused' });
      this.watchAnswer();
    }
    this.wasToldAfterAll();
    return turn;
  }

  dispose(): void {
    this.chat += 1;
    this.stopLooking();
    this.results.stop();
    this.approvals.discardPending();
    this.stream?.stop();
    this.stream = null;
  }
}

/** " (creditCard)" from "dlp_blocked:creditCard"; nothing when no rule is named. */
function ruleOf(blockReason: string): string {
  const rule = blockReason.replace(/^dlp_blocked:?/, '');
  return rule ? ` (${rule})` : '';
}
