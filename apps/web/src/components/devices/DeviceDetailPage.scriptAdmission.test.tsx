import '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceDetailPage from './DeviceDetailPage';
import { fetchWithAuth } from '../../stores/auth';
import { executeScript } from '../../services/deviceActions';
import { navigateTo } from '@/lib/navigation';
import { UnknownOutcomeError } from '@/lib/unknownOutcome';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));
vi.mock('../../hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
vi.mock('@/stores/aiStore', () => ({ useAiStore: () => vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../services/deviceActions', () => ({
  sendDeviceCommand: vi.fn(),
  executeScript: vi.fn(),
  enterMaintenanceMode: vi.fn(),
  exitMaintenanceMode: vi.fn(),
  bulkEnterMaintenanceMode: vi.fn(),
  decommissionDevice: vi.fn(),
  clearDeviceSessions: vi.fn(),
  sendWakeCommand: vi.fn(),
  watchWakeOutcome: vi.fn(),
  WakeCommandError: class WakeCommandError extends Error {},
  wakeFriendlyErrorMessage: vi.fn(),
}));
vi.mock('./DeviceDetails', () => ({
  default: ({ device, onAction }: { device: { hostname: string }; onAction: (action: string, device: unknown) => void }) => (
    <button type="button" onClick={() => onAction('run-script', device)}>Run Script</button>
  ),
}));
vi.mock('./ChangeSiteModal', () => ({ default: () => null }));
// The real dialog pulls in the org store, which needs more of stores/auth than this suite mocks.
vi.mock('./MoveDeviceOrgDialog', () => ({ default: () => null }));
vi.mock('./ScriptPickerModal', () => ({
  default: ({ isOpen, onSelect }: { isOpen: boolean; onSelect: (script: { id: string; name: string }, runAs: 'system') => void }) => isOpen ? (
    <button type="button" onClick={() => void onSelect({ id: 'script-1', name: 'Cleanup' }, 'system')}>Choose Cleanup</button>
  ) : null,
}));

const DEVICE_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

describe('DeviceDetailPage script admission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify({
      id: DEVICE_ID,
      hostname: 'alpha-01',
      osType: 'windows',
      status: 'online',
      orgId: 'org-1',
      siteId: 'site-1',
    }), { status: 200 }));
  });

  it('does not toast queued when the 201 admission rejects the device', async () => {
    vi.mocked(executeScript).mockResolvedValue({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'rejected',
      targets: [{ requestedDeviceId: DEVICE_ID, admission: 'suppressed', reasonCode: 'maintenance_suppressed' }],
    } as never);

    render(<DeviceDetailPage deviceId={DEVICE_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Choose Cleanup'));

    await waitFor(() => expect(vi.mocked(executeScript)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(showToast)).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(vi.mocked(showToast)).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    // #4886 — a rejected admission must not redirect the operator anywhere.
    expect(window.location.hash).toBe('');
  });

  it('toasts the server sentence, not the raw reason code, when dispatch refuses the script (#12801)', async () => {
    vi.mocked(executeScript).mockResolvedValue({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'rejected',
      targets: [{ requestedDeviceId: DEVICE_ID, admission: 'excluded', reasonCode: 'secret_delivery_unavailable' }],
    } as never);

    render(<DeviceDetailPage deviceId={DEVICE_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Choose Cleanup'));

    await waitFor(() => expect(vi.mocked(showToast)).toHaveBeenCalledTimes(1));
    const { message } = vi.mocked(showToast).mock.calls[0][0] as { message: string };
    expect(message).toContain('Secret delivery is not configured on this server');
    expect(message).not.toContain('secret_delivery_unavailable');
  });

  it('does not leak an unknown reason code into the toast (#12801)', async () => {
    vi.mocked(executeScript).mockResolvedValue({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'rejected',
      targets: [{ requestedDeviceId: DEVICE_ID, admission: 'excluded', reasonCode: 'brand_new_code' }],
    } as never);

    render(<DeviceDetailPage deviceId={DEVICE_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Choose Cleanup'));

    await waitFor(() => expect(vi.mocked(showToast)).toHaveBeenCalledTimes(1));
    const { message } = vi.mocked(showToast).mock.calls[0][0] as { message: string };
    expect(message).not.toContain('brand_new_code');
  });

  it('says that the result is not known after no answer, and links to the runs', async () => {
    vi.mocked(executeScript).mockRejectedValue(new UnknownOutcomeError('It is not known whether the script was queued.'));
    render(<DeviceDetailPage deviceId={DEVICE_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Choose Cleanup'));

    await waitFor(() => expect(vi.mocked(showToast)).toHaveBeenCalledTimes(1));
    const toast = vi.mocked(showToast).mock.calls[0][0] as { action: { label: string; onClick: () => void } };
    expect(toast).toMatchObject({ type: 'warning', message: 'It is not known whether the script was queued.', duration: 0 });
    toast.action.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/scripts/script-1/executions');
    expect(window.location.hash).toBe('');
  });

  it('keeps a refusal of the server an error', async () => {
    vi.mocked(executeScript).mockRejectedValue(new Error('Script not found'));
    render(<DeviceDetailPage deviceId={DEVICE_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Choose Cleanup'));
    await waitFor(() => expect(vi.mocked(showToast)).toHaveBeenCalledWith({ type: 'error', message: 'Script not found' }));
  });

  // #4886 — after a successful queue, the operator should land where the
  // result appears (the device's own Scripts tab) instead of staying wherever
  // they happened to trigger the run from.
  it('switches to the Scripts tab, highlighting the new execution, once the run is admitted', async () => {
    vi.mocked(executeScript).mockResolvedValue({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'queued',
      targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: 'execution-1' }],
    } as never);

    render(<DeviceDetailPage deviceId={DEVICE_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Choose Cleanup'));

    await waitFor(() => expect(vi.mocked(executeScript)).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(window.location.hash).toBe('#scripts/execution-1'));
    expect(vi.mocked(showToast)).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });
});
