import '@/lib/i18n';

import type { ComponentProps } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ScriptExecutionModal, { type Device } from './ScriptExecutionModal';
import type { ScriptParameter } from './ScriptFormSchema';
import type { Script } from './ScriptList';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { ActionError } from '@/lib/runAction';
import { postScriptExecute } from '@/lib/scriptExecute';
import type { ScriptAdmissionResult } from '@breeze/shared';

// The group picker reads the signed-in user's partner-wide access; none here.
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), getAmbientOrgId: () => null, fetchWithAuth: vi.fn(), useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const showToastMock = vi.mocked(showToast);

// The advanced-filter panel is closed on open, so its filtered read never runs
// here (ScriptExecutionModal.advancedFilter.test.tsx covers it).

const devices: Device[] = [
  { id: 'd-1', hostname: 'ws-01', os: 'windows', status: 'online', siteId: 's-1', siteName: 'HQ' },
];

const baseScript: Script = {
  id: 'sc-1',
  name: 'Rotate token',
  language: 'powershell',
  category: 'Maintenance',
  osTypes: ['windows'],
  createdAt: '2026-08-13T00:00:00.000Z',
  updatedAt: '2026-08-13T00:00:00.000Z',
};

const admittedResult: ScriptAdmissionResult = {
  requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  status: 'queued',
  targets: [{
    requestedDeviceId: 'd-1',
    admission: 'admitted',
    executionId: 'execution-1',
    commandId: 'command-1',
    batchId: 'batch-1',
  }],
};

function renderModal(
  parameters: ScriptParameter[],
  onExecute = vi.fn().mockResolvedValue(admittedResult),
  onClose = vi.fn(),
  availableDevices = devices,
) {
  const view = render(
    <ScriptExecutionModal
      script={{ ...baseScript, parameters }}
      devices={availableDevices}
      isOpen
      onClose={onClose}
      onExecute={onExecute}
    />
  );
  return { onExecute, onClose, unmount: view.unmount };
}

/** Select the one online device and drive the two-step execute button. */
async function execute() {
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByText('Execute'));
  fireEvent.click(await screen.findByText('Confirm Execute'));
}

describe('ScriptExecutionModal sourced parameters (#3409 PR3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('prompts for runtime parameters and shows bound ones read-only', () => {
    renderModal([
      { name: 'message', type: 'string', required: true },
      { name: 'api_key', type: 'string', required: true, source: 'tenantVariable', variableKey: 'vendor_token' },
    ]);

    expect(screen.getByText('Parameters')).toBeInTheDocument();
    const chip = screen.getByTestId('script-bound-parameter-api_key');
    expect(chip).toHaveTextContent('Supplied automatically from variable vendor_token');
    expect(chip.querySelector('input')).toBeNull();
  });

  it('shows the parameters section as read-only chips when every parameter is bound', () => {
    renderModal([
      { name: 'org', type: 'string', required: true, source: 'builtin', builtinKey: 'org.name' },
    ]);

    // The operator is about to run this on customer machines — the injected
    // contract must be visible even though there is nothing to fill in.
    expect(screen.getByText('Parameters')).toBeInTheDocument();
    const chip = screen.getByTestId('script-bound-parameter-org');
    expect(chip).toHaveTextContent('Supplied automatically from org.name');
    expect(chip.querySelector('input')).toBeNull();
    expect(screen.getByTestId('script-parameters-all-supplied')).toBeInTheDocument();
  });

  it('executes a fully-bound script and submits an empty parameters map', async () => {
    const { onExecute } = renderModal([
      { name: 'org', type: 'string', required: true, source: 'builtin', builtinKey: 'org.name' },
      { name: 'api_key', type: 'string', required: true, defaultValue: 'fallback', source: 'tenantVariable', variableKey: 'vendor_token' },
    ]);

    await execute();

    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    expect(onExecute.mock.calls[0][2]).toEqual({});
    expect(screen.queryByText(/is required/)).toBeNull();
  });

  it('renders no parameters section when the script has no parameters at all', () => {
    renderModal([]);

    expect(screen.queryByText('Parameters')).toBeNull();
  });

  it('does not seed a bound parameter\'s default and never submits it', async () => {
    const { onExecute } = renderModal([
      { name: 'message', type: 'string', defaultValue: 'hello' },
      {
        name: 'api_key',
        type: 'string',
        required: true,
        defaultValue: 'fallback',
        source: 'tenantVariable',
        variableKey: 'vendor_token',
      },
    ]);

    // The runtime default IS seeded; the bound one's fallback is not — it is the
    // server's business, and a supplied value would come back in
    // `ignoredParameters`.
    expect(screen.getByDisplayValue('hello')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('fallback')).toBeNull();

    await execute();

    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    expect(onExecute.mock.calls[0][2]).toEqual({ message: 'hello' });
  });

  it('lets a run proceed when the only unfilled required parameter is bound', async () => {
    const { onExecute } = renderModal([
      { name: 'api_key', type: 'string', required: true, source: 'tenantVariable', variableKey: 'vendor_token' },
      { name: 'message', type: 'string' },
    ]);

    await execute();

    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/is required/)).toBeNull();
  });

  it('still blocks on a missing required RUNTIME parameter', () => {
    const { onExecute } = renderModal([
      { name: 'message', type: 'string', required: true },
      { name: 'api_key', type: 'string', required: true, source: 'tenantVariable', variableKey: 'vendor_token' },
    ]);

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByText('Execute'));

    expect(screen.getByText('Parameter "message" is required')).toBeInTheDocument();
    expect(onExecute).not.toHaveBeenCalled();
  });
});

describe('ScriptExecutionModal device option paging', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [{
          id: '00000000-0000-4000-8000-000000000099',
          hostname: 'zzz-beyond-old-prefix',
          displayName: null,
          osType: 'windows',
          status: 'online',
          siteId: null,
          siteName: null,
        }],
        page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
      }),
    } as unknown as Response);
  });

  it('searches authorized server options when no legacy device list is supplied', async () => {
    render(
      <ScriptExecutionModal
        script={{ ...baseScript, parameters: [] }}
        isOpen
        onClose={vi.fn()}
        onExecute={vi.fn().mockResolvedValue(admittedResult)}
      />
    );

    expect(await screen.findByText('zzz-beyond-old-prefix')).toBeInTheDocument();
    expect(fetchWithAuthMock.mock.calls.some(([url]) => String(url).startsWith('/devices/options?'))).toBe(true);
    expect(fetchWithAuthMock.mock.calls.some(([url]) => /^\/devices(?:\?|$)/.test(String(url)))).toBe(false);
  });

  it('keeps execute disabled when the supporting option request fails', async () => {
    fetchWithAuthMock.mockResolvedValue({
      ok: false,
      status: 503,
      json: vi.fn().mockResolvedValue({ error: 'selector unavailable' }),
    } as unknown as Response);

    render(
      <ScriptExecutionModal
        script={{ ...baseScript, parameters: [] }}
        isOpen
        onClose={vi.fn()}
        onExecute={vi.fn().mockResolvedValue(admittedResult)}
      />
    );

    await waitFor(() => expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toContainEqual(expect.stringContaining('Unable to load devices.')));
    expect(screen.getByRole('button', { name: 'Execute' })).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('ScriptExecutionModal admission truth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Not `setImmediate`: jsdom queues one of its own when the focus moves, and it would count as a timer here.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders admitted targets as queued and schedules auto-close after 1.5 seconds', async () => {
    const onClose = vi.fn();
    renderModal([], vi.fn().mockResolvedValue(admittedResult), onClose);

    await execute();
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('All selected devices were admitted and queued.')).toBeInTheDocument();
    expect(screen.getAllByText('Queued').length).toBeGreaterThan(0);
    expect(screen.queryByText(/completed/i)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    // The dialog says it while it is open. Its region goes with it, so then a message says it, once.
    const said = () => showToastMock.mock.calls.filter(([toast]) => toast.message === 'All selected devices were admitted and queued.');
    expect(said()).toEqual([]);
    onClose.mockImplementation(() => expect(said()).toEqual([]));
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(said()).toEqual([[{ type: 'success', message: 'All selected devices were admitted and queued.' }]]);
  });

  // #5270 — the 1.5s auto-close timer used to outlive the component. A test
  // that unmounted before it fired left it pending, and when it eventually ran
  // (after that file's jsdom was torn down) it threw
  // `ReferenceError: window is not defined` as an unhandled error, failing
  // Test Web with every file passing.
  it('cancels the pending auto-close timer on unmount and never calls onClose afterwards', async () => {
    const onClose = vi.fn();
    const { unmount } = renderModal([], vi.fn().mockResolvedValue(admittedResult), onClose);

    await execute();
    await act(async () => { await Promise.resolve(); });
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    expect(showToastMock).not.toHaveBeenCalled();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    // A run that leads to another page takes the dialog along before its time is up: the message says it then.
    expect(showToastMock.mock.calls).toEqual([[{ type: 'success', message: 'All selected devices were admitted and queued.' }]]);

    await act(async () => { await vi.runAllTimersAsync(); });
    expect(onClose).not.toHaveBeenCalled();
    expect(showToastMock).toHaveBeenCalledTimes(1);
  });

  // #5270 — the modal's own close path must cancel it too, so a re-open can't
  // be slammed shut by a timer scheduled before the operator closed it.
  it('cancels the pending auto-close timer when the operator closes the modal first', async () => {
    const onClose = vi.fn();
    renderModal([], vi.fn().mockResolvedValue(admittedResult), onClose);

    await execute();
    await act(async () => { await Promise.resolve(); });
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    fireEvent.click(screen.getByText('Cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => { await vi.runAllTimersAsync(); });
    expect(onClose).toHaveBeenCalledTimes(1);
    // Who closes it was done with it.
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it('keeps a partial admission open and renders every target with its reason', async () => {
    const secondDevice: Device = {
      id: 'd-2', hostname: 'ws-02', os: 'windows', status: 'online', siteId: 's-1', siteName: 'HQ',
    };
    const onClose = vi.fn();
    renderModal([], vi.fn().mockResolvedValue({
      requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      status: 'partially_queued',
      targets: [
        { requestedDeviceId: 'd-1', admission: 'admitted', executionId: 'execution-1' },
        { requestedDeviceId: 'd-2', admission: 'suppressed', reasonCode: 'maintenance_suppressed' },
      ],
    } satisfies ScriptAdmissionResult), onClose, [...devices, secondDevice]);

    fireEvent.click(screen.getByText('Select all'));
    fireEvent.click(screen.getByText('Execute'));
    fireEvent.click(await screen.findByText('Confirm Execute'));

    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('Some devices were admitted and queued. Review the remaining targets.')).toBeInTheDocument();
    expect(screen.getAllByText('ws-01').length).toBeGreaterThan(0);
    expect(screen.getAllByText('ws-02').length).toBeGreaterThan(0);
    expect(screen.getByText(/Skipped: device is in a maintenance window/)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps a typed rejection open beyond 1.5 seconds and shows the target reason', async () => {
    const onClose = vi.fn();
    renderModal([], vi.fn().mockResolvedValue({
      requestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      status: 'rejected',
      targets: [{ requestedDeviceId: 'd-1', admission: 'denied', reasonCode: 'site_access_denied' }],
    } satisfies ScriptAdmissionResult), onClose);

    await execute();
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('No devices were admitted. Review the reasons below.')).toBeInTheDocument();
    expect(screen.getByText(/You don't have access to this device's site/)).toBeInTheDocument();
    expect(screen.getByText('Refused')).toBeInTheDocument();
    expect(screen.queryByText('denied')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps transport failure distinct from a typed rejection', async () => {
    renderModal([], vi.fn().mockRejectedValue(new Error('network unavailable')));

    await execute();

    await vi.waitFor(() => expect(screen.getByTestId('script-execute-error')).toHaveTextContent('Execution failed'));
    expect(screen.queryByText('network unavailable')).toBeNull();
    expect(screen.queryByText('No devices were admitted. Review the reasons below.')).toBeNull();
  });

  it('says that the outcome is not known when no answer came, links to the runs and closes, so nothing invites a second run', async () => {
    const onClose = vi.fn();
    fetchWithAuthMock.mockImplementation((url: string) => (url === '/scripts/sc-1/execute'
      ? Promise.reject(new TypeError('Failed to fetch'))
      : Promise.resolve(new Response('{}'))));
    renderModal([], vi.fn((id, target, parameters, runAs) => postScriptExecute(id, target, parameters, runAs, 'Failed to execute script')), onClose);

    await execute();

    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(showToastMock.mock.calls[0]![0]).toMatchObject({
      type: 'warning', duration: 0,
      message: expect.stringContaining('it is not known whether the script was queued'),
      action: { label: 'Open the list of runs' },
    });
    expect(screen.queryByText('Failed to execute script')).toBeNull();
    expect(screen.queryByText('Confirm Execute')).toBeNull();
    expect(fetchWithAuthMock.mock.calls.filter(([url]) => url === '/scripts/sc-1/execute')).toHaveLength(1);
  });

  // #5128 W2 — an admitted target is not necessarily running: one dispatched
  // while its device was offline is `queued_offline`, and the inline
  // "admitted and queued" panel text alone doesn't say the device has to
  // reconnect first. Surface that as a toast.
  it('toasts the offline-queue copy when an admitted target is queued_offline', async () => {
    const onClose = vi.fn();
    renderModal([], vi.fn().mockResolvedValue({
      requestId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      status: 'queued',
      targets: [{
        requestedDeviceId: 'd-1',
        admission: 'admitted',
        executionId: 'execution-1',
        commandId: 'command-1',
        delivery: 'queued_offline',
      }],
    } satisfies ScriptAdmissionResult), onClose);

    await execute();
    await act(async () => { await Promise.resolve(); });

    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Runs when the device is online' }),
    );
  });

  it('does not toast the offline-queue copy when every admitted target was delivered', async () => {
    renderModal([], vi.fn().mockResolvedValue({
      ...admittedResult,
      targets: [{ ...admittedResult.targets[0], delivery: 'delivered' }],
    } satisfies ScriptAdmissionResult));

    await execute();
    await act(async () => { await Promise.resolve(); });

    expect(showToastMock).not.toHaveBeenCalled();
  });
});

// #3409 PR4c-2: secrets ride an env var the helper IPC cannot carry, so a
// user-context run refuses them server-side. Warn before the operator submits.
describe('ScriptExecutionModal secret parameters (#3409 PR4c-2)', () => {
  const secretParam: ScriptParameter = {
    name: 'api_token',
    source: 'tenantSecret',
    variableKey: 'vendor_password',
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  const selectRunAs = (value: 'system' | 'user') => {
    fireEvent.change(screen.getByDisplayValue('System'), { target: { value } });
  };

  it('warns that secrets require system context once Run as user is selected', () => {
    renderModal([secretParam]);
    expect(screen.queryByTestId('script-secrets-require-system')).toBeNull();

    selectRunAs('user');

    expect(screen.getByTestId('script-secrets-require-system')).toHaveTextContent(
      /secret variables/i
    );
  });

  it('does not warn for a user run when no parameter is a secret', () => {
    renderModal([
      { name: 'api_key', type: 'string', source: 'tenantVariable', variableKey: 'vendor_token' },
    ]);

    selectRunAs('user');

    expect(screen.queryByTestId('script-secrets-require-system')).toBeNull();
  });

  it('is a warning, not a block — the run still submits', async () => {
    const { onExecute } = renderModal([secretParam]);
    selectRunAs('user');

    await execute();

    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    expect(onExecute.mock.calls[0][3]).toBe('user');
  });
});

// #13076 — this dialog is the reference behaviour the device script picker was
// brought in line with: Run as starts from the script's saved context, via the
// shared `launchRunContextFor`.
// The stub has no signed-in user, so nobody who may edit scripts.
it('offers only the saved identity to someone who may not edit scripts', () => {
  renderModal([], vi.fn());
  const options = [...document.querySelectorAll<HTMLOptionElement>('option[value="system"], option[value="user"]')];
  expect(options.map((option) => [option.value, option.disabled])).toEqual([['system', false], ['user', true]]);
  expect(screen.getByTestId('run-context-permission-hint')).toBeInTheDocument();
});

describe('ScriptExecutionModal starts from the saved Run as (#13076)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['user', 'user'],
    ['system', 'system'],
    ['elevated', 'system'],
    [undefined, 'system'],
  ] as const)('submits a script saved as %s as %s when Run as is untouched', async (saved, expected) => {
    const onExecute = vi.fn().mockResolvedValue(admittedResult);
    render(
      <ScriptExecutionModal
        script={{ ...baseScript, runAs: saved }}
        devices={devices}
        isOpen
        onClose={vi.fn()}
        onExecute={onExecute}
      />
    );

    await execute();

    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    expect(onExecute.mock.calls[0][3]).toBe(expected);
  });
});

// Paper cut (2026-08-28 pre-release sweep): statusFilter defaults to 'online',
// so a fleet of OS-compatible-but-offline devices renders the OS-mismatch
// empty state, sending the tech to check OS compatibility for no reason.
describe('ScriptExecutionModal empty state (2026-08-28 sweep)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const offlineWindowsDevices: Device[] = [
    { id: 'd-1', hostname: 'ws-01', os: 'windows', status: 'offline', siteId: 's-1', siteName: 'HQ' },
    { id: 'd-2', hostname: 'ws-02', os: 'windows', status: 'offline', siteId: 's-1', siteName: 'HQ' },
  ];

  it('blames the status filter, not the OS, when compatible devices are merely offline', () => {
    render(
      <ScriptExecutionModal
        script={{ ...baseScript, parameters: [] }}
        devices={offlineWindowsDevices}
        isOpen
        onClose={vi.fn()}
        onExecute={vi.fn()}
      />
    );

    expect(screen.getByText(/2 compatible devices are hidden by the status filter/i)).toBeInTheDocument();
    expect(screen.queryByText(/requires Windows/i)).toBeNull();

    fireEvent.click(screen.getByText('Show all devices'));
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  });

  it('still blames the OS when no device is OS-compatible at all', () => {
    render(
      <ScriptExecutionModal
        script={{ ...baseScript, parameters: [] }}
        devices={[{ id: 'd-3', hostname: 'mac-01', os: 'macos', status: 'online', siteId: 's-1', siteName: 'HQ' }]}
        isOpen
        onClose={vi.fn()}
        onExecute={vi.fn()}
      />
    );

    expect(screen.getByText(/requires Windows/i)).toBeInTheDocument();
  });
});

// Fix round 1 (review I-1/I-2/I-3): the same disambiguation on the SERVER
// options path, where the hidden count comes from the one-row probe. A blame
// message is an assertion about the fleet, so it may only be rendered on
// settled evidence — never while the probe is in flight, never after it fails,
// and never for a multi-OS script whose probe cannot be OS-narrowed.
describe('ScriptExecutionModal empty state on the server options path', () => {
  /** The probe is the only request with `limit=1`; the picker's own is `limit=100`. */
  const isProbe = (url: string) => /[?&]limit=1(?:&|$)/.test(url);

  function optionsPage(data: Array<Record<string, unknown>>, total: number) {
    return {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data,
        page: { nextCursor: null, returned: data.length, total, hasMore: false, observedAt: '2026-09-01T00:00:00.000Z' },
      }),
    } as unknown as Response;
  }

  const windowsOption = (id: string, hostname: string, status: string) => ({
    id, hostname, displayName: null, osType: 'windows', status, siteId: null, siteName: null,
  });

  /** No `devices` prop: the modal sources its options from the server. */
  function renderServerModal(osTypes: Script['osTypes'] = ['windows']) {
    render(
      <ScriptExecutionModal
        script={{ ...baseScript, osTypes, parameters: [] }}
        isOpen
        onClose={vi.fn()}
        onExecute={vi.fn()}
      />
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('blames the status filter with the probe exact total, and the reset repopulates the picker', async () => {
    fetchWithAuthMock.mockImplementation((input) => {
      const url = String(input);
      if (isProbe(url)) return Promise.resolve(optionsPage([windowsOption('d-1', 'ws-01', 'offline')], 3));
      if (url.includes('status=online')) return Promise.resolve(optionsPage([], 0));
      // After the reset: the picker's own query with the status filter lifted.
      return Promise.resolve(optionsPage([
        windowsOption('d-1', 'ws-01', 'offline'),
        windowsOption('d-2', 'ws-02', 'offline'),
        windowsOption('d-3', 'ws-03', 'offline'),
      ], 3));
    });

    renderServerModal();

    expect(await screen.findByText(/3 compatible devices are hidden by the status filter/i)).toBeInTheDocument();
    expect(screen.queryByText(/requires Windows/i)).toBeNull();

    fireEvent.click(screen.getByText('Show all devices'));

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(3));
  });

  it('renders NEITHER blame message when the probe fails', async () => {
    const probeBody = vi.fn().mockResolvedValue({ error: 'probe unavailable' });
    fetchWithAuthMock.mockImplementation((input) => {
      const url = String(input);
      if (isProbe(url)) {
        return Promise.resolve({ ok: false, status: 503, json: probeBody } as unknown as Response);
      }
      return Promise.resolve(optionsPage([], 0));
    });

    renderServerModal();

    // Control: prove the probe ran AND its failure body was consumed, so the
    // absences below are evidence about the fix rather than about timing.
    await waitFor(() => expect(probeBody).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(screen.getByText('No devices found.')).toBeInTheDocument();
    expect(screen.queryByText(/hidden by the status filter/i)).toBeNull();
    expect(screen.queryByText(/requires Windows/i)).toBeNull();
  });

  it('blames the OS when the probe settles with a zero total', async () => {
    fetchWithAuthMock.mockImplementation(() => Promise.resolve(optionsPage([], 0)));

    renderServerModal();

    expect(await screen.findByText(/requires Windows/i)).toBeInTheDocument();
    expect(screen.queryByText(/hidden by the status filter/i)).toBeNull();
  });

  /** An API from before several systems: what it answers to a list of them. */
  const refusal = () => ({
    ok: false, status: 400,
    json: vi.fn().mockResolvedValue({ error: 'osType: Invalid option: expected one of "windows"|"macos"|"linux"' }),
  } as unknown as Response);
  const params = (url: unknown) => new URL(String(url), 'http://x').searchParams;
  const optionReads = () => fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/devices/options'));

  it('asks once for the devices of a script of two systems, with the number of them that the status filter hides', async () => {
    fetchWithAuthMock.mockImplementation((input) => Promise.resolve(isProbe(String(input))
      ? optionsPage([windowsOption('d-1', 'ws-01', 'online')], 412)
      : optionsPage([windowsOption('d-1', 'ws-01', 'online')], 400)));

    renderServerModal(['windows', 'macos']);

    expect(await screen.findByText(/12 more devices can run this script/)).toBeInTheDocument();
    expect(optionReads().map((url) => params(url).get('osType'))).toEqual(['macos,windows', 'macos,windows']);
    expect(optionReads().filter(isProbe)).toHaveLength(1);
  });

  it('reads every system when the API knows only one, without a message and without a number that could be wrong', async () => {
    fetchWithAuthMock.mockImplementation((input) => Promise.resolve(params(input).get('osType')?.includes(',')
      ? refusal()
      : optionsPage([windowsOption('d-1', 'ws-01', 'online'), { ...windowsOption('d-2', 'srv-02', 'online'), osType: 'linux' }], 7)));
    const said: string[] = [];
    const observer = new MutationObserver(() => { said.push(document.body.textContent ?? ''); });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    renderServerModal(['windows', 'macos']);

    expect(await screen.findByText('ws-01')).toBeInTheDocument();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    observer.disconnect();
    expect(screen.queryByText('srv-02')).toBeNull();
    expect(said.join()).not.toContain('Invalid option');
    expect(screen.getByTestId('script-run-left-out')).not.toHaveTextContent(/more/);
    expect(optionReads().filter((url) => !isProbe(url)).map((url) => params(url).get('osType'))).toEqual(['macos,windows', null]);

    // The same dialog does not ask for the list again.
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ws' } });
    await waitFor(() => expect(optionReads().some((url) => params(url).get('search') === 'ws')).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(optionReads().filter((url) => params(url).get('search') === 'ws').map((url) => params(url).get('osType'))).toEqual([null]);
  });

  it('a refusal for another reason is said, and nothing else is read in its place', async () => {
    fetchWithAuthMock.mockImplementation(() => Promise.resolve({
      ok: false, status: 403, json: vi.fn().mockResolvedValue({ error: 'Access to this organization denied' }),
    } as unknown as Response));
    renderServerModal(['windows', 'macos']);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(optionReads().every((url) => params(url).get('osType') === 'macos,windows')).toBe(true);
  });

  it('probes with limit=1, the status filter lifted, and the script OS still bound', async () => {
    fetchWithAuthMock.mockImplementation((input) => {
      const url = String(input);
      if (isProbe(url)) return Promise.resolve(optionsPage([windowsOption('d-1', 'ws-01', 'offline')], 2));
      return Promise.resolve(optionsPage([], 0));
    });

    renderServerModal();

    await screen.findByText(/2 compatible devices are hidden by the status filter/i);
    const probeUrl = String(fetchWithAuthMock.mock.calls.map(([url]) => String(url)).find(isProbe));
    expect(probeUrl).toMatch(/[?&]limit=1(?:&|$)/);
    expect(probeUrl).not.toMatch(/[?&]status=/);
    // The status filter is what the probe lifts; the OS constraint must stay,
    // or `total` counts devices this script can never run on (review I-2).
    expect(probeUrl).toContain('osType=windows');
  });
});

// #4885 — "Run again": the modal accepts the previous execution's device and
// parameter values so the operator doesn't re-pick either from scratch.
describe('ScriptExecutionModal initial values (#4885 Run again)', () => {
  const twoDevices: Device[] = [
    { id: 'd-1', hostname: 'ws-01', os: 'windows', status: 'online', siteId: 's-1', siteName: 'HQ' },
    { id: 'd-2', hostname: 'ws-02', os: 'windows', status: 'online', siteId: 's-1', siteName: 'HQ' },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('pre-selects the device from initialDeviceIds without the operator touching the picker', async () => {
    const onExecute = vi.fn().mockResolvedValue(admittedResult);
    render(
      <ScriptExecutionModal
        script={{ ...baseScript, parameters: [] }}
        devices={twoDevices}
        initialDeviceIds={['d-2']}
        isOpen
        onClose={vi.fn()}
        onExecute={onExecute}
      />
    );

    // Seeded before any click — proves the selection came from the prop, not
    // from the operator checking a box.
    expect(screen.getByText('1 device selected')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Execute'));
    fireEvent.click(await screen.findByText('Confirm Execute'));

    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    // The exact target must be the pre-filled device, not merely "some device"
    // — ws-01 (d-1) is also on screen and must NOT have been picked instead.
    expect(onExecute).toHaveBeenCalledWith('sc-1', ['d-2'], {}, 'system');
  });

  it('pre-fills runtime parameter values from initialParameters, overriding the definition default', async () => {
    const onExecute = vi.fn().mockResolvedValue(admittedResult);
    render(
      <ScriptExecutionModal
        script={{
          ...baseScript,
          parameters: [{ name: 'message', type: 'string', defaultValue: 'hello' }],
        }}
        devices={twoDevices}
        initialDeviceIds={['d-1']}
        initialParameters={{ message: 'previous run value' }}
        isOpen
        onClose={vi.fn()}
        onExecute={onExecute}
      />
    );

    // The stored run value wins over the script's own definition default.
    expect(screen.getByDisplayValue('previous run value')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('hello')).toBeNull();

    fireEvent.click(screen.getByText('Execute'));
    fireEvent.click(await screen.findByText('Confirm Execute'));

    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    expect(onExecute).toHaveBeenCalledWith('sc-1', ['d-1'], { message: 'previous run value' }, 'system');
  });

  it('ignores an initialParameters key the current script definition no longer has', async () => {
    const onExecute = vi.fn().mockResolvedValue(admittedResult);
    render(
      <ScriptExecutionModal
        script={{
          ...baseScript,
          parameters: [{ name: 'message', type: 'string' }],
        }}
        devices={twoDevices}
        initialDeviceIds={['d-1']}
        initialParameters={{ message: 'kept', removedParam: 'stale-value' }}
        isOpen
        onClose={vi.fn()}
        onExecute={onExecute}
      />
    );

    expect(screen.getByDisplayValue('kept')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('stale-value')).toBeNull();

    fireEvent.click(screen.getByText('Execute'));
    fireEvent.click(await screen.findByText('Confirm Execute'));

    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    expect(onExecute).toHaveBeenCalledWith('sc-1', ['d-1'], { message: 'kept' }, 'system');
  });
});

describe('ScriptExecutionModal device-org pinning (#7479)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockImplementation(async () => new Response(JSON.stringify({
      data: [],
      page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '2026-09-30T00:00:00.000Z' },
    }), { status: 200 }));
  });

  function renderPinned() {
    return render(
      <ScriptExecutionModal
        script={baseScript}
        isOpen
        onClose={vi.fn()}
        onExecute={vi.fn()}
        initialDeviceIds={['d-1']}
        orgId="org-b"
      />
    );
  }

  it('requests device options pinned to the supplied orgId', async () => {
    renderPinned();
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const urls = fetchWithAuthMock.mock.calls.map((c) => String(c[0]));
    for (const url of urls) {
      expect(url).toContain('/devices/options');
      expect(new URL(url, 'http://x').searchParams.get('orgId')).toBe('org-b');
    }
  });

  it('pins the status-filter probe request to the orgId too', async () => {
    render(
      <ScriptExecutionModal script={baseScript} isOpen onClose={vi.fn()} onExecute={vi.fn()} orgId="org-b" />
    );
    // Empty picker + default 'online' filter + single-OS script => unfiltered probe (status omitted).
    await waitFor(() => {
      const urls = fetchWithAuthMock.mock.calls.map((c) => new URL(String(c[0]), 'http://x'));
      expect(urls.some((u) => !u.searchParams.has('status'))).toBe(true);
    });
    for (const call of fetchWithAuthMock.mock.calls) {
      expect(new URL(String(call[0]), 'http://x').searchParams.get('orgId')).toBe('org-b');
    }
  });

  it('does not show the blocked reason while device options are still loading', () => {
    fetchWithAuthMock.mockImplementation(() => new Promise(() => {}));
    renderPinned();
    expect(screen.queryByTestId('script-execute-blocked-reason')).toBeNull();
  });

  it('explains why Execute is disabled when a selected device cannot be resolved', async () => {
    renderPinned();
    const reason = await screen.findByTestId('script-execute-blocked-reason');
    expect(reason).toHaveTextContent(/cannot run/i);
    expect(screen.getByText('Execute').closest('button')).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('ScriptExecutionModal device limit (#14910)', () => {
  const many: Device[] = Array.from({ length: 501 }, (_, i) => ({ ...devices[0]!, id: `d-${i}`, hostname: `ws-${i}` }));

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('says that more than 500 devices cannot run at once and sends nothing, and runs once one is unticked', async () => {
    const { onExecute } = renderModal([], undefined, undefined, many);
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    const alert = screen.getByTestId('device-over-cap');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('501 devices are selected');
    expect(alert).toHaveTextContent('limit of 500');
    expect(screen.getByRole('button', { name: 'Execute' })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Execute' }));
    expect(onExecute).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    expect(screen.queryByTestId('device-over-cap')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Execute' }));
    fireEvent.click(await screen.findByText('Confirm Execute'));
    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    expect(onExecute.mock.calls[0]![1]).toHaveLength(500);
  });
});

describe('a run that the server refused', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it.each([
    [400, undefined], [403, undefined], [500, 'script_not_sent'],
  ])('%s with a clear answer: the reason is shown, and a corrected run can be sent, after its question', async (status, code) => {
    const onExecute = vi.fn()
      .mockRejectedValueOnce(new ActionError('Parameter "days" is too large', status, code, { error: 'x', code }))
      .mockResolvedValue({ ...admittedResult, warnings: ['stay open'] });
    renderModal([], onExecute);
    await execute();
    expect(await screen.findByTestId('script-execute-error')).toHaveTextContent('too large');
    const again = screen.getByRole('button', { name: 'Execute' });
    expect(again).not.toHaveAttribute('aria-disabled');
    fireEvent.click(again);
    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('script-execute-error')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Execute' }));
    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['a gateway answered', new ActionError('Bad gateway', 502, undefined, { error: 'x' })],
    ['a page in place of the API answered', new ActionError('Error', 500, undefined, null)],
    ['the API failed without a reason', new ActionError('Internal Server Error', 500, undefined, { error: 'Internal Server Error' })],
    ['the API failed with a text but no code', new ActionError('Could not save the run', 500, undefined, { error: 'x' })],
    ['the database gave up in the middle', new ActionError('Timed out', 503, 'DB_STATEMENT_TIMEOUT', { error: 'x' })],
    ['nothing says what happened', new Error('network unavailable')],
  ])('%s: the same run cannot be sent again from here', async (_name, error) => {
    renderModal([{ name: 'days', type: 'string', required: false }], vi.fn().mockRejectedValue(error));
    await execute();
    await screen.findByTestId('script-execute-error');
    fireEvent.change(screen.getByLabelText(/^days/), { target: { value: '7' } });
    expect(screen.getByRole('button', { name: 'Execute' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('script-execute-error')).toBeInTheDocument();
  });
});

it('the text about a missing parameter goes when it is filled in', async () => {
  renderModal([{ name: 'days', type: 'string', required: true }]);
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByText('Execute'));
  expect(screen.getByTestId('script-execute-error')).toHaveTextContent('days');
  fireEvent.change(screen.getByLabelText(/^days/), { target: { value: '7' } });
  expect(screen.queryByTestId('script-execute-error')).toBeNull();
});

it('a value that is emptied after the question is checked again before anything is sent', async () => {
  const { onExecute } = renderModal([{ name: 'days', type: 'string', required: true }]);
  fireEvent.change(screen.getByLabelText(/^days/), { target: { value: '7' } });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Execute' }));
  expect(screen.getByRole('button', { name: 'Confirm Execute' })).not.toHaveAttribute('aria-disabled');

  fireEvent.change(screen.getByLabelText(/^days/), { target: { value: '' } });
  expect(screen.queryByRole('button', { name: 'Confirm Execute' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Execute' }));
  expect(screen.getByTestId('script-execute-error')).toHaveTextContent('days');
  expect(onExecute).not.toHaveBeenCalled();
});

it('says for how many of the devices the run waits', async () => {
  vi.clearAllMocks();
  const target = (n: number, delivery: 'delivered' | 'queued_offline') => ({ ...admittedResult.targets[0]!, requestedDeviceId: `d-${n}`, delivery });
  renderModal([], vi.fn().mockResolvedValue({
    ...admittedResult, targets: [target(1, 'delivered'), target(2, 'delivered'), target(3, 'delivered'), target(4, 'queued_offline')],
  } satisfies ScriptAdmissionResult));
  await execute();
  await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({
    message: '1 of 4 devices is not online: the script runs there when it is',
  })));
});

it('says that a send could not be confirmed, never that it runs later (#14831)', async () => {
  vi.clearAllMocks();
  renderModal([], vi.fn().mockResolvedValue({
    ...admittedResult, targets: [{ ...admittedResult.targets[0]!, delivery: 'indeterminate' }],
  } satisfies ScriptAdmissionResult));
  await execute();
  await waitFor(() => expect(showToastMock).toHaveBeenCalledWith({
    type: 'warning', message: 'For 1 device it is not known whether the script arrived, and it is not sent again',
  }));
  expect(showToastMock).toHaveBeenCalledTimes(1);
});

describe('ScriptExecutionModal says what its list leaves out', () => {
  const isProbe = (url: string) => /[?&]limit=1(?:&|$)/.test(url);
  const answer = (total: number, ok = true) => ({
    ok, status: ok ? 200 : 503,
    json: async () => ({
      data: [{ id: 'd-1', hostname: 'ws-01', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null }],
      page: { nextCursor: null, returned: 1, total, hasMore: false, observedAt: '2026-09-01T00:00:00.000Z' },
    }),
  } as unknown as Response);
  const open = (probe: () => Response, props: Partial<ComponentProps<typeof ScriptExecutionModal>> = {}) => {
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockImplementation(async (input) => (isProbe(String(input)) ? probe() : answer(String(input).includes('status=') ? 1 : 4)));
    render(<ScriptExecutionModal script={{ ...baseScript, parameters: [] }} isOpen onClose={vi.fn()} onExecute={vi.fn()} {...props} />);
  };

  it('counts the devices hidden by the status filter above a list that is not empty, and shows them', async () => {
    open(() => answer(4));
    const notice = await screen.findByTestId('script-run-left-out');
    expect(notice).toHaveTextContent('Only Online devices are listed. 3 more devices can run this script.');
    fireEvent.click(within(notice).getByRole('button', { name: 'Show all devices' }));
    await waitFor(() => expect(screen.queryByTestId('script-run-left-out')).toBeNull());
    expect(screen.getByDisplayValue('All Status')).toBeInTheDocument();
  });

  it('does not count a chosen device that is listed although the filter hides its status', async () => {
    const offline = { id: 'd-2', hostname: 'ws-02', displayName: null, osType: 'windows', status: 'offline', siteId: null, siteName: null };
    fetchWithAuthMock.mockReset();
    let more = 0;
    fetchWithAuthMock.mockImplementation(async (input) => {
      const probe = isProbe(String(input));
      const body = await answer(probe ? 2 + more : 1).json() as { data: object[] };
      return { ok: true, status: 200, json: async () => (probe ? body : { ...body, data: [...body.data, offline] }) } as unknown as Response;
    });
    const dialog = () => <ScriptExecutionModal script={{ ...baseScript, parameters: [] }} isOpen onClose={vi.fn()} onExecute={vi.fn()} initialDeviceIds={['d-2']} />;
    const { unmount } = render(dialog());
    await screen.findByText('ws-02');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByTestId('script-run-left-out')).toBeNull();
    unmount();
    more = 1;
    render(dialog());
    expect(await screen.findByTestId('script-run-left-out')).toHaveTextContent('1 more device can run this script.');
  });

  it('is silent when the filter hides nothing', async () => {
    open(() => answer(1));
    await screen.findByText('ws-01');
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => isProbe(String(url)))).toBe(true));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('script-run-left-out')).toBeNull();
  });

  it('says only that the filter is on when the number is not known', async () => {
    open(() => answer(0, false));
    expect(await screen.findByTestId('script-run-left-out')).toHaveTextContent('Only Online devices are listed.');
    expect(screen.getByTestId('script-run-left-out')).not.toHaveTextContent(/more/);
  });

  it('gives no number when a chosen device outside the search is listed: it is not one of those counted', async () => {
    const offline = { id: 'd-2', hostname: 'other-02', displayName: null, osType: 'windows', status: 'offline', siteId: null, siteName: null };
    fetchWithAuthMock.mockReset();
    // The search matches ws-01 (online) and one offline device that is not listed; other-02 is only chosen.
    fetchWithAuthMock.mockImplementation(async (input) => {
      const probe = isProbe(String(input));
      const body = await answer(probe ? 2 : 1).json() as { data: object[] };
      return { ok: true, status: 200, json: async () => (probe ? body : { ...body, data: [...body.data, offline] }) } as unknown as Response;
    });
    render(<ScriptExecutionModal script={{ ...baseScript, parameters: [] }} isOpen onClose={vi.fn()} onExecute={vi.fn()} initialDeviceIds={['d-2']} />);
    await screen.findByText('other-02');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ws' } });
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => isProbe(String(url)) && String(url).includes('search=ws'))).toBe(true));
    const notice = await screen.findByTestId('script-run-left-out');
    expect(notice).toHaveTextContent('Only Online devices are listed.');
    expect(notice).not.toHaveTextContent(/more/);
  });

  it('says plainly, without Retry, that the sites may not be read', async () => {
    open(() => answer(1), { sitesForbidden: true });
    const line = await screen.findByTestId('script-run-sites-unread');
    expect(line).toHaveTextContent('You do not have access to the sites, so the devices cannot be narrowed to one.');
    expect(within(line).queryByRole('button')).toBeNull();
  });

  it('tells whether something was chosen or typed', async () => {
    const onTouchedChange = vi.fn();
    open(() => answer(1), { onTouchedChange, script: { ...baseScript, parameters: [{ name: 'days', type: 'string', required: false }] as ScriptParameter[] } });
    await screen.findByText('ws-01');
    expect(onTouchedChange).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByText('ws-01'));
    await waitFor(() => expect(onTouchedChange).toHaveBeenLastCalledWith(true));
    fireEvent.click(screen.getByText('ws-01'));
    await waitFor(() => expect(onTouchedChange).toHaveBeenLastCalledWith(false));
    fireEvent.change(screen.getByLabelText(/days/), { target: { value: '7' } });
    await waitFor(() => expect(onTouchedChange).toHaveBeenLastCalledWith(true));
  });

  it('says that the sites could not be read, and tries again', async () => {
    const onRetrySites = vi.fn(async () => {});
    open(() => answer(1), { onRetrySites });
    const notice = await screen.findByTestId('script-run-sites-unread');
    expect(notice).toHaveTextContent('The sites could not be loaded, so the devices cannot be narrowed to one.');
    await act(async () => { fireEvent.click(within(notice).getByRole('button')); });
    expect(onRetrySites).toHaveBeenCalledOnce();
  });
});
