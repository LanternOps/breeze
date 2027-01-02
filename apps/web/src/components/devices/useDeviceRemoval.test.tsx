import '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import type { Device } from './deviceTypes';
import { DEVICES_REMOVED_EVENT, useDeviceRemoval } from './useDeviceRemoval';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const device = { id: 'd1', hostname: 'pc-1', status: 'decommissioned' } as Device;

/** A page that shows an error in place of its content, and so of the question, while `broken`. */
function Page({ broken = false }: { broken?: boolean }) {
  const removal = useDeviceRemoval({ nameOf: () => 'pc-1', onRemoved: () => {}, confirmTestId: 'force' });
  if (broken) return <p>The page could not be read</p>;
  return <><button type="button" onClick={() => removal.deletePermanently(device)}>Delete</button>
    <button type="button" onClick={() => removal.remove(device)}>Remove</button>{removal.dialog}</>;
}

const FAILED = {
  type: 'error',
  message: 'Failed to delete pc-1. The uninstall command ran on the device but reported a failure.',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.mocked(fetchWithAuth).mockImplementation(async () =>
    Response.json({ error: 'no', code: 'UNINSTALL_NOT_CONFIRMED', uninstallState: 'failed' }, { status: 409 }));
});
afterEach(() => vi.useRealTimers());

const refusedOn = async (broken: boolean) => {
  const view = render(<Page />);
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  view.rerender(<Page broken={broken} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  return view;
};

it('a refusal that the page could not show is told when the person leaves it', async () => {
  const { unmount } = await refusedOn(true);
  expect(screen.queryByRole('dialog')).toBeNull();
  unmount();
  expect(showToast).toHaveBeenLastCalledWith(FAILED);
});

it('a question the person has seen is not told again when they leave it unanswered', async () => {
  const { unmount } = await refusedOn(false);
  expect(screen.getByRole('dialog')).toHaveTextContent('Deleting pc-1 now');
  unmount();
  expect(showToast).not.toHaveBeenCalledWith(FAILED);
});

it.each(['Remove', 'Delete'])('%s tells the window once it has succeeded, also after the person has left the page', async (button) => {
  const heard = vi.fn();
  window.addEventListener(DEVICES_REMOVED_EVENT, heard);
  try {
    vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({ success: true }));
    const { unmount } = render(<Page />);
    fireEvent.click(screen.getByRole('button', { name: button }));
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(19_000); });
    expect(heard).not.toHaveBeenCalled(); // Undo is still possible.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(heard).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener(DEVICES_REMOVED_EVENT, heard);
  }
});

it('a removal that the server refused tells the window nothing', async () => {
  const heard = vi.fn();
  window.addEventListener(DEVICES_REMOVED_EVENT, heard);
  await refusedOn(false);
  window.removeEventListener(DEVICES_REMOVED_EVENT, heard);
  expect(heard).not.toHaveBeenCalled();
});
