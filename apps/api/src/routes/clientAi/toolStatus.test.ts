import { afterEach, describe, expect, it, vi } from 'vitest';
import { failPendingForSession, requestClientToolExecution } from '../../services/clientAiToolBridge';
import type { ActiveSession } from '../../services/streamingSessionManager';
import { STOPPED_RESULT } from './stoppedChange';
import { toolStatusOf, withToolStatus, type ToolExecutionRow } from './toolStatus';

const execution = (over: Partial<ToolExecutionRow> = {}): ToolExecutionRow => ({
  messageId: 'r1', toolUseId: 'tu-1', toolName: 'write_range', status: 'completed', errorMessage: null, ...over,
});
const request = { id: 'q1', role: 'tool_use', toolName: 'write_range', toolUseId: 'tu-1', toolOutput: null };
const result = { id: 'r1', role: 'tool_result', toolName: 'write_range', toolUseId: 'tu-1', toolOutput: { ok: true } };

afterEach(() => vi.useRealTimers());

describe('toolStatusOf', () => {
  it.each([
    ['completed', 'completed'],
    ['rejected', 'rejected'],
    ['failed', 'failed'],
    // States a client tool never ends in: not read as an outcome.
    ['pending', null],
    ['executing', null],
    ['approved', null],
    ['refused', null],
  ] as const)('%s reads as %s', (status, expected) => {
    expect(toolStatusOf(execution({ status }))).toBe(expected);
  });

  // The stored row has no state for a timeout, only the bridge's own sentence:
  // this drives the real bridge, so a reworded sentence fails here.
  it.each([[false, 60_000], [true, 300_000]])('the timeout the bridge really writes (mutating=%s) reads as timed_out', async (mutating, ms) => {
    vi.useFakeTimers();
    const session = { breezeSessionId: 's-timeout', eventBus: { publish: vi.fn() } } as unknown as ActiveSession;
    const pending = requestClientToolExecution(session, `tu-${ms}`, 'write_range', {}, mutating);
    await vi.advanceTimersByTimeAsync(ms);
    const { status, output } = await pending;
    expect(status).toBe('timeout');
    const errorMessage = (output as { error: string }).error;
    expect(toolStatusOf(execution({ status: 'failed', errorMessage }))).toBe('timed_out');
    // The same sentence about another tool is that tool's own error text.
    expect(toolStatusOf(execution({ status: 'failed', errorMessage, toolName: 'read_range' }))).toBe('failed');
  });

  it('a change closed by a stop has no known outcome: it may already be in the document', async () => {
    const session = { breezeSessionId: 's-stop', eventBus: { publish: vi.fn() } } as unknown as ActiveSession;
    const pending = requestClientToolExecution(session, 'tu-stop', 'write_range', {}, true);
    failPendingForSession('s-stop', STOPPED_RESULT);
    const { output } = await pending;
    expect(toolStatusOf(execution({ status: 'failed', errorMessage: (output as { error: string }).error }))).toBeNull();
  });
});

describe('withToolStatus', () => {
  it('gives the request and the result the same status and keeps both ids', () => {
    const out = withToolStatus([request, result], [execution({ status: 'rejected' })]);
    expect(out.map((m) => [m.id, m.toolUseId, m.toolStatus])).toEqual([
      ['q1', 'tu-1', 'rejected'], ['r1', 'tu-1', 'rejected'],
    ]);
  });

  it('a request without a result, a result without a stored outcome, and plain text are null', () => {
    const text = { id: 't1', role: 'assistant', toolName: null, toolUseId: null, toolOutput: null };
    expect(withToolStatus([request], []).map((m) => m.toolStatus)).toEqual([null]);
    expect(withToolStatus([request, result, text], []).map((m) => m.toolStatus)).toEqual([null, null, null]);
  });

  it('finds the outcome of a request whose result row is past the end of the page', () => {
    expect(withToolStatus([request], [execution()])[0]!.toolStatus).toBe('completed');
  });

  it('a call the assistant made wrongly, refused before it reached the document, is failed', () => {
    const dropped = { ...result, toolOutput: { error: 'bad input', droppedBeforeExecution: true } };
    expect(withToolStatus([request, dropped], []).map((m) => m.toolStatus)).toEqual(['failed', 'failed']);
  });

  it('two outcomes that disagree are not guessed at; two that agree are', () => {
    const two = (b: ToolExecutionRow['status']) => withToolStatus([result], [execution(), execution({ status: b })])[0]!.toolStatus;
    expect(two('failed')).toBeNull();
    expect(two('completed')).toBe('completed');
  });

  it('a result row without an id still gets its own outcome', () => {
    const anonymous = { ...result, toolUseId: null };
    expect(withToolStatus([anonymous], [execution({ toolUseId: null })])[0]!.toolStatus).toBe('completed');
  });
});
