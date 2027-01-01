import { describe, expect, it, vi } from 'vitest';
import { ApprovalStore, type Execute, type ToolRequest } from './approvalStore';
import type { ToolResultBody, WritePreview } from '../api/types';

function writeRequest(toolUseId = 'tu-w1'): ToolRequest {
  return {
    type: 'tool_request',
    toolUseId,
    toolName: 'write_range',
    input: { address: 'B2', cells: [['hello']] },
    mutating: true,
  };
}

/** A grid preview for write_range — the revertible shape with a real before/after. */
function gridPreview(before: string[][], after: string[][]): WritePreview {
  return {
    kind: 'grid',
    toolName: 'write_range',
    target: 'Sheet1!B2',
    before,
    after,
    changedCount: 1,
  };
}

/**
 * Default fakes for the two required host deps. `execute` succeeds; `buildPreview`
 * returns a write_range grid by default. Both are vi.fn so callers can assert on
 * calls / override per-test. No Office mock — the store is host-clean.
 */
function makeStore(overrides: {
  execute?: Execute;
  buildPreview?: (toolName: string, input: Record<string, unknown>) => Promise<WritePreview>;
  postToolResult?: (result: ToolResultBody) => Promise<void>;
  reportPostError?: (err: unknown) => void;
} = {}) {
  const postToolResult = vi.fn<(result: ToolResultBody) => Promise<void>>(
    overrides.postToolResult ?? (async () => undefined),
  );
  const reportPostError = overrides.reportPostError ?? vi.fn();
  const execute: Execute =
    overrides.execute ??
    vi.fn(async () => ({
      status: 'success' as const,
      output: { address: 'Sheet1!B2', rowsWritten: 1, columnsWritten: 1 },
    }));
  const buildPreview =
    overrides.buildPreview ??
    vi.fn(async (_toolName: string, input: Record<string, unknown>) =>
      gridPreview([['']], (input.cells as string[][]) ?? [['hello']]),
    );
  const store = new ApprovalStore({ postToolResult, execute, buildPreview, reportPostError });
  return { store, postToolResult, execute, buildPreview, reportPostError };
}

describe('ApprovalStore', () => {
  it('enqueue builds a preview, exposes an immutable snapshot, and notifies subscribers', async () => {
    const { store, buildPreview } = makeStore();
    const seen: number[] = [];
    store.subscribe(() => seen.push(store.getPending().length));
    const before = store.getPending();
    await store.enqueue(writeRequest());
    expect(buildPreview).toHaveBeenCalledWith('write_range', { address: 'B2', cells: [['hello']] });
    expect(store.getPending()).toHaveLength(1);
    expect(store.getPending()).not.toBe(before); // new snapshot reference
    expect(store.getPending()[0]).toMatchObject({
      toolUseId: 'tu-w1',
      toolName: 'write_range',
      preview: { kind: 'grid', target: 'Sheet1!B2' },
    });
    expect(seen).toEqual([1]);
  });

  it('apply executes the tool and posts the success result', async () => {
    const { store, postToolResult, execute } = makeStore();
    await store.enqueue(writeRequest());
    await store.apply('tu-w1');
    expect(execute).toHaveBeenCalledWith('write_range', { address: 'B2', cells: [['hello']] });
    expect(postToolResult).toHaveBeenCalledWith({
      toolUseId: 'tu-w1',
      status: 'success',
      output: { address: 'Sheet1!B2', rowsWritten: 1, columnsWritten: 1 },
    });
    expect(store.getPending()).toHaveLength(0);
  });

  it('apply posts status:error when execution fails', async () => {
    const execute: Execute = vi.fn(async () => ({
      status: 'error' as const,
      output: { error: 'A worksheet with this name already exists.' },
    }));
    const buildPreview = vi.fn(async (toolName: string) => ({
      kind: 'summary' as const,
      toolName,
      target: 'Sheet1',
      description: 'Create a new sheet named "Sheet1"',
    }));
    const { store, postToolResult } = makeStore({ execute, buildPreview });
    await store.enqueue({
      type: 'tool_request',
      toolUseId: 'tu-w2',
      toolName: 'create_sheet',
      input: { name: 'Sheet1' }, // already exists → executor error
      mutating: true,
    });
    await store.apply('tu-w2');
    expect(postToolResult).toHaveBeenCalledWith({
      toolUseId: 'tu-w2',
      status: 'error',
      output: { error: expect.stringContaining('already exists') },
    });
  });

  it('reject posts status:rejected WITHOUT executing', async () => {
    const { store, postToolResult, execute } = makeStore();
    await store.enqueue(writeRequest('tu-w3'));
    await store.reject('tu-w3');
    expect(execute).not.toHaveBeenCalled(); // untouched
    expect(postToolResult).toHaveBeenCalledWith({
      toolUseId: 'tu-w3',
      status: 'rejected',
      output: { reason: 'User rejected the change' },
    });
    expect(store.getPending()).toHaveLength(0);
  });

  describe('auto-apply mode', () => {
    it('defaults to Ask: enqueue parks in the queue and does NOT execute', async () => {
      const { store, execute } = makeStore();
      expect(store.isAutoApply()).toBe(false);
      await store.enqueue(writeRequest('tu-auto0'));
      expect(store.getPending()).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled(); // untouched
    });

    it('in Auto mode enqueue applies immediately WITHOUT queuing a preview card', async () => {
      const { store, postToolResult, execute } = makeStore();
      store.setAutoApply(true);
      expect(store.isAutoApply()).toBe(true);
      await store.enqueue(writeRequest('tu-auto1'));
      // No card parked — it was applied straight through.
      expect(store.getPending()).toHaveLength(0);
      // Still executed (the write landed) and still reported (recorded/audited).
      expect(execute).toHaveBeenCalledWith('write_range', { address: 'B2', cells: [['hello']] });
      expect(postToolResult).toHaveBeenCalledWith({
        toolUseId: 'tu-auto1',
        status: 'success',
        output: { address: 'Sheet1!B2', rowsWritten: 1, columnsWritten: 1 },
      });
    });

    it('Auto mode still surfaces an unbuildable-input error (no silent execution)', async () => {
      const buildPreview = vi.fn(async () => {
        throw new Error('Unsupported address: not-an-address');
      });
      const { store, postToolResult, execute } = makeStore({ buildPreview });
      store.setAutoApply(true);
      await store.enqueue({
        type: 'tool_request',
        toolUseId: 'tu-auto2',
        toolName: 'write_range',
        input: { address: 'not-an-address', cells: [['x']] },
        mutating: true,
      });
      expect(store.getPending()).toHaveLength(0);
      // A write we can't preview is one we won't silently execute.
      expect(execute).not.toHaveBeenCalled();
      expect(postToolResult).toHaveBeenCalledWith({
        toolUseId: 'tu-auto2',
        status: 'error',
        output: { error: expect.stringContaining('Unsupported address') },
      });
    });

    it('a write received under Ask stays a card even if Auto is turned on while its preview builds', async () => {
      let releasePreview!: () => void;
      const buildPreview = vi.fn(
        (_toolName: string, input: Record<string, unknown>) =>
          new Promise<WritePreview>((resolve) => {
            releasePreview = () => resolve(gridPreview([['']], (input.cells as string[][]) ?? [['hello']]));
          }),
      );
      const { store, execute } = makeStore({ buildPreview });
      const pending = store.enqueue(writeRequest('tu-ask-then-auto'));
      store.setAutoApply(true);
      releasePreview();
      await pending;
      expect(execute).not.toHaveBeenCalled();
      expect(store.getPending().map((p) => p.toolUseId)).toEqual(['tu-ask-then-auto']);
    });

    it('toggling back to Ask resumes parking writes', async () => {
      const { store } = makeStore();
      store.setAutoApply(true);
      store.setAutoApply(false);
      await store.enqueue(writeRequest('tu-auto3'));
      expect(store.getPending()).toHaveLength(1);
    });
  });

  it('uses an injected buildPreview (the HostAdapter seam) instead of the Excel default', async () => {
    const buildPreview = vi.fn(async (toolName: string) => ({
      kind: 'summary' as const,
      toolName,
      target: 'mail-draft',
      description: 'draft reply',
    }));
    const { store } = makeStore({ buildPreview });
    await store.enqueue(writeRequest('tu-host'));
    expect(buildPreview).toHaveBeenCalledWith('write_range', { address: 'B2', cells: [['hello']] });
    expect(store.getPending()[0]).toMatchObject({
      toolUseId: 'tu-host',
      preview: { kind: 'summary', target: 'mail-draft' },
    });
  });

  it('enqueue with unbuildable input posts an immediate error instead of a broken card', async () => {
    const buildPreview = vi.fn(async () => {
      throw new Error('Unsupported address: not-an-address');
    });
    const { store, postToolResult } = makeStore({ buildPreview });
    await store.enqueue({
      type: 'tool_request',
      toolUseId: 'tu-w4',
      toolName: 'write_range',
      input: { address: 'not-an-address', cells: [['x']] },
      mutating: true,
    });
    expect(store.getPending()).toHaveLength(0);
    expect(postToolResult).toHaveBeenCalledWith({
      toolUseId: 'tu-w4',
      status: 'error',
      output: { error: expect.stringContaining('Unsupported address') },
    });
  });

  describe('postToolResult failure routing', () => {
    it('apply routes a rejected post to reportPostError (does not throw, does not hang)', async () => {
      const boom = new Error('network down');
      const postToolResult = vi.fn(async () => {
        throw boom;
      });
      const reportPostError = vi.fn();
      const { store } = makeStore({ postToolResult, reportPostError });
      await store.enqueue(writeRequest('tu-fail1'));
      // The Apply must resolve (no unhandled rejection) even though the post failed.
      await expect(store.apply('tu-fail1')).resolves.toBeUndefined();
      expect(reportPostError).toHaveBeenCalledWith(boom, expect.objectContaining({ toolUseId: expect.any(String) }));
      // The local write still happened and was recorded — only the post failed.
      expect(store.getAppliedChanges()).toHaveLength(1);
    });

    it('reject routes a rejected post to reportPostError', async () => {
      const boom = new Error('5xx');
      const postToolResult = vi.fn(async () => {
        throw boom;
      });
      const reportPostError = vi.fn();
      const { store } = makeStore({ postToolResult, reportPostError });
      await store.enqueue(writeRequest('tu-fail2'));
      await expect(store.reject('tu-fail2')).resolves.toBeUndefined();
      expect(reportPostError).toHaveBeenCalledWith(boom, expect.objectContaining({ toolUseId: expect.any(String) }));
    });

    it('auto-apply routes a rejected post to reportPostError', async () => {
      const boom = new Error('timeout');
      const postToolResult = vi.fn(async () => {
        throw boom;
      });
      const reportPostError = vi.fn();
      const { store } = makeStore({ postToolResult, reportPostError });
      store.setAutoApply(true);
      await expect(store.enqueue(writeRequest('tu-fail3'))).resolves.toBeUndefined();
      expect(reportPostError).toHaveBeenCalledWith(boom, expect.objectContaining({ toolUseId: expect.any(String) }));
    });

    it('a successful post never calls reportPostError', async () => {
      const { store, reportPostError } = makeStore();
      await store.enqueue(writeRequest('tu-ok'));
      await store.apply('tu-ok');
      expect(reportPostError).not.toHaveBeenCalled();
    });
  });

  describe('applied-changes log', () => {
    it('records a revertible grid entry when a write_range Apply succeeds', async () => {
      // before != after — a real diff to undo.
      const buildPreview = vi.fn(async () => gridPreview([['original']], [['hello']]));
      const { store } = makeStore({ buildPreview });
      const seen: number[] = [];
      store.subscribe(() => seen.push(store.getAppliedChanges().length));

      await store.enqueue(writeRequest('tu-log1'));
      await store.apply('tu-log1');

      const changes = store.getAppliedChanges();
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({
        toolUseId: 'tu-log1',
        toolName: 'write_range',
        target: 'Sheet1!B2',
        revertible: true,
        reverted: false,
      });
      expect(typeof changes[0]!.id).toBe('string');
      expect(typeof changes[0]!.appliedAt).toBe('number');
      // The captured before-grid is the pre-write value (what revert restores).
      expect(changes[0]!.before).toEqual([['original']]);
      expect(changes[0]!.after).toEqual([['hello']]);
      // Subscribers were notified about the new entry.
      expect(seen.at(-1)).toBe(1);
    });

    it('does NOT record an entry when Apply fails (nothing changed)', async () => {
      const execute: Execute = vi.fn(async () => ({
        status: 'error' as const,
        output: { error: 'A worksheet with this name already exists.' },
      }));
      const buildPreview = vi.fn(async (toolName: string) => ({
        kind: 'summary' as const,
        toolName,
        target: 'Sheet1',
        description: 'x',
      }));
      const { store } = makeStore({ execute, buildPreview });
      await store.enqueue({
        type: 'tool_request',
        toolUseId: 'tu-log-err',
        toolName: 'create_sheet',
        input: { name: 'Sheet1' }, // already exists → executor error
        mutating: true,
      });
      await store.apply('tu-log-err');
      expect(store.getAppliedChanges()).toHaveLength(0);
    });

    it('records a non-revertible (summary) entry for tools without a before grid', async () => {
      const buildPreview = vi.fn(async (toolName: string) => ({
        kind: 'summary' as const,
        toolName,
        target: 'Budget',
        description: 'Create a new sheet named "Budget"',
      }));
      const { store } = makeStore({ buildPreview });
      await store.enqueue({
        type: 'tool_request',
        toolUseId: 'tu-log-sheet',
        toolName: 'create_sheet',
        input: { name: 'Budget' },
        mutating: true,
      });
      await store.apply('tu-log-sheet');
      const changes = store.getAppliedChanges();
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({
        toolName: 'create_sheet',
        target: 'Budget',
        revertible: false,
        reverted: false,
      });
      expect(changes[0]!.before).toBeUndefined();
    });

    it('records an entry on the AUTO-APPLY path too', async () => {
      const buildPreview = vi.fn(async () => gridPreview([['original']], [['hello']]));
      const { store } = makeStore({ buildPreview });
      store.setAutoApply(true);
      await store.enqueue(writeRequest('tu-log-auto'));
      const changes = store.getAppliedChanges();
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({
        toolUseId: 'tu-log-auto',
        target: 'Sheet1!B2',
        revertible: true,
      });
      expect(changes[0]!.before).toEqual([['original']]);
    });

    it('does NOT record an applied entry on Reject', async () => {
      const { store } = makeStore();
      await store.enqueue(writeRequest('tu-log-rej'));
      await store.reject('tu-log-rej');
      expect(store.getAppliedChanges()).toHaveLength(0);
    });

    it('revertChange re-writes the captured before-grid and marks the entry reverted', async () => {
      const buildPreview = vi.fn(async () => gridPreview([['original']], [['hello']]));
      const execute: Execute = vi.fn(async () => ({
        status: 'success' as const,
        output: { address: 'Sheet1!B2', rowsWritten: 1, columnsWritten: 1 },
      }));
      const { store, postToolResult } = makeStore({ buildPreview, execute });
      await store.enqueue(writeRequest('tu-rev1'));
      await store.apply('tu-rev1');

      const id = store.getAppliedChanges()[0]!.id;
      postToolResult.mockClear();
      (execute as ReturnType<typeof vi.fn>).mockClear();
      await store.revertChange(id);

      // Revert re-writes the captured before-grid through the write_range executor.
      expect(execute).toHaveBeenCalledWith('write_range', {
        address: 'Sheet1!B2',
        cells: [['original']],
      });
      // The entry is now marked reverted.
      expect(store.getAppliedChanges()[0]).toMatchObject({ id, reverted: true });
      // Revert is a user-initiated undo, not a model turn — it does NOT post a
      // tool result to the model.
      expect(postToolResult).not.toHaveBeenCalled();
    });

    it('revertChange records why a refused undo did not run, so the panel can say so', async () => {
      const buildPreview = vi.fn(async () => gridPreview([['original']], [['hello']]));
      const execute = vi.fn<Execute>(async () => ({
        status: 'success' as const,
        output: { address: 'Sheet1!B2', rowsWritten: 1, columnsWritten: 1 },
      }));
      const { store } = makeStore({ buildPreview, execute });
      await store.enqueue(writeRequest('tu-rev-refused'));
      await store.apply('tu-rev-refused');
      const id = store.getAppliedChanges()[0]!.id;
      execute.mockResolvedValueOnce({
        status: 'error' as const,
        output: { error: 'The worksheet this change was proposed for no longer exists' },
      });
      const notified = vi.fn();
      store.subscribe(notified);

      await store.revertChange(id);

      expect(store.getAppliedChanges()[0]).toMatchObject({
        id,
        reverted: false,
        revertError: 'The worksheet this change was proposed for no longer exists',
      });
      expect(notified).toHaveBeenCalled();
    });

    it('revertChange is a no-op for a non-revertible entry', async () => {
      const buildPreview = vi.fn(async (toolName: string) => ({
        kind: 'summary' as const,
        toolName,
        target: 'Budget',
        description: 'x',
      }));
      const { store } = makeStore({ buildPreview });
      await store.enqueue({
        type: 'tool_request',
        toolUseId: 'tu-rev-sum',
        toolName: 'create_sheet',
        input: { name: 'Budget' },
        mutating: true,
      });
      await store.apply('tu-rev-sum');
      const id = store.getAppliedChanges()[0]!.id;
      await store.revertChange(id);
      expect(store.getAppliedChanges()[0]).toMatchObject({ id, reverted: false });
    });

    it('revertChange is a no-op (no throw) for an unknown id', async () => {
      const { store } = makeStore();
      await expect(store.revertChange('does-not-exist')).resolves.toBeUndefined();
    });

    it('revertChange twice does not double-apply (already reverted is a no-op)', async () => {
      const buildPreview = vi.fn(async () => gridPreview([['original']], [['hello']]));
      const { store, execute } = makeStore({ buildPreview });
      await store.enqueue(writeRequest('tu-rev2'));
      await store.apply('tu-rev2');
      const id = store.getAppliedChanges()[0]!.id;
      await store.revertChange(id);
      (execute as ReturnType<typeof vi.fn>).mockClear();
      // A second revert on an already-reverted entry must NOT execute again.
      await store.revertChange(id);
      expect(execute).not.toHaveBeenCalled();
    });
  });
});

describe('ApprovalStore — discardPending', () => {
  it('drops queued cards so a later Apply executes and posts nothing', async () => {
    const { store, execute, postToolResult } = makeStore();
    await store.enqueue(writeRequest('tu-a'));
    store.discardPending();
    expect(store.getPending()).toEqual([]);
    await store.apply('tu-a');
    expect(execute).not.toHaveBeenCalled();
    expect(postToolResult).not.toHaveBeenCalled();
  });

  it('does not post the result of an Apply that was still running when the conversation changed', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((r) => {
      finish = r;
    });
    const execute: Execute = vi.fn(async () => {
      await gate;
      return { status: 'success' as const, output: { ok: true } };
    });
    const { store, postToolResult } = makeStore({ execute });
    await store.enqueue(writeRequest('tu-b'));
    const applying = store.apply('tu-b');
    // The write is running when the conversation changes.
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    store.discardPending();
    finish();
    await applying;
    expect(postToolResult).not.toHaveBeenCalled();
  });

  it('does not run an Apply whose target was still being confirmed when the conversation changed', async () => {
    let release!: () => void;
    const checking = new Promise<void>((r) => {
      release = r;
    });
    const targetCheck = vi.fn(async () => {
      await checking;
      return null;
    });
    const { store, execute, postToolResult } = makeStore({
      buildPreview: async () => ({ ...gridPreview([['']], [['hello']]), targetCheck }),
    });
    await store.enqueue(writeRequest('tu-chk'));
    const applying = store.apply('tu-chk');
    await vi.waitFor(() => expect(targetCheck).toHaveBeenCalledTimes(1));
    store.discardPending();
    release();
    await applying;
    expect(execute).not.toHaveBeenCalled();
    expect(postToolResult).not.toHaveBeenCalled();
  });

  it('does not report a preview failure that lands after the conversation changed', async () => {
    let fail!: (err: Error) => void;
    const building = new Promise<never>((_r, reject) => {
      fail = reject;
    });
    const { store, postToolResult } = makeStore({ buildPreview: () => building });
    const enqueuing = store.enqueue(writeRequest('tu-fail'));
    store.discardPending();
    fail(new Error('bad address'));
    await enqueuing;
    expect(postToolResult).not.toHaveBeenCalled();
  });

  it('does not queue a card whose preview finished after the conversation changed', async () => {
    let finish!: (p: WritePreview) => void;
    const building = new Promise<WritePreview>((r) => {
      finish = r;
    });
    const { store } = makeStore({ buildPreview: () => building });
    const enqueuing = store.enqueue(writeRequest('tu-late'));
    store.discardPending();
    finish(gridPreview([['']], [['hello']]));
    await enqueuing;
    expect(store.getPending()).toEqual([]);
  });

  describe('Auto-apply', () => {
    it('does not run an automatic write whose target was still being confirmed when the conversation changed', async () => {
      let release!: () => void;
      const checking = new Promise<void>((r) => {
        release = r;
      });
      const targetCheck = vi.fn(async () => {
        await checking;
        return null;
      });
      const { store, execute, postToolResult } = makeStore({
        buildPreview: async () => ({ ...gridPreview([['']], [['hello']]), targetCheck }),
      });
      store.setAutoApply(true);
      const enqueuing = store.enqueue(writeRequest('tu-auto-chk'));
      await vi.waitFor(() => expect(targetCheck).toHaveBeenCalledTimes(1));
      store.discardPending();
      release();
      await enqueuing;
      expect(execute).not.toHaveBeenCalled();
      expect(postToolResult).not.toHaveBeenCalled();
    });

    it('does not post the result of an automatic write still running when the conversation changed', async () => {
      let finish!: () => void;
      const gate = new Promise<void>((r) => {
        finish = r;
      });
      const execute: Execute = vi.fn(async () => {
        await gate;
        return { status: 'success' as const, output: { ok: true } };
      });
      const { store, postToolResult } = makeStore({ execute });
      store.setAutoApply(true);
      const enqueuing = store.enqueue(writeRequest('tu-auto-run'));
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
      store.discardPending();
      finish();
      await enqueuing;
      expect(postToolResult).not.toHaveBeenCalled();
    });
  });

  it('posts an Apply that finished before the conversation changed', async () => {
    const { store, postToolResult } = makeStore();
    await store.enqueue(writeRequest('tu-c'));
    await store.apply('tu-c');
    store.discardPending();
    expect(postToolResult).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'tu-c', status: 'success' }));
  });
});

describe('ApprovalStore — target captured at proposal time', () => {
  function previewWithCheck(check: () => Promise<string | null>): WritePreview {
    return { kind: 'summary', toolName: 'insert_text', target: 'selection', description: 'Insert', targetCheck: check };
  }

  it('refuses Apply when the target moved since the card was proposed, and asks for a new proposal', async () => {
    const { store, execute, postToolResult } = makeStore({
      buildPreview: async () => previewWithCheck(async () => 'The selection changed after this change was proposed.'),
    });
    await store.enqueue(writeRequest('tu-moved'));
    await store.apply('tu-moved');

    expect(execute).not.toHaveBeenCalled();
    expect(store.getAppliedChanges()).toEqual([]);
    expect(postToolResult).toHaveBeenCalledTimes(1);
    const posted = postToolResult.mock.calls[0]![0];
    expect(posted).toMatchObject({ toolUseId: 'tu-moved', status: 'error' });
    const error = (posted.output as { error: string }).error;
    expect(error).toContain('The selection changed after this change was proposed.');
    expect(error).toMatch(/nothing was changed/i);
    expect(error).toMatch(/propose/i);
  });

  it('refuses Apply when the target check itself fails', async () => {
    const { store, execute, postToolResult } = makeStore({
      buildPreview: async () =>
        previewWithCheck(async () => {
          throw new Error('host unavailable');
        }),
    });
    await store.enqueue(writeRequest('tu-err'));
    await store.apply('tu-err');
    expect(execute).not.toHaveBeenCalled();
    expect(postToolResult).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'tu-err', status: 'error' }));
  });

  it('applies when the target is unchanged (honest path)', async () => {
    const { store, execute, postToolResult } = makeStore({
      buildPreview: async () => previewWithCheck(async () => null),
    });
    await store.enqueue(writeRequest('tu-same'));
    await store.apply('tu-same');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(postToolResult).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'tu-same', status: 'success' }));
  });

  it('Auto-apply also refuses when the target moved while the preview was built', async () => {
    const { store, execute, postToolResult } = makeStore({
      buildPreview: async () => previewWithCheck(async () => 'The open email changed.'),
    });
    store.setAutoApply(true);
    await store.enqueue(writeRequest('tu-auto'));
    expect(execute).not.toHaveBeenCalled();
    expect(postToolResult).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'tu-auto', status: 'error' }));
  });
});

describe('ApprovalStore — write pinned to the target captured at proposal', () => {
  function pinnedPreview(): WritePreview {
    return { ...gridPreview([['old']], [['hello']]), targetInput: { sheetId: 'sheet-id-1' } };
  }

  it('Apply executes against the pinned target, not whatever is current', async () => {
    const { store, execute } = makeStore({ buildPreview: async () => pinnedPreview() });
    await store.enqueue({ ...writeRequest('tu-pin'), input: { address: 'B2', cells: [['hello']], sheetId: 'other' } });
    await store.apply('tu-pin');
    expect(execute).toHaveBeenCalledWith('write_range', {
      address: 'B2',
      cells: [['hello']],
      sheetId: 'sheet-id-1',
    });
  });

  it('Auto-apply executes against the pinned target too', async () => {
    const { store, execute } = makeStore({ buildPreview: async () => pinnedPreview() });
    store.setAutoApply(true);
    await store.enqueue(writeRequest('tu-pin-auto'));
    expect(execute).toHaveBeenCalledWith('write_range', {
      address: 'B2',
      cells: [['hello']],
      sheetId: 'sheet-id-1',
    });
  });

  it('Revert writes the before-grid back to the same pinned target', async () => {
    const { store, execute } = makeStore({ buildPreview: async () => pinnedPreview() });
    await store.enqueue(writeRequest('tu-pin-rev'));
    await store.apply('tu-pin-rev');
    const change = store.getAppliedChanges()[0]!;
    await store.revertChange(change.id);
    expect(execute).toHaveBeenLastCalledWith('write_range', {
      address: 'Sheet1!B2',
      cells: [['old']],
      sheetId: 'sheet-id-1',
    });
  });
});

describe('ApprovalStore — Auto-apply switched off', () => {
  it('a write accepted under Auto but not yet run when Auto is switched off is not run, and the model is told', async () => {
    let release!: () => void;
    const checking = new Promise<void>((r) => {
      release = r;
    });
    const targetCheck = vi.fn(async () => {
      await checking;
      return null;
    });
    const { store, execute, postToolResult } = makeStore({
      buildPreview: async () => ({ ...gridPreview([['']], [['hello']]), targetCheck }),
    });
    store.setAutoApply(true);
    const enqueuing = store.enqueue(writeRequest('tu-off'));
    await vi.waitFor(() => expect(targetCheck).toHaveBeenCalledTimes(1));
    store.setAutoApply(false);
    release();
    await enqueuing;

    expect(execute).not.toHaveBeenCalled();
    expect(store.getAppliedChanges()).toEqual([]);
    expect(postToolResult).toHaveBeenCalledTimes(1);
    const posted = postToolResult.mock.calls[0]![0];
    expect(posted).toMatchObject({ toolUseId: 'tu-off', status: 'error' });
    const error = (posted.output as { error: string }).error;
    expect(error).toMatch(/approval/i);
    expect(error).toMatch(/nothing was changed/i);
    expect(error).toMatch(/propose/i);
  });

  it('a write that arrives after Auto is switched off waits for a click (honest path)', async () => {
    const { store, execute } = makeStore();
    store.setAutoApply(true);
    store.setAutoApply(false);
    await store.enqueue(writeRequest('tu-ask'));
    expect(execute).not.toHaveBeenCalled();
    expect(store.getPending()).toHaveLength(1);
  });

  it('hands what the host keeps under a symbol in targetInput to Apply and to Undo, and to nobody else', async () => {
    // The Excel pane keeps its undo record there; a spread copies it, JSON would lose it.
    const RECORD = Symbol('record');
    const record = { formulas: [['=SUM(A1:C1)']] };
    const inputs: Array<Record<string | symbol, unknown>> = [];
    const { store, postToolResult } = makeStore({
      execute: async (_tool, input) => {
        inputs.push(input);
        return { status: 'success', output: {} };
      },
      buildPreview: async () => ({
        ...gridPreview([['42']], [['1']]),
        targetInput: { worksheetId: 'ws-1', [RECORD]: record },
      }),
    });
    await store.enqueue(writeRequest());
    await store.apply('tu-w1');
    await store.revertChange(store.getAppliedChanges()[0]!.id);
    expect(inputs).toHaveLength(2);
    for (const input of inputs) expect(input[RECORD]).toBe(record);
    expect(JSON.stringify(postToolResult.mock.calls)).not.toContain('SUM');
  });
});
