import '@/lib/i18n';

import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceQueuedActions from './DeviceQueuedActions';
import { useAuthStore } from '@/stores/auth';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const LONG_AGO = new Date(Date.now() - 60 * 60_000).toISOString();
const command = (id: string, type: string) => ({ id, type, createdAt: LONG_AGO, executedAt: LONG_AGO, deliverBy: null, createdBy: null });

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    const data = url.includes('status=sent') ? [command('cmd-2', 'run_script')] : [command('cmd-1', 'reboot')];
    return { ok: true, status: 200, json: async () => ({ data }) } as unknown as Response;
  });
});

// POST /devices/:id/commands/:commandId/cancel and /mark-failed require devices.execute.
describe('DeviceQueuedActions follows devices:execute', () => {
  it.each([
    ['devices:read and devices:execute', [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'execute' }], true],
    ['devices:read and devices:write', [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }], false],
    ['devices:read alone', [{ resource: 'devices', action: 'read' }], false],
    ['permissions still loading', undefined, false],
  ] as const)('%s', async (_name, permissions, offered) => {
    useAuthStore.setState({ user: { permissions } as never });
    render(<DeviceQueuedActions deviceId="device-1" />);
    expect((await screen.findByTestId('queued-action-row')).textContent).toContain('Reboot');
    expect(await screen.findByTestId('power-hold-running-row')).toBeInTheDocument();
    expect(screen.queryByTestId('queued-action-cancel') !== null).toBe(offered);
    expect(screen.queryByTestId('power-hold-mark-failed') !== null).toBe(offered);
  });
});
