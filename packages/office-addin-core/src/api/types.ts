/**
 * /client-ai wire types. THE single place event names/payloads appear (D1).
 * SSE names mirror Plan 2's CLIENT_AI_SSE_EVENTS (apps/api/src/routes/clientAi/sse.ts)
 * — the data JSON does NOT repeat the type; the client discriminates on the
 * SSE `event:` field (see Contract reconciliation).
 */

export type CellValue = string | number | boolean | null;

/**
 * Host tool layer signature: one wire-tool executor. Lives here (host-neutral)
 * so the HostAdapter contract and the Excel dispatcher both reference the same
 * shape without the core depending on the Excel modules.
 */
export type ToolExecutor = (input: Record<string, unknown>) => Promise<unknown>;

/**
 * Before/after preview for a mutating tool request (spec §5). The generic union
 * every host's `buildPreview` collapses to: a `grid` carries a real before/after
 * matrix (revertible writes), a `summary` is a one-line description, and `text`
 * carries the full proposed prose (an email draft body) so the user approves the
 * actual content rather than a one-line summary — `before` is set only when an
 * existing draft is being revised. Owned here (host-neutral) — it only
 * references `CellValue`.
 */
export type WritePreview = (
  | {
      kind: 'grid';
      toolName: string;
      target: string;
      before: CellValue[][];
      after: CellValue[][];
      changedCount: number;
    }
  | { kind: 'summary'; toolName: string; target: string; description: string }
  | { kind: 'text'; toolName: string; target: string; before?: string; after: string }
) & {
  /**
   * Set by a host whose tool writes to an IMPLICIT target (the current
   * selection, the open email) rather than one named in the input. Captured
   * when the preview is built, i.e. when the change is proposed. The store
   * calls it right before executing: null means the target is still the one
   * the user saw on the card; a string is the reason it moved, and the write
   * is refused. Local to the pane — never sent over the wire.
   */
  targetCheck?: TargetCheck;
  /**
   * Input fields that pin the write to the target resolved when the change was
   * proposed (for example a worksheet's or slide's stable id), so Apply writes
   * exactly where the card said even if the user has moved on since. The
   * store merges them over the request's input when it executes, and into the
   * revert of a logged change. Local to the pane — never sent over the wire.
   */
  targetInput?: Record<string, unknown>;
};

/** See WritePreview.targetCheck. Resolves null when unchanged, else a reason. */
export type TargetCheck = () => Promise<string | null>;

export type DlpRedaction = { rule: string; count: number; location: string };
export type TurnUsage = { inputTokens: number; outputTokens: number; costCents: number };

export type ToolResultStatus = 'success' | 'error' | 'rejected';
export type ToolCompletedStatus = ToolResultStatus | 'timeout';

export const CLIENT_AI_SSE_EVENTS = [
  'message_delta',
  'tool_request',
  'tool_completed',
  'turn_complete',
  'session_error',
  'ping',
] as const;

export type ClientAiStreamEvent =
  | { type: 'message_delta'; text: string }
  | {
      type: 'tool_request';
      toolUseId: string;
      toolName: string;
      input: Record<string, unknown>;
      mutating: boolean;
      /**
       * The organization's write approval as the server last read it for this
       * session. Anything but 'allow_auto' switches Auto-apply off in the pane.
       */
      writeApproval?: WriteApproval;
    }
  | {
      type: 'tool_completed';
      toolUseId: string;
      toolName: string;
      status: ToolCompletedStatus;
      redactions: DlpRedaction[];
      blockReason: string | null;
    }
  | { type: 'turn_complete'; usage: TurnUsage | null }
  | { type: 'session_error'; message: string }
  | { type: 'ping' };

export type WorkbookContextKind = 'selection' | 'sheet' | 'none';

/** Per-message context chip payload (Plan 2 workbookContextSchema). */
export type WorkbookContext = {
  kind: WorkbookContextKind;
  address?: string;
  sheetName?: string;
  cells?: CellValue[][];
  /**
   * Linear-text context (Word and other grid-less hosts). Additive: Excel
   * never sets it — its context chip is grid-shaped (`cells`/`address`).
   */
  text?: string;
  /**
   * The range was too large to send: only its address goes. For the line under
   * the question in the pane; the controller takes it off before sending.
   */
  tooLarge?: boolean;
  /**
   * Which one of several it is, where the document can change under an open pane
   * (Outlook: subject and id of the email). Notes for the pane, like `tooLarge`.
   */
  title?: string;
  itemId?: string;
};

/**
 * Office hosts the add-in can run inside. Threaded from the per-host pane shell
 * so the server serves the matching tool registry + system prompt — without it
 * the server defaults to 'excel'.
 */
export const CLIENT_HOSTS = ['excel', 'word', 'powerpoint', 'outlook'] as const;
export type ClientHost = (typeof CLIENT_HOSTS)[number];

export type WriteMode = 'readwrite' | 'readonly';
/**
 * Org gate for pane auto-apply. The server owns the setting and tells the pane
 * (session create, history, each turn's start, each tool request); the pane
 * enforces it. 'ask' = no auto-apply.
 */
export type WriteApproval = 'ask' | 'allow_auto';

/** POST /client-ai/sessions response — carries the effective write governance. */
export type SessionCreated = {
  sessionId: string;
  writeMode: WriteMode;
  writeApproval: WriteApproval;
};

export type SendMessageBody = { content: string; workbookContext?: WorkbookContext };

/**
 * POST /client-ai/sessions/:id/messages 202 body. `writeApproval` is the org's
 * current write policy at the start of the turn (absent from older servers).
 */
/** `turnId` names the answer for a Stop; an older Breeze does not send it. */
export type SendMessageAccepted = { accepted: true; writeApproval?: WriteApproval; turnId?: string };

export type ToolResultBody = { toolUseId: string; status: ToolResultStatus; output?: unknown };

export type ClientAiTemplate = {
  id: string;
  name: string;
  description: string | null;
  category: string | null;
  body: string;
};

export type SessionSummary = {
  id: string;
  status: string;
  title: string | null;
  workbookName: string | null;
  model: string;
  turnCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostCents: number;
  createdAt: string;
  lastActivityAt: string | null;
};

/**
 * Body of POST /client-ai/sessions — tags the session with the open workbook
 * and (optionally) the host so the server serves the matching registry/prompt.
 */
export type CreateSessionBody = { workbookName?: string; host?: ClientHost };

/** One row in the per-user conversation history list (GET /client-ai/sessions). */
export type SessionListItem = {
  id: string;
  title: string | null;
  workbookName: string | null;
  status: string;
  createdAt: string;
  lastActivityAt: string | null;
  updatedAt: string;
  messageCount: number;
};

export type SessionMessage = {
  id: string;
  role: string;
  content: string | null;
  contentBlocks: unknown;
  toolName: string | null;
  toolInput: unknown;
  toolOutput: unknown;
  toolUseId: string | null;
  /**
   * How the action ended, the same on its request and its result; null, or absent
   * from an older Breeze: not known, and never to be shown as done.
   */
  toolStatus?: 'completed' | 'failed' | 'rejected' | 'timed_out' | null;
  createdAt: string;
};

/** POST /client-ai/sessions/:id/stop. Pressing it twice, or with nothing running, is no error. */
export type SessionStopped = { stopped: true } | { stopped: false; reason: 'not_running' };

/**
 * GET /client-ai/sessions/:id. `writeApproval` is the org's CURRENT write
 * policy, read when the history is fetched; anything but 'allow_auto'
 * (including an absent field) is treated as 'ask'.
 */
export type SessionHistory = {
  session: SessionSummary;
  messages: SessionMessage[];
  writeApproval?: WriteApproval;
  /**
   * Whether Breeze is working on an answer right now. null: Breeze itself does not
   * know, so nobody does. Absent (an older Breeze): the last rows may tell.
   */
  running?: boolean | null;
  /** The answer that runs, when `running` is true. */
  turnId?: string;
};
