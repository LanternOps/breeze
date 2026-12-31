import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SitePoliciesTab from './SitePoliciesTab';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { showToast } from '@/components/shared/Toast';

const granted = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));
vi.mock('@/stores/auth', async (orig) => ({ ...(await orig<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_ID = '11111111-2222-4333-8444-555566667777';
const site = { id: SITE_ID, orgId: ORG_ID, name: 'Main Office' };
const ASSIGNMENT = {
  assignment: { id: 'as-1', configPolicyId: 'pol-1', level: 'site', targetId: SITE_ID, priority: 3 },
  policyName: 'Baseline',
  policyStatus: 'active',
  policyOrgId: ORG_ID,
};
const json = (status: number, body: unknown): Response =>
  ({ ok: status < 300, status, json: async () => body }) as Response;

const APPLIED = {
  siteId: SITE_ID,
  deviceCount: 4,
  rows: [{
    assignmentId: 'as-9', policy: { id: 'pol-9', name: 'From above' }, level: 'partner', group: null,
    roleFilter: null, osFilter: null, matchingDevices: 4, features: ['patch'],
  }],
};

function route(opts: { assignments?: Response; mutation?: Response; applied?: Response } = {}) {
  fetchMock.mockImplementation(async (url, init) => {
    const u = String(url);
    if (u.endsWith('/applied-policies')) return opts.applied ?? json(200, { ...APPLIED, rows: [] });
    if (u.includes('assignments/target')) return opts.assignments ?? json(200, { data: [ASSIGNMENT] });
    if (init?.method === 'POST' || init?.method === 'DELETE') return opts.mutation ?? json(200, { success: true });
    return json(200, { data: [{ id: 'pol-2', name: 'Extra', status: 'active' }] });
  });
}

describe('SitePoliciesTab', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.mocked(showToast).mockReset();
    granted.clear();
    useOrgStore.setState({ organizations: [{ id: ORG_ID, name: 'Acme Corp' }] as never, organizationsLoaded: true });
  });

  it('heading reads Assigned at this site', async () => {
    route();
    render(<SitePoliciesTab site={site} />);
    expect(await screen.findByRole('heading', { name: 'Assigned at this site' })).toBeInTheDocument();
  });

  it('rows render through ObjectList without row selection; each name links to the policy', async () => {
    route();
    render(<SitePoliciesTab site={site} />);
    const link = (await screen.findAllByTestId('policy-record-link'))[0]!;
    expect(link).toHaveAttribute('href', '/configuration-policies/pol-1');
    expect(link).toHaveTextContent('Baseline');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(document.querySelector('table')).not.toBeNull();
  });

  it('a failed assignment read says so with its own Retry, and the assign form stays', async () => {
    granted.add('devices:write');
    route({ assignments: json(500, {}) });
    render(<SitePoliciesTab site={site} />);
    expect(await screen.findByTestId('site-policies-load-error')).toBeInTheDocument();
    expect(screen.getByTestId('site-policy-assign')).toBeInTheDocument();
    expect(screen.queryByText('No configuration policies assigned to this site yet.')).toBeNull();
    route();
    fireEvent.click(screen.getByTestId('site-policies-load-retry'));
    await waitFor(() => expect(screen.queryByTestId('site-policies-load-error')).toBeNull());
    expect((await screen.findAllByText('Baseline')).length).toBeGreaterThan(0);
  });

  it('a failed read of the second list leaves the first list, its Remove and the assign form usable', async () => {
    granted.add('devices:write');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    route({ applied: json(500, {}) });
    render(<SitePoliciesTab site={site} />);
    expect(await screen.findByTestId('site-applied-policies-state-error')).toBeInTheDocument();
    expect((await screen.findAllByText('Baseline')).length).toBeGreaterThan(0);
    expect(document.querySelector('[data-testid*="-menu-"]')).not.toBeNull();
    expect(screen.getByTestId('site-policy-assign')).toBeInTheDocument();
    expect(screen.queryByTestId('site-policies-load-error')).toBeNull();
  });

  it('a failed read of the first list leaves the second one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    route({ assignments: json(500, {}), applied: json(200, APPLIED) });
    render(<SitePoliciesTab site={site} />);
    expect(await screen.findByTestId('site-policies-load-error')).toBeInTheDocument();
    expect((await screen.findAllByText('From above')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('site-applied-policies-state-error')).toBeNull();
  });

  it('only the first list has row actions', async () => {
    granted.add('devices:write');
    route({ assignments: json(200, { data: [] }), applied: json(200, APPLIED) });
    render(<SitePoliciesTab site={site} />);
    await screen.findAllByText('From above');
    expect(document.querySelector('[data-testid*="-menu-"]')).toBeNull();
  });

  it('Assign and Remove show only with devices:write', async () => {
    route();
    const { unmount } = render(<SitePoliciesTab site={site} />);
    await screen.findAllByText('Baseline');
    expect(screen.queryByTestId('site-policy-assign')).toBeNull();
    expect(screen.queryByTestId('site-policy-select')).toBeNull();
    expect(document.querySelector('[data-testid*="-menu-"]')).toBeNull();
    unmount();

    granted.add('devices:write');
    render(<SitePoliciesTab site={site} />);
    await screen.findAllByText('Baseline');
    expect(screen.getByTestId('site-policy-assign')).toBeInTheDocument();
    expect(document.querySelector('[data-testid*="-menu-"]')).not.toBeNull();
  });

  it('the policy picker request carries orgIdOverride = site.orgId', async () => {
    route();
    render(<SitePoliciesTab site={site} />);
    await screen.findAllByText('Baseline');
    const call = fetchMock.mock.calls.find(([u]) => String(u).startsWith('/configuration-policies?'));
    expect(call?.[1]).toEqual(expect.objectContaining({ orgIdOverride: ORG_ID }));
  });

  it('offers every active policy, not only the first page', async () => {
    granted.add('devices:write');
    const all = Array.from({ length: 130 }, (_, i) => ({ id: `p-${i}`, name: `Policy ${i}`, status: 'active' }));
    route();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      const u = new URL(String(url), 'http://x');
      if (u.pathname !== '/configuration-policies') return base(url, init);
      const limit = Math.min(Number(u.searchParams.get('limit') ?? 25), 100);
      const page = Number(u.searchParams.get('page') ?? 1);
      return json(200, { data: all.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: all.length } });
    });
    render(<SitePoliciesTab site={site} />);
    const select = await screen.findByTestId('site-policy-select');
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(131));
    expect(within(select).getByRole('option', { name: 'Policy 129' })).toBeInTheDocument();
    for (const [url, init] of fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/configuration-policies?'))) {
      expect(String(url)).toContain('status=active');
      expect(init).toEqual(expect.objectContaining({ orgIdOverride: ORG_ID }));
    }
  });

  it.each([
    ['answers 500', async () => json(500, {})],
    ['gets no answer', async () => { throw new TypeError('Failed to fetch'); }],
    ['is not a list', async () => json(200, { oops: true })],
  ])('says when the policies cannot be read (%s), with Retry', async (_name, failure) => {
    granted.add('devices:write');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    route();
    const base = fetchMock.getMockImplementation()!;
    let up = false;
    fetchMock.mockImplementation(async (url, init) =>
      !up && String(url).startsWith('/configuration-policies?') ? (failure as () => Promise<Response>)() : base(url, init));
    render(<SitePoliciesTab site={site} />);
    expect(await screen.findByTestId('site-policy-choices-error')).toHaveTextContent('The policies to choose from could not be loaded');
    expect(screen.queryByTestId('site-policy-select')).toBeNull();
    up = true;
    fireEvent.click(screen.getByTestId('site-policy-choices-error-retry'));
    expect(await screen.findByRole('option', { name: 'Extra' })).toBeInTheDocument();
  });

  it('Remove asks first, then DELETEs the assignment', async () => {
    granted.add('devices:write');
    route();
    render(<SitePoliciesTab site={site} />);
    await screen.findAllByText('Baseline');
    fireEvent.click(document.querySelector('[data-testid*="-menu-"]') as HTMLElement);
    fireEvent.click(await screen.findByTestId(/-action-remove-/));
    const confirm = await screen.findByTestId('site-policy-remove-confirm');
    expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'DELETE')).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/configuration-policies/pol-1/assignments/as-1', expect.objectContaining({ method: 'DELETE' })),
    );
  });

  it('says which policy was assigned and which was removed', async () => {
    granted.add('devices:write');
    route();
    render(<SitePoliciesTab site={site} />);
    await screen.findAllByText('Baseline');
    fireEvent.change(await screen.findByTestId('site-policy-select'), { target: { value: 'pol-2' } });
    fireEvent.click(screen.getByTestId('site-policy-assign'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '“Extra” is assigned to this site.' }));
    fireEvent.click(document.querySelector('[data-testid*="-menu-"]') as HTMLElement);
    fireEvent.click(await screen.findByTestId(/-action-remove-/));
    fireEvent.click(await screen.findByTestId('site-policy-remove-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '“Baseline” is no longer assigned to this site.' }));
  });

  it('says what the number in Priority does', async () => {
    granted.add('devices:write');
    route();
    render(<SitePoliciesTab site={site} />);
    expect(await screen.findByLabelText('Priority')).toHaveAccessibleDescription('At the same level, the lower number wins.');
  });

  it('an MFA or ownership refusal on Assign surfaces through runAction', async () => {
    granted.add('devices:write');
    route({ mutation: json(403, { error: 'MFA required' }) });
    render(<SitePoliciesTab site={site} />);
    await screen.findAllByText('Baseline');
    fireEvent.change(await screen.findByTestId('site-policy-select'), { target: { value: 'pol-2' } });
    await waitFor(() => expect(screen.getByTestId('site-policy-assign')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('site-policy-assign'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  });

  it('"All policies for <organization>" links to the organization\'s policies', async () => {
    route();
    render(<SitePoliciesTab site={site} />);
    await screen.findAllByText('Baseline');
    const link = screen.getByTestId('site-policies-org-link');
    expect(link).toHaveTextContent('All policies for Acme Corp');
    expect(link.getAttribute('href')).toMatch(new RegExp(`^/configuration-policies#.*${ORG_ID}`));
  });
});
