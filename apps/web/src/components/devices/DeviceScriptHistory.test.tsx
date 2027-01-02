import '@/lib/i18n';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceScriptHistory from './DeviceScriptHistory';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { openDetails as openRun } from '../scripts/runListKit';

// importOriginal keeps useAuthStore real — DeviceScriptHistory reads it via
// usePermissions() to gate the Stop affordance (#5318).
vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() };
});
// jsdom applies no CSS: with the phone cards each row would be there twice.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const runFailed = vi.hoisted(() => vi.fn());

type MockExecuteModalProps = {
  script: { id: string; name: string };
  orgId?: string;
  initialDeviceIds?: string[];
  initialParameters?: Record<string, string | number | boolean>;
  onExecute: (
    scriptId: string,
    deviceIds: string[],
    parameters: Record<string, string | number | boolean>,
    runAs: 'system' | 'user'
  ) => Promise<unknown>;
  onClose: () => void;
};

vi.mock('../scripts/ScriptExecutionModal', () => ({
  default: ({ script, orgId, initialDeviceIds, initialParameters, onExecute, onClose }: MockExecuteModalProps) => (
    <div data-testid="mock-execution-modal">
      <div data-testid="mock-org-id">{orgId ?? ''}</div>
      <div data-testid="mock-script-name">{script.name}</div>
      <div data-testid="mock-initial-device-ids">{JSON.stringify(initialDeviceIds ?? null)}</div>
      <div data-testid="mock-initial-parameters">{JSON.stringify(initialParameters ?? null)}</div>
      <button type="button" onClick={() => { onExecute(script.id, initialDeviceIds ?? [], initialParameters ?? {}, 'system').catch(runFailed); }}>
        Confirm Run Again
      </button>
      <button type="button" onClick={onClose}>Close Modal</button>
    </div>
  ),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const DEVICE_ID = 'device-1';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

const executionRow = {
  id: 'exec-1',
  scriptId: 'script-1',
  scriptName: 'Collect Inventory',
  status: 'completed',
  exitCode: 0,
  stdout: 'ok',
  stderr: '',
  parameters: { target: 'C:\\Temp' },
  startedAt: '2026-02-08T00:00:00.000Z',
  completedAt: '2026-02-08T00:00:03.000Z',
};

const allow = (...actions: string[]) => useAuthStore.setState({
  user: { id: 'u1', email: 'tech@example.com', name: 'Tech', mfaEnabled: true, permissions: actions.map((action) => ({ resource: 'scripts', action })) },
} as never);
beforeEach(() => allow('read', 'execute'));

const scriptDetail = {
  id: 'script-1',
  name: 'Collect Inventory',
  language: 'powershell',
  category: 'Maintenance',
  osTypes: ['windows'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('DeviceScriptHistory "Run again" (#4885)', () => {
  beforeEach(() => {
    // These suites exercise the chronological table (#7413 made per-script latest the default).
    window.location.hash = '#scripts/view=all';
    vi.clearAllMocks();
    fetchWithAuthMock.mockImplementation(async (input: string) => {
      const url = String(input);
      if (url === `/devices/${DEVICE_ID}/scripts?output=excerpt`) {
        return jsonResponse({ data: [executionRow] });
      }
      if (url === '/scripts/script-1') {
        return jsonResponse(scriptDetail);
      }
      return jsonResponse({}, 404);
    });
  });

  async function openDetails() {
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" orgId="org-b" />);
    await screen.findByText('Collect Inventory');
    await openRun('exec-1');
    return screen.findByText('Execution Details');
  }

  it('does not offer "Run again" without scripts:execute', async () => {
    allow('read');
    await openDetails();
    expect(screen.queryByTestId('execution-run-again')).toBeNull();
  });

  it('fetches the script definition and opens the execute modal pre-filled on "Run again"', async () => {
    await openDetails();

    fireEvent.click(screen.getByTestId('execution-run-again'));

    expect(await screen.findByTestId('mock-execution-modal')).toBeInTheDocument();
    expect(screen.getByTestId('mock-script-name')).toHaveTextContent('Collect Inventory');
    expect(screen.getByTestId('mock-initial-device-ids')).toHaveTextContent(JSON.stringify([DEVICE_ID]));
    expect(screen.getByTestId('mock-initial-parameters')).toHaveTextContent(JSON.stringify({ target: 'C:\\Temp' }));
    // The details view closed in favor of the execute flow.
    expect(screen.queryByText('Execution Details')).toBeNull();
  });

  it('pins the execute modal to the device org (#7479)', async () => {
    await openDetails();
    fireEvent.click(screen.getByTestId('execution-run-again'));
    expect(await screen.findByTestId('mock-execution-modal')).toBeInTheDocument();
    expect(screen.getByTestId('mock-org-id')).toHaveTextContent('org-b');
  });

  it('refreshes history after a successful "Run again" submission', async () => {
    let executeCalls = 0;
    fetchWithAuthMock.mockImplementation(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === `/devices/${DEVICE_ID}/scripts?output=excerpt`) {
        return jsonResponse({ data: [executionRow] });
      }
      if (url === '/scripts/script-1') return jsonResponse(scriptDetail);
      if (url === '/scripts/script-1/execute' && init?.method === 'POST') {
        executeCalls += 1;
        return jsonResponse({
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'queued',
          targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: 'exec-2' }],
        }, 201);
      }
      return jsonResponse({}, 404);
    });

    await openDetails();
    fireEvent.click(screen.getByTestId('execution-run-again'));
    await screen.findByTestId('mock-execution-modal');
    fireEvent.click(screen.getByText('Confirm Run Again'));

    await waitFor(() => expect(executeCalls).toBe(1));
    // Two GETs to the history endpoint: the initial mount fetch, plus the
    // post-run refresh.
    await waitFor(() => {
      const historyCalls = fetchWithAuthMock.mock.calls.filter(([url]) => String(url) === `/devices/${DEVICE_ID}/scripts?output=excerpt`);
      expect(historyCalls.length).toBeGreaterThanOrEqual(2);
    });
  });

  it.each([
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch')), 'UnknownOutcomeError', 1],
    ['a refusal', async () => jsonResponse({ error: 'No' }, 400), 'ActionError', 0],
  ])('after %s to "Run again" it tells the dialog, and reads the runs again only when one may have started', async (_what, execute, error, reads) => {
    const known = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation(async (input: string, init?: RequestInit) =>
      String(input) === '/scripts/script-1/execute' ? execute() : known(input, init));
    const historyReads = () => fetchWithAuthMock.mock.calls.filter(([url]) => String(url) === `/devices/${DEVICE_ID}/scripts?output=excerpt`).length;
    await openDetails();
    fireEvent.click(screen.getByTestId('execution-run-again'));
    await screen.findByTestId('mock-execution-modal');
    const before = historyReads();
    fireEvent.click(screen.getByText('Confirm Run Again'));
    await waitFor(() => expect(runFailed).toHaveBeenCalledWith(expect.objectContaining({ name: error })));
    expect(historyReads()).toBe(before + reads);
  });

  it('toasts an error and does not open the execute modal when the script definition fails to load', async () => {
    fetchWithAuthMock.mockImplementation(async (input: string) => {
      const url = String(input);
      if (url === `/devices/${DEVICE_ID}/scripts?output=excerpt`) {
        return jsonResponse({ data: [executionRow] });
      }
      if (url === '/scripts/script-1') {
        return jsonResponse({ error: 'not found' }, 404);
      }
      return jsonResponse({}, 404);
    });

    await openDetails();
    fireEvent.click(screen.getByTestId('execution-run-again'));

    await waitFor(() => expect(vi.mocked(showToast)).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' })
    ));
    expect(screen.queryByTestId('mock-execution-modal')).not.toBeInTheDocument();
  });

  it('toasts an error when the script-detail request itself rejects (network failure)', async () => {
    fetchWithAuthMock.mockImplementation(async (input: string) => {
      const url = String(input);
      if (url === `/devices/${DEVICE_ID}/scripts?output=excerpt`) {
        return jsonResponse({ data: [executionRow] });
      }
      if (url === '/scripts/script-1') {
        throw new Error('network unreachable');
      }
      return jsonResponse({}, 404);
    });

    await openDetails();
    fireEvent.click(screen.getByTestId('execution-run-again'));

    await waitFor(() => expect(vi.mocked(showToast)).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'Failed to fetch script' })
    ));
    expect(screen.queryByTestId('mock-execution-modal')).not.toBeInTheDocument();
  });
});

describe('DeviceScriptHistory highlighted execution (#4886)', () => {
  beforeEach(() => {
    // These suites exercise the chronological table (#7413 made per-script latest the default).
    window.location.hash = '#scripts/view=all';
    vi.clearAllMocks();
    fetchWithAuthMock.mockImplementation(async (input: string) => {
      const url = String(input);
      if (url === `/devices/${DEVICE_ID}/scripts?output=excerpt`) {
        return jsonResponse({ data: [executionRow] });
      }
      return jsonResponse({}, 404);
    });
  });

  it('auto-opens the details modal for the highlighted execution once it loads', async () => {
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" highlightExecutionId="exec-1" />);

    expect(await screen.findByText('Execution Details')).toBeInTheDocument();
  });

  it('closing the auto-opened modal drops the execution hash so it does not reopen on return', async () => {
    window.location.hash = '#scripts/exec-1';
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" highlightExecutionId="exec-1" />);
    await screen.findByText('Execution Details');

    fireEvent.click(screen.getByText('Close'));

    expect(screen.queryByText('Execution Details')).toBeNull();
    expect(window.location.hash).toBe('#scripts/view=all');
  });

  it('Run again from the auto-opened modal also drops the execution hash', async () => {
    window.location.hash = '#scripts/exec-1';
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" highlightExecutionId="exec-1" />);
    await screen.findByText('Execution Details');

    fireEvent.click(screen.getByRole('button', { name: /Run again/i }));

    expect(window.location.hash).toBe('#scripts/view=all');
  });

  it('Escape closes the details dialog and focus returns to the button that opened it (#14316)', async () => {
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" orgId="org-b" />);
    const view = await screen.findByRole('button', { name: /^View details/ });
    view.focus();
    fireEvent.click(view);
    const dialog = await screen.findByRole('dialog');

    fireEvent.keyDown(dialog, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByText('Execution Details')).toBeNull());
    await waitFor(() => expect(view).toHaveFocus());
  });

  it('closing a row opened by hand keeps a pending highlight hash', async () => {
    window.location.hash = '#scripts/exec-pending';
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" highlightExecutionId="exec-pending" />);
    await screen.findByText('Collect Inventory');
    await openRun('exec-1');
    await screen.findByText('Execution Details');

    fireEvent.click(screen.getByText('Close'));

    expect(screen.queryByText('Execution Details')).toBeNull();
    expect(window.location.hash).toBe('#scripts/exec-pending');
  });

  it('does not auto-open anything when the highlighted id matches no execution', async () => {
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" highlightExecutionId="exec-does-not-exist" />);

    await screen.findByText('Collect Inventory');
    expect(screen.queryByText('Execution Details')).toBeNull();
  });

  it('updates an open highlighted execution when polling returns completed output', async () => {
    vi.useFakeTimers();
    let completed = false;
    fetchWithAuthMock.mockImplementation(async (input: string) => {
      const row = {
        ...executionRow,
        status: completed ? 'completed' : 'pending',
        stdout: completed ? 'fresh completion output' : '',
        exitCode: completed ? 0 : null,
        completedAt: completed ? executionRow.completedAt : null,
      };
      return jsonResponse(String(input) === '/scripts/executions/exec-1' ? row : { data: [row] });
    });
    try {
      render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" highlightExecutionId="exec-1" />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText('Execution Details')).toBeInTheDocument();
      expect(screen.queryByText('fresh completion output')).toBeNull();

      completed = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });

      expect(screen.getByText('Execution Details')).toBeInTheDocument();
      expect(screen.getByText('fresh completion output')).toBeInTheDocument();
      expect(screen.getByText('Completed', { selector: 'p' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  // Guards `autoOpenedHighlightRef` (DeviceScriptHistory.tsx): the 10s poll
  // refresh must not keep resurrecting a modal the operator already dismissed.
  it('does not reopen the highlighted execution after it is closed once a 10s poll refresh runs', async () => {
    vi.useFakeTimers();
    const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" highlightExecutionId="exec-1" />);
      await flush();
      expect(screen.getByText('Execution Details')).toBeInTheDocument();

      fireEvent.click(screen.getByText('Close'));
      expect(screen.queryByText('Execution Details')).toBeNull();

      // One full poll interval — fetchHistory(true) runs again with the same
      // (still-matching) execution row.
      await flush(10000);

      expect(screen.queryByText('Execution Details')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DeviceScriptHistory run context (#4888)', () => {
  function mockHistory(execution: Record<string, unknown>) {
    fetchWithAuthMock.mockImplementation(async (input: string) => {
      const url = String(input);
      if (url === `/devices/${DEVICE_ID}/scripts?output=excerpt`) {
        return jsonResponse({ data: [execution] });
      }
      return jsonResponse({}, 404);
    });
  }

  beforeEach(() => {
    // These suites exercise the chronological table (#7413 made per-script latest the default).
    window.location.hash = '#scripts/view=all';
    vi.clearAllMocks();
  });

  it('names the system context for a run recorded as system', async () => {
    mockHistory({ ...executionRow, runAs: 'system' });
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" />);

    await screen.findByText('Collect Inventory');
    await openRun('exec-1');

    expect(await screen.findByTestId('run-context-chip')).toHaveTextContent('System');
  });

  it('names the target session for a run recorded as user with a session', async () => {
    mockHistory({ ...executionRow, runAs: 'user', targetSessionId: 3 });
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" />);

    await screen.findByText('Collect Inventory');
    await openRun('exec-1');

    expect(await screen.findByTestId('run-context-chip')).toHaveTextContent('session 3');
  });

  it('renders "not recorded" -- never "System" -- for a null runAs', async () => {
    mockHistory({ ...executionRow, runAs: null });
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" />);

    await screen.findByText('Collect Inventory');
    await openRun('exec-1');

    const chip = await screen.findByTestId('run-context-chip');
    expect(chip).toHaveTextContent('Not recorded');
    // This is the assertion that matters: a null runAs must never be
    // rendered as a plausible-but-invented "System", since the column is
    // nullable specifically because pre-#4888 rows genuinely don't know.
    expect(chip).not.toHaveTextContent('System');
  });
});

describe('DeviceScriptHistory purged output (#4342 W2)', () => {
  function mockHistory(execution: Record<string, unknown>) {
    fetchWithAuthMock.mockImplementation(async (input: string) => {
      const url = String(input);
      if (url === `/devices/${DEVICE_ID}/scripts?output=excerpt`) {
        return jsonResponse({ data: [execution] });
      }
      if (url === '/scripts/executions/exec-1') return jsonResponse({ deviceId: DEVICE_ID, ...execution });
      return jsonResponse({}, 404);
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the retention note instead of "No output" when outputPurgedAt is set', async () => {
    mockHistory({ ...executionRow, stdout: null, stderr: null, outputPurgedAt: '2026-01-01T00:00:00Z' });
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" />);

    await screen.findByText('Collect Inventory');
    await openRun('exec-1');

    expect((await screen.findAllByText(/Output removed after the retention window \([^{}]*\d[^{}]*\)/)).length).toBeGreaterThan(0);
    expect(screen.queryByText('No output')).toBeNull();
  });

  it('keeps the existing "No output" copy when outputPurgedAt is null', async () => {
    mockHistory({ ...executionRow, stdout: '', stderr: '', outputPurgedAt: null });
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" />);

    await screen.findByText('Collect Inventory');
    await openRun('exec-1');

    expect((await screen.findAllByText('No output')).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Output removed after the retention window/)).toBeNull();
  });
});

describe('DeviceScriptHistory AI initiator chip (#5022 W02)', () => {
  function mockHistory(execution: Record<string, unknown>) {
    fetchWithAuthMock.mockImplementation(async (input: string) => {
      const url = String(input);
      if (url === `/devices/${DEVICE_ID}/scripts?output=excerpt`) {
        return jsonResponse({ data: [execution] });
      }
      if (url.startsWith(`/devices/${DEVICE_ID}/ai-origin`)) {
        return jsonResponse({ data: null });
      }
      return jsonResponse({}, 404);
    });
  }

  beforeEach(() => {
    // These suites exercise the chronological table (#7413 made per-script latest the default).
    window.location.hash = '#scripts/view=all';
    vi.clearAllMocks();
  });

  it('renders the AI chip in the row for an AI-dispatched execution', async () => {
    mockHistory({ ...executionRow, aiInitiatorKind: 'ai_agent', hasAiOrigin: true });
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" />);
    expect(await screen.findByTestId('ai-initiator-chip')).toHaveTextContent('AI agent');
  });

  it('renders no AI chip for an unmarked execution', async () => {
    mockHistory({ ...executionRow, aiInitiatorKind: null, hasAiOrigin: false });
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" />);
    await screen.findByText('Collect Inventory');
    expect(screen.queryByTestId('ai-initiator-chip')).toBeNull();
  });

  it('keeps the run-context chip visible alongside the AI chip in the detail drawer', async () => {
    mockHistory({
      ...executionRow,
      runAs: 'elevated',
      aiInitiatorKind: 'ai_agent',
      hasAiOrigin: true,
    });
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" />);
    await screen.findByText('Collect Inventory');
    await openRun('exec-1');

    expect(await screen.findByText('Execution Details')).toBeInTheDocument();
    expect(screen.getByTestId('run-context-chip')).toBeInTheDocument();
    // Two chips render: the row's and the detail drawer's.
    expect(screen.getAllByTestId('ai-initiator-chip').length).toBeGreaterThanOrEqual(1);
  });
});

// #9563 — the device page's post-run details read "Queued — device offline"
// while the header above it said Online. `queued` only means no live agent
// session took the command; the device's own status decides the copy.
describe('DeviceScriptHistory queued copy follows the device status (#9563)', () => {
  beforeEach(() => {
    window.location.hash = '#scripts/view=all';
    vi.clearAllMocks();
    fetchWithAuthMock.mockImplementation(async (input: string) => {
      const url = String(input);
      if (url === `/devices/${DEVICE_ID}/scripts?output=excerpt`) {
        return jsonResponse({ data: [{
          ...executionRow,
          status: 'queued',
          exitCode: null,
          stdout: '',
          startedAt: null,
          completedAt: null,
          createdAt: '2026-02-08T00:00:00.000Z',
        }] });
      }
      return jsonResponse({}, 404);
    });
  });

  it('an online device shows awaiting-pickup copy, never "device offline"', async () => {
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" deviceStatus="online" highlightExecutionId="exec-1" />);

    expect(await screen.findByText('Queued — waiting for the device to pick it up')).toBeInTheDocument();
    expect(screen.getByText('Queued — awaiting pickup')).toBeInTheDocument();
    expect(screen.queryByText(/device offline/i)).toBeNull();
  });

  it('the default per-script latest view badge follows the device status too', async () => {
    window.location.hash = '#scripts';
    const { unmount } = render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" deviceStatus="offline" />);
    expect((await screen.findByTestId('execution-status-exec-1')).textContent).toBe('Queued — device offline');
    unmount();

    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" deviceStatus="online" />);
    expect((await screen.findByTestId('execution-status-exec-1')).textContent).toBe('Queued — awaiting pickup');
  });

  it('an offline device keeps the device-offline copy', async () => {
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" deviceStatus="offline" highlightExecutionId="exec-1" />);

    expect(await screen.findByText('Execution Details')).toBeInTheDocument();
    // Row chip and detail banner both say offline.
    expect(screen.getAllByText('Queued — device offline').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/device is offline/i)).toBeInTheDocument();
  });
});

describe('DeviceScriptHistory queued-run expiry (#13116)', () => {
  const queued = (over: Record<string, unknown>) => ({
    ...executionRow,
    id: 'exec-q',
    status: 'queued',
    stdout: '',
    completedAt: undefined,
    ...over,
  });

  async function renderWith(row: Record<string, unknown>) {
    window.location.hash = '#scripts/view=all';
    fetchWithAuthMock.mockImplementation(async (input: string) =>
      String(input) === `/devices/${DEVICE_ID}/scripts?output=excerpt` ? jsonResponse({ data: [row] }) : jsonResponse({}, 404),
    );
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" deviceStatus="offline" />);
    await screen.findByText('Collect Inventory');
  }

  it('shows when a queued run expires, with the absolute time in the title', async () => {
    const deliverBy = new Date(Date.now() + 6 * 24 * 3600 * 1000).toISOString();
    await renderWith(queued({ deliverBy }));
    const note = await screen.findByTestId('execution-expiry-exec-q');
    expect(note.textContent).toMatch(/^Expires /);
    expect(note.getAttribute('title')).toBeTruthy();
  });

  // #14316 — until the reaper marks it, an elapsed deadline reads like the
  // reaped row (Failed), never "Queued" beside "Expired".
  it('shows an elapsed deadline as failed, not queued, and does not say it twice', async () => {
    const deliverBy = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    await renderWith(queued({ deliverBy }));
    expect((await screen.findByTestId('execution-status-exec-q')).textContent).toBe('Failed');
    expect(screen.queryByTestId('execution-expiry-exec-q')).toBeNull();
    expect(screen.queryByText(/Queued/)).toBeNull();
  });

  it('the latest-run group row follows the elapsed deadline too', async () => {
    const deliverBy = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    await renderWith(queued({ deliverBy }));
    cleanup();
    window.location.hash = '#scripts/view=latest';
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" deviceStatus="offline" />);
    const badge = await screen.findByTestId('execution-status-exec-q');
    expect(badge.textContent).toBe('Failed');
    expect(screen.queryByText(/Queued/)).toBeNull();
  });

  it('the details banner follows the elapsed deadline too', async () => {
    const deliverBy = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    window.location.hash = '#scripts/view=all';
    fetchWithAuthMock.mockImplementation(async (input: string) =>
      String(input) === `/devices/${DEVICE_ID}/scripts?output=excerpt`
        ? jsonResponse({ data: [queued({ deliverBy })] })
        : jsonResponse({}, 404),
    );
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" deviceStatus="offline" highlightExecutionId="exec-q" />);
    expect(await screen.findByText('Execution Details')).toBeInTheDocument();
    expect(screen.queryByText(/Queued/)).toBeNull();
    expect(screen.queryByText(/device is offline/i)).toBeNull();
  });

  it('shows nothing without a deadline', async () => {
    await renderWith(queued({ deliverBy: null }));
    expect(screen.queryByTestId('execution-expiry-exec-q')).toBeNull();
  });

  it('shows the expiry for a pending run too', async () => {
    await renderWith(queued({ status: 'pending', deliverBy: new Date(Date.now() + 3600_000).toISOString() }));
    expect((await screen.findByTestId('execution-expiry-exec-q')).textContent).toMatch(/^Expires /);
  });

  it('ignores an unparseable deadline', async () => {
    await renderWith(queued({ deliverBy: 'not-a-date' }));
    expect(screen.queryByTestId('execution-expiry-exec-q')).toBeNull();
  });

  it('shows the expiry on the per-script latest view too', async () => {
    await renderWith(queued({ deliverBy: new Date(Date.now() + 3600_000).toISOString() }));
    window.location.hash = '#scripts/view=latest';
    cleanup();
    render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" deviceStatus="offline" />);
    expect((await screen.findByTestId('execution-expiry-exec-q')).textContent).toMatch(/^Expires /);
  });

  it('shows nothing for a finished run even if a deadline is present', async () => {
    await renderWith(queued({ status: 'completed', deliverBy: new Date(Date.now() + 3600_000).toISOString() }));
    expect(screen.queryByTestId('execution-expiry-exec-q')).toBeNull();
  });
});
