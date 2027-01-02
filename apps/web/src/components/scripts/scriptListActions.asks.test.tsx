import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { expectAsks, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: fetchMock }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
import { useScriptListActions } from './scriptListActions';
import type { Script } from './ScriptList';

const scripts = [{ id: 's1', name: 'Cleanup', language: 'bash', category: 'maintenance', osTypes: ['linux'] } as Script];
const categories = ['maintenance'];
const onQuestion = vi.fn();
const onChanged = vi.fn();
let open!: () => Promise<unknown>;
function Harness() {
  const { actions, element } = useScriptListActions({ scripts, categories, onChanged, onQuestion });
  open = async () => actions.find((a) => a.id === 'changeCategory')!.run({ mode: 'ids', ids: ['s1'], facts: [] });
  return element;
}
const dialog = () => screen.queryByTestId('script-bulk-category-dialog');
const field = () => screen.getByTestId('script-bulk-category-input');
/** The hook closes its window itself: `onQuestion(false)` is how the page hears of it. */
const onClose = vi.fn();
onQuestion.mockImplementation((asking: boolean) => { if (!asking) onClose(); });
const win = { named: 'Change category', onClose, cancel: () => screen.getByTestId('script-bulk-category-cancel') };

it('asks before a new category is lost, and stays while it is sent', async () => {
  render(<Harness />);
  await act(async () => { await open(); });
  expect(pageAsks()).toBe(false);
  fireEvent.click(win.cancel());
  expect(dialog()).toBeNull();
  onClose.mockClear();

  await act(async () => { await open(); });
  fireEvent.change(field(), { target: { value: 'Printers' } });
  await expectAsks(win);
  expect(dialog()).toBeNull();

  await act(async () => { await open(); });
  expect(field()).toHaveValue('');
  fireEvent.change(field(), { target: { value: 'Printers' } });
  let answer!: (r: unknown) => void;
  fetchMock.mockImplementation(() => new Promise((r) => { answer = r; }));
  fireEvent.click(screen.getByTestId('script-bulk-category-confirm'));
  expectStays(win);
  await act(async () => answer({ ok: false, status: 500, json: async () => ({ error: 'no' }) }));
  expect(field()).toHaveValue('Printers');
  fireEvent.click(screen.getByTestId('script-bulk-category-confirm'));
  await act(async () => answer({ ok: true, status: 200, json: async () => ({ total: 1, succeeded: 1, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, results: [] }) }));
  expect(dialog()).toBeNull();
  expect(pageAsks()).toBe(false);
});
