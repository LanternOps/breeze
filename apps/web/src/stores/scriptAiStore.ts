/**
 * Script Builder AI Zustand Store
 *
 * Manages state for the inline script editor AI assistant panel.
 * Uses a bridge pattern to communicate with the ScriptForm's
 * react-hook-form state without tight coupling.
 */

import { create } from 'zustand';
import { fetchWithAuth } from './auth';
import { extractApiError } from '@/lib/apiError';
import { decideChatToolExecution, type ChatApprovalPolicyRefusal } from '@/lib/chatToolApproval';
import { i18n } from '@/lib/i18n';
import type {
  AiApprovalAskReason,
  AiStreamEvent,
  ScriptBuilderContext,
  ScriptLanguage,
  OSType,
  ScriptRunAs,
} from '@breeze/shared';
import { randomUuid } from '@/lib/randomUuid';

// ============================================
// Types
// ============================================

export interface ScriptAiMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool_use' | 'tool_result';
  content: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolOutput?: unknown;
  toolUseId?: string;
  isError?: boolean;
  /** Set when an apply tool_result could not be applied to the editor (bridge
   *  missing, empty payload, or a throw). Drives the failure chip in the UI so
   *  the transcript doesn't show a success check next to the error banner. */
  applyFailed?: boolean;
  isStreaming?: boolean;
  createdAt: Date;
}

/**
 * Shape of the ScriptForm state. Used both for live reads/writes
 * via the bridge and for point-in-time snapshots (revert/redo).
 * Mirrors the form shape used by react-hook-form in ScriptForm.
 */
export interface ScriptFormSnapshot {
  name?: string;
  description?: string;
  content?: string;
  language?: ScriptLanguage;
  category?: string;
  osTypes?: OSType[];
  parameters?: Array<{
    name: string;
    type: 'string' | 'number' | 'boolean' | 'select';
    defaultValue?: string;
    required?: boolean;
    options?: string;
  }>;
  runAs?: ScriptRunAs;
  timeoutSeconds?: number;
}

/**
 * Bridge interface for the AI store to communicate with ScriptForm.
 * ScriptForm registers an implementation via `setBridge()`.
 */
export interface ScriptFormBridge {
  /** Read current form values */
  getFormValues: () => ScriptFormSnapshot;
  /** Write values into the form */
  setFormValues: (values: Partial<ScriptFormSnapshot>) => void;
  /** Take a snapshot of the current form state (for revert) */
  takeSnapshot: () => ScriptFormSnapshot;
  /** Restore a previously taken snapshot */
  restoreSnapshot: (snapshot: ScriptFormSnapshot) => void;
  /** Saved script id, when the editor holds an already-saved script */
  getScriptId?: () => string | null;
  /** Device the user pinned in the editor's test runner */
  getTestDeviceId?: () => string | null;
  /** Most recent test-run execution started from the editor */
  getLastTestExecutionId?: () => string | null;
}

interface PendingApproval {
  executionId: string;
  toolName: string;
  input: Record<string, unknown>;
  description: string;
  /** #11990: why the card asks, as the server's code; the card words it. */
  askReason?: AiApprovalAskReason;
  /** The approval-security policy refused an approve; the card links the still-pending request to Approvals. */
  policyRefusal?: ChatApprovalPolicyRefusal;
}

interface ScriptAiState {
  // State
  sessionId: string | null;
  messages: ScriptAiMessage[];
  isStreaming: boolean;
  isLoading: boolean;
  error: string | null;
  pendingApproval: PendingApproval | null;
  panelOpen: boolean;
  /** One-shot text to seed the AI input with (e.g. a research draft request). Never auto-sent. */
  draftInput: string | null;
  setDraftInput: (v: string | null) => void;
  hasApplied: boolean;
  hasReverted: boolean;
  formSnapshot: ScriptFormSnapshot | null;
  appliedSnapshot: ScriptFormSnapshot | null;
  isInterrupting: boolean;

  // Internal (not serialized)
  _bridge: ScriptFormBridge | null;

  // Actions — panel visibility
  togglePanel: () => void;
  openPanel: () => void;
  closePanel: () => void;

  // Actions — bridge
  setBridge: (bridge: ScriptFormBridge | null) => void;

  // Actions — revert / redo
  revert: () => void;
  redo: () => void;

  // Actions — session lifecycle
  createSession: (context?: ScriptBuilderContext) => Promise<void>;
  sendMessage: (content: string) => Promise<void>;
  approveExecution: (executionId: string, approved: boolean) => Promise<void>;
  interruptResponse: () => Promise<void>;
  closeSession: () => Promise<void>;
  clearError: () => void;
}

/**
 * Error text for a failed script-builder request. A server with no model
 * provider answers `code: 'ai_not_configured'`; show that plainly (localized)
 * rather than the raw API text, so the panel never just sits empty.
 */
function scriptAiRequestError(data: unknown, fallback: string): string {
  const code = data && typeof data === 'object' ? (data as { code?: unknown }).code : undefined;
  if (code === 'ai_not_configured') return i18n.t('errors:ai_not_configured');
  return extractApiError(data, fallback);
}

// ============================================
// Apply tool names — when we see these in tool_result, we apply to the form
// ============================================

const APPLY_TOOL_NAMES = new Set(['apply_script_code', 'apply_script_metadata']);

// Normalise tool name that may come with MCP server prefix
function isApplyTool(toolName: string | undefined): boolean {
  if (!toolName) return false;
  // The tool name may arrive as "mcp__script_builder__apply_script_code"
  const base = toolName.includes('__') ? toolName.split('__').pop()! : toolName;
  return APPLY_TOOL_NAMES.has(base);
}

function baseToolName(toolName: string): string {
  return toolName.includes('__') ? toolName.split('__').pop()! : toolName;
}

/** Build the session context from the editor bridge: snapshot plus the saved
 *  script id / pinned test device / last test run, when the form knows them.
 *  Exported for ScriptAiPanel's mount-time session create. */
export function buildEditorContext(bridge: ScriptFormBridge | null): ScriptBuilderContext | undefined {
  if (!bridge) return undefined;
  const context: ScriptBuilderContext = {
    editorSnapshot: bridge.getFormValues() as ScriptBuilderContext['editorSnapshot'],
  };
  const scriptId = bridge.getScriptId?.();
  if (scriptId) context.scriptId = scriptId;
  const targetDeviceId = bridge.getTestDeviceId?.();
  if (targetDeviceId) context.targetDeviceId = targetDeviceId;
  const lastTestExecutionId = bridge.getLastTestExecutionId?.();
  if (lastTestExecutionId) context.lastTestExecutionId = lastTestExecutionId;
  return context;
}

// ============================================
// Store
// ============================================

export const useScriptAiStore = create<ScriptAiState>()(
  (set, get) => ({
    sessionId: null,
    messages: [],
    isStreaming: false,
    isLoading: false,
    error: null,
    pendingApproval: null,
    panelOpen: false,
    draftInput: null,
    setDraftInput: (v) => set({ draftInput: v }),
    hasApplied: false,
    hasReverted: false,
    formSnapshot: null,
    appliedSnapshot: null,
    isInterrupting: false,
    _bridge: null,

    // Panel visibility
    togglePanel: () => set((s) => ({ panelOpen: !s.panelOpen })),
    openPanel: () => set({ panelOpen: true }),
    closePanel: () => set({ panelOpen: false }),

    // Bridge
    setBridge: (bridge) => set({ _bridge: bridge }),

    // Revert — restore the last snapshot, save current state for redo
    revert: () => {
      const { _bridge, formSnapshot } = get();
      if (!_bridge || !formSnapshot) return;
      const currentState = _bridge.takeSnapshot();
      _bridge.restoreSnapshot(formSnapshot);
      set({ hasApplied: false, hasReverted: true, appliedSnapshot: currentState });
    },

    // Redo — re-apply the reverted changes
    redo: () => {
      const { _bridge, appliedSnapshot } = get();
      if (!_bridge || !appliedSnapshot) return;
      const currentState = _bridge.takeSnapshot();
      _bridge.restoreSnapshot(appliedSnapshot);
      set({ hasApplied: true, hasReverted: false, formSnapshot: currentState, appliedSnapshot: null });
    },

    clearError: () => set({ error: null }),

    // ============================================
    // Session lifecycle
    // ============================================

    createSession: async (context?: ScriptBuilderContext) => {
      set({ isLoading: true, error: null });
      try {
        const res = await fetchWithAuth('/ai/script-builder/sessions', {
          method: 'POST',
          body: JSON.stringify({ context }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => null);
          throw new Error(scriptAiRequestError(data, i18n.t('ai:workspaceChatPanel.errors.start')));
        }
        const data = await res.json();
        set({
          sessionId: data.id,
          messages: [],
          isLoading: false,
          hasApplied: false,
          hasReverted: false,
          formSnapshot: null,
          appliedSnapshot: null,
          pendingApproval: null,
        });
      } catch (err) {
        set({
          error: err instanceof Error ? err.message : i18n.t('ai:workspaceChatPanel.errors.start'),
          isLoading: false,
        });
      }
    },

    sendMessage: async (content: string) => {
      const trimmedContent = content.trim();
      if (!trimmedContent) return;

      const { sessionId, isStreaming, isLoading, _bridge } = get();

      // Prevent duplicate submits while a turn is in-flight
      if (isStreaming || isLoading) return;

      // Create session if needed — use current editor state as context
      if (!sessionId) {
        await get().createSession(buildEditorContext(_bridge));
      }

      const currentSessionId = get().sessionId;
      if (!currentSessionId) return;

      // Add user message optimistically
      const userMsgId = randomUuid();
      const userMsg: ScriptAiMessage = {
        id: userMsgId,
        role: 'user',
        content: trimmedContent,
        createdAt: new Date(),
      };

      set((s) => ({
        messages: [...s.messages, userMsg],
        isStreaming: true,
        error: null,
        pendingApproval: null,
      }));

      try {
        // Build editor context from bridge for system prompt refresh
        const editorContext = buildEditorContext(get()._bridge);

        const res = await fetchWithAuth(
          `/ai/script-builder/sessions/${currentSessionId}/messages`,
          {
            method: 'POST',
            body: JSON.stringify({
              content: trimmedContent,
              editorContext,
            }),
          }
        );

        if (!res.ok) {
          const data = await res.json().catch(() => null);

          // Conflict — remove optimistic message
          if (res.status === 409) {
            set((s) => ({
              messages: s.messages.filter((m) => m.id !== userMsgId),
              error: extractApiError(data, i18n.t('ai:scriptAssistant.errors.busy')),
            }));
            return;
          }

          throw new Error(scriptAiRequestError(data, i18n.t('ai:workspaceChatPanel.errors.send')));
        }

        // Process SSE stream
        const reader = res.body?.getReader();
        if (!reader) throw new Error(i18n.t('ai:errors.noResponseBody'));

        const decoder = new TextDecoder();
        let buffer = '';
        let currentAssistantId: string | null = null;
        let snapshotTakenThisTurn = false;
        let consecutiveParseFailures = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            if (line.startsWith('data:')) {
              const jsonStr = line.slice(5).trim();
              if (!jsonStr) continue;

              let event: AiStreamEvent;
              try {
                event = JSON.parse(jsonStr) as AiStreamEvent;
                consecutiveParseFailures = 0;
              } catch (parseErr) {
                consecutiveParseFailures++;
                console.error('[ScriptAI] Failed to parse SSE JSON:', jsonStr.slice(0, 200), parseErr);
                if (consecutiveParseFailures >= 5) {
                  set({ error: i18n.t('ai:scriptAssistant.errors.streamCorrupted'), isStreaming: false });
                  reader.cancel().catch((e) => console.warn('[ScriptAI] Cancel failed:', e));
                  return;
                }
                continue;
              }

              try {
                const result = processScriptStreamEvent(
                  event,
                  set,
                  get,
                  currentAssistantId,
                  snapshotTakenThisTurn,
                );
                currentAssistantId = result.currentAssistantId;
                snapshotTakenThisTurn = result.snapshotTaken;
              } catch (processErr) {
                console.error('[ScriptAI] Error processing SSE event:', event.type, processErr);
              }
            }
          }
        }
      } catch (err) {
        set({
          error: err instanceof Error ? err.message : i18n.t('ai:scriptAssistant.errors.send'),
          isStreaming: false,
        });
      } finally {
        // Ensure isStreaming is always reset
        const state = get();
        if (state.isStreaming) {
          set({ isStreaming: false });
        }
      }
    },

    approveExecution: async (executionId: string, approved: boolean) => {
      const { sessionId } = get();
      if (!sessionId) return;

      const result = await decideChatToolExecution(
        `/ai/script-builder/sessions/${sessionId}/approve/${executionId}`,
        approved,
        i18n.t('ai:errors.approval'),
      );
      if (result.kind === 'decided') {
        set({ pendingApproval: null });
        return;
      }
      if (result.kind === 'policy_refused') {
        // Still pending: the card links it to the Approvals page.
        const refusal = result.refusal;
        set((s) => (s.pendingApproval?.executionId === executionId
          ? { pendingApproval: { ...s.pendingApproval, policyRefusal: refusal } }
          : {}));
        return;
      }
      if (result.kind === 'already_decided') {
        // Decided elsewhere first: nothing left to decide on this card.
        set((s) => (s.pendingApproval?.executionId === executionId ? { pendingApproval: null } : {}));
      }
      // Any other failure was already toasted.
    },

    interruptResponse: async () => {
      const { sessionId } = get();
      if (!sessionId) return;

      set({ isInterrupting: true });
      try {
        const res = await fetchWithAuth(
          `/ai/script-builder/sessions/${sessionId}/interrupt`,
          { method: 'POST' }
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.interrupted === false) {
          set({ error: data.reason || i18n.t('ai:workspaceChatPanel.errors.interrupt') });
        }
      } catch (err) {
        console.error('[ScriptAI] Interrupt failed:', err);
        set({ error: i18n.t('ai:workspaceChatPanel.errors.interrupt') });
      } finally {
        set({ isInterrupting: false });
      }
    },

    closeSession: async () => {
      const { sessionId } = get();
      if (!sessionId) return;

      try {
        const res = await fetchWithAuth(
          `/ai/script-builder/sessions/${sessionId}`,
          { method: 'DELETE' }
        );
        if (!res.ok) {
          set({ error: i18n.t('ai:errors.closeSession') });
          return;
        }
        set({
          sessionId: null,
          messages: [],
          hasApplied: false,
          hasReverted: false,
          formSnapshot: null,
          appliedSnapshot: null,
          pendingApproval: null,
        });
      } catch (err) {
        console.error('[ScriptAI] Failed to close session:', err);
        set({ error: i18n.t('ai:errors.closeSession') });
      }
    },
  })
);

// ============================================
// SSE Event Processor
// ============================================

interface ProcessResult {
  currentAssistantId: string | null;
  snapshotTaken: boolean;
}

export function processScriptStreamEvent(
  event: AiStreamEvent,
  set: (fn: (s: ScriptAiState) => Partial<ScriptAiState>) => void,
  get: () => ScriptAiState,
  currentAssistantId: string | null,
  snapshotTakenThisTurn: boolean,
): ProcessResult {
  switch (event.type) {
    case 'message_start': {
      const msg: ScriptAiMessage = {
        id: event.messageId,
        role: 'assistant',
        content: '',
        isStreaming: true,
        createdAt: new Date(),
      };
      set((s) => ({ messages: [...s.messages, msg] }));
      return { currentAssistantId: event.messageId, snapshotTaken: snapshotTakenThisTurn };
    }

    case 'content_delta': {
      if (currentAssistantId) {
        set((s) => ({
          messages: s.messages.map((m) =>
            m.id === currentAssistantId
              ? { ...m, content: m.content + event.delta }
              : m
          ),
        }));
      }
      return { currentAssistantId, snapshotTaken: snapshotTakenThisTurn };
    }

    case 'tool_use_start': {
      const toolMsg: ScriptAiMessage = {
        id: `tool-${event.toolUseId}`,
        role: 'tool_use',
        content: '',
        toolName: event.toolName,
        toolInput: event.input && Object.keys(event.input).length > 0 ? event.input : undefined,
        toolUseId: event.toolUseId,
        createdAt: new Date(),
      };
      set((s) => ({ messages: [...s.messages, toolMsg] }));
      return { currentAssistantId, snapshotTaken: snapshotTakenThisTurn };
    }

    case 'tool_result': {
      const resultMsg: ScriptAiMessage = {
        id: `result-${event.toolUseId}`,
        role: 'tool_result',
        content: typeof event.output === 'string'
          ? event.output
          : JSON.stringify(event.output, null, 2),
        toolOutput: event.output as Record<string, unknown>,
        toolUseId: event.toolUseId,
        isError: event.isError,
        createdAt: new Date(),
      };
      set((s) => ({ messages: [...s.messages, resultMsg] }));

      // Find the corresponding tool_use message to get the tool name
      const state = get();
      const toolUseMsg = state.messages.find(
        (m) => m.role === 'tool_use' && m.toolUseId === event.toolUseId
      );
      const toolName = toolUseMsg?.toolName;

      // If this is an apply tool result, apply changes to the form via bridge
      if (toolName && isApplyTool(toolName) && !event.isError) {
        const bridge = state._bridge;

        // Surface an apply failure: set the error banner AND flag the just-added
        // tool_result message so its transcript chip shows failure instead of a
        // success check (which would contradict the banner).
        const failApply = (message: string) =>
          set((s) => ({
            error: message,
            messages: s.messages.map((m) =>
              m.id === `result-${event.toolUseId}` ? { ...m, applyFailed: true } : m
            ),
          }));

        // No bridge means the editor isn't mounted/registered. Don't silently
        // drop the change (and don't let the chat imply success) — surface it.
        if (!bridge) {
          console.warn('[ScriptAI] Apply tool result arrived but no editor bridge is registered; changes were not applied.');
          failApply(i18n.t('ai:scriptAssistant.errors.editorNotReady'));
          return { currentAssistantId, snapshotTaken: snapshotTakenThisTurn };
        }

        try {
          const output = typeof event.output === 'string'
            ? JSON.parse(event.output)
            : event.output;

          const base = baseToolName(toolName);
          const values: Partial<ScriptFormSnapshot> = {};

          if (base === 'apply_script_code') {
            if (output.code != null) values.content = output.code;
            if (output.language != null) values.language = output.language;
          } else if (base === 'apply_script_metadata') {
            if (output.name != null) values.name = output.name;
            if (output.description != null) values.description = output.description;
            if (output.category != null) values.category = output.category;
            if (output.osTypes != null) values.osTypes = output.osTypes;
            if (output.parameters != null) values.parameters = output.parameters;
            if (output.runAs != null) values.runAs = output.runAs;
            if (output.timeoutSeconds != null) values.timeoutSeconds = output.timeoutSeconds;
          }

          // An apply tool that carried nothing usable would leave the editor
          // unchanged while the chat implies "applied" — surface it instead of
          // claiming success. This is the failure mode the apply pipeline must
          // never hide (see #568 fallout / PR #1453).
          if (Object.keys(values).length === 0) {
            console.warn('[ScriptAI] Apply tool result had no usable fields for', base);
            failApply(i18n.t('ai:scriptAssistant.errors.nothingToApply'));
            return { currentAssistantId, snapshotTaken: snapshotTakenThisTurn };
          }

          // Snapshot before the first real apply this turn (enables Revert).
          let didSnapshot = snapshotTakenThisTurn;
          if (!didSnapshot) {
            const snapshot = bridge.takeSnapshot();
            set(() => ({ formSnapshot: snapshot }));
            didSnapshot = true;
          }

          bridge.setFormValues(values);
          set(() => ({ hasApplied: true, hasReverted: false, appliedSnapshot: null, error: null }));
          return { currentAssistantId, snapshotTaken: didSnapshot };
        } catch (applyErr) {
          console.error('[ScriptAI] Failed to apply tool result to form:', applyErr);
          failApply(i18n.t('ai:scriptAssistant.errors.applyFailed'));
          return { currentAssistantId, snapshotTaken: snapshotTakenThisTurn };
        }
      }

      return { currentAssistantId, snapshotTaken: snapshotTakenThisTurn };
    }

    case 'approval_required': {
      set(() => ({
        pendingApproval: {
          executionId: event.executionId,
          toolName: event.toolName,
          input: event.input,
          description: event.description,
          askReason: event.askReason,
        },
      }));
      return { currentAssistantId, snapshotTaken: snapshotTakenThisTurn };
    }

    case 'message_end': {
      if (currentAssistantId) {
        set((s) => ({
          messages: s.messages.map((m) =>
            m.id === currentAssistantId ? { ...m, isStreaming: false } : m
          ),
        }));
      }
      return { currentAssistantId: null, snapshotTaken: snapshotTakenThisTurn };
    }

    case 'error': {
      set(() => ({ error: event.message, isStreaming: false }));
      return { currentAssistantId, snapshotTaken: snapshotTakenThisTurn };
    }

    case 'done': {
      set(() => ({ isStreaming: false }));
      return { currentAssistantId: null, snapshotTaken: snapshotTakenThisTurn };
    }

    // Ignore events not relevant to script builder (plan_*, title_updated, etc.)
    default:
      return { currentAssistantId, snapshotTaken: snapshotTakenThisTurn };
  }
}
