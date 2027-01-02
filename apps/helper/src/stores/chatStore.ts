import { create } from 'zustand';
import {
  getTauriInvoke,
  helperRequest,
  requireDevBearerToken,
  type AgentConfig,
  type HelperFetchResponse,
} from '../lib/helperFetch';
import {
  WORKSPACE_CHAT_TOOLS,
  executeWorkspaceChatTool,
  type ClientToolDeclaration,
} from '../lib/workspaceChatTools';
import { chatBusy } from './chatBusy';
import { neverSent, refusedError, thrownErrorKind } from './chatErrors';
import { useWorkspaceStore } from './workspaceStore';
import { useCapabilitiesStore } from '../shell/capabilitiesStore';
import {
  checkRequestProposal,
  newProposalCard,
  type ProposalCardState,
} from '../assistant/requestProposal';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'request_proposal';
  content: string;
  /** For `request_proposal`: the card in `proposals` shown at this place. */
  proposalId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolOutput?: unknown;
  toolUseId?: string;
  isError?: boolean;
  isStreaming?: boolean;
  /** A question the assistant never got: shown with "Try again". */
  unsent?: boolean;
  /** With `unsent`: no answer came, so it is not known whether the assistant got it. */
  uncertain?: boolean;
  createdAt: Date;
}

/**
 * What belongs to one conversation. The one on screen is spread over the
 * store's own fields; another one that still has something only this window
 * knows (an answer on its way, a question not sent) waits in `parked`.
 */
interface Conversation {
  sessionId: string | null;
  messages: ChatMessage[];
  /** An answer is on its way: from sending until the server's `done`, or until the connection is gone. */
  isStreaming: boolean;
  /** The questions being answered, by message id: two when one was sent while a step waited for approval. */
  turns: string[];
  /** The server may hold more of this conversation than is shown: the connection was lost. */
  unread: boolean;
  /** It is being read from the server again. */
  reading: boolean;
  /** A `ChatErrorKind`, `ai_unavailable`, or a sentence the server wrote. */
  error: string | null;
  /** A step in this turn waits for approval from the IT team (the
   *  `approval_required` stream event). Assist only says so; approving
   *  happens in Breeze, not here. */
  approvalNeeded: boolean;
  isFlagged: boolean;
  /** The assistant's request proposals in this chat, by proposal id (#13240 W07). */
  proposals: Record<string, ProposalCardState>;
  /** A question the server refused, waiting for the box to take it back. */
  returnedText: string | null;
}

export interface SessionSummary {
  id: string;
  title: string | null;
  status: 'active' | 'closed' | 'expired';
  helperUser: string | null;
  turnCount: number;
  createdAt: string;
  updatedAt: string;
}

type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'waiting-for-token'
  | 'connected'
  | 'error';

/** Why Assist has no access: the agent gave none, or its settings cannot be read. */
export type ConnectionErrorKind = 'agent' | 'settings';

export interface ChatState extends Conversation {
  connectionState: ConnectionState;
  /** Why the last attempt failed; kept while the next one runs, null once connected. */
  connectionError: ConnectionErrorKind | null;
  agentConfig: AgentConfig | null;
  /** Names the conversation on screen, also before it has a session. */
  chatKey: string;
  /** Conversations not on screen that this window still holds, by their key. */
  parked: Record<string, Conversation>;
  /** Conversations flagged in this window. */
  flagged: Record<string, true>;
  username: string | null;
  sessions: SessionSummary[];
  sessionsLoading: boolean;
  /** The last load of `sessions` failed: the list is missing or may be old. */
  sessionsFailed: boolean;
  /** An assistant route answered `403 assistant_off`: the policy turned the
   *  assistant off. The tab says it isn't available, and the capabilities
   *  store refreshes at once (and clears this when the assistant is on). */
  assistantOff: boolean;
  /** The per-person credential's state, as `usePrincipal` last reported it (#13240 W04). */
  principalStatus: PrincipalStatus;
  /** A personal route could not carry the per-person credential: the
   *  assistant shows its reconnecting state instead of an error. */
  principalBlocked: boolean;
  /** The step that hit `principalBlocked`, run once when the credential is ready. */
  pendingRetry: (() => Promise<void>) | null;

  initialize: () => Promise<void>;
  /** Record the credential's state; on becoming ready, run the waiting step. */
  principalChanged: (status: PrincipalStatus) => void;
  /** Run the step that waited for the credential, if any (once). */
  retryPersonal: () => void;
  sendMessage: (content: string) => Promise<void>;
  /** Send a question marked `unsent` again. */
  retryMessage: (messageId: string) => void;
  /** Read the conversation on screen from the server again, after a lost connection. */
  readAgain: () => Promise<void>;
  clearMessages: () => Promise<void>;
  loadSessions: () => Promise<void>;
  loadSession: (id: string) => Promise<void>;
  flagSession: (reason?: string) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Per-person credential (#13240 W04)
// ---------------------------------------------------------------------------

export type PrincipalStatus = 'ready' | 'unavailable' | 'not_supported';

/** What `helper_fetch` answers for a personal route it sent nothing on. */
export const PRINCIPAL_UNAVAILABLE = 'principal_unavailable';

/** A personal route was refused for want of the per-person credential. */
class PrincipalNeeded extends Error {
  constructor() {
    super(PRINCIPAL_UNAVAILABLE);
  }
}

function isPrincipalUnavailable(err: unknown): boolean {
  if (err instanceof PrincipalNeeded) return true;
  return (err instanceof Error ? err.message : String(err)) === PRINCIPAL_UNAVAILABLE;
}

/**
 * A personal route's 401 means "reconnecting" when the server asked for the
 * per-person credential, or refused the one Assist sent. Any other 401 keeps
 * today's error handling.
 */
function needsPrincipal(status: number, body: string, principalStatus: PrincipalStatus): boolean {
  if (status !== 401) return false;
  if (principalStatus === 'ready') return true;
  try {
    return (JSON.parse(body) as { code?: unknown } | null)?.code === 'principal_required';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Tauri bridge helpers
// ---------------------------------------------------------------------------

/** Cached reference to the Tauri event listen function. */
let _tauriListen: ((
  event: string,
  handler: (ev: { payload: unknown }) => void,
) => Promise<() => void>) | null = null;
let _tauriListenResolved = false;

async function getTauriListen() {
  if (_tauriListenResolved) return _tauriListen;
  try {
    if (!window.__TAURI_INTERNALS__) {
      _tauriListenResolved = true;
      return null;
    }
    const mod = await import('@tauri-apps/api/event');
    _tauriListen = mod.listen as (
      event: string,
      handler: (ev: { payload: unknown }) => void,
    ) => Promise<() => void>;
    _tauriListenResolved = true;
    return _tauriListen;
  } catch {
    _tauriListenResolved = true;
    return null;
  }
}

// ---------------------------------------------------------------------------
// helper_fetch stream event type (matches Rust struct)
// ---------------------------------------------------------------------------

interface StreamChunkEvent {
  stream_id: string;
  chunk: string | null;
  done: boolean;
  error: string | null;
}

/**
 * Make a streaming HTTP request. In Tauri, uses helper_fetch with stream=true
 * and listens for Tauri events. In browser dev mode, uses fetch() ReadableStream.
 *
 * Calls `onChunk` for every raw text chunk received and `onDone` when the stream
 * finishes. Returns a cleanup function.
 */
async function helperStreamRequest(
  config: AgentConfig,
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string },
  onChunk: (text: string) => void,
  onDone: (error?: string) => void,
): Promise<{
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  cancel: () => void;
}> {
  const invoke = await getTauriInvoke();
  const listen = await getTauriListen();

  if (invoke && listen) {
    // Tauri path: use Rust backend for mTLS support.
    //
    // IMPORTANT: Register the event listener BEFORE invoking helper_fetch.
    // The Rust backend spawns a background task that emits stream chunks
    // immediately after the HTTP response arrives. If the response is
    // buffered by a reverse proxy (e.g. Caddy), all data arrives at once
    // and events fire before a post-invoke listener would be ready.
    let streamId: string | null = null;
    let unlisten: (() => void) | null = null;

    unlisten = await listen('helper-fetch-stream', (ev: { payload: unknown }) => {
      const data = ev.payload as StreamChunkEvent;
      if (!streamId || data.stream_id !== streamId) return;

      if (data.done) {
        if (data.error) {
          onDone(data.error);
        } else {
          onDone();
        }
        // Clean up listener
        if (unlisten) { unlisten(); unlisten = null; }
      } else if (data.chunk) {
        onChunk(data.chunk);
      }
    }) as unknown as () => void;

    // Now make the request — listener is already active. A refused request
    // (for example principal_unavailable) drops the listener before rethrowing.
    let resp: HelperFetchResponse;
    try {
      resp = (await invoke('helper_fetch', {
        request: {
          url,
          method: options.method ?? 'GET',
          headers: options.headers ?? {},
          body: options.body,
          stream: true,
        },
      })) as HelperFetchResponse;
    } catch (err) {
      if (unlisten) { unlisten(); unlisten = null; }
      throw err;
    }

    const isOk = resp.status >= 200 && resp.status < 300;
    streamId = resp.stream_id;

    if (!streamId) {
      // No streaming -- body was returned inline (error responses, etc.)
      if (unlisten) { unlisten(); unlisten = null; }
      if (resp.body) {
        onChunk(resp.body);
      }
      onDone();
      return { ok: isOk, status: resp.status, headers: resp.headers, cancel: () => {} };
    }

    return {
      ok: resp.status >= 200 && resp.status < 300,
      status: resp.status,
      headers: resp.headers,
      cancel: () => {
        if (unlisten) { unlisten(); unlisten = null; }
      },
    };
  }

  // Dev fallback: use native fetch with ReadableStream
  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${requireDevBearerToken(config)}`,
      ...(options.headers ?? {}),
    },
    body: options.body,
  });

  const respHeaders: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    respHeaders[k] = v;
  });

  if (!res.ok) {
    const body = await res.text();
    // Pass the error body text through onChunk so the caller can parse it
    onChunk(body);
    onDone();
    return { ok: false, status: res.status, headers: respHeaders, cancel: () => {} };
  }

  const reader = res.body?.getReader();
  if (!reader) {
    onDone('No response body');
    return { ok: true, status: res.status, headers: respHeaders, cancel: () => {} };
  }

  let cancelled = false;
  const decoder = new TextDecoder();

  // Read in background
  (async () => {
    try {
      while (!cancelled) {
        const { done, value } = await reader.read();
        if (done) break;
        onChunk(decoder.decode(value, { stream: true }));
      }
      onDone();
    } catch (err) {
      if (!cancelled) {
        onDone(err instanceof Error ? err.message : 'Stream read error');
      }
    }
  })();

  return {
    ok: true,
    status: res.status,
    headers: respHeaders,
    cancel: () => {
      cancelled = true;
      reader.cancel().catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------
// SSE line parser (shared between Tauri and browser paths)
// ---------------------------------------------------------------------------

/**
 * Handle a `client_tool_request` SSE event: execute the named workspace tool
 * client-side and POST the result back to `/tool-results`. A known tool's
 * output is posted under `output` (including a degradable `{ error }` payload
 * from a failed executor, which the model reads as tool output); an unknown
 * tool name is posted under `error` so the model sees a hard tool failure.
 *
 * For a known tool, the executed result is ALSO appended to the store's
 * messages as a `tool_result` entry — the server does not echo one for
 * client-declared tools, and ChatView needs that transcript entry to render
 * citation chips and result cards.
 */
async function handleClientToolRequest(
  event: { toolUseId: string; toolName: string; input: Record<string, unknown> },
  set: SetConversation,
  streamSessionId: string | null,
): Promise<void> {
  const { agentConfig, sessionId: shownSessionId } = useChatStore.getState();
  const sessionId = streamSessionId ?? shownSessionId;
  if (!agentConfig || !sessionId) return;

  const known = WORKSPACE_CHAT_TOOLS.some((t) => t.name === event.toolName);

  let body: { toolUseId: string; output?: unknown; error?: string };
  if (known) {
    const output = await executeWorkspaceChatTool(event.toolName, event.input ?? {});
    // The server never emits a `tool_result` SSE event for client-declared
    // tools (its post-tool-use hook isn't wired into the bridged-MCP path), so
    // the client — which executed the tool — records its own transcript entry.
    // ChatView's buildFileResolutionMap (citation chips) and its result-card
    // render both scan `role === 'tool_result'` messages and duck-type on
    // `toolOutput.files`/`toolOutput.passages`; the raw executor return is that
    // exact shape. Appended for KNOWN tools only, regardless of whether the POST
    // below succeeds — resolution/cards reflect what was actually executed.
    const resultMsg: ChatMessage = {
      id: `result-${event.toolUseId}`,
      role: 'tool_result',
      content: typeof output === 'string' ? output : JSON.stringify(output, null, 2),
      toolName: event.toolName,
      toolOutput: output,
      toolUseId: event.toolUseId,
      createdAt: new Date(),
    };
    set((s) => ({ messages: [...s.messages, resultMsg] }));
    body = { toolUseId: event.toolUseId, output };
  } else {
    body = { toolUseId: event.toolUseId, error: `Unknown tool: ${event.toolName}` };
  }

  try {
    // helperRequest resolves (does not throw) on a non-2xx response, so a
    // rejected/failed tool-result POST would otherwise be silently swallowed.
    const res = await helperRequest(
      agentConfig,
      `${agentConfig.api_url}/api/v1/helper/chat/sessions/${sessionId}/tool-results`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) {
      console.error(
        '[Helper] tool-results POST failed:',
        res.status,
        res.body?.slice(0, 200),
      );
    }
  } catch (err) {
    console.error('[Helper] Failed to post client tool result:', err);
  }
}

/**
 * The cards this window can show, declared on every chat turn: the API offers
 * the request proposal tool only to a turn that declares `request_proposal`,
 * which Assist does while requests are on for this person (the card's rule).
 */
function turnCapabilities(): { capabilities?: string[] } {
  return useCapabilitiesStore.getState().server?.requests === 'on' ? { capabilities: ['request_proposal'] } : {};
}

/** Chats that already logged an ignored proposal (one content-free line per chat). */
const proposalLogged = new Set<string>();

function logIgnoredProposal(sessionId: string | null, reason: string): void {
  const key = sessionId ?? '';
  if (proposalLogged.has(key)) return;
  proposalLogged.add(key);
  console.warn(`[assist] request_proposal ignored: ${reason}`);
}

/** Test seam: forget which chats logged an ignored proposal. */
export function resetProposalLogForTests(): void {
  proposalLogged.clear();
}

/**
 * The chat with `card` added at its end: the card in `proposals`, and a
 * marker message where it shows. Used by the stream and by Talk to a person.
 */
export function withProposalCard(
  s: Pick<Conversation, 'messages' | 'proposals'>,
  card: ProposalCardState,
): Pick<Conversation, 'messages' | 'proposals'> {
  const id = card.proposal.proposalId;
  const marker: ChatMessage = { id: `proposal-${id}`, role: 'request_proposal', content: '', proposalId: id, createdAt: new Date() };
  return { messages: [...s.messages, marker], proposals: { ...s.proposals, [id]: card } };
}

/** Where one answer's stream is: the message being written, the steps waiting for approval, and the end. */
interface StreamCursor {
  value: string | null;
  done?: boolean;
  waiting?: Set<string>;
}

type SetConversation = (fn: (s: Conversation) => Partial<Conversation>) => void;

/**
 * Apply stream events to the conversation that `set` and `setDirect` write
 * to. `streamSessionId` is the chat the stream belongs to: a request proposal
 * is kept only in that chat.
 */
export async function processSSELines(
  lines: string[],
  currentAssistantId: StreamCursor,
  set: SetConversation,
  setDirect: (partial: Partial<Conversation>) => void,
  streamSessionId: string | null = null,
): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const jsonStr = line.slice(5).trim();
    if (!jsonStr) continue;

    try {
      const event = JSON.parse(jsonStr);

      switch (event.type) {
        case 'message_start': {
          const msg: ChatMessage = {
            id: event.messageId,
            role: 'assistant',
            content: '',
            isStreaming: true,
            createdAt: new Date(),
          };
          set((s) => ({ messages: [...s.messages, msg] }));
          currentAssistantId.value = event.messageId;
          break;
        }

        case 'content_delta': {
          if (currentAssistantId.value) {
            const aid = currentAssistantId.value;
            set((s) => ({
              messages: s.messages.map((m) =>
                m.id === aid ? { ...m, content: m.content + event.delta } : m,
              ),
            }));
          }
          break;
        }

        case 'tool_use_start': {
          const toolMsg: ChatMessage = {
            id: `tool-${event.toolUseId}`,
            role: 'tool_use',
            content: '',
            toolName: event.toolName,
            toolInput: event.input,
            toolUseId: event.toolUseId,
            createdAt: new Date(),
          };
          set((s) => ({ messages: [...s.messages, toolMsg] }));
          break;
        }

        case 'tool_result': {
          const resultMsg: ChatMessage = {
            id: `result-${event.toolUseId}`,
            role: 'tool_result',
            content:
              typeof event.output === 'string'
                ? event.output
                : JSON.stringify(event.output, null, 2),
            toolOutput: event.output,
            toolUseId: event.toolUseId,
            isError: event.isError,
            createdAt: new Date(),
          };
          set((s) => ({ messages: [...s.messages, resultMsg] }));
          break;
        }

        case 'message_end': {
          if (currentAssistantId.value) {
            const aid = currentAssistantId.value;
            set((s) => ({
              messages: s.messages.map((m) =>
                m.id === aid ? { ...m, isStreaming: false } : m,
              ),
            }));
          }
          break;
        }

        case 'approval_required': {
          (currentAssistantId.waiting ??= new Set()).add(String(event.executionId));
          setDirect({ approvalNeeded: true });
          break;
        }

        // However the wait ended: approved (also by itself), refused, expired or given up.
        case 'approval_resolved': {
          currentAssistantId.waiting?.delete(String(event.executionId));
          if (!currentAssistantId.waiting?.size) setDirect({ approvalNeeded: false });
          break;
        }

        case 'error': {
          setDirect({ error: refusedError({ error: event.message }) });
          break;
        }

        case 'client_tool_request': {
          // Fire the executor + POST asynchronously; awaited via `pending`
          // below so the synchronous UI updates above are never blocked.
          pending.push(
            handleClientToolRequest(
              { toolUseId: event.toolUseId, toolName: event.toolName, input: event.input },
              set,
              streamSessionId,
            ),
          );
          break;
        }

        case 'done': {
          currentAssistantId.done = true;
          setDirect({ isStreaming: false });
          break;
        }

        case 'request_proposal': {
          // Shown only while requests are on for this person (the Requests
          // tab's availability); a malformed or repeated proposal is ignored.
          const checked = checkRequestProposal(event);
          if (!checked.ok) {
            logIgnoredProposal(streamSessionId, checked.reason);
            break;
          }
          if (useCapabilitiesStore.getState().server?.requests !== 'on') {
            logIgnoredProposal(streamSessionId, 'requests_off');
            break;
          }
          if (!streamSessionId) {
            logIgnoredProposal(streamSessionId, 'no_session');
            break;
          }
          const sessionId = streamSessionId;
          const proposal = checked.proposal;
          let ignored: string | null = null;
          set((s) => {
            if (s.sessionId !== sessionId) {
              ignored = 'other_chat';
              return {};
            }
            if (s.proposals[proposal.proposalId]) {
              ignored = 'duplicate';
              return {};
            }
            return withProposalCard(s, newProposalCard(proposal, sessionId));
          });
          if (ignored) logIgnoredProposal(streamSessionId, ignored);
          break;
        }

        case 'plan_approval_required':
        case 'plan_step_start':
        case 'plan_step_complete':
        case 'plan_complete':
        case 'plan_screenshot':
        case 'approval_mode_changed':
          // Plan events not yet supported in helper
          break;
      }
    } catch (parseErr) {
      console.error('[Helper] Failed to parse SSE event:', jsonStr.slice(0, 200), parseErr);
    }
  }

  await Promise.all(pending);
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/** A name typed into the old name prompt; deleted on start (#13240 W01). */
const LEGACY_USERNAME_KEY = 'breeze-helper-username';

// After the initial wait gives up, keep checking in the background: the token
// can still arrive (an Assist that started while the agent was restarting sits
// in the IPC reconnect backoff), and the window is hidden rather than
// re-created, so nothing else would call initialize again. While waiting it
// only calls helper_token_ready and never restarts the IPC client; that
// happens on Retry and in the single initialize run once a token is ready.
const LATE_TOKEN_POLL_INTERVAL_MS = 5_000;
let lateTokenPoll: ReturnType<typeof setInterval> | null = null;

function stopLateTokenWatch(): void {
  if (lateTokenPoll) clearInterval(lateTokenPoll);
  lateTokenPoll = null;
}

function watchForLateHelperToken(
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>,
  initialize: () => Promise<void>,
  connectionState: () => ConnectionState,
): void {
  if (lateTokenPoll) return;
  lateTokenPoll = setInterval(() => {
    if (connectionState() !== 'error') {
      stopLateTokenWatch();
      return;
    }
    invoke('helper_token_ready')
      .then((ready) => {
        if (ready && connectionState() === 'error') {
          stopLateTokenWatch();
          void initialize();
        }
      })
      .catch(() => {});
  }, LATE_TOKEN_POLL_INTERVAL_MS);
}

/** Max time to wait on a cold-start capabilities probe before creating a session. */
const WORKSPACE_PROBE_TIMEOUT_MS = 3000;

/**
 * Await the workspace capabilities probe, bounded. On timeout or failure the
 * session simply proceeds without client tools (today's degraded behavior).
 * Used to close the cold-start race: client-tool declarations are fixed at
 * session create, so a first message that beats the startup probe would
 * otherwise permanently degrade the session.
 */
async function awaitWorkspaceProbe(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      useWorkspaceStore.getState().probe(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, WORKSPACE_PROBE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Probe is silent by design; proceed without tools.
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Client-tool declarations to send at session create, gated on the estate's
 * REAL capabilities: file-search needs the estate reachable (`available`);
 * passage retrieval additionally needs content preview (`contentEnabled`),
 * else get_file_passages would 404 forever while the prompt still prefers it.
 */
function selectWorkspaceChatTools(): ClientToolDeclaration[] {
  const { available, contentEnabled } = useWorkspaceStore.getState();
  if (available !== true) return [];
  return WORKSPACE_CHAT_TOOLS.filter(
    (t) => t.name !== 'get_file_passages' || contentEnabled === true,
  );
}

/** The server's answer when the policy turned the assistant off (#13240). */
function isAssistantOff(status: number, data: unknown): boolean {
  return status === 403 && (data as { code?: unknown } | null)?.code === 'assistant_off';
}

// ---------------------------------------------------------------------------
// Conversations and their answers
// ---------------------------------------------------------------------------

const emptyConversation = (): Conversation => ({
  sessionId: null,
  messages: [],
  isStreaming: false,
  turns: [],
  unread: false,
  reading: false,
  error: null,
  approvalNeeded: false,
  isFlagged: false,
  proposals: {},
  returnedText: null,
});

const conversationOf = (s: ChatState): Conversation => ({
  sessionId: s.sessionId,
  messages: s.messages,
  isStreaming: s.isStreaming,
  turns: s.turns,
  unread: s.unread,
  reading: s.reading,
  error: s.error,
  approvalNeeded: s.approvalNeeded,
  isFlagged: s.isFlagged,
  proposals: s.proposals,
  returnedText: s.returnedText,
});

/** Something in it only this window knows, so the server's copy must not replace it. */
const worthKeeping = (c: Conversation): boolean =>
  c.isStreaming || c.returnedText !== null || c.messages.some((m) => m.unsent);

const joinTexts = (...texts: (string | null)[]): string | null => texts.filter(Boolean).join('\n\n') || null;

/** Questions that were certainly not sent. */
const unsentTexts = (c: Conversation): string[] =>
  c.messages.filter((m) => m.unsent && !m.uncertain).map((m) => m.content);

/** The conversation with this key, on screen or parked; undefined once New closed it. */
function conversation(key: string): Conversation | undefined {
  const s = useChatStore.getState();
  return s.chatKey === key ? s : s.parked[key];
}

/** Change one conversation wherever it is; a closed one stays closed. */
function patchConversation(key: string, fn: (c: Conversation) => Partial<Conversation>): void {
  useChatStore.setState((s) => {
    if (s.chatKey === key) return fn(s);
    const parked = s.parked[key];
    return parked ? { parked: { ...s.parked, [key]: { ...parked, ...fn(parked) } } } : {};
  });
}

/**
 * A card left while it was sending has missed the answer, so it may have been
 * filed: its text is fixed, and its nonce makes a second send the same request.
 */
const settledCards = (cards: Conversation['proposals']): Conversation['proposals'] =>
  Object.fromEntries(
    Object.entries(cards).map(([id, c]) => [
      id,
      c.sending ? { ...c, sending: false, locked: true, error: 'maybe_sent' as const } : c,
    ]),
  );

/**
 * The store with `next` on screen. The conversation it replaces is parked
 * when it has something only this window knows. One that never got a session
 * is in no list, so its unsent questions come along into the box instead.
 */
function switchTo(s: ChatState, key: string, next: Conversation): Partial<ChatState> {
  const { [key]: _shown, ...parked } = s.parked;
  let returnedText = next.returnedText;
  if (s.sessionId || s.isStreaming) {
    if (worthKeeping(s)) parked[s.chatKey] = { ...conversationOf(s), error: null };
  } else {
    returnedText = joinTexts(returnedText, s.returnedText, ...unsentTexts(s));
  }
  return {
    ...next,
    proposals: settledCards(next.proposals),
    returnedText,
    isFlagged: next.isFlagged || (next.sessionId !== null && s.flagged[next.sessionId] === true),
    chatKey: key,
    parked,
  };
}

/** Tell the agent whether an answer is on its way in any conversation (it reads this as "in use"). */
function reportChatActive(): void {
  getTauriInvoke()
    .then((inv) => {
      if (!inv) return;
      const s = useChatStore.getState();
      const active = s.isStreaming || Object.values(s.parked).some((c) => c.isStreaming);
      inv('update_chat_active', { active }).catch(() => {});
    })
    .catch(() => {});
}

/** Close a conversation on the server, which also ends its answer. */
async function closeSession(config: AgentConfig, sessionId: string): Promise<void> {
  try {
    await helperRequest(config, `${config.api_url}/api/v1/helper/chat/sessions/${sessionId}`, { method: 'DELETE' });
  } catch (err) {
    console.error('[Helper] Failed to close session:', err);
  }
}

/** Counts what the person opened or asked, so that only the newest choice decides what is shown. */
let choice = 0;
/** Counts loads of the past conversations; only the newest one counts. */
let sessionsLoad = 0;

/**
 * With nothing at all on a stream for this long the connection is gone (a
 * computer that slept is never told). The server gives up a turn that makes no
 * progress after ten minutes; one that waits for approval may take the
 * longest approval wait an organization can set, an hour.
 */
export const STREAM_SILENCE_MS = 11 * 60 * 1000;
export const APPROVAL_SILENCE_MS = 65 * 60 * 1000;

/** How long opening or reading a conversation may take before it counts as failed. */
export const CREATE_TIMEOUT_MS = 60 * 1000;

class TimedOut extends Error {}

/** `request`, given up after `CREATE_TIMEOUT_MS`. */
async function inTime<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimedOut()), CREATE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const failureKind = (err: unknown) => (err instanceof TimedOut ? 'network' : thrownErrorKind(err));

/** Open a conversation. One that opens after the wait was given up is closed again. */
async function createSession(config: AgentConfig, body: string): Promise<Awaited<ReturnType<typeof helperRequest>>> {
  let givenUp = false;
  const created = helperRequest(config, `${config.api_url}/api/v1/helper/chat/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  created
    .then((res) => {
      const id = givenUp && res.ok ? (parseJson(res.body) as { id?: string } | null)?.id : undefined;
      if (id) void closeSession(config, id);
    })
    .catch(() => {});
  try {
    return await inTime(created);
  } catch (err) {
    givenUp = true;
    throw err;
  }
}

const parseJson = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
};

/**
 * Ask `text` in the conversation `key` and keep that conversation busy until
 * the answer is done or the connection is gone. Resolves once the server has
 * taken or refused the question; the answer goes on arriving after that.
 * `replaces` is the earlier copy of a question sent again.
 */
async function runTurn(key: string, text: string, replaces?: string): Promise<void> {
  const { agentConfig, connectionState, username } = useChatStore.getState();
  const current = conversation(key);
  if (!current || chatBusy(current)) return;
  if (!agentConfig || connectionState !== 'connected') {
    if (!replaces) patchConversation(key, (c) => ({ returnedText: joinTexts(c.returnedText, text) }));
    return;
  }

  const userMsg: ChatMessage = { id: crypto.randomUUID(), role: 'user', content: text, createdAt: new Date() };
  patchConversation(key, (c) => ({
    messages: [...c.messages.filter((m) => m.id !== replaces), userMsg],
    isStreaming: true,
    turns: [...c.turns, userMsg.id],
    unread: false,
    error: null,
  }));
  reportChatActive();

  const cursor: StreamCursor = { value: null };
  /** The question is on its way to the server, so from here on it may arrive. */
  let asked = false;
  let finished = false;
  let silence: ReturnType<typeof setTimeout> | undefined;
  const finish = (change: (c: Conversation) => Partial<Conversation> = () => ({})) => {
    if (finished) return;
    finished = true;
    clearTimeout(silence);
    patchConversation(key, (c) => {
      const turns = c.turns.filter((id) => id !== userMsg.id);
      const ended = {
        turns,
        isStreaming: turns.length > 0,
        approvalNeeded: turns.length > 0 && c.approvalNeeded && !cursor.waiting?.size,
        messages: c.messages.map((m) =>
          m.isStreaming && (turns.length === 0 || m.id === cursor.value) ? { ...m, isStreaming: false } : m,
        ),
      };
      return { ...ended, ...change({ ...c, ...ended }) };
    });
    reportChatActive();
  };
  /** The question did not go through. `back` returns it to the box, else it stays with "Try again". */
  const notTaken = (error: string | null, back: boolean) => {
    const parked = useChatStore.getState().parked[key];
    if (parked && !parked.sessionId) {
      // It never got a session, so no list leads back to it: all its questions go into the box on screen.
      finished = true;
      useChatStore.setState((s) => {
        const { [key]: _gone, ...rest } = s.parked;
        const texts = joinTexts(s.returnedText, parked.returnedText, ...unsentTexts(parked), text);
        return { parked: rest, returnedText: texts, error: error ?? s.error };
      });
      reportChatActive();
      return;
    }
    finish((c) =>
      back
        ? { messages: c.messages.filter((m) => m.id !== userMsg.id), returnedText: joinTexts(c.returnedText, text), error }
        : { messages: c.messages.map((m) => (m.id === userMsg.id ? { ...m, unsent: true } : m)), error },
    );
  };
  /** No answer came, and the server may have the question: reading the conversation again tells. */
  const unknown = () =>
    finish((c) => ({
      messages: c.messages.map((m) => (m.id === userMsg.id ? { ...m, unsent: true, uncertain: true } : m)),
      unread: true,
      error: 'unknown',
    }));
  /** The server answered with a refusal: the text goes back to the box. */
  const refused = (status: number, body: string) => {
    if (needsPrincipal(status, body, useChatStore.getState().principalStatus)) throw new PrincipalNeeded();
    const data = parseJson(body);
    if (isAssistantOff(status, data)) {
      // Not a chat error: the tab shows "the assistant isn't available" instead.
      useChatStore.setState({ assistantOff: true });
      notTaken(null, true);
      return;
    }
    // A 409 with a code has its own reason; without one, an answer is on its way.
    const busy = status === 409 && !(data as { code?: unknown } | null)?.code;
    notTaken(busy ? 'busy' : refusedError(data), true);
  };

  try {
    let sessionId = current.sessionId;
    if (!sessionId) {
      // Cold-start race: `available` is null until the startup probe finishes.
      // Declarations are fixed at create, so if a first message beats the
      // probe we briefly await it — otherwise the session is permanently
      // degraded (no tools). On timeout/failure we proceed without tools.
      if (useWorkspaceStore.getState().available === null) {
        await awaitWorkspaceProbe();
      }
      // Declare the workspace chat tools that the estate can actually serve;
      // core builds the bridged MCP server from them and drives file-search /
      // cited-RAG through the client executors.
      const clientTools = selectWorkspaceChatTools();
      const created = await createSession(
        agentConfig,
        JSON.stringify({
          ...(username ? { helperUser: username } : {}),
          ...(clientTools.length > 0 ? { clientTools } : {}),
        }),
      );
      if (!created.ok) {
        refused(created.status, created.body);
        return;
      }
      sessionId = (JSON.parse(created.body) as { id: string }).id;
      if (!conversation(key)) {
        // New was pressed meanwhile: nothing is asked, and no empty conversation stays behind.
        void closeSession(agentConfig, sessionId);
        return;
      }
      const id = sessionId;
      patchConversation(key, () => ({ sessionId: id }));
    }

    const streamSessionId = sessionId;
    // What this answer still says after the next question was asked belongs above that question.
    const set: SetConversation = (fn) =>
      patchConversation(key, (c) => {
        const change = fn(c);
        const next = c.turns[c.turns.indexOf(userMsg.id) + 1];
        const at = c.messages.findIndex((m) => m.id === next);
        if (!change.messages || at < 0) return change;
        const added = change.messages.slice(c.messages.length);
        const before = change.messages.slice(0, c.messages.length);
        return { ...change, messages: [...before.slice(0, at), ...added, ...before.slice(at)] };
      });
    let buffer = '';
    let taken = false;
    let closed = false;
    let cancel = () => {};
    const apply = (lines: string[]) => {
      if (finished) return;
      // Whether the conversation is still busy is `finish`'s to say: another question may be open.
      void processSSELines(lines, cursor, set, ({ isStreaming: _, ...partial }) => set(() => partial), streamSessionId);
      if (cursor.done) finish();
    };
    const connectionGone = () => {
      if (buffer.trim()) apply(buffer.split('\n'));
      if (finished) return;
      if (!taken) {
        unknown();
        return;
      }
      // With a newer question open, the server has ended this answer: nothing is lost.
      finish((c) => (c.turns.length > 0 ? {} : { error: c.error ?? 'interrupted', unread: true }));
      // The server may have gone on answering: a conversation that is not on
      // screen is read from there when the person goes back to it.
      useChatStore.setState((s) => {
        const left = s.parked[key];
        if (!left || worthKeeping(left)) return {};
        const { [key]: _gone, ...parked } = s.parked;
        return { parked };
      });
    };
    const heard = () => {
      clearTimeout(silence);
      if (finished) return;
      const limit = conversation(key)?.approvalNeeded ? APPROVAL_SILENCE_MS : STREAM_SILENCE_MS;
      silence = setTimeout(() => {
        cancel();
        connectionGone();
      }, limit);
    };

    heard();
    asked = true;
    const stream = await helperStreamRequest(
      agentConfig,
      `${agentConfig.api_url}/api/v1/helper/chat/sessions/${sessionId}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text, ...turnCapabilities() }),
      },
      (chunk) => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        apply(lines);
        heard();
      },
      // A refusal's body also arrives as one closed stream, before its status is known here.
      () => {
        closed = true;
        if (taken) connectionGone();
      },
    );
    if (finished) {
      // Given up as unknown in the meantime.
      stream.cancel();
      return;
    }
    if (!stream.ok) {
      refused(stream.status, buffer.trim());
      return;
    }
    taken = true;
    cancel = stream.cancel;
    if (closed) connectionGone();
  } catch (err) {
    if (!isPrincipalUnavailable(err)) {
      console.error('[Helper] Failed to send message:', err);
      if (asked && !neverSent(err)) unknown();
      else notTaken(failureKind(err), false);
      return;
    }
    // Nothing reached the assistant. Keep the question and send it once the
    // credential is back (the copy shown now is replaced).
    notTaken(null, false);
    useChatStore.setState(
      conversation(key)
        ? { principalBlocked: true, pendingRetry: () => resend(key, userMsg.id) }
        : { principalBlocked: true },
    );
  }
}

/** Send a question marked `unsent` again, in its own conversation. */
async function resend(key: string, messageId: string): Promise<void> {
  const message = conversation(key)?.messages.find((m) => m.id === messageId);
  if (message?.unsent) await runTurn(key, message.content, messageId);
}

/** The server's copy of a conversation, as messages. */
function serverMessages(body: string): ChatMessage[] {
  const rows = JSON.parse(body) as Array<{
    id: string;
    role: 'user' | 'assistant' | 'tool_use' | 'tool_result';
    content: string | null;
    toolName: string | null;
    toolOutput?: unknown;
    createdAt: string;
  }>;
  // Persisted tool_result rows carry toolOutput (the executed tool's return),
  // so ChatView's citation-resolution map and result cards work on reload —
  // otherwise citations render as raw [file:<id>|<path>] tokens and cards vanish.
  return rows.map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content ?? '',
    toolName: m.toolName ?? undefined,
    ...(m.role === 'tool_result' ? { toolOutput: m.toolOutput } : {}),
    createdAt: new Date(m.createdAt),
  }));
}

/**
 * The conversation with the server's copy in place of what was shown. Request
 * cards and questions the server does not have stay, at the end. An uncertain
 * question is settled by this: it is in the copy, or it was not sent. Only a
 * question there that matches none of ours leaves it open.
 */
function withServerCopy(c: Conversation, copy: ChatMessage[]): Partial<Conversation> {
  const asked = copy.filter((m) => m.role === 'user').map((m) => m.content.trim());
  const take = (m: ChatMessage): boolean => {
    const at = asked.indexOf(m.content.trim());
    if (at >= 0) asked.splice(at, 1);
    return at >= 0;
  };
  c.messages.filter((m) => m.role === 'user' && !m.unsent).forEach(take);
  const open = c.messages.filter((m) => m.unsent && !(m.uncertain && take(m)));
  const last = copy[copy.length - 1];
  const finished = !last || last.role === 'assistant';
  // Nothing of the answer is there yet: what is shown is as new, or newer.
  if (last?.role === 'user' && !c.messages.some((m) => m.uncertain)) return { unread: true, error: 'unfinished' };
  return {
    messages: [
      ...copy,
      ...c.messages.filter((m) => m.role === 'request_proposal'),
      ...open.map((m) => (m.uncertain && asked.length === 0 ? { ...m, uncertain: false } : m)),
    ],
    unread: !finished,
    error: finished ? null : 'unfinished',
  };
}

/** Read a conversation from the server again. What changed in it meanwhile is newer and stays. */
async function readAgain(key: string): Promise<void> {
  const { agentConfig } = useChatStore.getState();
  const before = conversation(key);
  if (!agentConfig || !before?.sessionId || before.reading || before.isStreaming) return;
  const settle = (fn: (c: Conversation) => Partial<Conversation>) =>
    patchConversation(key, (c) => ({ reading: false, ...(c.messages === before.messages ? fn(c) : {}) }));
  patchConversation(key, () => ({ reading: true }));
  try {
    const res = await inTime(
      helperRequest(agentConfig, `${agentConfig.api_url}/api/v1/helper/chat/sessions/${before.sessionId}/messages`, {
        method: 'GET',
      }),
    );
    if (!res.ok) {
      if (needsPrincipal(res.status, res.body, useChatStore.getState().principalStatus)) throw new PrincipalNeeded();
      settle(() => ({ error: refusedError(parseJson(res.body)) }));
      return;
    }
    const copy = serverMessages(res.body);
    settle((c) => withServerCopy(c, copy));
  } catch (err) {
    if (isPrincipalUnavailable(err)) {
      settle(() => ({}));
      useChatStore.setState({ principalBlocked: true, pendingRetry: () => readAgain(key) });
      return;
    }
    console.error('[Helper] Failed to read the conversation again:', err);
    settle(() => ({ error: failureKind(err) }));
  }
}

export const useChatStore = create<ChatState>((set, get) => ({
  connectionState: 'disconnected',
  connectionError: null,
  agentConfig: null,
  ...emptyConversation(),
  chatKey: crypto.randomUUID(),
  parked: {},
  flagged: {},
  username: null,
  sessions: [],
  sessionsLoading: false,
  sessionsFailed: false,
  assistantOff: false,
  principalStatus: 'not_supported',
  principalBlocked: false,
  pendingRetry: null,

  principalChanged: (status: PrincipalStatus) => {
    const previous = get().principalStatus;
    set({ principalStatus: status });
    if (status === 'ready' && previous !== 'ready') get().retryPersonal();
  },

  retryPersonal: () => {
    const { principalBlocked, pendingRetry } = get();
    if (!principalBlocked) return;
    set({ principalBlocked: false, pendingRetry: null });
    if (pendingRetry) {
      pendingRetry().catch((err) => console.error('[Helper] Retry after reconnecting failed:', err));
    }
  },

  initialize: async () => {
    // Avoid stacking concurrent inits (e.g. Retry pressed while a token poll is still running).
    const cs = get().connectionState;
    if (cs === 'connecting' || cs === 'waiting-for-token') return;
    // A fresh attempt (e.g. Retry) replaces any background wait from the last one.
    stopLateTokenWatch();

    set({ connectionState: 'connecting' });

    try {
      let config: AgentConfig;

      const invoke = await getTauriInvoke();
      if (invoke) {
        config = (await invoke('read_agent_config')) as AgentConfig;
      } else {
        // Dev fallback: read from env or local config
        const apiUrl = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_API_URL;
        const token = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_AGENT_TOKEN;
        const agentId = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_AGENT_ID;

        if (!apiUrl || !token || !agentId) {
          throw new Error('Not running in Tauri and VITE_API_URL/VITE_AGENT_TOKEN/VITE_AGENT_ID not set');
        }

        config = { api_url: apiUrl, token, agent_id: agentId };
      }

      // The OS account; Assist no longer asks for a name. helperUser keeps
      // carrying it until the server derives the owner itself (W04 Task 20).
      try {
        localStorage.removeItem(LEGACY_USERNAME_KEY);
      } catch {
        /* storage unavailable: nothing to delete */
      }
      const username = config.os_username || null;

      // In Tauri, the helper auth token is delivered over IPC by the agent and
      // may not be present at the instant the window opens. Show a transient
      // "connecting to agent" state while we wait for it. helper_token_ready
      // also reports a token the agent left on disk that this user can read,
      // so this only fails when no token exists at all — every request would
      // be refused.
      if (invoke) {
        // The IPC client stops after a permanent broker reject (for example
        // on Windows, when Assist started outside the active console session).
        // Restart it so Retry can recover once this session is eligible.
        try {
          await invoke('restart_ipc_if_stopped');
        } catch (err) {
          console.debug('[helper] restart_ipc_if_stopped failed:', err);
        }
        const TOKEN_POLL_INTERVAL_MS = 500;
        const TOKEN_POLL_MAX_ATTEMPTS = 20; // ~10s
        let ready = false;
        for (let attempt = 0; attempt < TOKEN_POLL_MAX_ATTEMPTS; attempt++) {
          try {
            ready = (await invoke('helper_token_ready')) as boolean;
          } catch (err) {
            ready = false;
            // Log on the last attempt so a broken IPC bridge (command throwing
            // every iteration) is visible without spamming on every poll tick.
            if (attempt === TOKEN_POLL_MAX_ATTEMPTS - 1) {
              console.warn(
                '[helper] helper_token_ready threw on final attempt — IPC bridge may be broken:',
                err,
              );
            } else {
              console.debug('[helper] helper_token_ready threw (attempt', attempt, '):', err);
            }
          }
          if (ready) break;
          // Surface the waiting state on the first miss so the UI updates.
          if (attempt === 0) {
            // Without `agentConfig`: nothing may ask the server before there is access.
            set({ connectionState: 'waiting-for-token', username });
          }
          await new Promise((resolve) => setTimeout(resolve, TOKEN_POLL_INTERVAL_MS));
        }

        if (!ready) {
          watchForLateHelperToken(
            invoke,
            () => get().initialize(),
            () => get().connectionState,
          );
          console.error('[Helper] Initialize failed: no helper token from the agent');
          set({ connectionState: 'error', connectionError: 'agent' });
          return;
        }
      }

      set({ agentConfig: config, connectionState: 'connected', connectionError: null, username });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[Helper] Initialize failed:', message);
      set({ connectionState: 'error', connectionError: 'settings' });
    }
  },

  loadSessions: async () => {
    const { agentConfig, username } = get();
    if (!agentConfig) return;

    const load = ++sessionsLoad;
    const finish = (result: Partial<ChatState>) => {
      if (load === sessionsLoad) set({ sessionsLoading: false, ...result });
    };
    set({ sessionsLoading: true });

    try {
      const params = username ? `?helperUser=${encodeURIComponent(username)}` : '';
      const res = await helperRequest(
        agentConfig,
        `${agentConfig.api_url}/api/v1/helper/chat/sessions${params}`,
        { method: 'GET' },
      );

      if (!res.ok) {
        if (needsPrincipal(res.status, res.body, get().principalStatus)) throw new PrincipalNeeded();
        throw new Error(`sessions ${res.status}`);
      }
      const sessions = parseJson(res.body);
      if (!Array.isArray(sessions)) throw new Error('sessions: not a list');
      finish({ sessions: sessions as SessionSummary[], sessionsFailed: false });
    } catch (err) {
      if (isPrincipalUnavailable(err)) {
        set({ principalBlocked: true, pendingRetry: () => get().loadSessions(), error: null });
        finish({});
        return;
      }
      console.error('[Helper] Failed to load sessions:', err);
      // Keep the last list: a dropped connection must not make it look empty.
      finish({ sessionsFailed: true });
    }
  },

  loadSession: async (id: string) => {
    const { agentConfig } = get();
    if (!agentConfig) return;
    const mine = ++choice;

    // What this window still holds of it is newer than the server's copy.
    const shown = get();
    if (shown.sessionId === id && worthKeeping(shown)) return;
    const held = Object.entries(shown.parked).find(([, c]) => c.sessionId === id);
    if (held) {
      set((s) => switchTo(s, held[0], held[1]));
      if (held[1].unread) await readAgain(held[0]);
      return;
    }

    try {
      const res = await helperRequest(
        agentConfig,
        `${agentConfig.api_url}/api/v1/helper/chat/sessions/${id}/messages`,
        { method: 'GET' },
      );
      // The person opened another conversation or asked something meanwhile.
      if (mine !== choice) return;

      if (!res.ok) {
        if (needsPrincipal(res.status, res.body, get().principalStatus)) throw new PrincipalNeeded();
        set({ error: refusedError(parseJson(res.body)) });
        return;
      }

      const messages = serverMessages(res.body);
      set((s) => switchTo(s, crypto.randomUUID(), { ...emptyConversation(), sessionId: id, messages }));
    } catch (err) {
      if (mine !== choice) return;
      if (isPrincipalUnavailable(err)) {
        set({ principalBlocked: true, pendingRetry: () => get().loadSession(id), error: null });
        return;
      }
      console.error('[Helper] Failed to load session:', err);
      set({ error: thrownErrorKind(err) });
    }
  },

  sendMessage: async (content: string) => {
    const text = content.trim();
    if (!text) return;
    choice++;
    await runTurn(get().chatKey, text);
  },

  retryMessage: (messageId: string) => {
    choice++;
    void resend(get().chatKey, messageId);
  },

  readAgain: () => readAgain(get().chatKey),

  clearMessages: async () => {
    const { agentConfig, sessionId } = get();
    choice++;
    // The new conversation is there at once; closing the old one, which also
    // ends its answer, may take as long as the connection does.
    // A question that was not sent comes along into the box.
    set((s) => ({
      ...emptyConversation(),
      returnedText: joinTexts(s.returnedText, ...unsentTexts(s)),
      chatKey: crypto.randomUUID(),
    }));
    reportChatActive();
    if (agentConfig && sessionId) await closeSession(agentConfig, sessionId);
  },

  flagSession: async (reason?: string) => {
    const { agentConfig, sessionId, chatKey } = get();
    if (!agentConfig || !sessionId) return;

    // Its own step: after a wait for the credential another conversation may be on screen.
    const flag = async (): Promise<void> => {
      try {
        const res = await helperRequest(
          agentConfig,
          `${agentConfig.api_url}/api/v1/helper/chat/sessions/${sessionId}/flag`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason }),
          },
        );

        if (res.ok) {
          set((s) => ({
            flagged: { ...s.flagged, [sessionId]: true },
            ...(s.sessionId === sessionId ? { isFlagged: true } : {}),
          }));
        } else if (needsPrincipal(res.status, res.body, get().principalStatus)) {
          throw new PrincipalNeeded();
        } else {
          patchConversation(chatKey, () => ({ error: refusedError(parseJson(res.body)) }));
        }
      } catch (err) {
        if (isPrincipalUnavailable(err)) {
          set({ principalBlocked: true, pendingRetry: flag, error: null });
          return;
        }
        console.error('[Helper] Failed to flag session:', err);
        patchConversation(chatKey, () => ({ error: thrownErrorKind(err) }));
      }
    };
    await flag();
  },
}));
