/** Shared doubles for the chatController.*.test.ts files. Never imported by the pane. */
import { vi } from 'vitest';
import { ChatController, type ChatApi, type ThreadMessage } from './chatController';
import type { StreamCallbacks } from '../api/client';
import type { HostAdapter } from '../host/types';
import type { SessionHistory, SessionMessage } from '../api/types';

export function historyRow(role: string, fields: Partial<SessionMessage> = {}): SessionMessage {
  return {
    id: 'm', role, content: null, contentBlocks: null, toolName: null, toolInput: null,
    toolOutput: null, toolUseId: null, createdAt: new Date().toISOString(), ...fields,
  };
}

export function historyOf(
  messages: SessionMessage[],
  extra: Partial<SessionHistory> = {},
  status = 'active',
): SessionHistory {
  return {
    session: {
      id: 'sess-1', status, title: null, workbookName: null, model: 'm', turnCount: 1,
      totalInputTokens: 0, totalOutputTokens: 0, totalCostCents: 0, createdAt: '', lastActivityAt: null,
    },
    messages,
    ...extra,
  };
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A controller on fakes; `streams` holds the callbacks of every stream it opened. */
export function setup(
  options: { api?: Partial<ChatApi>; host?: Partial<HostAdapter> } = {},
) {
  const streams: StreamCallbacks[] = [];
  let sessions = 0;
  const api: ChatApi = {
    createSession: vi.fn(async () => {
      sessions += 1;
      return { sessionId: `sess-${sessions}`, writeMode: 'readwrite' as const, writeApproval: 'ask' as const };
    }),
    sendMessage: vi.fn(async () => undefined),
    postToolResult: vi.fn(async () => undefined),
    streamEvents: vi.fn((_id: string, callbacks: StreamCallbacks) => {
      streams.push(callbacks);
      callbacks.onOpen?.();
      return { stop: vi.fn() };
    }),
    getSession: vi.fn(async () => historyOf([])),
    listSessions: vi.fn(async () => []),
    flagSession: vi.fn(async () => undefined),
    stopSession: vi.fn(async () => ({ stopped: true as const })),
    ...options.api,
  };
  const execute = vi.fn(async (_input: Record<string, unknown>): Promise<unknown> => ({ written: true }));
  const host: HostAdapter = {
    captureContext: async () => undefined,
    captureName: async () => undefined,
    captureSelectionAddress: async () => undefined,
    subscribeSelectionChanged: () => () => {},
    toolExecutors: { write_range: execute, read_range: async () => ({ cells: [] }) },
    mutatingTools: new Set(['write_range']),
    buildPreview: async (toolName) => ({ kind: 'summary', toolName, target: 'A1', description: 'Write' }),
    ...options.host,
  };
  const controller = new ChatController({ api, host });
  return { api, controller, execute, streams };
}

export const write = (toolUseId: string) => ({
  type: 'tool_request' as const, toolUseId, toolName: 'write_range', input: { address: 'A1' }, mutating: true,
});

export const completed = (toolUseId: string, status: 'success' | 'error' | 'rejected' | 'timeout') => ({
  type: 'tool_completed' as const, toolUseId, toolName: 'write_range', status, redactions: [], blockReason: null,
});

export const userTexts = (thread: ThreadMessage[]): string[] =>
  thread.flatMap((m) => (m.kind === 'user' ? [m.text] : []));

export const texts = (thread: ThreadMessage[]): string[] =>
  thread.map((m) => (m.kind === 'tool' ? `[${m.toolName}:${m.status}]` : m.text));
