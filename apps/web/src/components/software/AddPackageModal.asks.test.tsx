import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';
import AddPackageModal from './AddPackageModal';
import { fetchWithAuth } from '../../stores/auth';
import { uploadPackageVersion } from '../../lib/softwarePackageUpload';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore: Object.assign((pick: (s: unknown) => unknown) => pick({ tokens: null }), { getState: () => ({ tokens: null }) }) }));
vi.mock('../../stores/featuresStore', () => ({ usePackageUploadsGate: () => ({ enabled: true, loaded: true }) }));
vi.mock('../../lib/softwarePackageUpload', () => ({ uploadPackageVersion: vi.fn(() => new Promise(() => {})) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./DetectionRulesEditor', () => ({ default: () => null }));

const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const onClose = vi.fn();
const onCreated = vi.fn();
const win = { named: 'Add software package', onClose, cancel: () => screen.getByRole('button', { name: 'Cancel' }) };
const set = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
let version: () => Promise<Response>;
const view = (open = true) => <AddPackageModal open={open} onClose={onClose} onCreated={onCreated} />;
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchWithAuth).mockImplementation((url: string, init?: RequestInit) =>
    (init?.method !== 'POST' ? Promise.resolve(res({ data: [] })) : url.endsWith('/versions') ? version() : Promise.resolve(res({ data: { id: 'cat-1' } }))));
});

it('each way out asks before the form is lost, and the page is held', async () => {
  const { rerender } = render(view());
  await act(async () => {});
  expectClosesFreely(win);
  set('Name', 'Browser');
  fireEvent.click(win.cancel());
  expect(screen.getByTestId('settings-discard-dialog')).toHaveTextContent('What you entered has not been saved.');
  fireEvent.keyDown(screen.getByTestId('settings-discard-dialog'), { key: 'Escape' });
  await expectAsks(win);
  set('Name', '');
  expectClosesFreely(win);
  set('Name', 'Browser');
  rerender(view(false));
  expect(pageAsks()).toBe(false);
  rerender(view());
  expectClosesFreely(win);
});

it('stays while it saves and after a refusal, and asks nothing once the package is there', async () => {
  let answer!: (r: Response) => void;
  version = () => new Promise((r) => { answer = r; });
  render(view());
  set('Name', 'Browser');
  set('Version', '1.0.0');
  fireEvent.change(screen.getByPlaceholderText('https://example.com/package-v1.0.0.msi'), { target: { value: 'https://dl.example.com/browser.msi' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create package' })); });
  expectStays(win);
  await act(async () => answer(res({ error: 'no' }, 500)));
  expect(screen.getByLabelText('Name')).toHaveValue('Browser');
  expect(pageAsks()).toBe(true);
  // The package itself is saved: the question says so, and names only the version as lost.
  fireEvent.click(win.cancel());
  const question = screen.getByTestId('settings-discard-dialog');
  expect(question).toHaveTextContent('The package is already in the library');
  expect(question).not.toHaveTextContent('has not been saved');
  expect(screen.getByTestId('settings-discard-confirm')).toHaveTextContent('Discard version');
  fireEvent.keyDown(question, { key: 'Escape' });
  // The library puts the name of the new package into its address.
  onCreated.mockImplementation(() => { expect(pageAsks()).toBe(false); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry adding version' })); });
  await act(async () => answer(res({ data: { id: 'v1' } })));
  expect(onCreated).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();
});

it('Cancel still stops an upload at once; Escape does not', async () => {
  render(view());
  set('Name', 'Browser');
  set('Version', '1.0.0');
  fireEvent.click(screen.getByRole('radio', { name: /upload file/i }));
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'browser.msi')] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create package' })); });
  expect(uploadPackageVersion).toHaveBeenCalled();
  expectStays({ ...win, cancel: undefined });
  fireEvent.click(win.cancel());
  expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  expect(onClose).toHaveBeenCalledOnce();
});
