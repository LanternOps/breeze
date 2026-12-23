import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// Which policies the Policies tab lists: active, inactive or all of them, how
// many there are in all, and switching an inactive one on again.

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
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
vi.mock('./SoftwareInventory', () => ({ default: () => <div data-testid="inventory-tab" /> }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

import ComplianceDashboard from './ComplianceDashboard';
import SoftwarePage from './SoftwarePage';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const policy = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, mode: 'blocklist', isActive: true, enforceMode: false, orgId: 'org-1', managedByLinkId: null, ...over,
});
const ON = policy('pol-on', 'Running Policy');
const OFF = policy('pol-off', 'Stopped Policy', { isActive: false });
const OFF_ENFORCED = policy('pol-enf', 'Enforcing Policy', { isActive: false, enforceMode: true });
const OFF_MANAGED = policy('pol-man', 'Generated Policy', { isActive: false, managedByLinkId: 'link-1' });

type Page = { data: unknown[]; pagination?: { total: number; limit: number; offset: number } };
let active: Page;
let inactive: () => Response | Promise<Response>;
let patch: () => Response;
const page = (data: unknown[], total = data.length): Page => ({ data, pagination: { total, limit: 100, offset: 0 } });

beforeEach(() => {
  fetchMock.mockReset();
  showToast.mockReset();
  window.history.replaceState(null, '', '/software-policies');
  active = page([ON]);
  inactive = () => json(page([OFF, OFF_ENFORCED, OFF_MANAGED]));
  patch = () => json({ data: OFF });
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return patch();
    if (url.startsWith('/software-policies/compliance/overview')) return json({ total: 0, compliant: 0, violations: 0, unknown: 0 });
    if (url.startsWith('/software-policies/violations')) return json({ data: [] });
    if (url.startsWith('/software-policies?')) return url.includes('isActive=false') ? inactive() : json(active);
    if (url.startsWith('/edr/security-agents/coverage')) {
      return json({
        summary: [{ vendor: 'huntress', total: 1, counts: { covered: 0, gap: 1, vendor_only: 0, vendor_offline: 0, mismatched_org: 0, not_applicable: 0, pending: 0 } }],
        data: [],
        pagination: { limit: 200, offset: 0, total: 0 },
      });
    }
    return json({ data: [] });
  });
});
afterEach(() => window.history.replaceState(null, '', '/'));

const choose = async (value: string) =>
  fireEvent.change(await screen.findByTestId('software-policy-status-filter'), { target: { value } });
const patches = () => fetchMock.mock.calls
  .filter(([, init]) => init?.method === 'PATCH')
  .map(([url, init]) => [url, JSON.parse(String(init?.body))]);

describe('Policies tab: which policies are listed', () => {
  it('lists the active ones first, then the inactive ones, then all', async () => {
    render(<ComplianceDashboard />);
    expect(await screen.findByText('Running Policy')).toBeInTheDocument();
    expect(screen.queryByText('Stopped Policy')).toBeNull();

    await choose('inactive');
    expect(await screen.findByText('Stopped Policy')).toBeInTheDocument();
    expect(screen.queryByText('Running Policy')).toBeNull();
    expect(window.location.hash).toBe('#policyStatus=inactive');

    await choose('all');
    expect(await screen.findByText('Running Policy')).toBeInTheDocument();
    expect(screen.getByText('Stopped Policy')).toBeInTheDocument();
  });

  it('opens on the inactive ones from the address, and keeps the coverage choice next to it', async () => {
    window.history.replaceState(null, '', '/software-policies#policyStatus=inactive');
    render(<ComplianceDashboard />);
    expect(await screen.findByText('Stopped Policy')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('coverage-chip-gap'));
    expect(window.location.hash).toBe('#policyStatus=inactive&coverage=gap');
  });

  it('offers for an inactive policy only what works on it', async () => {
    render(<ComplianceDashboard />);
    await choose('inactive');
    const row = (await screen.findByText('Stopped Policy')).closest('tr')!;
    expect(within(row).getByTestId('policy-switch-on-pol-off')).toBeInTheDocument();
    expect(within(row).getByTitle('Edit')).toBeInTheDocument();
    expect(within(row).queryByTestId('policy-check-compliance-pol-off')).toBeNull();
    expect(within(row).queryByTestId('policy-remediate-pol-off')).toBeNull();
    expect(within(row).queryByTitle('Deactivate')).toBeNull();
    // A generated policy is switched on where it comes from.
    expect(screen.queryByTestId('policy-switch-on-pol-man')).toBeNull();
  });

  it('switches a policy on after a question, and reads the lists again', async () => {
    render(<ComplianceDashboard />);
    await choose('inactive');
    fireEvent.click(await screen.findByTestId('policy-switch-on-pol-off'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Activate Stopped Policy?');
    expect(dialog).not.toHaveTextContent(/uninstalled/);
    expect(patches()).toEqual([]);
    inactive = () => json(page([]));
    active = page([ON, { ...OFF, isActive: true }]);
    fireEvent.click(within(dialog).getByTestId('confirm-switch-on-policy'));
    await waitFor(() => expect(patches()).toEqual([['/software-policies/pol-off', { isActive: true }]]));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    expect(await screen.findByText('No inactive policies.')).toBeInTheDocument();
    await choose('active');
    expect(await screen.findByText('Stopped Policy')).toBeInTheDocument();
  });

  it('warns that an enforcing policy can change software again', async () => {
    render(<ComplianceDashboard />);
    await choose('inactive');
    fireEvent.click(await screen.findByTestId('policy-switch-on-pol-enf'));
    expect(await screen.findByRole('dialog')).toHaveTextContent(/can be uninstalled or installed automatically/);
  });

  it('says why a policy was not switched on', async () => {
    patch = () => json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    render(<ComplianceDashboard />);
    await choose('inactive');
    fireEvent.click(await screen.findByTestId('policy-switch-on-pol-off'));
    fireEvent.click(await screen.findByTestId('confirm-switch-on-policy'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'Multi-factor authentication is required',
    })));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'MFA required' }));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(screen.getByText('Stopped Policy')).toBeInTheDocument();
  });

  it('says so when the check of its devices was not scheduled', async () => {
    patch = () => json({ data: OFF, warning: 'Compliance check could not be scheduled' });
    render(<ComplianceDashboard />);
    await choose('inactive');
    fireEvent.click(await screen.findByTestId('policy-switch-on-pol-off'));
    fireEvent.click(await screen.findByTestId('confirm-switch-on-policy'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning', message: expect.stringContaining('its devices were not scheduled to be checked'),
    }));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('lists a policy once while the two lists disagree about it', async () => {
    active = page([ON, { ...OFF, isActive: true }]);
    render(<ComplianceDashboard />);
    await choose('all');
    await screen.findByText('Enforcing Policy');
    expect(screen.getAllByText('Stopped Policy')).toHaveLength(1);
    expect(screen.queryByTestId('policy-switch-on-pol-off')).toBeNull();
    expect(screen.queryByTestId('software-policy-rows-note')).toBeNull();
  });

  it('a failed read of the inactive ones is not shown as none, and can be repeated', async () => {
    const works = inactive;
    inactive = () => json({ error: 'boom' }, 500);
    render(<ComplianceDashboard />);
    await choose('inactive');
    expect(await screen.findByTestId('software-policy-inactive-error')).toBeInTheDocument();
    expect(screen.queryByText('No inactive policies.')).toBeNull();
    inactive = works;
    fireEvent.click(screen.getByTestId('software-policy-inactive-error-retry'));
    expect(await screen.findByText('Stopped Policy')).toBeInTheDocument();
  });
});

describe('Policies tab: how many there are', () => {
  it('shows the total of the server, and says when the list holds fewer', async () => {
    active = page([ON], 140);
    render(<ComplianceDashboard />);
    await screen.findByText('Running Policy');
    expect(screen.getByTestId('software-policy-count')).toHaveTextContent('140');
    expect(screen.getByTestId('software-policy-rows-note')).toHaveTextContent('Showing 1 of 140 policies');
    await choose('all');
    await screen.findByText('Stopped Policy');
    expect(screen.getByTestId('software-policy-rows-note')).toHaveTextContent('Showing 4 of 143 policies');
  });

  it('says nothing more when all of them are listed', async () => {
    render(<ComplianceDashboard />);
    await screen.findByText('Running Policy');
    expect(screen.getByTestId('software-policy-count')).toHaveTextContent(/^1$/);
    expect(screen.queryByTestId('software-policy-rows-note')).toBeNull();
  });
});

describe('Policies tab on the software page', () => {
  it('stays on the tab when a security agent state is chosen', async () => {
    window.history.replaceState(null, '', '/software-inventory#policies');
    render(<SoftwarePage />);
    fireEvent.click(await screen.findByTestId('coverage-chip-gap'));
    expect(window.location.hash).toBe('#policies&coverage=gap');
    // The address drives the tab; let the hash change arrive.
    await waitFor(() => expect(screen.getByTestId('coverage-chip-gap')).toHaveAttribute('aria-pressed', 'true'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('inventory-tab')).toBeNull();
    fireEvent.click(screen.getByTestId('coverage-chip-gap'));
    expect(window.location.hash).toBe('#policies');
  });
});
