/** A queued script says which one it is and leads to its run (#14905). */
import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth';
import DeviceQueuedActions from './DeviceQueuedActions';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const command = (id: string, over: Record<string, unknown> = {}) => ({
  id, type: 'script', createdAt: '2026-09-01T00:00:00.000Z', deliverBy: null, createdBy: 'u1',
  payload: { scriptId: `script-${id}`, executionId: `run-${id}` }, ...over,
});
const permit = (...pairs: string[]) => useAuthStore.setState({
  user: { permissions: pairs.map((pair) => { const [resource, action] = pair.split(':'); return { resource, action }; }) },
} as never);
const show = async (...data: unknown[]) => {
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ data }), { status: 200 }));
  render(<DeviceQueuedActions deviceId="dev-1" />);
  return screen.findAllByTestId('queued-action-row');
};

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/devices/dev-1#overview');
  permit('devices:read', 'devices:execute', 'scripts:read');
});

describe('queued scripts', () => {
  it('names each script, keeps its kind, and ties Cancel to the name', async () => {
    const [first, second] = await show(command('1', { scriptName: 'Clean temp files' }), command('2', { scriptName: 'Collect logs' }));
    expect(within(first!).getByRole('link', { name: 'Clean temp files' })).toHaveAttribute('href', '/devices/dev-1#scripts/run-1');
    expect(first).toHaveTextContent('Run script · Requested by a user');
    expect(within(second!).getByRole('link', { name: 'Collect logs' })).toBeInTheDocument();
    expect(within(first!).getByTestId('queued-action-cancel')).toHaveAccessibleDescription('Clean temp files');
    expect(within(second!).getByTestId('queued-action-cancel')).toHaveAccessibleDescription('Collect logs');
  });

  it('opens the run on this page, with the event that its tabs listen to', async () => {
    const [row] = await show(command('1', { scriptName: 'Clean temp files' }));
    const changed = new Promise((resolve) => window.addEventListener('hashchange', resolve, { once: true }));
    fireEvent.click(within(row!).getByRole('link'));
    await changed;
    expect(window.location.hash).toBe('#scripts/run-1');
  });

  it('leads to the run also when no name came', async () => {
    const [row] = await show(command('1'));
    expect(within(row!).getByRole('link', { name: 'Run script' })).toHaveAttribute('href', '/devices/dev-1#scripts/run-1');
    expect(row!.textContent).toMatch(/^Run scriptRequested by a user/);
  });

  it('has no link for a person who may not read scripts, for a script without a run, and for another command', async () => {
    permit('devices:read', 'devices:execute');
    const [limited] = await show(command('1'));
    expect(within(limited!).queryByRole('link')).toBeNull();
    expect(limited!.textContent).toMatch(/^Run scriptRequested by a user/);
    document.body.innerHTML = '';
    permit('devices:read', 'scripts:read');
    const rows = await show(command('1', { payload: null }), command('2', { type: 'reboot', payload: { executionId: 'x' } }));
    for (const row of rows) expect(within(row).queryByRole('link')).toBeNull();
  });
});
