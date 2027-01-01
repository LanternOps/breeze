import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@/lib/i18n';
import type { ScriptExecution } from './scriptRun';
import { choose, menuOf, row, showScriptRuns, signIn } from './runListKit';

const { fetchWithAuthMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn() }));
const { showToastMock } = vi.hoisted(() => ({ showToastMock: vi.fn() }));
const { navigateToMock } = vi.hoisted(() => ({ navigateToMock: vi.fn() }));

vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));
vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, registerOrgIdProvider: vi.fn(), fetchWithAuth: fetchWithAuthMock };
});
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));

// Imported AFTER the mocks above are registered so ScriptExecutionsPage picks
// up the mocked fetchWithAuth/showToast.
const { default: ScriptExecutionsPage } = await import('./ScriptExecutionsPage');
const { useAuthStore } = await import('../../stores/auth');

// usePermissions() reads the real zustand store (only fetchWithAuth is
// mocked above) — without a user carrying scripts:execute, the Stop
// affordance stays correctly hidden and every test below would spuriously
// fail on the permission gate rather than what it's actually asserting.
useAuthStore.setState({
  user: {
    id: 'u1',
    email: 'tech@example.com',
    name: 'Tech',
    mfaEnabled: true,
    permissions: [{ resource: 'scripts', action: 'execute' }],
  },
});

function exec(overrides: Partial<ScriptExecution> = {}): ScriptExecution {
  return {
    id: 'e1',
    scriptId: 's1',
    scriptName: 'Disk Cleanup',
    deviceId: 'd1',
    deviceHostname: 'alpha-01',
    status: 'running',
    startedAt: '2026-08-10T10:00:00.000Z',
    ...overrides,
  } as ScriptExecution;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

const show = (run: ScriptExecution) => showScriptRuns(fetchWithAuthMock, [run]);
const entries = () => menuOf('e1').map((item) => item.textContent);
const graceSent = () => fetchWithAuthMock.mock.calls
  .filter(([url]) => String(url).endsWith('/cancel')).map(([, init]) => JSON.parse(init.body).graceSeconds);

describe('Stop affordance', () => {
  beforeEach(() => signIn());

  it.each(['pending', 'queued', 'running'] as const)('is offered on %s', async (status) => {
    await show(exec({ status }));
    expect(entries()).toContain('Stop');
  });

  it.each(['completed', 'failed', 'timeout', 'cancelled'] as const)('is absent on %s', async (status) => {
    await show(exec({ status }));
    expect(entries()).not.toContain('Stop');
  });

  it('is off while cancelling, and says why', async () => {
    await show(exec({ status: 'cancelling' }));
    const stop = menuOf('e1').find((item) => item.textContent?.startsWith('Stop'))!;
    expect(stop).toHaveAttribute('aria-disabled', 'true');
    expect(stop).toHaveTextContent('Stopping…');
  });

  it('is HIDDEN, not disabled, without scripts:execute', async () => {
    signIn(['read']);
    await show(exec({ status: 'running' }));
    expect(entries()).toEqual([]);
  });

  it.each([['confirm-force-stop', 0], ['confirm-stop', 5]])('%s sends graceSeconds %i', async (button, grace) => {
    const user = userEvent.setup();
    await show(exec({ status: 'running' }));
    await choose('e1', 'Stop');
    await user.click(screen.getByTestId(button));
    await waitFor(() => expect(graceSent()).toEqual([grace]));
  });

  it('an OD9-C loser renders the too-late copy, not a bare Completed', async () => {
    await show(exec({ status: 'completed', cancelState: 'unconfirmed' }));
    expect(screen.getByText(/too late/i)).toBeInTheDocument();
  });

  it('a genuinely confirmed cancel still reads as plain Cancelled', async () => {
    await show(exec({ status: 'cancelled', cancelState: 'confirmed' }));
    expect(row('e1')).toHaveTextContent('Cancelled');
  });
});

describe('ScriptExecutionsPage cancel + polling', () => {
  const SCRIPT_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const EXECUTION_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  const script = {
    id: SCRIPT_ID,
    name: 'Disk Cleanup',
    language: 'powershell',
    category: 'Maintenance',
    osTypes: ['windows'],
    status: 'active',
  };

  function baseRow(overrides: Record<string, unknown> = {}) {
    return {
      id: EXECUTION_ID,
      scriptId: SCRIPT_ID,
      scriptName: 'Disk Cleanup',
      deviceId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      deviceHostname: 'alpha-01',
      status: 'running',
      startedAt: '2026-08-10T10:00:00.000Z',
      ...overrides,
    };
  }

  function mockApi(row: Record<string, unknown>, cancelResponse?: () => Response) {
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
      if (url.startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return jsonResponse({ executions: [row] });
      if (url === '/orgs/sites') return jsonResponse({ sites: [] });
      if (url === `/scripts/executions/${EXECUTION_ID}/cancel` && init?.method === 'POST') {
        return cancelResponse ? cancelResponse() : jsonResponse({ success: true, execution: { id: EXECUTION_ID, status: 'cancelling' } });
      }
      return jsonResponse({}, 404);
    });
  }

  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    showToastMock.mockReset();
    navigateToMock.mockReset();
  });

  it('a 401 redirects to login rather than silently no-opping', async () => {
    mockApi(baseRow(), () => jsonResponse({ error: 'Unauthorized' }, 401));
    const user = userEvent.setup();
    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    await screen.findByText('alpha-01');

    await choose(EXECUTION_ID, 'Stop');
    await user.click(screen.getByTestId('confirm-stop'));

    await waitFor(() => {
      expect(navigateToMock).toHaveBeenCalledWith('/login', { replace: true });
    });
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it('a 409 surfaces the friendly "no longer cancellable" message, not the raw server text', async () => {
    mockApi(baseRow(), () => jsonResponse({ error: 'Cannot cancel execution with status: completed' }, 409));
    const user = userEvent.setup();
    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    await screen.findByText('alpha-01');

    await choose(EXECUTION_ID, 'Stop');
    await user.click(screen.getByTestId('confirm-stop'));

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: 'This execution already finished and can no longer be stopped.',
        }),
      );
    });
  });

  it('a successful cancel refreshes the execution list', async () => {
    mockApi(baseRow(), () => jsonResponse({ success: true, execution: { id: EXECUTION_ID, status: 'cancelling' } }));
    const user = userEvent.setup();
    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    await screen.findByText('alpha-01');

    const executionsCallsBefore = fetchWithAuthMock.mock.calls.filter(([u]) => String(u).startsWith(`/scripts/${SCRIPT_ID}/executions?`)).length;

    await choose(EXECUTION_ID, 'Stop');
    await user.click(screen.getByTestId('confirm-stop'));

    await waitFor(() => {
      const executionsCallsAfter = fetchWithAuthMock.mock.calls.filter(([u]) => String(u).startsWith(`/scripts/${SCRIPT_ID}/executions?`)).length;
      expect(executionsCallsAfter).toBeGreaterThan(executionsCallsBefore);
    });
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('polls while any row is running or cancelling', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mockApi(baseRow({ status: 'cancelling' }));
      render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
      await screen.findByText('alpha-01');
      const callsBefore = fetchWithAuthMock.mock.calls.filter(([u]) => String(u).startsWith(`/scripts/${SCRIPT_ID}/executions?`)).length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100);
      });

      const callsAfter = fetchWithAuthMock.mock.calls.filter(([u]) => String(u).startsWith(`/scripts/${SCRIPT_ID}/executions?`)).length;
      expect(callsAfter).toBeGreaterThan(callsBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops polling once every row is terminal', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mockApi(baseRow({ status: 'completed' }));
      render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
      await screen.findByText('alpha-01');
      const callsBefore = fetchWithAuthMock.mock.calls.filter(([u]) => String(u).startsWith(`/scripts/${SCRIPT_ID}/executions?`)).length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });

      const callsAfter = fetchWithAuthMock.mock.calls.filter(([u]) => String(u).startsWith(`/scripts/${SCRIPT_ID}/executions?`)).length;
      expect(callsAfter).toBe(callsBefore);
    } finally {
      vi.useRealTimers();
    }
  });
});
