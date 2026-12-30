import { i18n, loadLocale } from '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ScriptPickerModal from './ScriptPickerModal';
import { fetchWithAuth } from '../../stores/auth';

// --- Mocks ---

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

// The live session list (GET /devices/:id/sessions/live) needs devices:execute
// or remote:access; the default grants cover it.
const perms = vi.hoisted(() => ({ granted: new Set<string>(['scripts:execute', 'devices:read', 'devices:execute']) }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => perms.granted.has(`${r}:${a}`) }),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

// Scripts fixture
const SCRIPTS_DATA = [
  {
    id: 'p1',
    name: 'No Params',
    language: 'bash',
    category: 'General',
    osTypes: ['linux'],
  },
  {
    id: 'p2',
    name: 'With Params',
    language: 'bash',
    category: 'General',
    osTypes: ['linux'],
    parameters: [
      { name: 'message', type: 'string', required: true, defaultValue: '' },
      { name: 'count', type: 'number', required: false, defaultValue: '5' },
    ],
  },
  // #3409 PR3: one runtime parameter + one bound to a tenant variable. The
  // bound one is `required` on purpose — dispatch resolves it per device, so it
  // must not gate the Run button here.
  {
    id: 'p3',
    name: 'Mixed Params',
    language: 'bash',
    category: 'General',
    osTypes: ['linux'],
    parameters: [
      { name: 'message', type: 'string', required: true, defaultValue: '' },
      {
        name: 'api_key',
        type: 'string',
        required: true,
        defaultValue: 'fallback',
        source: 'tenantVariable',
        variableKey: 'vendor_token',
      },
    ],
  },
  {
    id: 'p4',
    name: 'All Bound',
    language: 'bash',
    category: 'General',
    osTypes: ['linux'],
    parameters: [
      { name: 'org', type: 'string', required: true, source: 'builtin', builtinKey: 'org.name' },
    ],
  },
];

// Live-sessions fixture (GET /devices/:id/sessions/live)
const SESSIONS_RESPONSE = {
  data: {
    deviceId: 'dev-1',
    sessions: [
      { sessionId: 1, username: 'console-user', state: 'active', type: 'console', helperConnected: false, idleMinutes: 0 },
      { sessionId: 5, username: 'bob', state: 'disconnected', type: 'rdp', helperConnected: false, idleMinutes: 90 },
    ],
  },
};

// Route the shared fetch mock by URL: /devices/... → live sessions, else scripts.
const routeFetchMock = () =>
  fetchWithAuthMock.mockImplementation(async (url: string) =>
    url.startsWith('/devices/') ? makeJsonResponse(SESSIONS_RESPONSE) : makeJsonResponse(SCRIPTS_DATA)
  );

describe('ScriptPickerModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(SCRIPTS_DATA));
  });

  it('selecting a parameterless script calls onSelect with undefined parameters and closes the modal', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();

    render(
      <ScriptPickerModal isOpen onClose={onClose} onSelect={onSelect} />
    );

    // Wait for scripts to load
    await waitFor(() => {
      expect(screen.getByText('No Params')).toBeDefined();
    });

    fireEvent.click(screen.getByText('No Params'));

    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p1', name: 'No Params' }),
      'system',
      undefined,
      undefined
    );
    expect(onClose).toHaveBeenCalled();

    // Should not have transitioned to params view
    expect(screen.queryByText('Configure Parameters')).toBeNull();
  });

  it('selecting a parameterized script transitions to params view and seeds defaults', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();

    render(
      <ScriptPickerModal isOpen onClose={onClose} onSelect={onSelect} />
    );

    await waitFor(() => {
      expect(screen.getByText('With Params')).toBeDefined();
    });

    fireEvent.click(screen.getByText('With Params'));

    // Should NOT have called onSelect yet
    expect(onSelect).not.toHaveBeenCalled();

    // Params view header should appear with the script name
    expect(screen.getByText('Configure Parameters')).toBeDefined();
    expect(screen.getByText('With Params')).toBeDefined();

    // message input should be visible and empty
    const messageInput = screen.getByDisplayValue('') as HTMLInputElement;
    expect(messageInput).toBeDefined();

    // count input should be pre-filled with '5'
    const countInput = screen.getByDisplayValue('5') as HTMLInputElement;
    expect(countInput).toBeDefined();
  });

  it('clicking Run with a missing required field shows the error and does not call onSelect', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();

    render(
      <ScriptPickerModal isOpen onClose={onClose} onSelect={onSelect} />
    );

    await waitFor(() => {
      expect(screen.getByText('With Params')).toBeDefined();
    });

    fireEvent.click(screen.getByText('With Params'));

    // Don't fill message — click Run Script without filling required field
    fireEvent.click(screen.getByText('Run Script'));

    expect(screen.getByText('Parameter "message" is required')).toBeDefined();
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('filling required param then Run calls onSelect with values and closes', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();

    render(
      <ScriptPickerModal isOpen onClose={onClose} onSelect={onSelect} />
    );

    await waitFor(() => {
      expect(screen.getByText('With Params')).toBeDefined();
    });

    fireEvent.click(screen.getByText('With Params'));

    // Fill the message field
    const messageInput = screen.getByDisplayValue('') as HTMLInputElement;
    fireEvent.change(messageInput, { target: { value: 'hello' } });

    fireEvent.click(screen.getByText('Run Script'));

    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p2', name: 'With Params' }),
      'system',
      expect.objectContaining({ message: 'hello', count: 5 }),
      undefined
    );
    expect(onClose).toHaveBeenCalled();
  });

  it('Back button returns to list view and clears param state, re-selecting re-seeds defaults', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();

    render(
      <ScriptPickerModal isOpen onClose={onClose} onSelect={onSelect} />
    );

    await waitFor(() => {
      expect(screen.getByText('With Params')).toBeDefined();
    });

    // Select the parameterized script
    fireEvent.click(screen.getByText('With Params'));

    // Type something in message
    const messageInput = screen.getByDisplayValue('') as HTMLInputElement;
    fireEvent.change(messageInput, { target: { value: 'dirty value' } });

    // Click Back
    fireEvent.click(screen.getByLabelText('Back to script list'));

    // List view should be visible again
    expect(screen.getByText('No Params')).toBeDefined();
    expect(screen.queryByText('Configure Parameters')).toBeNull();

    // Re-select With Params — should see fresh defaults (message = empty)
    fireEvent.click(screen.getByText('With Params'));

    expect(screen.getByDisplayValue('')).toBeDefined();
    expect(screen.queryByDisplayValue('dirty value')).toBeNull();
  });

  it('reopening the modal after viewing params returns to list view with cleared state', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <ScriptPickerModal isOpen onClose={onClose} onSelect={onSelect} />
    );

    await waitFor(() => {
      expect(screen.getByText('With Params')).toBeDefined();
    });

    // Select a parameterized script to transition to params view
    fireEvent.click(screen.getByText('With Params'));
    expect(screen.getByText('Configure Parameters')).toBeDefined();

    // Close the modal
    rerender(
      <ScriptPickerModal isOpen={false} onClose={onClose} onSelect={onSelect} />
    );

    // Reopen — reset fetch mock for second open
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(SCRIPTS_DATA));

    rerender(
      <ScriptPickerModal isOpen onClose={onClose} onSelect={onSelect} />
    );

    // Should be back in list view
    await waitFor(() => {
      expect(screen.getByText('No Params')).toBeDefined();
    });

    expect(screen.queryByText('Configure Parameters')).toBeNull();
  });
});

describe('ScriptPickerModal sourced parameters (#3409 PR3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(SCRIPTS_DATA));
  });

  it('counts only runtime parameters in the prompt badge and names the injected ones separately', async () => {
    render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Mixed Params')).toBeDefined());

    // The badge stays the number the operator will be ASKED for; the injected
    // ones get their own badge so neither fact is over- or under-reported.
    const mixedRow = screen.getByText('Mixed Params').closest('button') as HTMLElement;
    expect(mixedRow).toHaveTextContent('1 parameter');
    expect(mixedRow).toHaveTextContent('1 auto-supplied');

    // A fully-bound script asks for nothing, so it carries no prompt badge —
    // but it must not look parameterless either.
    const allBoundRow = screen.getByText('All Bound').closest('button') as HTMLElement;
    expect(allBoundRow).not.toHaveTextContent('parameter');
    expect(allBoundRow).toHaveTextContent('1 auto-supplied');

    // A script with no parameters at all carries neither badge.
    const noneRow = screen.getByText('No Params').closest('button') as HTMLElement;
    expect(noneRow).not.toHaveTextContent('parameter');
    expect(noneRow).not.toHaveTextContent('auto-supplied');
  });

  it('opens the params step for a fully-bound script and shows the injected contract', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(<ScriptPickerModal isOpen onClose={onClose} onSelect={onSelect} />);
    await waitFor(() => expect(screen.getByText('All Bound')).toBeDefined());

    fireEvent.click(screen.getByText('All Bound'));

    // The step is reachable, shows the chips, and fires nothing on its own.
    expect(screen.getByText('Configure Parameters')).toBeDefined();
    expect(screen.getByTestId('script-bound-parameter-org')).toHaveTextContent(
      'Supplied automatically from org.name'
    );
    expect(screen.getByTestId('script-parameters-all-supplied')).toBeDefined();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('lets a fully-bound script be run from the params step with an empty parameters map', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(<ScriptPickerModal isOpen onClose={onClose} onSelect={onSelect} />);
    await waitFor(() => expect(screen.getByText('All Bound')).toBeDefined());

    fireEvent.click(screen.getByText('All Bound'));
    // Nothing to fill in — the operator must still be able to continue.
    fireEvent.click(screen.getByText('Run Script'));

    expect(screen.queryByText(/is required/)).toBeNull();
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p4' }),
      'system',
      {},
      undefined
    );
    expect(onClose).toHaveBeenCalled();
  });

  it('still runs a parameterless script immediately, with no params step', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(<ScriptPickerModal isOpen onClose={onClose} onSelect={onSelect} />);
    await waitFor(() => expect(screen.getByText('No Params')).toBeDefined());

    fireEvent.click(screen.getByText('No Params'));

    expect(screen.queryByText('Configure Parameters')).toBeNull();
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p1' }),
      'system',
      undefined,
      undefined
    );
    expect(onClose).toHaveBeenCalled();
  });

  it('shows a bound parameter read-only and never sends it in the parameters map', async () => {
    const onSelect = vi.fn();
    render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={onSelect} />);
    await waitFor(() => expect(screen.getByText('Mixed Params')).toBeDefined());

    fireEvent.click(screen.getByText('Mixed Params'));

    // The bound parameter is visible, but as a chip — not an input, and its
    // definition default ("fallback") must NOT be seeded into paramValues.
    const chip = screen.getByTestId('script-bound-parameter-api_key');
    expect(chip).toHaveTextContent('Supplied automatically from variable vendor_token');
    expect(chip.querySelector('input')).toBeNull();
    expect(screen.queryByDisplayValue('fallback')).toBeNull();

    // Required-but-bound must not block the run.
    fireEvent.change(screen.getByDisplayValue(''), { target: { value: 'hello' } });
    fireEvent.click(screen.getByText('Run Script'));

    expect(onSelect).toHaveBeenCalledTimes(1);
    const submitted = onSelect.mock.calls[0][2] as Record<string, unknown>;
    expect(submitted).toEqual({ message: 'hello' });
    expect(submitted).not.toHaveProperty('api_key');
  });
});

describe('ScriptPickerModal session targeting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    perms.granted = new Set(['scripts:execute', 'devices:read', 'devices:execute']);
  });

  it('does not ask the device for its live sessions without devices:execute or remote:access', async () => {
    routeFetchMock();
    const liveCalls = () => fetchWithAuthMock.mock.calls.filter(([url]) => String(url).endsWith('/sessions/live'));
    const renderUserRun = () => {
      const view = render(
        <ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} deviceHostname="rds-01"
          deviceOs="windows" deviceId="dev-1" helperLifecycleMode="on-demand" />
      );
      fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'user' } });
      return view;
    };

    perms.granted = new Set(['scripts:execute', 'devices:read']);
    const first = renderUserRun();
    await waitFor(() => expect(screen.getByTestId('script-session-target')).toBeDefined());
    expect(liveCalls()).toHaveLength(0);
    first.unmount();

    perms.granted = new Set(['scripts:execute', 'devices:read', 'remote:access']);
    renderUserRun();
    await waitFor(() => expect(liveCalls()).toHaveLength(1));
  });

  it('shows the session dropdown only for runAs=user on an on-demand device', async () => {
    routeFetchMock();
    render(
      <ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} deviceHostname="rds-01"
        deviceOs="windows" deviceId="dev-1" helperLifecycleMode="on-demand" />
    );
    // default runAs=system: no dropdown
    expect(screen.queryByTestId('script-session-target')).toBeNull();

    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'user' } });
    await waitFor(() => expect(screen.getByTestId('script-session-target')).toBeDefined());
    // disconnected sessions stay selectable for scripts
    expect(screen.getByText(/bob/)).toBeDefined();
  });

  // #13072: agents list the console at the Windows sign-in screen (no user,
  // signInScreen:true) for the desktop picker. Nobody is signed in there, so it
  // is no target for a user-context script and must not be offered.
  it('does not offer the sign-in screen console as a script session target', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      url.startsWith('/devices/')
        ? makeJsonResponse({ data: { deviceId: 'dev-1', sessions: [
          { sessionId: 1, username: '', state: 'connected', type: 'console', helperConnected: false, idleMinutes: null, signInScreen: true },
          { sessionId: 5, username: 'bob', state: 'disconnected', type: 'rdp', helperConnected: false, idleMinutes: 90, signInScreen: false },
        ] } })
        : makeJsonResponse(SCRIPTS_DATA)
    );
    render(
      <ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} deviceHostname="rds-01"
        deviceOs="windows" deviceId="dev-1" helperLifecycleMode="on-demand" />
    );
    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'user' } });
    await waitFor(() => expect(screen.getByText(/bob/)).toBeDefined());
    const values = Array.from((screen.getByTestId('script-session-target') as HTMLSelectElement).options).map((o) => o.value);
    expect(values).toEqual(['', '5']);
  });

  it('never shows the dropdown without deviceId (bulk runs) or on always-on devices', () => {
    routeFetchMock();
    const { rerender } = render(
      <ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} deviceHostname="many" deviceOs="windows" />
    );
    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'user' } });
    expect(screen.queryByTestId('script-session-target')).toBeNull();

    rerender(
      <ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} deviceHostname="ws-01"
        deviceOs="windows" deviceId="dev-2" helperLifecycleMode="always-on" />
    );
    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'user' } });
    expect(screen.queryByTestId('script-session-target')).toBeNull();
  });

  it('passes the chosen session to onSelect', async () => {
    routeFetchMock();
    const onSelect = vi.fn();
    render(
      // deviceOs omitted so the linux fixture scripts aren't OS-filtered out —
      // the session-target gate is independent of OS.
      <ScriptPickerModal isOpen onClose={vi.fn()} onSelect={onSelect} deviceHostname="rds-01"
        deviceId="dev-1" helperLifecycleMode="on-demand" />
    );
    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'user' } });
    await waitFor(() => expect(screen.getByTestId('script-session-target')).toBeDefined());
    fireEvent.change(screen.getByTestId('script-session-target'), { target: { value: '5' } });

    // 'No Params' (id p1) is parameterless → selecting it fires onSelect immediately.
    await waitFor(() => expect(screen.getByText('No Params')).toBeDefined());
    fireEvent.click(screen.getByText('No Params'));

    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p1' }),
      'user',
      undefined,
      5
    );
  });
});

// #3409 PR4c-2: a `tenantSecret` parameter rides an env var in the sealed
// command envelope. The server refuses the run outright for a user-context run
// AND for any targeted session (`runAsSupportsSecretEnv`), so this surface —
// which offers both controls — has to say so before the operator submits.
describe('ScriptPickerModal secret parameters (#3409 PR4c-2)', () => {
  const SECRET_SCRIPTS = [
    {
      id: 's1',
      name: 'Secret Script',
      language: 'bash',
      category: 'General',
      osTypes: ['linux', 'windows'],
      parameters: [
        { name: 'message', type: 'string', required: true, defaultValue: 'hi' },
        { name: 'api_token', type: 'string', required: true, source: 'tenantSecret', variableKey: 'vendor_password' },
      ],
    },
    {
      id: 's2',
      name: 'Plain Script',
      language: 'bash',
      category: 'General',
      osTypes: ['linux', 'windows'],
      parameters: [{ name: 'message', type: 'string', required: true, defaultValue: 'hi' }],
    },
  ];

  const routeSecretFetch = () =>
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      url.startsWith('/devices/') ? makeJsonResponse(SESSIONS_RESPONSE) : makeJsonResponse(SECRET_SCRIPTS)
    );

  const openParamsFor = async (name: string) => {
    await waitFor(() => expect(screen.getByText(name)).toBeDefined());
    fireEvent.click(screen.getByText(name));
    await waitFor(() => expect(screen.getByText('Run Script')).toBeDefined());
  };

  beforeEach(() => {
    vi.clearAllMocks();
    routeSecretFetch();
  });

  it('says nothing for an untargeted system run', async () => {
    render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} />);
    await openParamsFor('Secret Script');
    expect(screen.queryByTestId('script-picker-secrets-require-system')).toBeNull();
  });

  it('warns once Run as user is selected', async () => {
    render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Secret Script')).toBeDefined());
    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'user' } });
    await openParamsFor('Secret Script');

    expect(screen.getByTestId('script-picker-secrets-require-system')).toHaveTextContent(
      /secret variables/i
    );
  });

  it('warns when a specific session is targeted', async () => {
    render(
      <ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} deviceHostname="rds-01"
        deviceId="dev-1" helperLifecycleMode="on-demand" />
    );
    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'user' } });
    await waitFor(() => expect(screen.getByTestId('script-session-target')).toBeDefined());
    fireEvent.change(screen.getByTestId('script-session-target'), { target: { value: '5' } });
    await openParamsFor('Secret Script');

    expect(screen.getByTestId('script-picker-secrets-require-system')).toBeDefined();
  });

  it('says nothing for a user run when no parameter is a secret', async () => {
    render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Plain Script')).toBeDefined());
    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'user' } });
    await openParamsFor('Plain Script');

    expect(screen.queryByTestId('script-picker-secrets-require-system')).toBeNull();
  });

  it('is a warning, not a block — the run still submits', async () => {
    const onSelect = vi.fn();
    render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={onSelect} />);
    await waitFor(() => expect(screen.getByText('Secret Script')).toBeDefined());
    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'user' } });
    await openParamsFor('Secret Script');

    expect(screen.getByTestId('script-picker-secrets-require-system')).toBeDefined();
    fireEvent.click(screen.getByText('Run Script'));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][1]).toBe('user');
  });
});

// The `script-run-as` and `script-session-target` selects had no accessible
// name at all (no <label>, no aria-label) -- every other run-context control
// in the app uses the labelled RunContextSelect. A screen-reader user gets
// two unnamed comboboxes with no way to tell what either one does.
describe('ScriptPickerModal accessible labels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exposes an accessible name for the run-as select', async () => {
    routeFetchMock();
    render(
      <ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} deviceHostname="rds-01"
        deviceOs="windows" deviceId="dev-1" helperLifecycleMode="on-demand" />
    );
    await waitFor(() => expect(screen.getByTestId('script-run-as')).toBeDefined());

    expect(screen.getByLabelText('Run as')).toBe(screen.getByTestId('script-run-as'));
  });

  it('exposes an accessible name for the session-target select', async () => {
    routeFetchMock();
    render(
      <ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} deviceHostname="rds-01"
        deviceOs="windows" deviceId="dev-1" helperLifecycleMode="on-demand" />
    );
    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'user' } });
    await waitFor(() => expect(screen.getByTestId('script-session-target')).toBeDefined());

    expect(screen.getByLabelText('Target session')).toBe(screen.getByTestId('script-session-target'));
  });
});

// #9935 — importing a catalog (system) script makes an org copy with the same
// name; the picker lists both, so each row has to say where it comes from.
describe('ScriptPickerModal source badge (#9935)', () => {
  const DUPLICATE_NAME_SCRIPTS = [
    { id: 'sys-1', name: 'Flush DNS Cache', language: 'powershell', category: 'Network', osTypes: ['windows'], isSystem: true, orgId: null, partnerId: null },
    { id: 'org-1', name: 'Flush DNS Cache', language: 'powershell', category: 'Network', osTypes: ['windows'], isSystem: false, orgId: 'org-a', partnerId: null },
    { id: 'ptn-1', name: 'Flush DNS Cache', language: 'powershell', category: 'Network', osTypes: ['windows'], isSystem: false, orgId: null, partnerId: 'partner-a' },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(DUPLICATE_NAME_SCRIPTS));
  });

  it('labels the catalog script and its imported copies with distinct source badges', async () => {
    render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} />);

    const system = await screen.findByTestId('script-source-badge-sys-1');
    expect(system.textContent).toBe('System');
    expect(screen.getByTestId('script-source-badge-org-1').textContent).toBe('Organization');
    expect(screen.getByTestId('script-source-badge-ptn-1').textContent).toBe('Partner-wide');
    // The badge sits inside the row it describes.
    expect(screen.getByTestId('script-picker-row-sys-1').contains(system)).toBe(true);
  });

  it('shows no badge when the row carries no ownership fields', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(SCRIPTS_DATA));
    render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} />);
    await screen.findByTestId('script-picker-row-p1');
    expect(screen.queryByTestId('script-source-badge-p1')).toBeNull();
  });
});

// #13076 — the picker used to start every run at `system`, whatever the
// script was saved with, so a script saved and tested as a logged-in-user
// script ran as SYSTEM/root from the device page unless the operator noticed
// and changed the select. The Scripts page Run dialog starts from the saved
// value; both now share `launchRunContextFor`.
describe('ScriptPickerModal saved Run As (#13076)', () => {
  const PARAM = { name: 'message', type: 'string', required: false, defaultValue: 'hi' };
  const RUN_AS_SCRIPTS = [
    { id: 'u0', name: 'User Quick', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'user' },
    { id: 's0', name: 'System Quick', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'system' },
    { id: 'e0', name: 'Elevated Quick', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'elevated' },
    { id: 'n0', name: 'Unset Quick', language: 'bash', category: 'General', osTypes: ['linux'] },
    { id: 'u1', name: 'User Params', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'user', parameters: [PARAM] },
    { id: 'u2', name: 'User Params Two', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'user', parameters: [PARAM] },
    { id: 's1', name: 'System Params', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'system', parameters: [PARAM] },
    {
      id: 'us', name: 'User Secret', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'user',
      parameters: [
        PARAM,
        { name: 'api_token', type: 'string', required: true, source: 'tenantSecret', variableKey: 'vendor_password' },
      ],
    },
  ];

  // Device-page shape: one on-demand device, so the session-target control is
  // eligible whenever the run context is `user`.
  const renderDevicePicker = () => {
    const onSelect = vi.fn();
    render(
      <ScriptPickerModal isOpen onClose={vi.fn()} onSelect={onSelect} deviceHostname="ws-01"
        deviceId="dev-1" helperLifecycleMode="on-demand" />
    );
    return { onSelect };
  };

  const pick = async (name: string) => {
    await waitFor(() => expect(screen.getByText(name)).toBeDefined());
    fireEvent.click(screen.getByText(name));
  };

  const paramRunAs = () => screen.getByTestId('script-param-run-as') as HTMLSelectElement;

  beforeEach(() => {
    vi.clearAllMocks();
    perms.granted = new Set(['scripts:execute', 'devices:read', 'devices:execute']);
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      url.startsWith('/devices/') ? makeJsonResponse(SESSIONS_RESPONSE) : makeJsonResponse(RUN_AS_SCRIPTS)
    );
  });

  it('quick-runs a saved user-context script as the user when nothing is touched', async () => {
    const { onSelect } = renderDevicePicker();
    await pick('User Quick');

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][0]).toMatchObject({ id: 'u0', runAs: 'user' });
    expect(onSelect.mock.calls[0][1]).toBe('user');
    // No session was chosen, so none is sent.
    expect(onSelect.mock.calls[0][3]).toBeUndefined();
  });

  it.each([
    ['System Quick', 'system'],
    // Same mapping as the Scripts page: `elevated` is save-time only, and a
    // row with no saved value falls back to system.
    ['Elevated Quick', 'system'],
    ['Unset Quick', 'system'],
  ])('quick-runs %s as %s', async (name, expected) => {
    const { onSelect } = renderDevicePicker();
    await pick(name);
    expect(onSelect.mock.calls[0][1]).toBe(expected);
  });

  it('starts the list-step control at "Script default", not System', async () => {
    renderDevicePicker();
    await waitFor(() => expect(screen.getByText('User Quick')).toBeDefined());
    expect((screen.getByTestId('script-run-as') as HTMLSelectElement).value).toBe('');
  });

  it('submits an explicit list-step override as chosen on the quick-run path', async () => {
    const { onSelect } = renderDevicePicker();
    await waitFor(() => expect(screen.getByText('User Quick')).toBeDefined());
    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'system' } });
    await pick('User Quick');
    expect(onSelect.mock.calls[0][1]).toBe('system');
  });

  it('prefills the parameter step with the saved context and submits it untouched', async () => {
    const { onSelect } = renderDevicePicker();
    await pick('User Params');
    expect(paramRunAs().value).toBe('user');

    fireEvent.click(screen.getByText('Run Script'));
    expect(onSelect.mock.calls[0][1]).toBe('user');
  });

  it('submits a system-context script with parameters as system', async () => {
    const { onSelect } = renderDevicePicker();
    await pick('System Params');
    expect(paramRunAs().value).toBe('system');

    fireEvent.click(screen.getByText('Run Script'));
    expect(onSelect.mock.calls[0][1]).toBe('system');
  });

  it('submits a manual override on the parameter step as chosen', async () => {
    const { onSelect } = renderDevicePicker();
    await pick('User Params');
    fireEvent.change(paramRunAs(), { target: { value: 'system' } });

    fireEvent.click(screen.getByText('Run Script'));
    expect(onSelect.mock.calls[0][1]).toBe('system');
  });

  it('keeps an override for the same script and resets it for a different one', async () => {
    renderDevicePicker();
    await pick('User Params');
    fireEvent.change(paramRunAs(), { target: { value: 'system' } });

    // Back, then the same script again: the override stands.
    fireEvent.click(screen.getByLabelText('Back to script list'));
    await pick('User Params');
    expect(paramRunAs().value).toBe('system');

    // Back, then a different script: its own saved value.
    fireEvent.click(screen.getByLabelText('Back to script list'));
    await pick('User Params Two');
    expect(paramRunAs().value).toBe('user');
  });

  it('shows the session target on the parameter step for a saved user-context script', async () => {
    renderDevicePicker();
    await pick('User Params');
    await waitFor(() => expect(screen.getByTestId('script-session-target')).toBeDefined());

    fireEvent.change(paramRunAs(), { target: { value: 'system' } });
    expect(screen.queryByTestId('script-session-target')).toBeNull();
  });

  it('passes a session chosen on the parameter step to onSelect', async () => {
    const { onSelect } = renderDevicePicker();
    await pick('User Params');
    await waitFor(() => expect(screen.getByText(/bob/)).toBeDefined());
    fireEvent.change(screen.getByTestId('script-session-target'), { target: { value: '5' } });

    fireEvent.click(screen.getByText('Run Script'));
    expect(onSelect.mock.calls[0][1]).toBe('user');
    expect(onSelect.mock.calls[0][3]).toBe(5);
  });

  it.each([
    ['system', 'User Params'],
    ['user', 'System Params'],
  ])('carries an explicit list-step %s into the parameter step for %s', async (choice, name) => {
    const { onSelect } = renderDevicePicker();
    await waitFor(() => expect(screen.getByText(name)).toBeDefined());
    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: choice } });
    await pick(name);
    expect(paramRunAs().value).toBe(choice);

    fireEvent.click(screen.getByText('Run Script'));
    expect(onSelect.mock.calls[0][1]).toBe(choice);
  });

  it.each(['User Quick', 'System Quick'])(
    'sends a session chosen with an explicit list-step Logged-in user on the quick-run of %s',
    async (name) => {
      const { onSelect } = renderDevicePicker();
      await waitFor(() => expect(screen.getByText(name)).toBeDefined());
      fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'user' } });
      await waitFor(() => expect(screen.getByText(/bob/)).toBeDefined());
      fireEvent.change(screen.getByTestId('script-session-target'), { target: { value: '5' } });

      await pick(name);
      expect(onSelect.mock.calls[0][1]).toBe('user');
      expect(onSelect.mock.calls[0][3]).toBe(5);
    }
  );

  it('drops the secrets warning once a saved user-context script is overridden to System', async () => {
    renderDevicePicker();
    await pick('User Secret');
    await waitFor(() => expect(screen.getByTestId('script-picker-secrets-require-system')).toBeDefined());

    fireEvent.change(paramRunAs(), { target: { value: 'system' } });
    expect(screen.queryByTestId('script-picker-secrets-require-system')).toBeNull();
  });

  describe('the session for scripts that run as saved', () => {
    const chooseListSession = async (value: string) => {
      await waitFor(() => expect(screen.getByText(/bob/)).toBeDefined());
      fireEvent.change(screen.getByTestId('script-session-target'), { target: { value } });
    };

    it('is chosen without permission to edit scripts, and says which scripts take it', async () => {
      const { onSelect } = renderDevicePicker();
      await chooseListSession('5');
      expect((screen.getByTestId('script-run-as') as HTMLSelectElement).value).toBe('');
      expect(screen.getByRole<HTMLOptionElement>('option', { name: 'Logged-in user' }).disabled).toBe(true);
      expect(screen.getByLabelText('Target session')).toHaveAccessibleDescription(/scripts saved to run as the logged-in user/);

      await pick('User Quick');
      expect(onSelect.mock.calls[0].slice(1)).toEqual(['user', undefined, 5]);
    });

    it('stands in a row of its own, so that its hints leave the search field its width', async () => {
      renderDevicePicker();
      await chooseListSession('5');
      const row = screen.getByRole('searchbox').parentElement!.parentElement!;
      expect(row).not.toContainElement(screen.getByTestId('script-run-as'));
      expect(row).not.toContainElement(screen.getByTestId('script-session-target'));
    });

    it.each(['System Quick', 'Elevated Quick', 'Unset Quick'])('is not sent with %s', async (name) => {
      const { onSelect } = renderDevicePicker();
      await chooseListSession('5');
      await pick(name);
      expect(onSelect.mock.calls[0].slice(1)).toEqual(['system', undefined, undefined]);
    });

    it('is carried into the parameter step of such a script, where another one can be chosen for it alone', async () => {
      const { onSelect } = renderDevicePicker();
      await chooseListSession('5');
      await pick('User Params');
      const session = () => screen.getByTestId('script-session-target') as HTMLSelectElement;
      expect(session().value).toBe('5');
      fireEvent.change(session(), { target: { value: '1' } });
      fireEvent.click(screen.getByLabelText('Back to script list'));
      expect(session().value).toBe('5');
      await pick('User Params');
      fireEvent.click(screen.getByText('Run Script'));
      expect(onSelect.mock.calls[0].slice(1)).toEqual(['user', { message: 'hi' }, 1]);
    });

    it('chosen in the list again replaces the one of the parameter step', async () => {
      renderDevicePicker();
      await chooseListSession('5');
      await pick('User Params');
      fireEvent.click(screen.getByLabelText('Back to script list'));
      await chooseListSession('1');
      await pick('User Params');
      expect((screen.getByTestId('script-session-target') as HTMLSelectElement).value).toBe('1');
    });

    it('is not sent when the list of sessions could not be read again', async () => {
      const { onSelect } = renderDevicePicker();
      await chooseListSession('5');
      await pick('System Params');
      fetchWithAuthMock.mockRejectedValue(new Error('offline'));
      fireEvent.click(screen.getByLabelText('Back to script list'));
      await waitFor(() => expect(screen.queryByTestId('script-session-target')).toBeNull());
      await pick('User Quick');
      expect(onSelect.mock.calls[0].slice(1)).toEqual(['user', undefined, undefined]);
    });

    it('is offered again when the picker is opened again', async () => {
      const picker = (isOpen: boolean) => (
        <ScriptPickerModal isOpen={isOpen} onClose={vi.fn()} onSelect={vi.fn()} deviceId="dev-1" helperLifecycleMode="on-demand" />
      );
      const { rerender } = render(picker(true));
      await chooseListSession('5');
      rerender(picker(false));
      rerender(picker(true));
      await waitFor(() => expect(screen.getByText(/bob/)).toBeDefined());
      expect((screen.getByTestId('script-session-target') as HTMLSelectElement).value).toBe('');
    });

    it('is not asked for when no listed script runs as the user, or the device has no session to name', async () => {
      const answer = (scripts: unknown, sessions: unknown[]) => fetchWithAuthMock.mockImplementation(async (url: string) =>
        makeJsonResponse(url.startsWith('/devices/') ? { data: { sessions } } : scripts));
      const liveCalls = () => fetchWithAuthMock.mock.calls.filter(([url]) => String(url).endsWith('/sessions/live'));

      answer(RUN_AS_SCRIPTS.filter((script) => script.runAs !== 'user'), SESSIONS_RESPONSE.data.sessions);
      const first = render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} deviceId="dev-1" helperLifecycleMode="on-demand" />);
      await waitFor(() => expect(screen.getByText('System Quick')).toBeDefined());
      expect(screen.queryByTestId('script-session-target')).toBeNull();
      expect(liveCalls()).toHaveLength(0);
      first.unmount();

      answer(RUN_AS_SCRIPTS, []);
      renderDevicePicker();
      await waitFor(() => expect(liveCalls()).toHaveLength(1));
      await waitFor(() => expect(screen.getByText('User Quick')).toBeDefined());
      expect(screen.queryByTestId('script-session-target')).toBeNull();
    });
  });

  it('does not carry a session chosen for one script into a different script', async () => {
    const { onSelect } = renderDevicePicker();
    await pick('User Params');
    await waitFor(() => expect(screen.getByText(/bob/)).toBeDefined());
    fireEvent.change(screen.getByTestId('script-session-target'), { target: { value: '5' } });
    fireEvent.click(screen.getByLabelText('Back to script list'));

    // Quick-run path: none was chosen in the list.
    await pick('User Quick');
    expect(onSelect.mock.calls[0][1]).toBe('user');
    expect(onSelect.mock.calls[0][3]).toBeUndefined();
  });

  it('does not carry a session into a different script on the parameter step', async () => {
    renderDevicePicker();
    await pick('User Params');
    await waitFor(() => expect(screen.getByText(/bob/)).toBeDefined());
    fireEvent.change(screen.getByTestId('script-session-target'), { target: { value: '5' } });
    fireEvent.click(screen.getByLabelText('Back to script list'));

    await pick('User Params Two');
    expect((screen.getByTestId('script-session-target') as HTMLSelectElement).value).toBe('');
  });

  it('warns about secrets for a saved user-context script without the operator touching Run as', async () => {
    renderDevicePicker();
    await pick('User Secret');
    await waitFor(() => expect(screen.getByText('Run Script')).toBeDefined());
    expect(screen.getByTestId('script-picker-secrets-require-system')).toBeDefined();
  });

  it('names a saved user-context script on its row before it is run', async () => {
    renderDevicePicker();
    await waitFor(() => expect(screen.getByText('User Quick')).toBeDefined());
    expect(screen.getByTestId('script-run-context-u0')).toHaveTextContent('Logged-in user');
    expect(screen.queryByTestId('script-run-context-s0')).toBeNull();
  });

  it('hands a host that hides the selector the saved context, not system', async () => {
    const onSelect = vi.fn();
    render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={onSelect} showRunAsSelector={false} />);
    await pick('User Quick');
    expect(onSelect.mock.calls[0][1]).toBe('user');
    expect(screen.queryByTestId('script-run-as')).toBeNull();
  });

  it('starts from the saved value again after the modal is reopened', async () => {
    const onSelect = vi.fn();
    const { rerender } = render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={onSelect} />);
    await waitFor(() => expect(screen.getByText('User Quick')).toBeDefined());
    fireEvent.change(screen.getByTestId('script-run-as'), { target: { value: 'system' } });

    rerender(<ScriptPickerModal isOpen={false} onClose={vi.fn()} onSelect={onSelect} />);
    rerender(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={onSelect} />);
    await pick('User Quick');
    expect(onSelect.mock.calls[0][1]).toBe('user');
  });
});

describe('ScriptPickerModal: a choice that is not taken', () => {
  it('stays open, with what was typed, when onSelect returns false', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: SCRIPTS_DATA }));
    const onClose = vi.fn();
    const onSelect = vi.fn((): void | false => false);
    render(<ScriptPickerModal isOpen onClose={onClose} onSelect={onSelect} deviceHostname="h" deviceOs="linux" />);
    fireEvent.click(await screen.findByText('No Params'));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('With Params'));
    await screen.findByRole('button', { name: /^Run/ });
    fireEvent.change(screen.getAllByRole('textbox')[0]!, { target: { value: 'typed' } });
    fireEvent.click(screen.getByRole('button', { name: /^Run/ }));
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getAllByRole('textbox')[0]).toHaveValue('typed');
    onSelect.mockReturnValue(undefined);
    fireEvent.click(screen.getByRole('button', { name: /^Run/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('ScriptPickerModal: the line that names the devices', () => {
  it('gives the number of several devices in the language of the reader', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: SCRIPTS_DATA }));
      render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} deviceOs="linux" deviceCount={2} />);
      expect(await screen.findByText('Skript auf 2 Geräten ausführen')).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
