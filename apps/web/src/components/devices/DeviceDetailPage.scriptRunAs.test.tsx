import '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceDetailPage from './DeviceDetailPage';
import { fetchWithAuth } from '../../stores/auth';
import { executeScript } from '../../services/deviceActions';

// #13076 — the device page's Run Script submitted `runAs: 'system'` for every
// script, so a script saved as a logged-in-user script ran as SYSTEM/root.
// Unlike DeviceDetailPage.scriptAdmission.test.tsx, the REAL ScriptPickerModal
// is mounted here: the defect lived inside it, and a stub would hide it.

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));
vi.mock('../../hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
vi.mock('@/stores/aiStore', () => ({ useAiStore: () => vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../services/deviceActions', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/deviceActions')>(),
  sendDeviceCommand: vi.fn(),
  executeScript: vi.fn(),
}));
vi.mock('./DeviceDetails', () => ({
  default: ({ device, onAction }: { device: { hostname: string }; onAction: (action: string, device: unknown) => void }) => (
    <button type="button" onClick={() => onAction('run-script', device)}>Run Script</button>
  ),
}));
// The picker reads permissions (live-session listing); the real hook needs the
// auth store this suite does not build.
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('./ChangeSiteModal', () => ({ default: () => null }));
vi.mock('./MoveDeviceOrgDialog', () => ({ default: () => null }));

const DEVICE_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

const SCRIPTS = [
  { id: 'script-user', name: 'Whoami As User', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'user' },
  { id: 'script-system', name: 'Whoami As System', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'system' },
  {
    id: 'script-user-params', name: 'Greet As User', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'user',
    parameters: [{ name: 'message', type: 'string', required: false, defaultValue: 'hi' }],
  },
];

const json = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200 });

describe('DeviceDetailPage Run Script starts from the saved Run As (#13076)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) =>
      String(url).startsWith('/scripts')
        ? json(SCRIPTS)
        : json({
          id: DEVICE_ID,
          hostname: 'linux-01',
          osType: 'linux',
          status: 'online',
          orgId: 'org-1',
          siteId: 'site-1',
        })
    );
    vi.mocked(executeScript).mockResolvedValue({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'queued',
      targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: 'execution-1' }],
    } as never);
  });

  it.each([
    ['Whoami As User', 'script-user', 'user'],
    ['Whoami As System', 'script-system', 'system'],
  ])('submits %s with its saved context when Run as is untouched', async (name, scriptId, expected) => {
    render(<DeviceDetailPage deviceId={DEVICE_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText(name));

    await waitFor(() => expect(vi.mocked(executeScript)).toHaveBeenCalledTimes(1));
    const [submittedScriptId, deviceIds, , runAs] = vi.mocked(executeScript).mock.calls[0];
    expect(submittedScriptId).toBe(scriptId);
    expect(deviceIds).toEqual([DEVICE_ID]);
    expect(runAs).toBe(expected);
  });

  it('submits a saved user-context script with parameters as the user from the parameter step', async () => {
    render(<DeviceDetailPage deviceId={DEVICE_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Greet As User'));
    // The picker's own Run button on its parameter step (the page's stubbed
    // "Run Script" trigger is the first match).
    const runButtons = await screen.findAllByRole('button', { name: 'Run Script' });
    fireEvent.click(runButtons[runButtons.length - 1]);

    await waitFor(() => expect(vi.mocked(executeScript)).toHaveBeenCalledTimes(1));
    const [submittedScriptId, , parameters, runAs] = vi.mocked(executeScript).mock.calls[0];
    expect(submittedScriptId).toBe('script-user-params');
    expect(parameters).toEqual({ message: 'hi' });
    expect(runAs).toBe('user');
  });
});
