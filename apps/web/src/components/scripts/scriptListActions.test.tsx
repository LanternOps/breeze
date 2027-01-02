import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
const showToastMock = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));
const runActionSpy = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('../../lib/runAction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/runAction')>();
  return {
    ...actual,
    runAction: (opts: Parameters<typeof actual.runAction>[0]) => {
      runActionSpy.calls.push(opts);
      return actual.runAction(opts);
    },
  };
});

import { SCRIPT_BULK_MAX } from '@breeze/shared';
import { useScriptListActions, type ScriptListActionOptions } from './scriptListActions';
import type { Script } from './ScriptList';

function script(overrides: Partial<Script> = {}): Script {
  return {
    id: 's1', name: 'Cleanup', language: 'bash', category: 'maintenance', osTypes: ['linux'],
    createdAt: '2026-02-09T10:00:00.000Z', updatedAt: '2026-02-09T10:00:00.000Z', ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

function bulkResult(overrides: Record<string, unknown> = {}) {
  return {
    batchId: 'b1', total: 2, succeeded: 2, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {},
    results: [], ...overrides,
  };
}

function setup(opts: Partial<ScriptListActionOptions> = {}) {
  const options: ScriptListActionOptions = {
    scripts: [script(), script({ id: 's2', name: 'Other' })],
    categories: ['maintenance', 'security'],
    onRun: vi.fn(), onDelete: vi.fn(), onChanged: vi.fn(),
    ...opts,
  };
  const hook = renderHook(() => useScriptListActions(options));
  const dialogs = render(<>{hook.result.current.element}</>);
  const rerenderDialogs = () => dialogs.rerender(<>{hook.result.current.element as ReactElement}</>);
  const action = (id: string) => {
    const found = hook.result.current.actions.find((a) => a.id === id);
    if (!found) throw new Error(`no action ${id}`);
    return found;
  };
  return { options, hook, action, rerenderDialogs };
}

/** Answers the question with yes and lets the time for Undo go by. */
async function confirmDelete() {
  vi.useFakeTimers();
  act(() => { fireEvent.click(screen.getByTestId('script-bulk-delete-confirm')); });
  expect(fetchMock).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
}
const deleted = vi.fn();
window.addEventListener('breeze:scripts-deleted', deleted);
afterEach(() => vi.useRealTimers());

beforeEach(() => {
  deleted.mockReset();
  fetchMock.mockReset();
  showToastMock.mockReset();
  runActionSpy.calls = [];
});

describe('useScriptListActions', () => {
  it('keeps Run, Edit and Delete on the row, Run inline', () => {
    const { action } = setup();
    expect(action('run').surfaces).toEqual(['row']);
    expect(action('run').primary).toBe(true);
    expect(action('edit').surfaces).toEqual(['row']);
    expect(action('delete').surfaces).toEqual(['row']);
  });

  it('row actions hand the page the script of the row', async () => {
    const { action, options } = setup({ onDuplicate: vi.fn() });
    await action('run').run({ mode: 'ids', ids: ['s2'], facts: [] });
    await action('delete').run({ mode: 'ids', ids: ['s2'], facts: [] });
    await action('duplicate').run({ mode: 'ids', ids: ['s1'], facts: [] });
    expect(options.onRun).toHaveBeenCalledWith(expect.objectContaining({ id: 's2' }));
    expect(options.onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 's2' }));
    expect(options.onDuplicate).toHaveBeenCalledWith(expect.objectContaining({ id: 's1' }));
  });

  it('offers Duplicate on the row only when the page gives a handler', () => {
    expect(setup().hook.result.current.actions.some((a) => a.id === 'duplicate')).toBe(false);
    expect(setup({ onDuplicate: vi.fn() }).hook.result.current.actions.some((a) => a.id === 'duplicate')).toBe(true);
  });

  it('puts bulk Delete and Change category on the bulk surface with the shared cap and permissions', () => {
    const { action } = setup();
    expect(action('bulkDelete').surfaces).toEqual(['bulk']);
    expect(action('bulkDelete').permission).toBe('scripts:delete');
    expect(action('bulkDelete').confirm).toBe('destructive');
    expect(action('bulkDelete').maxTargets).toBe(SCRIPT_BULK_MAX);
    expect(action('changeCategory').surfaces).toEqual(['bulk']);
    expect(action('changeCategory').permission).toBe('scripts:write');
    expect(action('changeCategory').maxTargets).toBe(SCRIPT_BULK_MAX);
  });

  it('bulk Delete asks first as a destructive confirm and sends nothing until confirmed', async () => {
    const { action, rerenderDialogs } = setup();
    await act(async () => {
      await action('bulkDelete').run({ mode: 'ids', ids: ['s1', 's2'], facts: [] });
    });
    rerenderDialogs();
    expect(fetchMock).not.toHaveBeenCalled();
    const question = screen.getByTestId('script-bulk-delete-dialog');
    expect(question).toHaveTextContent('Delete these 2 scripts?');
    expect(question).toHaveTextContent('Cleanup, Other');
    expect(question).toHaveTextContent('Jobs and flows that use them can no longer run them. You can undo this for 20 seconds after you confirm.');
  });

  it('one ticked script is asked about in the words of its row', async () => {
    const { action, rerenderDialogs } = setup();
    await act(async () => { await action('bulkDelete').run({ mode: 'ids', ids: ['s2'], facts: [] }); });
    rerenderDialogs();
    expect(screen.getByTestId('script-bulk-delete-dialog')).toHaveTextContent('Delete “Other”?');
  });

  it('Undo stops a confirmed bulk Delete', async () => {
    const { action, rerenderDialogs } = setup();
    await act(async () => { await action('bulkDelete').run({ mode: 'ids', ids: ['s1', 's2'], facts: [] }); });
    rerenderDialogs();
    vi.useFakeTimers();
    act(() => { fireEvent.click(screen.getByTestId('script-bulk-delete-confirm')); });
    const undo = showToastMock.mock.calls.map(([toast]) => toast).find((toast) => toast.type === 'undo');
    expect(undo.message).toBe('Deleting 2 scripts…');
    act(() => undo.onUndo());
    await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('confirming bulk Delete posts the ids through runAction and reports the result', async () => {
    fetchMock.mockResolvedValue(json(bulkResult({
      total: 3, succeeded: 2, skipped: 1, skippedReasons: { SYSTEM_SCRIPT_READ_ONLY: 1 },
    })));
    const { action, rerenderDialogs } = setup();
    await act(async () => {
      await action('bulkDelete').run({ mode: 'ids', ids: ['s1', 's2', 's3'], facts: [] });
    });
    rerenderDialogs();
    await confirmDelete();
    expect(deleted).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/scripts/bulk');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ action: 'delete', ids: ['s1', 's2', 's3'] });
    expect(runActionSpy.calls).toHaveLength(1);
    const toast = showToastMock.mock.calls.map((c) => c[0]).find((t) => t.type === 'warning');
    expect(toast.message).toBe('2 of 3 deleted');
    expect(toast.detail).toContain('1 skipped: System scripts are read-only');
  });

  it('Change category opens a dialog with the category list and posts the chosen one', async () => {
    fetchMock.mockResolvedValue(json(bulkResult()));
    const { action, rerenderDialogs, options } = setup();
    await act(async () => {
      await action('changeCategory').run({ mode: 'ids', ids: ['s1', 's2'], facts: [] });
    });
    rerenderDialogs();
    const select = screen.getByTestId('script-bulk-category-input') as HTMLInputElement;
    const options_ = Array.from(document.querySelectorAll('#script-bulk-category-options option')).map((o) => (o as HTMLOptionElement).value);
    expect(options_).toEqual(['maintenance', 'security']);
    fireEvent.change(select, { target: { value: 'security' } });
    rerenderDialogs();
    await act(async () => {
      fireEvent.click(screen.getByTestId('script-bulk-category-confirm'));
    });
    await waitFor(() => expect(options.onChanged).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
      action: 'set_category', ids: ['s1', 's2'], category: 'security',
    });
    expect(showToastMock.mock.calls.map((c) => c[0]).some((t) => t.type === 'success' && t.message === '2 moved to the category')).toBe(true);
  });

  describe('the ticks', () => {
    const answer = bulkResult({
      total: 4, succeeded: 1, unchanged: 1, skipped: 2, skippedReasons: { ACTIVE_EXECUTIONS: 1, NOT_FOUND: 1 },
      results: [
        { id: 's1', outcome: 'succeeded' }, { id: 's4', outcome: 'unchanged' },
        { id: 's2', outcome: 'skipped', code: 'ACTIVE_EXECUTIONS' }, { id: 's3', outcome: 'skipped', code: 'NOT_FOUND' },
      ],
    });
    const ids = ['s1', 's2', 's3', 's4'];
    const lastToast = () => showToastMock.mock.lastCall![0];

    it('after a delete only a script that can be tried again stays ticked, and the message says so', async () => {
      fetchMock.mockResolvedValue(json(answer));
      const finish = vi.fn(() => 1);
      const { action, rerenderDialogs } = setup();
      await act(async () => { await action('bulkDelete').run({ mode: 'ids', ids, facts: [] }, undefined, { finish }); });
      rerenderDialogs();
      await confirmDelete();
      expect(finish).toHaveBeenCalledExactlyOnceWith({ rowIds: ['s1', 's4', 's3'] }, ['s2']);
      expect(lastToast().detail).toMatch(/\(Other\).*1 of the 2 not done is still selected\.$/);
    });

    it('after a change of category too', async () => {
      fetchMock.mockResolvedValue(json(answer));
      const finish = vi.fn(() => 1);
      const { action, rerenderDialogs } = setup();
      await act(async () => { await action('changeCategory').run({ mode: 'ids', ids, facts: [] }, undefined, { finish }); });
      rerenderDialogs();
      fireEvent.change(screen.getByTestId('script-bulk-category-input'), { target: { value: 'security' } });
      rerenderDialogs();
      await act(async () => { fireEvent.click(screen.getByTestId('script-bulk-category-confirm')); });
      expect(finish).toHaveBeenCalledExactlyOnceWith({ rowIds: ['s1', 's4', 's3'] }, ['s2']);
      expect(lastToast().detail).toContain('1 of the 2 not done is still selected.');
    });

    it('a refused request and Undo take none', async () => {
      fetchMock.mockResolvedValue(json({ error: 'Nope' }, 500));
      const finish = vi.fn(() => 0);
      const { action, rerenderDialogs } = setup();
      await act(async () => { await action('bulkDelete').run({ mode: 'ids', ids, facts: [] }, undefined, { finish }); });
      rerenderDialogs();
      await confirmDelete();
      expect(fetchMock).toHaveBeenCalled();
      expect(finish).not.toHaveBeenCalled();
    });
  });

  it('keeps Change category disabled until a category is typed', async () => {
    const { action, rerenderDialogs } = setup();
    await act(async () => {
      await action('changeCategory').run({ mode: 'ids', ids: ['s1'], facts: [] });
    });
    rerenderDialogs();
    expect(screen.getByTestId('script-bulk-category-confirm')).toBeDisabled();
  });

  it('a refused request is toasted by runAction and does not refresh the list', async () => {
    fetchMock.mockResolvedValue(json({ error: 'Nope', code: 'FORBIDDEN' }, 403));
    const { action, rerenderDialogs } = setup();
    await act(async () => {
      await action('bulkDelete').run({ mode: 'ids', ids: ['s1'], facts: [] });
    });
    rerenderDialogs();
    await confirmDelete();
    expect(showToastMock.mock.calls.map(([toast]) => toast.type)).toEqual(['undo', 'error']);
    expect(deleted).not.toHaveBeenCalled();
  });

  it('refuses an all-matching target: scripts bulk takes ticked rows only', async () => {
    const { action } = setup();
    await expect(
      action('bulkDelete').run({ mode: 'matching', query: undefined, excluded: [] }),
    ).rejects.toThrow(/ticked rows/);
  });
});

it('Run asks for the right to run scripts, and is not there when the page passes no way to run', () => {
  const options: ScriptListActionOptions = { scripts: [script()], categories: [], onChanged: vi.fn(), onRun: vi.fn() };
  const run = (opts: ScriptListActionOptions) => renderHook(() => useScriptListActions(opts)).result.current.actions.find((a) => a.id === 'run');
  expect(run(options)?.permission).toBe('scripts:execute');
  expect(run({ ...options, onRun: undefined })).toBeUndefined();
});
