import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AlertsPage from './AlertsPage';
import { fetchWithAuth } from '../../stores/auth';

/**
 * Losing the resolve compare-and-swap from AlertsPage's detail panel (#4094).
 *
 * The API's single-alert resolve is winner-takes-all: when another technician
 * (or the auto-resolve sweep) transitions the alert first, this request gets a
 * 409 and the server publishes nothing on its behalf. `runAction` already
 * toasts the server's reason for that before `handleResolve`'s catch even runs.
 * What the 409 branch of `useAlertActions` adds on top is: re-read the list and
 * the open panel's alert, so neither keeps offering Resolve on an alert that is
 * already finished. The panel itself stays open: a refused request leaves the
 * page as it was. A plain 500 must NOT take that extra read — the alert is not
 * actually resolved, so there is nothing to refresh.
 *
 * Reuses the mocking approach from the sibling AlertsPage.test.tsx and the
 * narrative style of AlertDetailPage.resolveConflict.test.tsx.
 */

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

// The device filter bar issues its own fetches; stub it out so the page's
// alert/device fetches are the only traffic under test.

// Pin the org-scope selector so the page doesn't try to read a real store.
// Fields beyond orgScope/currentOrgId satisfy useOrgScope() (#4147 gate): a
// non-null currentOrgId alone resolves its `status` to 'resolved' immediately.
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: {
    orgScope: string;
    currentOrgId: string | null;
    allOrgs: boolean;
    error: string | null;
    organizationsLoaded: boolean;
    organizations: unknown[];
  }) => unknown) =>
    selector({
      orgScope: 'current',
      currentOrgId: 'org-1',
      allOrgs: false,
      error: null,
      organizationsLoaded: true,
      organizations: [],
    })
}));

// AlertDetails renders this panel, which fires its own remediation-suggestions
// fetch. Stub it so that traffic doesn't have to be mocked here — the resolve
// flow doesn't depend on it (mirrors AlertDetailPage.resolveConflict.test.tsx).
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);

const ALERT_ID = '5d4c3b2a-1111-4222-8333-444455556666';

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const activeAlert = {
  id: ALERT_ID,
  title: 'High CPU on SRV-01',
  message: 'CPU above 95% for 5 minutes',
  severity: 'critical',
  status: 'active',
  deviceId: 'device-1',
  deviceName: 'SRV-01',
  triggeredAt: new Date().toISOString()
};

/** Opens the drawer from the row, presses its Resolve and confirms the question. */
async function openDetailAndSubmitResolve() {
  fireEvent.click(await screen.findByTestId(`alert-row-${ALERT_ID}`));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: /^Resolve$/i }));
  fireEvent.click(await screen.findByTestId('alert-resolve-confirm'));
  return dialog;
}

/** Mocks the list/device/resolve traffic and returns a getter for how many
 *  times the alert LIST endpoint (not the single-alert resolve POST) was hit,
 *  so tests can assert on the extra post-409 refetch precisely. */
function mockAlerts(resolveResponse: () => Promise<Response>) {
  let listCalls = 0;
  let current: Record<string, unknown> = activeAlert;
  fetchMock.mockImplementation((input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.startsWith('/alerts?') && method === 'GET') {
      listCalls += 1;
      return Promise.resolve(makeJsonResponse({ data: [activeAlert] }));
    }
    // The device filter reads the options endpoint, not the old `/devices`
    // list — a `url === '/devices'` arm never matched and left this suite
    // falling through to the 404 branch.
    if (url.startsWith('/devices/options?') && method === 'GET') {
      return Promise.resolve(makeJsonResponse({
        data: [],
        page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '2026-08-31T00:00:00.000Z' },
      }));
    }
    if (url === `/alerts/${ALERT_ID}/resolve` && method === 'POST') {
      return resolveResponse().then((response) => {
        if (response.status === 409) current = { ...activeAlert, status: 'resolved' };
        return response;
      });
    }
    if (url === `/alerts/${ALERT_ID}` && method === 'GET') {
      return Promise.resolve(makeJsonResponse({ ...current, notifications: [] }));
    }
    return Promise.resolve(makeJsonResponse({ error: 'unexpected' }, false, 404));
  });
  return () => listCalls;
}

describe('AlertsPage — resolve compare-and-swap (#4094)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('re-reads the list and the open panel, while still toasting an error, when resolve loses the race (409)', async () => {
    const getListCalls = mockAlerts(() =>
      Promise.resolve(
        makeJsonResponse({ error: 'Alert was already resolved or dismissed by another request' }, false, 409)
      )
    );

    render(<AlertsPage />);
    await openDetailAndSubmitResolve();

    // runAction toasts the server's 409 reason before handleResolve's catch even
    // runs — suppressing the stale-status banner must not become suppressing
    // this feedback. This alone doesn't need the `err.status === 409` block (it
    // would pass even if that block were deleted); it's the guard for the
    // refetch/close assertions below.
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });

    // Mutation target: without the 409 branch there is exactly ONE list call
    // (the initial mount fetch) and the panel keeps offering Resolve.
    await waitFor(() => {
      expect(getListCalls()).toBeGreaterThanOrEqual(2); // mount fetch + post-409 refetch
    });
    await waitFor(() => {
      expect(within(screen.getByRole('dialog')).queryByRole('button', { name: /^Resolve$/i })).toBeNull();
    });
    expect(within(screen.getByRole('dialog')).getByText('Resolved')).toBeInTheDocument();
  });

  it('does NOT trigger the extra read on a plain 500 (the branch keys on the 409 status, not "any error")', async () => {
    const getListCalls = mockAlerts(() => Promise.resolve(makeJsonResponse({ error: 'boom' }, false, 500)));

    render(<AlertsPage />);
    await openDetailAndSubmitResolve();

    // Still gets an error toast — runAction toasts every non-401 ActionError
    // regardless of status. What must differ from the 409 case is everything
    // after that: a 500 means the alert was NOT actually resolved, so there is
    // nothing to refresh or close for.
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
    expect(getListCalls()).toBe(1); // only the mount-time list fetch
    // The panel stays open, and so does the question with its note.
    expect(screen.getByRole('dialog', { name: /High CPU on SRV-01/ })).toBeInTheDocument();
    expect(screen.getByTestId('alert-resolve-confirm')).toBeEnabled();
  });
});

// #7215: write actions are now gated on the caller's permissions. These suites
// exercise the actions themselves, so grant everything; the role-aware
// behaviour is covered in the *.permissions.test.tsx suites.
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
