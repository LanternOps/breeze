import type { ReactNode } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DRExecutionView from './DRExecutionView';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { id: 'user-me', permissions: [{ resource: '*', action: '*' }] } }),
  apiGetMfaEnrollmentOptions: vi.fn(async () => ({ success: true, options: { allowedMethods: { totp: true, sms: true, passkey: true }, phoneConfigured: false } })),
}));

vi.mock('../shared/Dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

describe('DRExecutionView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders halt reason and per-device failure detail', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/dr/executions/execution-1') {
        return makeJsonResponse({
          data: {
            id: 'execution-1',
            executionType: 'failover',
            status: 'failed',
            startedAt: '2026-03-31T10:00:00.000Z',
            completedAt: '2026-03-31T10:10:00.000Z',
            initiatedBy: 'user-1',
            createdAt: '2026-03-31T10:00:00.000Z',
            plan: { id: 'plan-1', name: 'Primary Site Failover' },
            groups: [
              { id: 'group-1', name: 'Tier 1', sequence: 0, devices: ['device-1'], estimatedDurationMinutes: 10 },
            ],
            results: {
              haltReason: 'Group Tier 1 failed',
              groupResults: [
                {
                  groupId: 'group-1',
                  status: 'failed',
                  devices: [{ deviceId: 'device-1', status: 'failed', error: 'VM restore target is offline' }],
                },
              ],
            },
          },
        });
      }
      if (url.startsWith('/devices/options?')) {
        return makeJsonResponse({
          data: [{ id: 'device-1', hostname: 'srv-01', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null }],
          page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
        });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<DRExecutionView open executionId="execution-1" onClose={() => {}} />);

    expect(await screen.findByText('Group Tier 1 failed')).toBeTruthy();
    expect(screen.getByText('VM restore target is offline')).toBeTruthy();
    expect(await screen.findByText('srv-01')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([input]) => /^\/devices(?:\?|$)/.test(String(input)))).toBe(false);
  });
});

describe('DRExecutionView bare-metal recoveries', () => {
  const makeExecution = (device: Record<string, unknown>, status = 'running') => ({
    data: {
      id: 'execution-2',
      executionType: 'failover',
      status,
      startedAt: '2026-03-31T10:00:00.000Z',
      completedAt: null,
      initiatedBy: 'user-1',
      createdAt: '2026-03-31T10:00:00.000Z',
      plan: { id: 'plan-1', name: 'Primary Site Failover' },
      groups: [
        { id: 'group-1', name: 'Tier 1', sequence: 0, devices: ['device-1'], estimatedDurationMinutes: 10 },
      ],
      results: {
        groupResults: [
          { groupId: 'group-1', status: 'running', devices: [{ deviceId: 'device-1', status: 'running', ...device }] },
        ],
      },
    },
  });

  const devicesPayload = {
    data: [{ id: 'device-1', hostname: 'srv-01', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }],
    page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
  });

  it('shows the recovery status chip and reissues a code once through the reissue endpoint', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/dr/executions/execution-2') return makeJsonResponse(makeExecution({ recoveryId: 'rec-1', recoveryStatus: 'media_booted' }));
      if (url.startsWith('/devices/options?')) return makeJsonResponse(devicesPayload);
      if (url === '/backup/bmr/recoveries/rec-1/reissue-code' && method === 'POST') {
        return makeJsonResponse({ id: 'rec-1', status: 'media_booted', code: 'ABC-DEF-GHJ' });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<DRExecutionView open executionId="execution-2" onClose={() => {}} />);

    const chip = await screen.findByTestId('dr-device-recovery-status');
    expect(chip.textContent).toContain('Media booted');
    expect(screen.queryByTestId('dr-device-recovery-code')).toBeNull();

    fireEvent.click(screen.getByTestId('dr-device-reissue-code'));

    const code = await screen.findByTestId('dr-device-recovery-code');
    expect(code.textContent).toContain('ABC-DEF-GHJ');
    const reissueCall = fetchMock.mock.calls.find(([url]) => String(url) === '/backup/bmr/recoveries/rec-1/reissue-code');
    expect((reissueCall![1] as RequestInit).method).toBe('POST');

    fireEvent.click(screen.getByTestId('dr-device-recovery-code-copy'));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('ABC-DEF-GHJ'));
    expect(screen.getByTestId('dr-device-cancel-recovery')).toBeInTheDocument();
  });

  it('asks for a second factor before reissuing a code, then resubmits with the grant', async () => {
    let reissues = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/dr/executions/execution-2') return makeJsonResponse(makeExecution({ recoveryId: 'rec-1', recoveryStatus: 'media_booted' }));
      if (url.startsWith('/devices/options?')) return makeJsonResponse(devicesPayload);
      if (url === '/users/me') return makeJsonResponse({ mfaEnabled: true, mfaMethod: 'totp' });
      if (url === '/auth/passkeys') return makeJsonResponse([]);
      if (url === '/auth/mfa/step-up' && method === 'POST') return makeJsonResponse({ stepUpGrantId: 'grant-dr' });
      if (url === '/backup/bmr/recoveries/rec-1/reissue-code' && method === 'POST') {
        reissues += 1;
        if (reissues === 1) {
          return makeJsonResponse({
            error: 'Confirm', code: 'MFA_STEP_UP_REQUIRED',
            stepUp: { operation: 'recovery_credential_mint', resource: { kind: 'bmr_recovery_code', recoveryId: 'rec-1' } },
          }, false, 403);
        }
        return makeJsonResponse({ id: 'rec-1', status: 'media_booted', code: 'ABC-DEF-GHJ' });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<DRExecutionView open executionId="execution-2" onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId('dr-device-reissue-code'));
    fireEvent.change(await screen.findByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));

    expect((await screen.findByTestId('dr-device-recovery-code')).textContent).toContain('ABC-DEF-GHJ');
    const reissueBodies = fetchMock.mock.calls
      .filter(([url]) => String(url) === '/backup/bmr/recoveries/rec-1/reissue-code')
      .map(([, init]) => (init as RequestInit).body);
    expect(reissueBodies[0]).toBeUndefined();
    expect(JSON.parse(String(reissueBodies[1]))).toEqual({ secondFactorGrant: 'grant-dr' });
    expect(screen.queryByText('Confirm')).toBeNull();
  });

  const stepUpFetch = (reissueUrls: string[]) => async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/dr/executions/execution-2') return makeJsonResponse(makeExecution({ recoveryId: 'rec-1', recoveryStatus: 'media_booted' }));
    if (url === '/dr/executions/execution-3') {
      const other = makeExecution({ recoveryId: 'rec-2', recoveryStatus: 'media_booted' });
      return makeJsonResponse({ data: { ...other.data, id: 'execution-3' } });
    }
    if (url.startsWith('/devices/options?')) return makeJsonResponse(devicesPayload);
    if (url === '/users/me') return makeJsonResponse({ mfaEnabled: true, mfaMethod: 'totp' });
    if (url === '/auth/passkeys') return makeJsonResponse([]);
    if (url.endsWith('/reissue-code') && method === 'POST') {
      reissueUrls.push(url);
      return makeJsonResponse({
        error: 'Confirm', code: 'MFA_STEP_UP_REQUIRED',
        stepUp: { operation: 'recovery_credential_mint', resource: { kind: 'bmr_recovery_code', recoveryId: 'rec-1' } },
      }, false, 403);
    }
    return makeJsonResponse({}, false, 404);
  };

  it('drops an unanswered second-factor prompt when the view closes, so reopening on another execution shows none', async () => {
    const reissueUrls: string[] = [];
    fetchMock.mockImplementation(stepUpFetch(reissueUrls));
    const view = render(<DRExecutionView open executionId="execution-2" onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId('dr-device-reissue-code'));
    await screen.findByTestId('second-factor-stepup');

    view.rerender(<DRExecutionView open={false} executionId={null} onClose={() => {}} />);
    view.rerender(<DRExecutionView open executionId="execution-3" onClose={() => {}} />);

    await screen.findByTestId('dr-device-recovery-status');
    expect(screen.queryByTestId('second-factor-stepup')).toBeNull();
    expect(reissueUrls).toEqual(['/backup/bmr/recoveries/rec-1/reissue-code']);
  });

  it('drops an unanswered second-factor prompt when the open view switches to another execution', async () => {
    const reissueUrls: string[] = [];
    fetchMock.mockImplementation(stepUpFetch(reissueUrls));
    const view = render(<DRExecutionView open executionId="execution-2" onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId('dr-device-reissue-code'));
    await screen.findByTestId('second-factor-stepup');

    view.rerender(<DRExecutionView open executionId="execution-3" onClose={() => {}} />);

    await waitFor(() => expect(screen.queryByTestId('second-factor-stepup')).toBeNull());
    expect(reissueUrls).toEqual(['/backup/bmr/recoveries/rec-1/reissue-code']);

    // Back on the first execution, the abandoned reissue has settled: its button is usable again.
    view.rerender(<DRExecutionView open executionId="execution-2" onClose={() => {}} />);
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]) => String(u) === '/dr/executions/execution-2')).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId('dr-device-reissue-code')).not.toBeDisabled());
    expect(screen.queryByTestId('second-factor-stepup')).toBeNull();
  });

  it('shows no reissue or cancel button once the device has checked in', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/dr/executions/execution-2') return makeJsonResponse(makeExecution({ recoveryId: 'rec-1', recoveryStatus: 'checked_in' }));
      if (url.startsWith('/devices/options?')) return makeJsonResponse(devicesPayload);
      return makeJsonResponse({}, false, 404);
    });

    render(<DRExecutionView open executionId="execution-2" onClose={() => {}} />);

    const chip = await screen.findByTestId('dr-device-recovery-status');
    expect(chip.textContent).toContain('Checked in');
    expect(screen.queryByTestId('dr-device-reissue-code')).toBeNull();
    // checked_in is terminal on the server (BARE_METAL_RECOVERY_TERMINAL): nothing left to cancel.
    expect(screen.queryByTestId('dr-device-cancel-recovery')).toBeNull();
  });

  it('shows neither reissue nor cancel for terminal recoveries and surfaces the reason', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/dr/executions/execution-2') {
        return makeJsonResponse(makeExecution({ recoveryId: 'rec-1', recoveryStatus: 'failed', reason: 'timeout' }, 'failed'));
      }
      if (url.startsWith('/devices/options?')) return makeJsonResponse(devicesPayload);
      return makeJsonResponse({}, false, 404);
    });

    render(<DRExecutionView open executionId="execution-2" onClose={() => {}} />);

    await screen.findByTestId('dr-device-recovery-status');
    expect(screen.queryByTestId('dr-device-reissue-code')).toBeNull();
    expect(screen.queryByTestId('dr-device-cancel-recovery')).toBeNull();
    expect(screen.getByText('timeout')).toBeInTheDocument();
  });

  it('cancels a non-terminal recovery through the cancel endpoint and refreshes', async () => {
    let cancelled = false;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/dr/executions/execution-2') {
        return makeJsonResponse(makeExecution(cancelled ? { recoveryId: 'rec-1', recoveryStatus: 'failed' } : { recoveryId: 'rec-1', recoveryStatus: 'created' }));
      }
      if (url.startsWith('/devices/options?')) return makeJsonResponse(devicesPayload);
      if (url === '/backup/bmr/recoveries/rec-1/cancel' && method === 'POST') {
        cancelled = true;
        return makeJsonResponse({ id: 'rec-1', status: 'failed' });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<DRExecutionView open executionId="execution-2" onClose={() => {}} />);

    const cancelCalls = () => fetchMock.mock.calls.filter(([url]) => String(url) === '/backup/bmr/recoveries/rec-1/cancel').length;
    await screen.findByText('srv-01');
    fireEvent.click(screen.getByTestId('dr-device-cancel-recovery'));
    // It asks first, and names the device (#14917 F11).
    expect(screen.getByTestId('dr-cancel-recovery-dialog')).toHaveTextContent('srv-01');
    fireEvent.click(screen.getByRole('button', { name: 'Keep the recovery' }));
    expect(screen.queryByTestId('dr-cancel-recovery-dialog')).toBeNull();
    expect(cancelCalls()).toBe(0);

    fireEvent.click(screen.getByTestId('dr-device-cancel-recovery'));
    fireEvent.click(screen.getByTestId('dr-cancel-recovery-confirm'));
    await waitFor(() => expect(screen.queryByTestId('dr-device-cancel-recovery')).toBeNull());
    expect(screen.queryByTestId('dr-cancel-recovery-dialog')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/backup/bmr/recoveries/rec-1/cancel')).toBe(true);
  });

  it('takes back the message of a refused cancel once a later one went through', async () => {
    let refuse = true;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/dr/executions/execution-2') {
        return makeJsonResponse(makeExecution({ recoveryId: 'rec-1', recoveryStatus: refuse ? 'created' : 'failed' }));
      }
      if (url.startsWith('/devices/options?')) return makeJsonResponse(devicesPayload);
      if (url.endsWith('/cancel') && init?.method === 'POST') {
        return refuse ? makeJsonResponse({ error: 'Not now' }, false, 409) : makeJsonResponse({ id: 'rec-1', status: 'failed' });
      }
      return makeJsonResponse({}, false, 404);
    });
    render(<DRExecutionView open executionId="execution-2" onClose={() => {}} />);
    const cancel = async () => {
      fireEvent.click(await screen.findByTestId('dr-device-cancel-recovery'));
      fireEvent.click(screen.getByTestId('dr-cancel-recovery-confirm'));
    };
    await cancel();
    expect(await screen.findByText('Not now')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('dr-device-cancel-recovery')).toBeEnabled());
    refuse = false;
    await cancel();
    await waitFor(() => expect(screen.queryByTestId('dr-device-cancel-recovery')).toBeNull());
    expect(screen.queryByText('Not now')).toBeNull();
  });
});
