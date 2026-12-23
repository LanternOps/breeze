import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel?: (s: { user: null }) => unknown) => (sel ? sel({ user: null }) : { user: null }),
}));
vi.mock('@/lib/authScope', async () => {
  const actual = await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope');
  return { ...actual, getJwtClaims: () => ({ scope: 'organization', partnerId: null, orgId: 'org-1' }) };
});
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-1', allOrgs: false, organizations: [] };
  return { useOrgStore: (sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state) };
});
const perms = vi.hoisted(() => ({ can: (_resource: string, _action: string): boolean => true }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: perms.can }) }));

import ComplianceDashboard from './ComplianceDashboard';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const policy = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, mode: 'blocklist', isActive: true, enforceMode: false, orgId: 'org-1', managedByLinkId: null, ...over,
});
const violation = (n: number, policyId = 'pol-1', violations: unknown[] = [{ type: 'unauthorized', software: { name: `App ${n}` } }]) => ({
  device: { id: `d${n}`, hostname: `host-${n}` },
  compliance: { policyId, violations, lastChecked: '2026-10-22T10:00:00Z' },
});

let stored: unknown[];
let overview: { total: number; compliant: number; violations: number; unknown: number };
let active: { data: unknown[]; pagination: { total: number } };
let inactive: () => Response;
let violationsAnswer: (limit: number) => Response | Promise<Response>;

beforeEach(() => {
  fetchMock.mockReset();
  perms.can = () => true;
  window.history.replaceState(null, '', '/software-policies');
  stored = Array.from({ length: 3 }, (_, i) => violation(i));
  overview = { total: 9, compliant: 6, violations: 3, unknown: 0 };
  active = { data: [policy('pol-1', 'No Games')], pagination: { total: 1 } };
  inactive = () => json({ data: [policy('pol-off', 'Stopped Policy', { isActive: false })], pagination: { total: 1 } });
  violationsAnswer = (limit) => json({ data: stored.slice(0, limit), total: Math.min(limit, stored.length) });
  fetchMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/software-policies/compliance/overview')) return json(overview);
    if (url.startsWith('/software-policies/violations')) return violationsAnswer(Number(new URLSearchParams(url.split('?')[1]).get('limit')));
    // As the route: without `isActive` it lists the active ones only.
    if (url.startsWith('/software-policies?')) {
      if (url.includes('isActive=false')) return inactive();
      const limit = Number(new URLSearchParams(url.split('?')[1]).get('limit'));
      return json({ ...active, data: active.data.slice(0, limit) });
    }
    if (url === '/software-policies/pol-1') return json({ data: policy('pol-1', 'No Games') });
    return json({ data: [] });
  });
});

const urls = (part: string) => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes(part));
const rows = () => screen.queryAllByTestId(/^violation-row-/);
const note = () => screen.getByTestId('violations-note');

describe('Recent violations: how many are shown (#14905)', () => {
  it('says that all are shown when the server had no more', async () => {
    render(<ComplianceDashboard />);
    expect(await screen.findByTestId('violations-note')).toHaveTextContent('All entries are shown: 3.');
    expect(screen.queryByTestId('violations-load-more')).toBeNull();
  });

  it('loads more up to the limit of the server, and says when it is reached', async () => {
    stored = Array.from({ length: 700 }, (_, i) => violation(i));
    render(<ComplianceDashboard />);
    expect(await screen.findByTestId('violations-note')).toHaveTextContent('The newest entries are shown: 25. There can be more.');
    for (const shown of [100, 250, 500]) {
      fireEvent.click(screen.getByTestId('violations-load-more'));
      await waitFor(() => expect(note()).toHaveTextContent(`The newest entries are shown: ${shown}.`));
    }
    expect(note()).toHaveTextContent('This list cannot show more than that.');
    expect(screen.queryByTestId('violations-load-more')).toBeNull();
    expect(urls('/violations').map((url) => url.split('?')[1])).toEqual(['limit=25', 'limit=100', 'limit=250', 'limit=500']);
  });

  it('keeps the rows when loading more fails, and tries again', async () => {
    stored = Array.from({ length: 40 }, (_, i) => violation(i));
    const answer = violationsAnswer;
    render(<ComplianceDashboard />);
    await waitFor(() => expect(rows()).toHaveLength(25));
    violationsAnswer = () => json({}, 500);
    fireEvent.click(screen.getByTestId('violations-load-more'));
    const retry = await screen.findByTestId('violations-error-retry');
    expect(rows()).toHaveLength(25);
    violationsAnswer = answer;
    fireEvent.click(retry);
    await waitFor(() => expect(rows()).toHaveLength(40));
    expect(screen.queryByTestId('violations-error')).toBeNull();
  });

  it('shows a failed first read as an error, not as "no violations", and keeps the rest of the page', async () => {
    violationsAnswer = () => json({}, 500);
    render(<ComplianceDashboard />);
    expect(await screen.findByTestId('violations-error')).toBeInTheDocument();
    expect(screen.queryByText('No current software violations.')).toBeNull();
    expect(screen.getByTestId('software-policy-count')).toHaveTextContent('1');
  });

  it('reads as many again on Refresh, and an older answer does not replace a newer one', async () => {
    stored = Array.from({ length: 40 }, (_, i) => violation(i));
    const answer = violationsAnswer;
    render(<ComplianceDashboard />);
    await waitFor(() => expect(rows()).toHaveLength(25));
    let late!: (response: Response) => void;
    violationsAnswer = () => new Promise((resolve) => { late = resolve; });
    fireEvent.click(screen.getByTestId('violations-load-more'));
    await waitFor(() => expect(late).toBeDefined());
    violationsAnswer = answer;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(rows()).toHaveLength(40));
    late(json({ data: [violation(99)] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rows()).toHaveLength(40);
  });
});

describe('Recent violations: the policy and the applications of a row', () => {
  it('names both, and opens the policy of the row', async () => {
    stored = [violation(1, 'pol-1', [
      { type: 'unauthorized', software: { name: 'Steam' } },
      { type: 'missing', rule: { name: 'Backup Agent', catalogId: 'c1' } },
      { type: 'unauthorized', software: { name: 'Steam' } },
    ])];
    render(<ComplianceDashboard />);
    const row = await screen.findByTestId('violation-row-pol-1-d1');
    expect(within(row).getByTestId('violation-applications')).toHaveTextContent('Applications: Steam, Backup Agent');
    fireEvent.click(within(row).getByRole('button', { name: 'No Games' }));
    expect(await screen.findByText('Edit Software Policy')).toBeInTheDocument();
    expect(urls('limit=200&isActive')).toEqual([]);
  });

  it('gives the name without a button to a person who may not open policies', async () => {
    perms.can = () => false;
    render(<ComplianceDashboard />);
    const row = await screen.findByTestId('violation-row-pol-1-d1');
    expect(row).toHaveTextContent('No Games');
    expect(within(row).queryByRole('button', { name: 'No Games' })).toBeNull();
  });

  it('reads the policies once for the names it does not have, and says when one cannot be shown', async () => {
    stored = [violation(1, 'pol-off'), violation(2, 'pol-off'), violation(3, 'pol-gone')];
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByTestId('violation-row-pol-off-d1')).toHaveTextContent('Stopped Policy'));
    expect(screen.getByTestId('violation-row-pol-gone-d3')).toHaveTextContent('This policy cannot be shown.');
    expect(urls('limit=200&isActive')).toEqual(['/software-policies?limit=200&isActive=false']);
  });

  it('finds the name of an active policy that the table does not reach', async () => {
    active = { data: Array.from({ length: 130 }, (_, i) => policy(`pol-${i}`, `Policy ${i}`)), pagination: { total: 130 } };
    stored = [violation(1, 'pol-120')];
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByTestId('violation-row-pol-120-d1')).toHaveTextContent('Policy 120'));
  });

  it('says that the names could not be read, not that the policy cannot be shown, and reads them again', async () => {
    stored = [violation(1, 'pol-off')];
    const answer = inactive;
    inactive = () => json({}, 500);
    render(<ComplianceDashboard />);
    const retry = await screen.findByTestId('violation-policies-error-retry');
    expect(screen.queryByText('This policy cannot be shown.')).toBeNull();
    inactive = answer;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId('violation-row-pol-off-d1')).toHaveTextContent('Stopped Policy'));
  });

  it('shows the first applications of a long list, and all of them on request', async () => {
    stored = [violation(1, 'pol-1', Array.from({ length: 9 }, (_, i) => ({ type: 'unauthorized', software: { name: `App ${i}` } })))];
    render(<ComplianceDashboard />);
    const row = await screen.findByTestId('violation-row-pol-1-d1');
    expect(row).not.toHaveTextContent('App 8');
    fireEvent.click(within(row).getByRole('button', { name: 'Show all applications: 9' }));
    expect(row).toHaveTextContent('App 8');
  });
});

describe('The four numbers', () => {
  const target = (id: string) => screen.getByTestId(id);

  it('opens the lists that show exactly the number, and leaves the others text', async () => {
    window.history.replaceState(null, '', '/software-policies#policyStatus=inactive');
    render(<ComplianceDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show the devices with violations: 3' }));
    expect(target('recent-violations')).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Show the active policies: 1' }));
    expect(target('policy-definitions')).toHaveFocus();
    expect(target('software-policy-status-filter')).toHaveValue('active');
    expect(window.location.hash).toBe('');
    expect(target('software-devices-checked')).toHaveTextContent('9');
    expect(within(target('software-devices-checked')).queryByRole('button')).toBeNull();
    expect(within(target('software-devices-compliant')).queryByRole('button')).toBeNull();
  });

  it('leaves a number text while its list shows only a part, or other devices', async () => {
    stored = Array.from({ length: 30 }, (_, i) => violation(i));
    overview = { ...overview, violations: 30 };
    active = { ...active, pagination: { total: 120 } };
    render(<ComplianceDashboard />);
    await waitFor(() => expect(rows()).toHaveLength(25));
    expect(screen.queryByRole('button', { name: /Show the devices with violations/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Show the active policies/ })).toBeNull();
    fireEvent.click(screen.getByTestId('violations-load-more'));
    expect(await screen.findByRole('button', { name: 'Show the devices with violations: 30' })).toBeInTheDocument();
  });
});
