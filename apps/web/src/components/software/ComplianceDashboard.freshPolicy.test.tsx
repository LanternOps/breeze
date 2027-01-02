import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// The form of a policy: it opens on what is stored now, never overwrites
// somebody else's change unasked, offers the packages of the policy's owner,
// and what the server would refuse is not offered.

const ACME = '11111111-1111-4111-8111-111111111111';
const GLOBEX = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({
  user: { permissions: [] as { resource: string; action: string }[], canManagePartnerWide: undefined as boolean | undefined },
  claims: { scope: 'partner', partnerId: 'p-1' as string | null, orgId: null as string | null },
  org: { currentOrgId: null as string | null, allOrgs: true, organizations: [] as { id: string; name: string }[] },
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel?: (s: typeof h) => unknown) => (sel ? sel(h) : h),
}));
vi.mock('@/lib/authScope', async () => ({
  ...(await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope')),
  useJwtClaims: () => ({ status: 'resolved', claims: h.claims }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (sel?: (s: typeof h.org) => unknown) => (sel ? sel(h.org) : h.org),
}));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

import ComplianceDashboard from './ComplianceDashboard';
import { findPolicy, openPolicyMenu, policyTable } from './policyListTestkit';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const policy = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, mode: 'blocklist', isActive: true, enforceMode: true, orgId: ACME as string | null, managedByLinkId: null,
  rules: { software: [{ name: 'Tool' }] as Record<string, unknown>[] }, updatedAt: '2026-10-01T00:00:00Z', approvalGeneration: 1, ...over,
});

let stored: ReturnType<typeof policy>[];
/** What the detail read answers; by default what is stored. */
let detail: (id: string) => Response | Promise<Response>;
const PACKAGES = [
  { id: 'pkg-acme', name: 'Acme Tool', orgId: ACME },
  { id: 'pkg-globex', name: 'Globex Tool', orgId: GLOBEX },
  { id: 'pkg-all', name: 'Shared Tool', orgId: null },
];

beforeEach(() => {
  fetchMock.mockReset();
  showToast.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  h.user.permissions = [{ resource: 'devices', action: '*' }];
  h.user.canManagePartnerWide = undefined;
  h.claims = { scope: 'partner', partnerId: 'p-1', orgId: null };
  h.org = { currentOrgId: null, allOrgs: true, organizations: [{ id: ACME, name: 'Acme' }, { id: GLOBEX, name: 'Globex' }] };
  window.history.replaceState(null, '', '/software-policies');
  stored = [policy('pol-1', 'No Games'), policy('pol-2', 'Office Tools', { orgId: GLOBEX }), policy('pol-3', 'Everywhere', { orgId: null })];
  detail = (id) => json({ data: stored.find((p) => p.id === id) });
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method) return json({ success: true });
    if (url.startsWith('/software-policies/compliance/overview')) return json({ total: 0, compliant: 0, violations: 0, unknown: 0 });
    if (url.startsWith('/software-policies/violations')) return json({ data: [] });
    if (url.endsWith('/coverage')) return json({ data: { assignedDeviceCount: 7, appliesToDeviceCount: 7, overriddenBy: [] } });
    if (url.startsWith('/software-policies?')) {
      const rows = stored.filter((p) => url.includes(`isActive=${p.isActive}`));
      return json({ data: rows, pagination: { total: rows.length } });
    }
    const one = /^\/software-policies\/([\w-]+)$/.exec(url);
    if (one) return detail(one[1]!);
    if (url.startsWith('/software/catalog?')) {
      const org = (init as { orgIdOverride?: string | null } | undefined)?.orgIdOverride;
      return json({ data: org ? PACKAGES.filter((p) => p.orgId === org || p.orgId === null) : PACKAGES });
    }
    return json({ data: [] });
  });
});

const openForm = async (name: string) => {
  render(<ComplianceDashboard />);
  fireEvent.click(await findPolicy(name));
  return screen.findByRole('dialog');
};
const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH');
const rename = (from: string, to: string) => fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Update Policy' }));

describe('a policy that somebody else changes', () => {
  it.each([
    ['an error', () => json({}, 500)],
    ['no connection', () => Promise.reject(new TypeError('offline'))],
    ['an answer without a policy', () => json({})],
  ])('does not open for editing when its latest state cannot be read: %s', async (_name, answer) => {
    detail = answer;
    render(<ComplianceDashboard />);
    fireEvent.click(await findPolicy('No Games'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'The policy could not be read.' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks before a save replaces a newer version, and keeps what was typed when the answer is no', async () => {
    await openForm('No Games');
    rename('No Games', 'No Games at all');
    stored[0] = policy('pol-1', 'No Games', { rules: { software: [{ name: 'Newer' }] }, approvalGeneration: 2, updatedAt: '2026-10-02T00:00:00Z' });
    save();
    const question = await screen.findByTestId('software-policy-changed-dialog');
    expect(question).toHaveTextContent('No Games');
    expect(patches()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByTestId('software-policy-changed-dialog')).toBeNull());
    expect(screen.getByDisplayValue('No Games at all')).toBeInTheDocument();
    expect(patches()).toHaveLength(0);
  });

  it('saves over the newer version once the person says so', async () => {
    await openForm('No Games');
    rename('No Games', 'Mine');
    stored[0] = policy('pol-1', 'No Games', { approvalGeneration: 2 });
    save();
    fireEvent.click(await screen.findByTestId('software-policy-save-anyway'));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(JSON.parse(String(patches()[0]![1]!.body)).name).toBe('Mine');
  });

  it('asks again when the policy changed while the question was open', async () => {
    await openForm('No Games');
    rename('No Games', 'Mine');
    stored[0] = policy('pol-1', 'No Games', { approvalGeneration: 2 });
    save();
    const confirm = await screen.findByTestId('software-policy-save-anyway');
    stored[0] = policy('pol-1', 'No Games', { approvalGeneration: 3 });
    const reads = () => fetchMock.mock.calls.filter(([url, init]) => url === '/software-policies/pol-1' && !init?.method).length;
    const before = reads();
    fireEvent.click(confirm);
    await waitFor(() => expect(reads()).toBe(before + 1));
    await act(async () => {});
    expect(screen.getByTestId('software-policy-changed-dialog')).toBeInTheDocument();
    expect(patches()).toHaveLength(0);
  });

  it('saves without a question while nobody changed it', async () => {
    await openForm('No Games');
    rename('No Games', 'Mine');
    save();
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(screen.queryByTestId('software-policy-changed-dialog')).toBeNull();
  });

  it('saves nothing when it cannot be read before the save, and keeps the form', async () => {
    await openForm('No Games');
    rename('No Games', 'Mine');
    detail = () => json({}, 500);
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'error', message: 'Nothing was saved: the policy could not be read again to see whether somebody changed it. Try again.',
    }));
    expect(patches()).toHaveLength(0);
    expect(screen.getByDisplayValue('Mine')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Update Policy' })).toBeEnabled());
  });
});

describe('the number of devices before Enforce', () => {
  it('is the least number for a policy of all organizations', async () => {
    await openForm('Everywhere');
    await waitFor(() => expect(screen.getByTestId('policy-enforce-reach'))
      .toHaveTextContent('at least 7; devices you cannot see may be affected too'));
  });

  it('is the least number for a person of one organization, whose view can be limited', async () => {
    h.claims = { scope: 'organization', partnerId: null, orgId: ACME };
    h.org = { currentOrgId: ACME, allOrgs: false, organizations: [] };
    await openForm('No Games');
    await waitFor(() => expect(screen.getByTestId('policy-enforce-reach')).toHaveTextContent('at least 7'));
  });

  it('is the number itself for one organization that the person sees in full', async () => {
    await openForm('No Games');
    await waitFor(() => expect(screen.getByTestId('policy-enforce-reach')).toHaveTextContent(/reach: 7$/));
  });
});

describe('the owner of a policy and its packages', () => {
  const packages = () => within(screen.getByTestId('software-rule-catalog-0')).getAllByRole('option').map((o) => o.textContent);

  it('offers the packages of the organization that owns the policy, not of the one in the header', async () => {
    h.org = { ...h.org, currentOrgId: ACME, allOrgs: false };
    await openForm('Office Tools');
    expect(screen.getByTestId('software-policy-owner-name')).toHaveTextContent('Globex');
    await waitFor(() => expect(packages()).toEqual(['None — not linked', 'Globex Tool', 'Shared Tool']));
  });

  it('offers a policy of all organizations only the packages of all organizations', async () => {
    await openForm('Everywhere');
    expect(screen.getByTestId('software-policy-owner-name')).toHaveTextContent('All organizations');
    await waitFor(() => expect(packages()).toEqual(['None — not linked', 'Shared Tool']));
  });

  it('follows the owner chosen for a new policy', async () => {
    h.org = { ...h.org, currentOrgId: ACME, allOrgs: false };
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    fireEvent.click(screen.getByRole('button', { name: 'Create Policy' }));
    expect(screen.getByTestId('software-policy-owner')).toHaveTextContent('This organization only (Acme)');
    await waitFor(() => expect(packages()).toEqual(['None — not linked', 'Acme Tool', 'Shared Tool']));
    fireEvent.click(screen.getByTestId('software-policy-owner-partner'));
    await waitFor(() => expect(packages()).toEqual(['None — not linked', 'Shared Tool']));
  });

  it('drops the packages of one owner that arrive after the form of another opened', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const serve = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/software/catalog?') && (init as { orgIdOverride?: string }).orgIdOverride === ACME) await held;
      return serve(url, init);
    });
    await openForm('No Games');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(await findPolicy('Office Tools'));
    await screen.findByRole('dialog');
    await waitFor(() => expect(packages()).toContain('Globex Tool'));
    await act(async () => { release(); });
    expect(packages()).toEqual(['None — not linked', 'Globex Tool', 'Shared Tool']);
  });
});

describe('a person who may not change policies of all organizations', () => {
  beforeEach(() => { h.user.canManagePartnerWide = false; });
  const WHY = 'Only a person with access to every organization can change a policy of all organizations.';
  const offered = (id: string) => {
    openPolicyMenu(id);
    return screen.getAllByRole('menuitem').map((item) => item.textContent);
  };

  it('is not offered what the server refuses, and reads why', async () => {
    stored.push(policy('pol-4', 'Off Everywhere', { orgId: null, isActive: false }));
    window.history.replaceState(null, '', '/software-policies#policyStatus=all');
    render(<ComplianceDashboard />);
    await findPolicy('Off Everywhere');
    expect(screen.getByTestId('software-policy-partner-wide-note')).toHaveTextContent(WHY);
    expect(policyTable().getByTestId('software-policies-inline-remediate-pol-3')).toBeInTheDocument();
    expect(policyTable().queryByTestId('software-policies-menu-pol-3')).toBeNull();
    expect(policyTable().queryByTestId('software-policies-menu-pol-4')).toBeNull();
    expect(policyTable().queryByTestId('software-policies-inline-switch-on-pol-4')).toBeNull();
  });

  it('keeps every action on the policies of an organization', async () => {
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    expect(offered('pol-1')).toEqual(expect.arrayContaining(['Check Compliance', 'Edit', 'Deactivate']));
  });

  it('opens such a policy without a way to save it', async () => {
    await openForm('Everywhere');
    expect(screen.getByTestId('software-policy-read-only')).toHaveTextContent(WHY);
    expect(screen.queryByRole('button', { name: 'Update Policy' })).toBeNull();
  });

  it('creates a policy for the chosen organization only', async () => {
    h.org = { ...h.org, currentOrgId: ACME, allOrgs: false };
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    fireEvent.click(screen.getByRole('button', { name: 'Create Policy' }));
    expect(screen.queryByTestId('software-policy-owner')).toBeNull();
    expect(screen.getByTestId('software-policy-owner-name')).toHaveTextContent('Acme');
  });

  it('creates for the only organization there is, also while all are in view', async () => {
    h.org = { currentOrgId: null, allOrgs: true, organizations: [{ id: ACME, name: 'Acme' }] };
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    fireEvent.click(screen.getByRole('button', { name: 'Create Policy' }));
    expect(screen.getByTestId('software-policy-owner-name')).toHaveTextContent('Acme');
    fireEvent.change(screen.getByPlaceholderText('e.g. Block Unauthorized Software'), { target: { value: 'New' } });
    fireEvent.change(screen.getByPlaceholderText('Software name *'), { target: { value: 'Chrome' } });
    fireEvent.submit(document.querySelector('form')!);
    const posts = () => fetchMock.mock.calls.filter(([url, init]) => url === '/software-policies' && init?.method === 'POST');
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(String(posts()[0]![1]!.body)).ownerScope).toBe('organization');
  });

  it('is told to choose an organization before a policy can be created', async () => {
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    expect(screen.queryByRole('button', { name: 'Create Policy' })).toBeNull();
    expect(screen.getByTestId('software-policy-create-note')).toHaveTextContent('Choose an organization to create a policy.');
  });

  it('shows no such line to a person who may change them', async () => {
    h.user.canManagePartnerWide = true;
    render(<ComplianceDashboard />);
    await findPolicy('Everywhere');
    expect(screen.queryByTestId('software-policy-partner-wide-note')).toBeNull();
    expect(offered('pol-3')).toEqual(expect.arrayContaining(['Edit', 'Deactivate']));
  });
});
