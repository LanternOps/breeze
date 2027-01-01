import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth } from '@/stores/auth';
import CleanupPanel, { MAX_CLEANUP_EXECUTE_PATHS } from './CleanupPanel';
import type { FilesystemCleanupPreview } from './filesystemTabUtils';

const fetchMock = vi.mocked(fetchWithAuth);

/** `/f0` is the largest; the odd ones are of another category. */
const preview = (count: number, cleanupRunId = 'run-1'): FilesystemCleanupPreview => ({
  cleanupRunId,
  snapshotId: 'snap-1',
  scanPath: '/',
  estimatedBytes: 1,
  candidateCount: count,
  categories: [
    { category: 'temp_files', count: Math.ceil(count / 2), estimatedBytes: 1 },
    { category: 'browser_cache', count: Math.floor(count / 2), estimatedBytes: 1 },
  ],
  candidates: Array.from({ length: count }, (_, i) => ({
    path: `/f${i}`, category: i % 2 === 0 ? 'temp_files' : 'browser_cache', sizeBytes: 10_000 - i,
  })),
});

const box = (i: number) => screen.getByTestId(`cleanup-candidate-checkbox-/f${i}`);
const category = (name: string) => screen.getByTestId(`cleanup-category-select-all-${name}`);
const all = () => screen.getByTestId('cleanup-select-all') as HTMLInputElement;
const tickedPaths = () =>
  screen.getAllByTestId(/^cleanup-candidate-checkbox-/).flatMap((el) =>
    (el as HTMLInputElement).checked ? [el.getAttribute('data-testid')!.replace('cleanup-candidate-checkbox-', '')] : []);

/** Presses Delete and Confirm; the button, the question and the request must be about the same files. */
async function deleteTicked(): Promise<string[]> {
  const ticked = tickedPaths();
  const button = screen.getByTestId('cleanup-execute');
  expect(button).toHaveTextContent(`(${ticked.length})`);
  fireEvent.click(button);
  const dialog = await screen.findByTestId('cleanup-confirm-dialog');
  expect(dialog).toHaveTextContent(ticked.length === 1 ? '1 item' : `${ticked.length} items`);
  expect(within(dialog).getAllByTestId(/^cleanup-confirm-path-/).map((el) => el.textContent)).toEqual(ticked.slice(0, 10));
  fireEvent.click(screen.getByTestId('cleanup-confirm-button'));
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  const { paths } = JSON.parse(String(fetchMock.mock.calls.at(-1)![1]?.body)) as { paths: string[] };
  expect(paths).toEqual(ticked);
  return paths;
}

const show = (p: FilesystemCleanupPreview) => <CleanupPanel deviceId="dev-1" volumeLabel="/" preview={p} onExecuted={vi.fn()} />;

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ success: false, error: 'offline' }), { status: 500, headers: { 'Content-Type': 'application/json' } }),
  );
});

describe('files that are deleted', () => {
  it('sends the one file that is ticked', async () => {
    render(show(preview(6)));
    fireEvent.click(box(3));
    expect(await deleteTicked()).toEqual(['/f3']);
  });

  it('sends every file once all categories are ticked', async () => {
    render(show(preview(6)));
    fireEvent.click(category('temp_files'));
    fireEvent.click(category('browser_cache'));
    expect(await deleteTicked()).toEqual(['/f0', '/f1', '/f2', '/f3', '/f4', '/f5']);
  });

  it('leaves out a file whose tick was taken away again', async () => {
    render(show(preview(6)));
    fireEvent.click(category('temp_files'));
    fireEvent.click(box(2));
    expect(await deleteTicked()).toEqual(['/f0', '/f4']);
  });

  it('leaves out a file that left the preview', async () => {
    const view = render(show(preview(6)));
    fireEvent.click(box(1));
    fireEvent.click(box(5));
    view.rerender(show({ ...preview(6), candidates: preview(4).candidates }));
    expect(await deleteTicked()).toEqual(['/f1']);
  });

  it('sends nothing of an earlier preview', () => {
    const view = render(show(preview(6)));
    fireEvent.click(box(1));
    view.rerender(show(preview(6, 'run-2')));
    expect(tickedPaths()).toEqual([]);
    expect(screen.getByTestId('cleanup-execute')).toBeDisabled();
  });
});

describe('one tick for all files', () => {
  it('ticks all, shows the mixed state and clears', async () => {
    render(show(preview(6)));
    fireEvent.click(box(0));
    expect(all().indeterminate).toBe(true);
    fireEvent.click(all());
    expect(all()).toBeChecked();
    expect(await deleteTicked()).toHaveLength(6);
  });

  it('ticks a range with Shift', async () => {
    render(show(preview(6)));
    fireEvent.click(box(1));
    fireEvent.click(box(4), { shiftKey: true });
    expect(await deleteTicked()).toEqual(['/f1', '/f2', '/f3', '/f4']);
  });

  it('does not bring back the tick of a file that left the preview and returned', () => {
    const view = render(show(preview(6)));
    fireEvent.click(box(5));
    view.rerender(show({ ...preview(6), candidates: preview(4).candidates }));
    view.rerender(show(preview(6)));
    expect(box(5)).not.toBeChecked();
  });

  it('stops at the largest files one run can delete, and then clears', async () => {
    render(show(preview(MAX_CLEANUP_EXECUTE_PATHS + 50)));
    fireEvent.click(all());
    expect(tickedPaths()).toEqual(Array.from({ length: MAX_CLEANUP_EXECUTE_PATHS }, (_, i) => `/f${i}`));
    expect(all().indeterminate).toBe(true);
    expect(box(MAX_CLEANUP_EXECUTE_PATHS)).toBeDisabled();
    fireEvent.click(all());
    expect(tickedPaths()).toEqual([]);
  });

  it('a range with Shift keeps the files ticked before and stops at the limit', () => {
    render(show(preview(MAX_CLEANUP_EXECUTE_PATHS + 50)));
    const last = MAX_CLEANUP_EXECUTE_PATHS + 49;
    fireEvent.click(box(last));
    fireEvent.click(box(0));
    fireEvent.click(box(last - 1), { shiftKey: true });
    const ticked = tickedPaths();
    expect(ticked).toHaveLength(MAX_CLEANUP_EXECUTE_PATHS);
    expect(ticked).toContain(`/f${last}`);
    expect(ticked).toContain('/f0');
  });
});

it('the box for all still shows the mixed state when a press on it ticked only as many as allowed', () => {
  render(show(preview(MAX_CLEANUP_EXECUTE_PATHS + 50)));
  const all = screen.getByTestId('cleanup-select-all') as HTMLInputElement;
  fireEvent.click(box(3));
  expect(all.indeterminate).toBe(true);
  fireEvent.click(all);
  expect(tickedPaths()).toHaveLength(MAX_CLEANUP_EXECUTE_PATHS);
  expect(all.indeterminate).toBe(true);
});

describe('once the files were sent', () => {
  const reply = (body: object, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const expectNothingToTick = () => {
    expect(tickedPaths()).toEqual([]);
    expect(box(1)).toBeDisabled();
    expect(all()).toBeDisabled();
    expect(category('temp_files')).toBeDisabled();
    fireEvent.click(box(1));
    expect(screen.getByTestId('cleanup-execute')).toBeDisabled();
    expect(screen.getByTestId('cleanup-needs-preview')).toHaveTextContent('Run Cleanup Preview to choose what to delete.');
  };

  it('the question stays until the answer is there, and then nothing can be ticked until the next preview', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((done) => { answer = done; }));
    const view = render(show(preview(6)));
    fireEvent.click(box(3));
    await deleteTicked();
    fireEvent.keyDown(screen.getByTestId('cleanup-confirm-dialog'), { key: 'Escape' });
    expect(screen.getByTestId('cleanup-confirm-dialog')).toBeInTheDocument();
    await act(async () => answer(reply({ success: true, data: {
      cleanupRunId: 'run-1', status: 'executed', bytesReclaimed: 1, actions: [{ path: '/f3', status: 'completed' }],
    } })));
    await waitFor(() => expect(screen.queryByTestId('cleanup-confirm-dialog')).toBeNull());
    expectNothingToTick();
    view.rerender(show(preview(6, 'run-2')));
    expect(box(1)).toBeEnabled();
    expect(screen.queryByTestId('cleanup-needs-preview')).toBeNull();
  });

  it.each([
    ['run_not_previewed', 409], ['preview_expired', 409], ['Cleanup run not found', 404], ['cleanup_run_required', 400],
  ])('a preview the server takes no more (%s) cannot be ticked either', async (error, status) => {
    fetchMock.mockImplementation(async () => reply({ success: false, error }, status));
    render(show(preview(6)));
    fireEvent.click(box(3));
    await deleteTicked();
    await waitFor(() => expect(screen.queryByTestId('cleanup-confirm-dialog')).toBeNull());
    expectNothingToTick();
  });

  it.each([['agent_update_required', 409], ['offline', 500]])('a refusal that leaves the preview as it was (%s) keeps the ticks for another try', async (error, status) => {
    fetchMock.mockImplementation(async () => reply({ success: false, error }, status));
    render(show(preview(6)));
    fireEvent.click(box(3));
    await deleteTicked();
    await waitFor(() => expect(screen.queryByTestId('cleanup-confirm-dialog')).toBeNull());
    expect(tickedPaths()).toEqual(['/f3']);
    expect(screen.getByTestId('cleanup-execute')).toBeEnabled();
  });
});
