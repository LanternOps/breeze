import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '../../lib/i18n';
import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Losing the resolve compare-and-swap is a 409, not a broken page (#4094).
 *
 * The API's single-alert resolve is now winner-takes-all: when another technician
 * (or the auto-resolve sweep) transitions the alert first, this request gets a 409
 * and the server publishes nothing on its behalf. `runAction` already toasts the
 * server's reason for that. What must NOT happen is the page additionally latching
 * its persistent red error banner — the alert IS resolved, so framing the race as a
 * page failure is wrong, and it leaves the header showing a stale open status until
 * the user reloads by hand.
 */
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));

const fetchWithAuth = vi.fn();
const showToast = vi.fn();

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, showToast: (...args: unknown[]) => showToast(...args) };
});

import AlertDetailPage from './AlertDetailPage';
import { recordAction } from './alertRecordActions.testHost';

const ALERT_ID = 'a-cas-1';

const openAlert = {
  id: ALERT_ID,
  title: 'CPU high',
  message: 'CPU over 90%',
  severity: 'critical',
  status: 'active',
  deviceId: 'd-1',
  deviceName: 'web-01',
  triggeredAt: '2026-08-24T16:00:00Z',
};

const resolvedAlert = { ...openAlert, status: 'resolved', resolvedAt: '2026-08-24T18:00:00Z' };

/**
 * First GET returns the alert as open (so the Resolve button renders); the POST
 * answers 409; the GET that follows returns it resolved — exactly the sequence a
 * technician sees when someone beats them to it.
 */
function mockRaceLostThenRefetch() {
  let alertReads = 0;
  fetchWithAuth.mockImplementation((url: string, init?: { method?: string }) => {
    if (url.endsWith('/tickets') || url.endsWith('/external-tickets')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data: [] }) });
    }
    if (init?.method === 'POST' && url.endsWith('/resolve')) {
      return Promise.resolve({
        ok: false,
        status: 409,
        json: () => Promise.resolve({ error: 'Alert was already resolved or dismissed by another request' }),
      });
    }
    alertReads += 1;
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(alertReads === 1 ? openAlert : resolvedAlert),
    });
  });
}

/**
 * The POST answers a plain 500 — the resolve genuinely failed server-side, the
 * alert is still open, and there is nothing fresher to fetch.
 */
function mockPlainServerError() {
  fetchWithAuth.mockImplementation((url: string, init?: { method?: string }) => {
    if (url.endsWith('/tickets') || url.endsWith('/external-tickets')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data: [] }) });
    }
    if (init?.method === 'POST' && url.endsWith('/resolve')) {
      return Promise.resolve({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ error: 'resolve blew up server-side' }),
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(openAlert) });
  });
}

const countAlertReads = () =>
  fetchWithAuth.mock.calls.filter(
    ([url, init]) => typeof url === 'string' && url.includes(ALERT_ID)
      && !url.endsWith('/tickets') && !url.endsWith('/external-tickets') && !url.endsWith('/correlations') && (init as { method?: string } | undefined)?.method !== 'POST'
  ).length;

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
});

describe('AlertDetailPage — losing the resolve race', () => {
  it('re-fetches the alert instead of latching the error banner', async () => {
    mockRaceLostThenRefetch();
    render(<AlertDetailPage alertId={ALERT_ID} />);

    await screen.findByRole('heading', { name: 'CPU high' });
    const resolveButton = recordAction('Resolve')!;
    await userEvent.click(resolveButton);
    await userEvent.click(await screen.findByTestId('alert-resolve-confirm'));

    await waitFor(() => {
      // Two reads: the mount read plus the post-409 refresh. Only one would mean
      // the page kept rendering a status the server no longer agrees with.
      expect(countAlertReads()).toBeGreaterThanOrEqual(2);
    });

    // The banner text is the raw thrown message; asserting on the server sentence
    // covers both the `setError(err.message)` path and any re-wording of it.
    await waitFor(() => {
      expect(screen.queryByText(/already resolved or dismissed/i)).toBeNull();
    });
  });

  it('surfaces the failure to the user rather than swallowing it', async () => {
    mockRaceLostThenRefetch();
    render(<AlertDetailPage alertId={ALERT_ID} />);

    await screen.findByRole('heading', { name: 'CPU high' });
    await userEvent.click(recordAction('Resolve')!);
    await userEvent.click(await screen.findByTestId('alert-resolve-confirm'));

    // Suppressing the banner must not become suppressing the FEEDBACK — a resolve
    // that silently does nothing is the failure mode `runAction` exists to prevent.
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error' })
      );
    });
  });

  it('a plain 500 does NOT take the refetch path — the branch keys on the 409 status, not "any error"', async () => {
    mockPlainServerError();
    render(<AlertDetailPage alertId={ALERT_ID} />);

    await screen.findByRole('heading', { name: 'CPU high' });
    await userEvent.click(recordAction('Resolve')!);
    await userEvent.click(await screen.findByTestId('alert-resolve-confirm'));

    // The toast is the answer (#14905); the record stays, still open and actionable.
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'resolve blew up server-side' }),
    ));
    expect(screen.getByRole('heading', { name: 'CPU high' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('alert-resolve-confirm')).toBeEnabled());

    // ...and there is nothing fresher to fetch: exactly the mount-time read.
    expect(countAlertReads()).toBe(1);
  });
});

// #7215: write actions are now gated on the caller's permissions. These suites
// exercise the actions themselves, so grant everything; the role-aware
// behaviour is covered in the *.permissions.test.tsx suites.
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));

describe('AlertDetailPage — resolve request body (#9622)', () => {
  it('POSTs a JSON body so the API validator does not 400 on an empty body', async () => {
    mockRaceLostThenRefetch();
    render(<AlertDetailPage alertId={ALERT_ID} />);

    await screen.findByRole('heading', { name: 'CPU high' });
    await userEvent.click(recordAction('Resolve')!);
    await userEvent.click(await screen.findByTestId('alert-resolve-confirm'));

    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(
        ([url, init]) => typeof url === 'string' && url.endsWith('/resolve')
          && (init as { method?: string } | undefined)?.method === 'POST'
      );
      expect(call).toBeDefined();
      const body = (call![1] as { body?: unknown }).body;
      expect(typeof body).toBe('string');
      expect(JSON.parse(body as string)).toEqual({ note: '' });
    });
  });
});
