import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import type { CreateTicketFromChatInput } from '@breeze/shared';

const storageHarness = vi.hoisted(() => {
  const data = new Map<string, string>();
  const localStorageMock = {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      data.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      data.delete(key);
    }),
    clear: vi.fn(() => {
      data.clear();
    }),
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: localStorageMock,
    configurable: true,
  });
  return { data, localStorageMock };
});

const viewer = vi.hoisted(() => ({ permissions: [] as Array<{ resource: string; action: string }> }));
vi.mock('./auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: { getState: () => ({ user: { permissions: viewer.permissions } }) },
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

vi.mock('../components/shared/Toast', () => ({
  showToast: vi.fn(),
}));

import { showToast } from '../components/shared/Toast';
import { fetchWithAuth } from './auth';
import { navigateTo } from '@/lib/navigation';
import { useWorkspaceStore, type TabState } from './workspaceStore';

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const showToastMock = vi.mocked(showToast);

const makeResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

function tab(over: Partial<TabState> = {}): TabState {
  return {
    id: 'tab-1',
    sessionId: 'session-1',
    title: 'Chat',
    isTitleCustom: false,
    contextLabel: null,
    pageContext: null,
    messages: [],
    chatRuns: {},
    isStreaming: false,
    isLoading: false,
    error: null,
    errorCode: null,
    errorDetail: null,
    retryTarget: null,
    pendingApproval: null,
    pendingPlan: null,
    activePlan: null,
    approvalMode: 'auto_approve',
    isPaused: false,
    isInterrupting: false,
    isFlagged: false,
    unreadCount: 0,
    hasApprovalPending: false,
    orgId: null,
    deviceId: null,
    deviceLabel: null,
    m365ConnectionId: null,
    composerDraft: '',
    joinedMidResponse: false,
    errorAction: null,
    // A known plain chat: these suites cover plain-session behaviour, and an
    // unknown mode would make the first send look up a Wisp grant first
    // (#10142, workspaceStore.wisp.test.ts).
    wisp: { kind: 'plain' },
    ...over,
  };
}

const ticketPayload: CreateTicketFromChatInput = {
  subject: 'S',
  description: 'P',
  status: 'open',
  timeMinutes: 0,
  billable: true,
};

function warningToasts() {
  return showToastMock.mock.calls.filter(([toast]) => toast.type === 'warning');
}

const pendingApproval = (over: Partial<TabState['pendingApproval'] & object> = {}) => ({
  executionId: 'exec-1',
  toolName: 'file_operations',
  input: {},
  description: 'Read a file',
  intentBacked: true,
  selfApprovalRequestId: 'ap-1',
  ...over,
});

describe('workspace store clearPendingApproval', () => {
  // Wired to AiApprovalDialog's onIntentDecided: after an inline sole-operator
  // self-approve the intent is settled server-side, so the tab's card AND its
  // approval badge must both go away.
  beforeEach(() => {
    vi.clearAllMocks();
    storageHarness.data.clear();
    useWorkspaceStore.setState({
      tabs: [
        tab({ id: 'tab-1', pendingApproval: pendingApproval(), hasApprovalPending: true }),
        tab({
          id: 'tab-2',
          sessionId: 'session-2',
          pendingApproval: pendingApproval({ executionId: 'exec-2', selfApprovalRequestId: 'ap-2' }),
          hasApprovalPending: true,
        }),
      ],
      activeTabId: 'tab-1',
      _readers: new Map(),
    });
  });

  const tabById = (id: string) => useWorkspaceStore.getState().tabs.find(t => t.id === id)!;

  it('nulls pendingApproval AND resets hasApprovalPending for the target tab', () => {
    useWorkspaceStore.getState().clearPendingApproval('tab-1');

    expect(tabById('tab-1').pendingApproval).toBeNull();
    // Dropping this reset leaves a stale approval badge on the tab forever
    // after a self-approve — invisible to every other test.
    expect(tabById('tab-1').hasApprovalPending).toBe(false);
  });

  it('leaves a sibling tab untouched (no wrong-tab clear in a multi-tab workspace)', () => {
    useWorkspaceStore.getState().clearPendingApproval('tab-1');

    expect(tabById('tab-2').pendingApproval).not.toBeNull();
    expect(tabById('tab-2').pendingApproval?.executionId).toBe('exec-2');
    expect(tabById('tab-2').hasApprovalPending).toBe(true);
  });

  it('is a no-op for an unknown tab id', () => {
    useWorkspaceStore.getState().clearPendingApproval('tab-missing');

    expect(tabById('tab-1').pendingApproval).not.toBeNull();
    expect(tabById('tab-1').hasApprovalPending).toBe(true);
    expect(tabById('tab-2').hasApprovalPending).toBe(true);
  });
});

describe('workspace store renameTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storageHarness.data.clear();
    useWorkspaceStore.setState({
      tabs: [tab({ id: 'tab-1', sessionId: 'session-1', title: 'New Chat', isTitleCustom: false })],
      activeTabId: 'tab-1',
      _readers: new Map(),
    });
  });

  const tabById = (id: string) => useWorkspaceStore.getState().tabs.find(t => t.id === id)!;

  it('optimistically renames and persists via PATCH /ai/sessions/:id', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ success: true, title: 'Printer troubleshooting' }));

    await useWorkspaceStore.getState().renameTab('tab-1', 'Printer troubleshooting');

    expect(fetchWithAuthMock).toHaveBeenCalledWith('/ai/sessions/session-1', {
      method: 'PATCH',
      body: JSON.stringify({ title: 'Printer troubleshooting' }),
    });
    expect(tabById('tab-1').title).toBe('Printer troubleshooting');
    expect(tabById('tab-1').isTitleCustom).toBe(true);
  });

  it('trims whitespace before persisting', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ success: true, title: 'Trimmed' }));

    await useWorkspaceStore.getState().renameTab('tab-1', '  Trimmed  ');

    expect(fetchWithAuthMock).toHaveBeenCalledWith('/ai/sessions/session-1', {
      method: 'PATCH',
      body: JSON.stringify({ title: 'Trimmed' }),
    });
    expect(tabById('tab-1').title).toBe('Trimmed');
  });

  it('is a no-op for an empty/whitespace-only title', async () => {
    await useWorkspaceStore.getState().renameTab('tab-1', '   ');

    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(tabById('tab-1').title).toBe('New Chat');
    expect(tabById('tab-1').isTitleCustom).toBe(false);
  });

  it('is a no-op for an unknown tab id', async () => {
    await useWorkspaceStore.getState().renameTab('tab-missing', 'Whatever');

    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it('rolls back the title and custom flag when the PATCH fails', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ error: 'Session not found' }, false, 404));

    await useWorkspaceStore.getState().renameTab('tab-1', 'Will fail');

    expect(tabById('tab-1').title).toBe('New Chat');
    expect(tabById('tab-1').isTitleCustom).toBe(false);
    expect(tabById('tab-1').error).toBe('Session not found');
  });

  it('rolls back on a network error', async () => {
    fetchWithAuthMock.mockRejectedValueOnce(new Error('network down'));

    await useWorkspaceStore.getState().renameTab('tab-1', 'Will fail');

    expect(tabById('tab-1').title).toBe('New Chat');
    expect(tabById('tab-1').isTitleCustom).toBe(false);
    expect(tabById('tab-1').error).toBe('Failed to rename chat');
  });

  it('says a failed rename in the language of the page', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      fetchWithAuthMock.mockRejectedValueOnce(new Error('network down'));
      await useWorkspaceStore.getState().renameTab('tab-1', 'Will fail');
      expect(tabById('tab-1').error).toBe('Der Chat konnte nicht umbenannt werden.');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('updates local state without calling the API when the tab has no session yet', async () => {
    useWorkspaceStore.setState({
      tabs: [tab({ id: 'tab-1', sessionId: null, title: 'New Chat', isTitleCustom: false })],
    });

    await useWorkspaceStore.getState().renameTab('tab-1', 'Pre-session rename');

    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(tabById('tab-1').title).toBe('Pre-session rename');
    expect(tabById('tab-1').isTitleCustom).toBe(true);
  });

  it('does not let a stale (superseded) rename failure clobber a newer, already-successful rename', async () => {
    // Two renames fired back-to-back with no in-flight guard on the UI side:
    // the FIRST PATCH ("A") stays pending while the SECOND ("B") resolves
    // successfully. When A's failure response finally arrives, it must not
    // roll the tab back over B's already-confirmed title.
    let resolveFirst!: (value: Response) => void;
    const firstPatch = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    fetchWithAuthMock
      .mockImplementationOnce(() => firstPatch)
      .mockResolvedValueOnce(makeResponse({ success: true, title: 'Second rename' }));

    const firstRename = useWorkspaceStore.getState().renameTab('tab-1', 'First rename');
    await useWorkspaceStore.getState().renameTab('tab-1', 'Second rename');

    expect(tabById('tab-1').title).toBe('Second rename');
    expect(tabById('tab-1').isTitleCustom).toBe(true);

    resolveFirst(makeResponse({ error: 'boom' }, false, 500));
    await firstRename;

    expect(tabById('tab-1').title).toBe('Second rename');
    expect(tabById('tab-1').isTitleCustom).toBe(true);
    expect(tabById('tab-1').error).toBeNull();
  });
});

describe('workspace store sendMessage title handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storageHarness.data.clear();
    useWorkspaceStore.setState({ tabs: [], activeTabId: null, _readers: new Map() });
  });

  const makeStreamResponse = (): Response => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    return { ok: true, status: 200, body } as unknown as Response;
  };

  it('sends the custom title when creating a session for a manually-renamed tab', async () => {
    useWorkspaceStore.setState({
      tabs: [tab({ id: 'tab-1', sessionId: null, title: 'My Renamed Chat', isTitleCustom: true })],
      activeTabId: 'tab-1',
    });
    fetchWithAuthMock
      .mockResolvedValueOnce(makeResponse({ id: 'session-1' }))
      .mockResolvedValueOnce(makeStreamResponse());

    await useWorkspaceStore.getState().sendMessage('tab-1', 'hello');

    expect(fetchWithAuthMock).toHaveBeenNthCalledWith(1, '/ai/sessions', {
      method: 'POST',
      body: JSON.stringify({ pageContext: undefined, title: 'My Renamed Chat' }),
    });
  });

  it('omits the title when the tab still has its default (non-custom) title', async () => {
    useWorkspaceStore.setState({
      tabs: [tab({ id: 'tab-1', sessionId: null, title: 'New Chat', isTitleCustom: false })],
      activeTabId: 'tab-1',
    });
    fetchWithAuthMock
      .mockResolvedValueOnce(makeResponse({ id: 'session-1' }))
      .mockResolvedValueOnce(makeStreamResponse());

    await useWorkspaceStore.getState().sendMessage('tab-1', 'hello');

    expect(fetchWithAuthMock).toHaveBeenNthCalledWith(1, '/ai/sessions', {
      method: 'POST',
      body: JSON.stringify({ pageContext: undefined, title: undefined }),
    });
  });

  it('PATCHes the session with a newer title if the tab was renamed while its session was still being created', async () => {
    useWorkspaceStore.setState({
      tabs: [tab({ id: 'tab-1', sessionId: null, title: 'New Chat', isTitleCustom: false })],
      activeTabId: 'tab-1',
    });

    let resolveCreate!: (value: Response) => void;
    const createPromise = new Promise<Response>((resolve) => {
      resolveCreate = resolve;
    });
    fetchWithAuthMock
      .mockImplementationOnce(() => createPromise) // POST /ai/sessions — stays pending
      .mockResolvedValueOnce(makeResponse({ success: true, title: 'Renamed mid-flight' })) // PATCH sync
      .mockResolvedValueOnce(makeStreamResponse()); // POST .../messages

    const sendPromise = useWorkspaceStore.getState().sendMessage('tab-1', 'hello');

    // renameTab is a local-only no-op against the API while sessionId is
    // still null — this must not be lost once the session exists.
    await useWorkspaceStore.getState().renameTab('tab-1', 'Renamed mid-flight');
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);

    resolveCreate(makeResponse({ id: 'session-1' }));
    await sendPromise;

    expect(fetchWithAuthMock).toHaveBeenNthCalledWith(2, '/ai/sessions/session-1', {
      method: 'PATCH',
      body: JSON.stringify({ title: 'Renamed mid-flight' }),
    });
  });
});

describe('workspace store sendMessage refused before the turn ran (#10108)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storageHarness.data.clear();
    useWorkspaceStore.setState({ tabs: [], activeTabId: null, _readers: new Map() });
  });

  it('a generic refusal (503) drops the optimistic bubble and restores the draft', async () => {
    useWorkspaceStore.setState({ tabs: [tab({ id: 'tab-1', sessionId: 'session-1' })], activeTabId: 'tab-1' });
    fetchWithAuthMock.mockResolvedValueOnce(
      makeResponse({ error: 'AI is not configured on this deployment', code: 'ai_not_configured' }, false, 503)
    );

    await useWorkspaceStore.getState().sendMessage('tab-1', 'Is the disk still full?');

    const t = useWorkspaceStore.getState().tabs[0]!;
    expect(t.messages).toEqual([]);
    expect(t.composerDraft).toBe('Is the disk still full?');
    expect(t.error).toBe('AI is not configured on this deployment');
    expect(t.isStreaming).toBe(false);
  });

  it('a refused session create gives the first message back to the composer', async () => {
    useWorkspaceStore.setState({ tabs: [tab({ id: 'tab-1', sessionId: null })], activeTabId: 'tab-1' });
    fetchWithAuthMock.mockResolvedValue(
      makeResponse({ error: 'AI is not configured on this deployment', code: 'ai_not_configured' }, false, 503)
    );

    const sending = useWorkspaceStore.getState().sendMessage('tab-1', 'Is the disk still full?');
    // What the composer does right after it hands the message over.
    useWorkspaceStore.getState().setComposerDraft('tab-1', '');
    await sending;

    const t = useWorkspaceStore.getState().tabs[0]!;
    expect(t.composerDraft).toBe('Is the disk still full?');
    expect(t.error).toBe('AI is not configured on this deployment');
    expect(t.sessionId).toBeNull();
    expect(t.isLoading).toBe(false);
  });

  it('a coded 409 that is not turn_in_progress also restores the draft', async () => {
    useWorkspaceStore.setState({ tabs: [tab({ id: 'tab-1', sessionId: 'session-1' })], activeTabId: 'tab-1' });
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ error: 'Session is closed', code: 'session_closed' }, false, 409));

    await useWorkspaceStore.getState().sendMessage('tab-1', 'hello');

    const t = useWorkspaceStore.getState().tabs[0]!;
    expect(t.messages).toEqual([]);
    expect(t.composerDraft).toBe('hello');
    expect(t.error).toBe('Session is closed');
    expect(t.isStreaming).toBe(false);
  });

  it('a credits refusal (402) drops the bubble and restores the draft', async () => {
    useWorkspaceStore.setState({ tabs: [tab({ id: 'tab-1', sessionId: 'session-1' })], activeTabId: 'tab-1' });
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ error: 'Out of AI credits', code: 'insufficient_credits' }, false, 402));

    await useWorkspaceStore.getState().sendMessage('tab-1', 'hello');

    const t = useWorkspaceStore.getState().tabs[0]!;
    expect(t.messages).toEqual([]);
    expect(t.composerDraft).toBe('hello');
    expect(t.error).toBe('Out of AI credits');
  });

  it('a refusal with no error text falls back to the generic message', async () => {
    useWorkspaceStore.setState({ tabs: [tab({ id: 'tab-1', sessionId: 'session-1' })], activeTabId: 'tab-1' });
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ code: 'session_closed' }, false, 409));

    await useWorkspaceStore.getState().sendMessage('tab-1', 'hello');

    expect(useWorkspaceStore.getState().tabs[0]!.error).toBe('Failed to send message');
  });
});

describe('workspace store title_updated SSE handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storageHarness.data.clear();
  });

  const makeSseResponse = (events: Array<Record<string, unknown>>): Response => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        }
        controller.close();
      },
    });
    return { ok: true, status: 200, body } as unknown as Response;
  };

  it('applies a title_updated event when the tab title is not custom (server auto-title)', async () => {
    useWorkspaceStore.setState({
      tabs: [tab({ id: 'tab-1', sessionId: 'session-1', title: 'New Chat', isTitleCustom: false })],
      activeTabId: 'tab-1',
      _readers: new Map(),
    });
    fetchWithAuthMock.mockResolvedValueOnce(makeSseResponse([{ type: 'title_updated', title: 'Auto-generated title' }]));

    await useWorkspaceStore.getState().sendMessage('tab-1', 'hello');

    expect(useWorkspaceStore.getState().tabs.find(t => t.id === 'tab-1')!.title).toBe('Auto-generated title');
  });

  it('ignores a title_updated event once the tab has a user-set custom title', async () => {
    useWorkspaceStore.setState({
      tabs: [tab({ id: 'tab-1', sessionId: 'session-1', title: 'My Custom Title', isTitleCustom: true })],
      activeTabId: 'tab-1',
      _readers: new Map(),
    });
    fetchWithAuthMock.mockResolvedValueOnce(makeSseResponse([{ type: 'title_updated', title: 'Auto-generated title' }]));

    await useWorkspaceStore.getState().sendMessage('tab-1', 'hello');

    expect(useWorkspaceStore.getState().tabs.find(t => t.id === 'tab-1')!.title).toBe('My Custom Title');
  });
});

describe('workspace store ticket actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storageHarness.data.clear();
    useWorkspaceStore.setState({
      tabs: [tab()],
      activeTabId: 'tab-1',
      _readers: new Map(),
    });
  });

  it('draftTicketFromChat throws the extracted API message on failure', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ error: 'Draft unavailable' }, false, 502));

    await expect(useWorkspaceStore.getState().draftTicketFromChat('tab-1')).rejects.toThrow('Draft unavailable');
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/ai/sessions/session-1/ticket-draft', { method: 'POST' });
  });

  it('draftTicketFromChat throws when the tab has no active session', async () => {
    useWorkspaceStore.setState({ tabs: [tab({ sessionId: null })] });

    await expect(useWorkspaceStore.getState().draftTicketFromChat('tab-1')).rejects.toThrow('No active session');
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it('saveTicketFromChat maps internalNumber to ticketNumber and emits no partial-success warnings', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeResponse({ data: { internalNumber: 'INT-7' }, resolved: true, timeLogged: true }),
    );

    const result = await useWorkspaceStore.getState().saveTicketFromChat('tab-1', {
      ...ticketPayload,
      status: 'resolved',
      resolutionNote: 'Fixed',
      timeMinutes: 15,
    });

    expect(result).toEqual({ ticketNumber: 'INT-7', resolved: true, timeLogged: true });
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/ai/sessions/session-1/ticket', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...ticketPayload, status: 'resolved', resolutionNote: 'Fixed', timeMinutes: 15 }),
    });
    expect(warningToasts()).toHaveLength(0);
  });

  it('saveTicketFromChat offers the new ticket to a user who may read tickets', async () => {
    viewer.permissions = [{ resource: 'tickets', action: 'read' }];
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ data: { id: 'ti-1', internalNumber: 'INT-7' }, resolved: true }));
    await useWorkspaceStore.getState().saveTicketFromChat('tab-1', { ...ticketPayload, status: 'resolved', resolutionNote: 'Fixed' });
    const toast = showToastMock.mock.calls.map(([t]) => t).find((t) => t.type === 'success')!;
    expect(toast).toMatchObject({ message: 'Ticket INT-7 created and resolved', action: { label: 'Open ticket' } });
    toast.action!.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/tickets/ti-1');
  });

  it('saveTicketFromChat only says it to a user who may not', async () => {
    viewer.permissions = [];
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ data: { id: 'ti-1', internalNumber: 'INT-7' } }));
    await useWorkspaceStore.getState().saveTicketFromChat('tab-1', ticketPayload);
    const toast = showToastMock.mock.calls.map(([t]) => t).find((t) => t.type === 'success')!;
    expect(toast.message).toBe('Ticket INT-7 created');
    expect(toast.action).toBeUndefined();
  });

  it('saveTicketFromChat warns when requested resolve does not complete', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeResponse({ data: { ticketNumber: 'ORG-1' }, resolved: false, timeLogged: false }),
    );

    await useWorkspaceStore.getState().saveTicketFromChat('tab-1', {
      ...ticketPayload,
      status: 'resolved',
      resolutionNote: 'Fixed',
    });

    expect(showToastMock).toHaveBeenCalledWith({
      type: 'warning',
      message: 'Ticket created, but it could not be resolved automatically — please resolve it manually.',
    });
  });

  it('saveTicketFromChat displays the server timeLogError in the partial-success toast', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({
      data: { ticketNumber: 'ORG-1' }, resolved: false, timeLogged: false,
      timeLogError: 'Changing billing terms requires manage billing permission',
    }));
    await useWorkspaceStore.getState().saveTicketFromChat('tab-1', { ...ticketPayload, timeMinutes: 15 });
    expect(showToastMock).toHaveBeenCalledWith({
      type: 'warning',
      message: 'Ticket created, but the time entry could not be logged. Changing billing terms requires manage billing permission',
    });
  });

  it('saveTicketFromChat warns when requested time does not log', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeResponse({ data: { ticketNumber: 'ORG-1' }, resolved: false, timeLogged: false }),
    );

    await useWorkspaceStore.getState().saveTicketFromChat('tab-1', {
      ...ticketPayload,
      timeMinutes: 15,
    });

    expect(showToastMock).toHaveBeenCalledWith({
      type: 'warning',
      message: 'Ticket created, but the time entry could not be logged.',
    });
  });
});
