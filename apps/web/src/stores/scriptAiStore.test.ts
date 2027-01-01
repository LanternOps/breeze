import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { fetchWithAuth } from './auth';
import { showToast } from '@/components/shared/Toast';
import { processScriptStreamEvent, useScriptAiStore } from './scriptAiStore';

vi.mock('./auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

// processScriptStreamEvent takes set/get as params, so the apply pipeline can be
// driven directly with a fake store + a mock editor bridge — no SSE plumbing.

type AnyState = Record<string, any>;

function makeBridge(overrides: Record<string, any> = {}) {
  return {
    getFormValues: vi.fn(() => ({})),
    setFormValues: vi.fn(),
    takeSnapshot: vi.fn(() => ({ content: 'previous' })),
    restoreSnapshot: vi.fn(),
    ...overrides,
  };
}

function harness(initial: AnyState) {
  const state: AnyState = {
    messages: [],
    _bridge: null,
    error: null,
    hasApplied: false,
    hasReverted: false,
    formSnapshot: null,
    appliedSnapshot: null,
    ...initial,
  };
  const set = (fn: (s: AnyState) => Partial<AnyState>) => {
    Object.assign(state, fn(state));
  };
  const get = () => state;
  return { state, set, get };
}

function toolUseMsg(toolName: string, toolUseId = 't1') {
  return { id: `tool-${toolUseId}`, role: 'tool_use', toolName, toolUseId, content: '', createdAt: new Date() };
}

function applyEvent(output: unknown, toolUseId = 't1', isError = false) {
  return { type: 'tool_result', toolUseId, output, isError } as any;
}

function findResult(state: AnyState, toolUseId = 't1') {
  return state.messages.find((m: any) => m.id === `result-${toolUseId}`);
}

describe('processScriptStreamEvent: approval_required', () => {
  it.each([[{ code: 'runs_as_admin' }], [undefined]])('keeps why the card asks: %j (#11990)', (askReason) => {
    const h = harness({ pendingApproval: null });
    processScriptStreamEvent(
      { type: 'approval_required', executionId: 'e1', toolName: 'execute_script_on_device', input: {}, description: 'Run', askReason } as any,
      h.set as any, h.get as any, null, false,
    );
    expect(h.state.pendingApproval).toMatchObject({ executionId: 'e1' });
    expect(h.state.pendingApproval.askReason).toEqual(askReason);
  });
});

describe('processScriptStreamEvent — apply tool result', () => {
  it('applies code to the editor, marks hasApplied, and clears error on success', () => {
    const bridge = makeBridge();
    const { state, set, get } = harness({ _bridge: bridge, messages: [toolUseMsg('apply_script_code')] });

    processScriptStreamEvent(applyEvent({ code: 'echo hi', language: 'bash' }), set as any, get as any, null, false);

    expect(bridge.setFormValues).toHaveBeenCalledWith({ content: 'echo hi', language: 'bash' });
    expect(state.hasApplied).toBe(true);
    expect(state.error).toBeNull();
    expect(findResult(state)?.applyFailed).toBeFalsy();
  });

  it('applies metadata fields to the editor', () => {
    const bridge = makeBridge();
    const { state, set, get } = harness({ _bridge: bridge, messages: [toolUseMsg('apply_script_metadata')] });

    processScriptStreamEvent(
      applyEvent({ name: 'Disk Cleanup', category: 'Maintenance', timeoutSeconds: 600 }),
      set as any, get as any, null, false,
    );

    expect(bridge.setFormValues).toHaveBeenCalledWith({ name: 'Disk Cleanup', category: 'Maintenance', timeoutSeconds: 600 });
    expect(state.hasApplied).toBe(true);
    expect(state.error).toBeNull();
  });

  it('resolves MCP-prefixed apply tool names', () => {
    const bridge = makeBridge();
    const { state, set, get } = harness({
      _bridge: bridge,
      messages: [toolUseMsg('mcp__script_builder__apply_script_code')],
    });

    processScriptStreamEvent(applyEvent({ code: 'Get-Process', language: 'powershell' }), set as any, get as any, null, false);

    expect(bridge.setFormValues).toHaveBeenCalledWith({ content: 'Get-Process', language: 'powershell' });
    expect(state.hasApplied).toBe(true);
  });

  it('surfaces a specific error and flags the message when an apply result carries no usable fields', () => {
    const bridge = makeBridge();
    const { state, set, get } = harness({ _bridge: bridge, messages: [toolUseMsg('apply_script_code')] });

    // The #568 compaction failure mode: code stripped, only codeOmitted present.
    processScriptStreamEvent(
      applyEvent({ applied: true, codeOmitted: true, codeChars: 12 }),
      set as any, get as any, null, false,
    );

    expect(bridge.setFormValues).not.toHaveBeenCalled();
    expect(state.hasApplied).toBe(false);
    expect(state.error).toContain('no changes to insert');
    expect(findResult(state)?.applyFailed).toBe(true);
  });

  it('flags an empty apply_script_metadata result as a failure too', () => {
    const bridge = makeBridge();
    const { state, set, get } = harness({ _bridge: bridge, messages: [toolUseMsg('apply_script_metadata')] });

    processScriptStreamEvent(applyEvent({ applied: true }), set as any, get as any, null, false);

    expect(bridge.setFormValues).not.toHaveBeenCalled();
    expect(state.error).toContain('no changes to insert');
    expect(findResult(state)?.applyFailed).toBe(true);
  });

  it('surfaces a specific error and flags the message when no editor bridge is registered', () => {
    const { state, set, get } = harness({ _bridge: null, messages: [toolUseMsg('apply_script_code')] });

    processScriptStreamEvent(applyEvent({ code: 'echo hi', language: 'bash' }), set as any, get as any, null, false);

    expect(state.error).toContain('script editor is not ready');
    expect(state.hasApplied).toBe(false);
    expect(findResult(state)?.applyFailed).toBe(true);
  });

  it('surfaces a specific error and flags the message when applying to the form throws', () => {
    const bridge = makeBridge({ setFormValues: vi.fn(() => { throw new Error('boom'); }) });
    const { state, set, get } = harness({ _bridge: bridge, messages: [toolUseMsg('apply_script_code')] });

    processScriptStreamEvent(applyEvent({ code: 'echo hi', language: 'bash' }), set as any, get as any, null, false);

    expect(state.error).toContain('Failed to apply');
    expect(state.hasApplied).toBe(false);
    expect(findResult(state)?.applyFailed).toBe(true);
  });

  it('ignores an apply tool result flagged isError (no apply, no client error)', () => {
    const bridge = makeBridge();
    const { state, set, get } = harness({ _bridge: bridge, messages: [toolUseMsg('apply_script_code')] });

    processScriptStreamEvent(
      applyEvent({ error: 'tool failed server-side' }, 't1', true),
      set as any, get as any, null, false,
    );

    expect(bridge.setFormValues).not.toHaveBeenCalled();
    expect(state.hasApplied).toBe(false);
    expect(state.error).toBeNull();
    expect(findResult(state)?.applyFailed).toBeFalsy();
  });

  it('does not treat a non-apply tool result as an apply (no bridge calls, no error)', () => {
    const bridge = makeBridge();
    const { state, set, get } = harness({ _bridge: bridge, messages: [toolUseMsg('query_devices')] });

    processScriptStreamEvent(applyEvent({ devices: [], total: 0 }), set as any, get as any, null, false);

    expect(bridge.setFormValues).not.toHaveBeenCalled();
    expect(state.error).toBeNull();
    expect(state.hasApplied).toBe(false);
  });

  it('takes the Revert snapshot only once across multiple applies in a turn', () => {
    const bridge = makeBridge();
    const { set, get } = harness({
      _bridge: bridge,
      messages: [toolUseMsg('apply_script_code', 't1'), toolUseMsg('apply_script_metadata', 't2')],
    });

    const r1 = processScriptStreamEvent(applyEvent({ code: 'echo hi', language: 'bash' }, 't1'), set as any, get as any, null, false);
    const r2 = processScriptStreamEvent(applyEvent({ name: 'X' }, 't2'), set as any, get as any, null, r1.snapshotTaken);

    expect(r1.snapshotTaken).toBe(true);
    expect(r2.snapshotTaken).toBe(true);
    expect(bridge.takeSnapshot).toHaveBeenCalledTimes(1);
  });
});

describe('script builder with no model provider on the server', () => {
  const notConfigured = () => new Response(JSON.stringify({ error: 'server text', code: 'ai_not_configured' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
  afterEach(() => {
    vi.mocked(fetchWithAuth).mockReset();
    useScriptAiStore.setState({ sessionId: null, messages: [], error: null, isLoading: false, isStreaming: false });
  });

  it('opening the panel says AI is not configured instead of leaving it empty', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(notConfigured());
    await useScriptAiStore.getState().createSession();
    const state = useScriptAiStore.getState();
    expect(state.sessionId).toBeNull();
    expect(state.error).toMatch(/AI isn't configured on this server/);
  });

  it('a prompt sent without a session shows the same state and sends no message', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(notConfigured());
    await useScriptAiStore.getState().sendMessage('write a backup script');
    const state = useScriptAiStore.getState();
    expect(state.error).toMatch(/AI isn't configured on this server/);
    expect(state.messages).toEqual([]);
    expect(vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url))).toEqual(['/ai/script-builder/sessions']);
  });
});

describe('the script assistant, in another language', () => {
  // The language changes after the module was loaded, as on a page that is already drawn.
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  beforeEach(() => {
    vi.mocked(fetchWithAuth).mockReset();
    useScriptAiStore.setState({ sessionId: 's1', messages: [], isStreaming: false, isLoading: false, error: null, _bridge: null });
  });
  const answer = (status: number, body: unknown = {}) =>
    vi.mocked(fetchWithAuth).mockImplementation(async () => ({ ok: status < 400, status, json: async () => body, body: null }) as unknown as Response);
  const store = () => useScriptAiStore.getState();

  it.each([
    ['a conversation that does not start', 500, () => { useScriptAiStore.setState({ sessionId: null }); return store().createSession(); }, 'Die Unterhaltung konnte nicht gestartet werden.'],
    ['a message that is refused', 500, () => store().sendMessage('hi'), 'Die Nachricht konnte nicht gesendet werden.'],
    ['a message while another is answered', 409, () => store().sendMessage('hi'), 'Eine andere Antwort ist noch in Arbeit.'],
    ['an answer without content', 200, () => store().sendMessage('hi'), 'Die Antwort war leer'],
    ['an answer that cannot be stopped', 500, () => store().interruptResponse(), 'Die Antwort konnte nicht unterbrochen werden.'],
    ['a conversation that does not close', 500, () => store().closeSession(), 'Die Unterhaltung konnte nicht geschlossen werden'],
  ])('%s', async (_name, status, act, text) => {
    answer(status);
    await act();
    expect(store().error).toBe(text);
  });

  it.each([
    ['create', () => { useScriptAiStore.setState({ sessionId: null }); return store().createSession(); }, 'Die Unterhaltung konnte nicht gestartet werden.'],
    ['send', () => store().sendMessage('hi'), 'Die Nachricht konnte nicht gesendet werden. Bitte versuchen Sie es erneut.'],
    ['stop', () => store().interruptResponse(), 'Die Antwort konnte nicht unterbrochen werden.'],
    ['close', () => store().closeSession(), 'Die Unterhaltung konnte nicht geschlossen werden'],
  ])('%s without any answer', async (_name, act, text) => {
    vi.mocked(fetchWithAuth).mockRejectedValue('no error object');
    await act();
    expect(store().error).toBe(text);
  });

  it('an answer that arrives damaged', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode('data: {broken\n'.repeat(5))); c.close(); },
    });
    vi.mocked(fetchWithAuth).mockResolvedValue({ ok: true, status: 200, body } as unknown as Response);
    await store().sendMessage('hi');
    expect(store().error).toBe('Die Antwort kam beschädigt an. Bitte versuchen Sie es erneut.');
  });

  it.each([
    ['no editor', null, { code: 'x' }, /^Die Änderungen konnten nicht übernommen werden: Der Skripteditor ist nicht bereit/],
    ['nothing to insert', makeBridge(), {}, /^Der Assistent wollte Änderungen übernehmen, hat aber keine geliefert/],
    ['an editor that throws', makeBridge({ setFormValues: () => { throw new Error('x'); } }), { code: 'x' }, /^Die erzeugten Änderungen konnten nicht in den Editor/],
  ])('changes with %s', (_name, bridge, output, text) => {
    const { state, set, get } = harness({ _bridge: bridge, messages: [toolUseMsg('apply_script_code')] });
    processScriptStreamEvent(applyEvent(output), set as any, get as any, null, false);
    expect(state.error).toMatch(text);
  });

  it('an approval that cannot be processed', async () => {
    answer(500);
    await store().approveExecution('e1', true);
    expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'Die Genehmigung konnte nicht verarbeitet werden. Möglicherweise ist ihre Zeit abgelaufen.',
    }));
  });
});
