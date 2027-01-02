import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '../../lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));

const fetchWithAuth = vi.fn();
const showToast = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  showToast: (...args: unknown[]) => showToast(...args),
}));

import AlertDetailPage from './AlertDetailPage';
import { recordAction } from './alertRecordActions.testHost';

const ALERT = {
  id: 'a-1', title: 'CPU high', message: 'CPU over 90%', severity: 'critical', status: 'active',
  deviceId: 'd-1', deviceName: 'web-01', orgId: 'org-1', triggeredAt: '2026-08-24T16:00:00Z',
};
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });

/** `reads` answers each read of the alert in turn; the last one repeats. */
function install(reads: Array<() => unknown>, action: () => unknown) {
  let read = 0;
  fetchWithAuth.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (init?.method === 'POST') return action();
    if (url !== '/alerts/a-1') return json({ data: [] });
    return reads[Math.min(read++, reads.length - 1)]();
  });
}
const click = async (name: string) => {
  await screen.findByRole('heading', { name: 'CPU high' });
  await userEvent.click(recordAction(name)!);
};
const record = () => screen.queryByRole('heading', { name: 'CPU high' });

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
});

describe('AlertDetailPage: a refused action keeps the alert (#14905)', () => {
  it.each([
    ['Acknowledge', 403], ['Acknowledge', 500], ['Acknowledge', 409],
    ['Resolve', 403], ['Resolve', 500], ['Resolve', 409],
  ])('%s refused with %i: the record stays and the toast answers', async (name, status) => {
    install([() => json(ALERT)], () => json({ error: 'Refused by the server' }, status));
    render(<AlertDetailPage alertId="a-1" />);
    await click(name);
    if (name === 'Resolve') fireEvent.click(await screen.findByTestId('alert-resolve-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'Refused by the server' }),
    ));
    await waitFor(() => expect(recordAction(name)).toBeInTheDocument());
    expect(recordAction(name)).not.toHaveAttribute('aria-disabled', 'true');
    expect(record()).toBeInTheDocument();
    expect(screen.queryByText('Refused by the server')).toBeNull();
  });

  it('reads the alert again after a 409 on Acknowledge, so the status shown is the current one', async () => {
    install([() => json(ALERT), () => json({ ...ALERT, status: 'acknowledged' })], () => json({ error: 'Changed' }, 409));
    render(<AlertDetailPage alertId="a-1" />);
    await click('Acknowledge');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull());
    expect(record()).toBeInTheDocument();
  });

  it('keeps the record when the request never reached the server', async () => {
    install([() => json(ALERT)], () => { throw new TypeError('offline'); });
    render(<AlertDetailPage alertId="a-1" />);
    await click('Acknowledge');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(record()).toBeInTheDocument();
  });

  it('shows the error card when the alert itself cannot be read', async () => {
    install([() => json({}, 500)], () => json({}));
    render(<AlertDetailPage alertId="a-1" />);
    expect(await screen.findByText("Couldn't load this alert")).toBeInTheDocument();
    expect(record()).toBeNull();
  });

  it('a failed refresh after an action keeps the record, says it may be old, and offers Retry', async () => {
    install(
      [() => json(ALERT), () => json({}, 500), () => json({ ...ALERT, status: 'acknowledged' })],
      () => json({ success: true }),
    );
    render(<AlertDetailPage alertId="a-1" />);
    await click('Acknowledge');
    const notice = await screen.findByTestId('alert-detail-refresh-failed');
    expect(notice.parentElement).toHaveAttribute('role', 'status');
    expect(record()).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('alert-detail-refresh-retry'));
    await waitFor(() => expect(screen.queryByTestId('alert-detail-refresh-failed')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
    expect(record()).toBeInTheDocument();
  });
});
