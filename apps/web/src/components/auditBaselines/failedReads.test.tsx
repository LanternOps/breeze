import { fireEvent, render, waitFor } from '@testing-library/react';
import { screen } from './desktopTestUtils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (state: { currentOrgId: string; organizations: never[] }) => unknown) =>
    selector({ currentOrgId: 'org-1', organizations: [] }),
}));

import { fetchWithAuth } from '../../stores/auth';
import AuditBaselinesPage from './AuditBaselinesPage';
import BaselineApplyTab from './BaselineApplyTab';
import BaselineList from './BaselineList';

const fetchMock = vi.mocked(fetchWithAuth);
const res = (body: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

const REQUESTS = '/audit-baselines/apply-requests?';
const request = {
  id: 'approval-1', orgId: 'org-1', baselineId: 'baseline-1', baselineName: 'Windows audit', requestedBy: 'user-2', approvedBy: null,
  status: 'pending', requestPayload: { deviceIds: ['device-1'] }, expiresAt: '2099-01-01T00:00:00.000Z', approvedAt: null, consumedAt: null,
  createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z', baselineMatch: 'matches',
};
const EMPTY = 'No approval requests';

function serveRequests(answer: () => Promise<Response>) {
  fetchMock.mockImplementation((url) => (String(url).startsWith(REQUESTS) ? answer() : Promise.resolve(res({ data: [] }))));
}

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/audit-baselines');
});

describe('apply requests that could not be read', () => {
  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a server fault', () => Promise.resolve(res({ error: 'boom' }, 500))],
    ['an answer without a list', () => Promise.resolve(res({}))],
  ])('%s stands in place of the list, with a Retry that reads it again', async (_name, failure) => {
    let answer: () => Promise<Response> = failure;
    serveRequests(() => answer());
    render(<BaselineApplyTab mode="approvals-only" />);
    expect(await screen.findByTestId('baseline-approvals-failed')).toBeInTheDocument();
    expect(screen.queryByText(EMPTY)).toBeNull();
    answer = () => Promise.resolve(res({ data: [request] }));
    fireEvent.click(screen.getByTestId('baseline-approvals-failed-retry'));
    expect(await screen.findByText('Windows audit')).toBeInTheDocument();
    expect(screen.queryByTestId('baseline-approvals-failed')).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith(REQUESTS))).toHaveLength(2);
  });

  it('a refusal says that access is missing, without Retry', async () => {
    serveRequests(() => Promise.resolve(res({ error: 'Permission denied' }, 403)));
    render(<BaselineApplyTab mode="approvals-only" />);
    expect(await screen.findByTestId('baseline-approvals-failed')).toHaveTextContent(/access|permission/i);
    expect(screen.queryByTestId('baseline-approvals-failed-retry')).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it('keeps the reason a decision was refused when the list is read again', async () => {
    fetchMock.mockImplementation((url) =>
      String(url).includes('/decision') ? Promise.resolve(res({ error: 'Already decided' }, 409)) : Promise.resolve(res({ data: [request] })));
    render(<BaselineApplyTab mode="approvals-only" />);
    fireEvent.click(await screen.findByRole('button', { name: /approve/i }));
    expect(await screen.findByText('Already decided')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith(REQUESTS))).toHaveLength(2));
    expect(await screen.findByText('Windows audit')).toBeInTheDocument();
    expect(screen.getByText('Already decided')).toBeInTheDocument();
  });

  it('no requests still reads as no requests', async () => {
    serveRequests(() => Promise.resolve(res({ data: [] })));
    render(<BaselineApplyTab mode="approvals-only" />);
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
  });
});

describe('the next step where there is nothing yet', () => {
  it('the dashboard leads to the baselines', async () => {
    fetchMock.mockImplementation((url) => Promise.resolve(
      String(url).startsWith('/audit-baselines/compliance')
        ? res({ totalDevices: 0, compliant: 0, nonCompliant: 0, averageScore: 0, baselines: [] })
        : res({ data: [], canManage: true })));
    render(<AuditBaselinesPage />);
    expect(await screen.findByTestId('audit-baselines-dashboard-empty')).toHaveTextContent('No compliance data yet');
    expect(screen.getByTestId('audit-baselines-open-list')).toHaveAttribute('href', '#baselines');
    fireEvent.click(screen.getByTestId('audit-baselines-open-list'));
    expect(await screen.findByTestId('audit-baselines-empty')).toBeInTheDocument();
  });

  it('the list offers one button that opens the form', async () => {
    fetchMock.mockResolvedValue(res({ data: [], canManage: true }));
    render(<BaselineList />);
    await screen.findByTestId('audit-baselines-empty');
    fireEvent.click(screen.getByRole('button', { name: 'New Baseline' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('offers no button to a reader', async () => {
    fetchMock.mockResolvedValue(res({ data: [], canManage: false }));
    render(<BaselineList />);
    await screen.findByTestId('audit-baselines-empty');
    expect(screen.queryByRole('button', { name: 'New Baseline' })).toBeNull();
  });
});

describe.each([
  ['the baselines', '/audit-baselines?', 'audit-baselines-failed', 'audit-baselines-empty', '#baselines', { data: [], canManage: true }],
  ['the compliance summary', '/audit-baselines/compliance?', 'audit-baselines-compliance-error', 'audit-baselines-dashboard-empty', '', { totalDevices: 0 }],
])('%s that could not be read', (_what, url, failed, empty, hash, good) => {
  const serve = (answer: () => Promise<Response>) => fetchMock.mockImplementation((asked) => (
    String(asked).startsWith(url) ? answer() : Promise.resolve(res({ data: [], totalDevices: 0 }))
  ));
  beforeEach(() => { window.history.replaceState(null, '', `/audit-baselines${hash}`); });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a server fault', () => Promise.resolve(res({}, 500))],
    ['an answer without the data', () => Promise.resolve(res({}))],
  ])('%s is an error with a Retry that reads again, not "nothing yet"', async (_name, failure) => {
    serve(failure);
    render(<AuditBaselinesPage />);
    expect(await screen.findByTestId(failed)).toBeInTheDocument();
    expect(screen.queryByTestId(empty)).toBeNull();
    serve(() => Promise.resolve(res(good)));
    fireEvent.click(screen.getByTestId(`${failed}-retry`));
    expect(await screen.findByTestId(empty)).toBeInTheDocument();
    expect(screen.queryByTestId(failed)).toBeNull();
  });

  it('a refusal says that access is missing, without Retry', async () => {
    serve(() => Promise.resolve(res({}, 403)));
    render(<AuditBaselinesPage />);
    const denied = failed.replace('compliance-error', 'compliance-denied');
    expect(await screen.findByTestId(denied)).toHaveTextContent(/access/i);
    expect(screen.queryByTestId(`${failed}-retry`)).toBeNull();
    expect(screen.queryByTestId(empty)).toBeNull();
  });
});

describe('the baselines after a change', () => {
  const row = { id: 'bl-1', orgId: 'org-1', name: 'Windows CIS', osType: 'windows', profile: 'cis_l1', settings: {}, isActive: true, createdBy: null, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z' };
  let list: () => Promise<Response>;
  async function toggle(after: () => Promise<Response>) {
    list = () => Promise.resolve(res({ data: [row], canManage: true }));
    fetchMock.mockImplementation((_url, init) => (init?.method === 'POST' ? Promise.resolve(res({})) : list()));
    render(<BaselineList />);
    const button = await screen.findByRole('button', { name: 'Active' });
    list = after;
    fireEvent.click(button);
  }

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a server fault', () => Promise.resolve(res({}, 500))],
  ])('%s keeps the rows under a notice, whose Retry reads again', async (_name, fault) => {
    await toggle(fault);
    expect(await screen.findByTestId('audit-baselines-stale')).toBeInTheDocument();
    expect(screen.getByText('Windows CIS')).toBeInTheDocument();
    expect(screen.queryByTestId('audit-baselines-failed')).toBeNull();
    list = () => Promise.resolve(res({ data: [{ ...row, isActive: false }], canManage: true }));
    fireEvent.click(screen.getByTestId('audit-baselines-stale-retry'));
    expect(await screen.findByRole('button', { name: 'Inactive' })).toBeInTheDocument();
    expect(screen.queryByTestId('audit-baselines-stale')).toBeNull();
  });

  it('a refusal takes the rows away', async () => {
    await toggle(() => Promise.resolve(res({}, 403)));
    expect(await screen.findByTestId('audit-baselines-failed')).toHaveTextContent(/access/i);
    expect(screen.queryByText('Windows CIS')).toBeNull();
  });
});
