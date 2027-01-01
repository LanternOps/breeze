import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// Which policies the Policies tab lists: active, inactive or all of them, how
// many there are in all, and switching an inactive one on again.

const h = vi.hoisted(() => ({ organizations: [{ id: 'org-1', name: 'Acme' }] as { id: string; name: string }[] }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel?: (s: unknown) => unknown) => {
    const state = { user: { permissions: [{ resource: 'devices', action: '*' }] } };
    return sel ? sel(state) : state;
  },
}));
vi.mock('@/lib/authScope', async () => {
  const actual = await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope');
  return { ...actual, getJwtClaims: () => ({ scope: 'organization', partnerId: null, orgId: 'org-1' }), useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', partnerId: null, orgId: 'org-1' } }) };
});
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-1', allOrgs: false, organizations: h.organizations };
  return { useOrgStore: (sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state) };
});
vi.mock('./SoftwareInventory', () => ({ default: () => <div data-testid="inventory-tab" /> }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

import ComplianceDashboard from './ComplianceDashboard';
import { findInlineAction, findPolicy, inlineAction, openPolicyMenu, policyTable, queryPolicy } from "./policyListTestkit";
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
/** What a policy reads as by its own id; the row of the list can be older. */
let one: (id: string) => Response | Promise<Response>;
const page = (data: unknown[], total = data.length): Page => ({ data, pagination: { total, limit: 100, offset: 0 } });

beforeEach(() => {
  fetchMock.mockReset();
  showToast.mockReset();
  window.history.replaceState(null, '', '/software-policies');
  active = page([ON]);
  inactive = () => json(page([OFF, OFF_ENFORCED, OFF_MANAGED]));
  patch = () => json({ data: OFF });
  h.organizations.splice(0, h.organizations.length, { id: 'org-1', name: 'Acme' });
  one = (id) => json({ data: [OFF, OFF_ENFORCED, OFF_MANAGED].find((row) => row.id === id) });
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return patch();
    if (url.startsWith('/software-policies/compliance/overview')) return json({ total: 0, compliant: 0, violations: 0, unknown: 0 });
    if (url.startsWith('/software-policies/violations')) return json({ data: [] });
    if (url.startsWith('/software-policies?')) return url.includes('isActive=false') ? inactive() : json(active);
    if (/^\/software-policies\/pol-[a-z]+$/.test(url)) return one(url.split('/').pop()!);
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
    expect(await findPolicy('Running Policy')).toBeInTheDocument();
    expect(queryPolicy('Stopped Policy')).toBeNull();

    await choose('inactive');
    expect(await findPolicy('Stopped Policy')).toBeInTheDocument();
    expect(queryPolicy('Running Policy')).toBeNull();
    expect(window.location.hash).toMatch(/^#policyStatus=inactive(&size=50)?$/);

    await choose('all');
    expect(await findPolicy('Running Policy')).toBeInTheDocument();
    expect(policyTable().getByText('Stopped Policy')).toBeInTheDocument();
  });

  it('opens on the inactive ones from the address, and keeps the coverage choice next to it', async () => {
    window.history.replaceState(null, '', '/software-policies#policyStatus=inactive');
    render(<ComplianceDashboard />);
    expect(await findPolicy('Stopped Policy')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('coverage-chip-gap'));
    expect(window.location.hash).toMatch(/^#policyStatus=inactive(&size=50)?&coverage=gap$/);
  });

  it('offers for an inactive policy only what works on it', async () => {
    render(<ComplianceDashboard />);
    await choose('inactive');
    await findPolicy('Stopped Policy');
    expect(inlineAction('switch-on', 'pol-off')).toBeInTheDocument();
    expect(screen.queryByTestId('software-policies-inline-remediate-pol-off')).toBeNull();
    openPolicyMenu('pol-off');
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Edit']);
    // A generated policy is switched on where it comes from.
    expect(screen.queryByTestId('software-policies-inline-switch-on-pol-man')).toBeNull();
  });

  it('switches a policy on after a question, and reads the lists again', async () => {
    render(<ComplianceDashboard />);
    await choose('inactive');
    fireEvent.click(await findInlineAction('switch-on', 'pol-off'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Activate Stopped Policy?');
    expect(dialog).toHaveTextContent('It only reports');
    expect(patches()).toEqual([]);
    inactive = () => json(page([]));
    active = page([ON, { ...OFF, isActive: true }]);
    fireEvent.click(within(dialog).getByTestId('confirm-switch-on-policy'));
    await waitFor(() => expect(patches()).toEqual([['/software-policies/pol-off', { isActive: true }]]));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    expect(await screen.findByText('No inactive policies.')).toBeInTheDocument();
    await choose('active');
    expect(await findPolicy('Stopped Policy')).toBeInTheDocument();
  });

  const listed = [{ name: 'Tool' }];
  const linked = [{ name: 'Tool', catalogId: 'cat-1' }];
  const enforced = (over: Record<string, unknown>) => ({ isActive: false, enforceMode: true, rules: { software: listed }, ...over });
  /** The question as it stands for a policy that reads like this. */
  async function question(over: Record<string, unknown>) {
    const latest = policy('pol-off', 'Stopped Policy', { isActive: false, ...over });
    one = () => json({ data: latest });
    render(<ComplianceDashboard />);
    await choose('inactive');
    fireEvent.click(await findInlineAction('switch-on', 'pol-off'));
    return screen.findByRole('dialog');
  }
  const NOTHING = 'It only reports: it uninstalls and installs nothing automatically.';
  const NOW = 'This starts with the first check, right after you activate it.';

  it.each<[string, Record<string, unknown>, string[], RegExp[]]>([
    ['a blocklist that uninstalls', enforced({ remediationOptions: { autoUninstall: true } }),
      ['It automatically uninstalls the software on its list.', NOW], [/installs missing/]],
    ['an allowlist that uninstalls', enforced({ mode: 'allowlist', remediationOptions: { autoUninstall: true, gracePeriod: 0 } }),
      ['It automatically uninstalls all software that is not on its list.', NOW], [/installs missing/]],
    ['single rules that uninstall', enforced({ rules: { software: [{ name: 'Tool', autoRemove: true }, { name: 'Other' }] }, remediationOptions: null }),
      ['It automatically uninstalls the software marked “Uninstall when found” on its list.', NOW], [/installs missing/]],
    ['denied titles that an open allowlist uninstalls', enforced({ mode: 'allowlist', rules: { software: listed, denied: listed, allowUnknown: true }, remediationOptions: { autoUninstall: true } }),
      ['It automatically uninstalls its denied titles.', NOW], [/not on its list/]],
    ['single denied titles that are uninstalled', enforced({ mode: 'allowlist', rules: { software: listed, denied: [{ name: 'Tool', autoRemove: true }] }, remediationOptions: null }),
      ['It automatically uninstalls its denied titles that are marked “Uninstall when found”.', NOW], [/not on its list/]],
    ['a strict allowlist with denied titles', enforced({ mode: 'allowlist', rules: { software: listed, denied: listed }, remediationOptions: { autoUninstall: true } }),
      ['It automatically uninstalls all software that is not on its list.', 'It automatically uninstalls its denied titles.', NOW], []],
    ['an allowlist that installs', enforced({ mode: 'allowlist', rules: { software: linked }, remediationOptions: { autoInstall: true, gracePeriod: 1 } }),
      ['It automatically installs missing software on its list that is linked to a package.', 'This starts 1 hour after a check first finds something to change. If an earlier check found it already, that can be sooner.'], [/uninstalls/]],
    ['both', enforced({ mode: 'allowlist', rules: { software: linked }, remediationOptions: { autoInstall: true, autoUninstall: true, gracePeriod: 24 } }),
      ['It automatically uninstalls all software that is not on its list.', 'It automatically installs missing software', 'This starts 24 hours after a check first finds something to change.'], [/only reports/]],
  ])('says what starts and when for %s', async (_name, over, shown, hidden) => {
    const dialog = await question(over);
    for (const text of shown) expect(dialog).toHaveTextContent(text);
    for (const text of hidden) expect(dialog).not.toHaveTextContent(text);
    expect(dialog).not.toHaveTextContent(NOTHING);
  });

  it.each<[string, Record<string, unknown>]>([
    ['is audit only', enforced({ mode: 'audit', remediationOptions: { autoUninstall: true, autoInstall: true, gracePeriod: 5 } })],
    ['does not enforce', enforced({ enforceMode: false, remediationOptions: { autoUninstall: true } })],
    ['enforces without uninstalling or installing', enforced({ remediationOptions: { gracePeriod: 5 } })],
    ['would uninstall, but allows what it does not list', enforced({ mode: 'allowlist', rules: { software: listed, allowUnknown: true }, remediationOptions: { autoUninstall: true } })],
    ['would install, but links no package', enforced({ mode: 'allowlist', remediationOptions: { autoInstall: true } })],
    ['would install, but only permits its software', enforced({ mode: 'allowlist', rules: { software: [{ name: 'Tool', catalogId: 'c', permittedOnly: true }] }, remediationOptions: { autoInstall: true } })],
  ])('does not warn about changes for a policy that %s', async (_name, over) => {
    const dialog = await question(over);
    expect(dialog).toHaveTextContent(NOTHING);
    expect(dialog).not.toHaveTextContent(/This starts/);
  });

  const programs = { software: [], executable: [{ name: 'Setup' }] };
  it.each<[string, Record<string, unknown>, string | null]>([
    ['approves', { mode: 'allowlist', rules: programs }, 'It automatically approves requests to run the programs on its list as administrator.'],
    ['denies', { mode: 'blocklist', rules: programs }, 'It automatically denies requests to run the programs on its list as administrator.'],
    ['leaves alone, being audit only,', { mode: 'audit', rules: programs }, null],
  ])('says that a policy %s administrator requests, also without enforcement', async (_name, over, text) => {
    const dialog = await question(over);
    if (text) {
      expect(dialog).toHaveTextContent(text);
      expect(dialog).not.toHaveTextContent('It only reports');
      expect(dialog).not.toHaveTextContent(/This starts/);
    } else {
      expect(dialog).toHaveTextContent('It only reports');
      expect(dialog).not.toHaveTextContent(/as administrator/);
    }
  });

  it('says that another version counts as not on the list when a rule limits the version', async () => {
    const dialog = await question(enforced({ mode: 'allowlist', rules: { software: [{ name: 'Tool', minVersion: '2.0' }] }, remediationOptions: { autoUninstall: true } }));
    expect(dialog).toHaveTextContent('A version outside the limits on its list counts as not on the list.');
  });

  it('does not put the question over a form that was opened during the read', async () => {
    let answer!: (response: Response) => void;
    one = () => new Promise<Response>((resolve) => { answer = resolve; });
    render(<ComplianceDashboard />);
    await choose('inactive');
    const button = await findInlineAction('switch-on', 'pol-off');
    button.focus();
    fireEvent.click(button);
    // It keeps the focus while the policy is read, and a second press reads nothing more.
    expect(button).toHaveFocus();
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'));
    expect(button).toHaveAttribute('title', 'The policy is being read.');
    fireEvent.click(button);
    expect(fetchMock.mock.calls.filter(([url]) => url === '/software-policies/pol-off')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /create policy/i }));
    answer(json({ data: OFF }));
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'));
    expect(screen.queryByTestId('confirm-switch-on-policy')).toBeNull();
  });

  it('names the organization it applies to, or says all organizations of the partner', async () => {
    expect(await question({})).toHaveTextContent('It applies to the devices of Acme that a configuration policy assigns it to, unless another software policy wins there.');
  });

  it('says that a partner-wide policy applies to all organizations', async () => {
    expect(await question({ orgId: null, partnerId: 'p-1' })).toHaveTextContent(
      'It applies to the devices of all organizations under your partner that a configuration policy assigns it to, unless another software policy wins there.');
  });

  it('describes the policy as it is now, not as it was listed', async () => {
    const dialog = await question({ name: 'Renamed Policy', ...enforced({ remediationOptions: { autoUninstall: true } }) });
    expect(dialog).toHaveTextContent('Activate Renamed Policy?');
    expect(dialog).toHaveTextContent('It automatically uninstalls the software on its list.');
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ['is refused', () => json({ error: 'no' }, 500)],
    ['gets no answer', () => Promise.reject(new Error('offline'))],
    ['holds no policy', () => json({})],
  ])('does not offer Activate when the read before the question %s', async (_name, answer) => {
    one = answer;
    render(<ComplianceDashboard />);
    await choose('inactive');
    fireEvent.click(await findInlineAction('switch-on', 'pol-off'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'error', message: 'Stopped Policy could not be read again, so it was not activated. Try again.',
    }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(inlineAction('switch-on', 'pol-off')).toBeEnabled();
    expect(patches()).toEqual([]);
  });

  it('does not ask about a policy that is active by now, and reads the lists again', async () => {
    one = () => json({ data: { ...OFF, isActive: true } });
    render(<ComplianceDashboard />);
    await choose('inactive');
    const button = await findInlineAction('switch-on', 'pol-off');
    inactive = () => json(page([]));
    fireEvent.click(button);
    expect(await screen.findByText('No inactive policies.')).toBeInTheDocument();
    expect(showToast).toHaveBeenCalledWith({ type: 'info', message: 'Stopped Policy is already active.' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('names the organization of each policy when the list can hold several', async () => {
    h.organizations.push({ id: 'org-2', name: 'Globex' });
    active = page([ON, policy('pol-two', 'Other Policy', { orgId: 'org-2' }), policy('pol-all', 'Shared Policy', { orgId: null, partnerId: 'p-1' })]);
    render(<ComplianceDashboard />);
    const rowOf = async (name: string) => within((await findPolicy(name)).closest('tr')!);
    expect((await rowOf('Running Policy')).getByRole('link', { name: 'Acme' })).toBeInTheDocument();
    expect((await rowOf('Other Policy')).getByRole('link', { name: 'Globex' })).toBeInTheDocument();
    expect((await rowOf('Shared Policy')).getByTestId('software-policy-partner-wide-badge')).toBeInTheDocument();
  });

  it('does not repeat the only organization on every policy', async () => {
    render(<ComplianceDashboard />);
    await findPolicy('Running Policy');
    expect(screen.queryByRole('link', { name: 'Acme' })).toBeNull();
  });

  it('says why a policy was not switched on', async () => {
    patch = () => json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    render(<ComplianceDashboard />);
    await choose('inactive');
    fireEvent.click(await findInlineAction('switch-on', 'pol-off'));
    fireEvent.click(await screen.findByTestId('confirm-switch-on-policy'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'Multi-factor authentication is required. Sign out and sign in again with your second factor.',
    })));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'MFA required' }));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(policyTable().getByText('Stopped Policy')).toBeInTheDocument();
  });

  it('says so when the check of its devices was not scheduled', async () => {
    patch = () => json({ data: OFF, warning: 'Compliance check could not be scheduled' });
    render(<ComplianceDashboard />);
    await choose('inactive');
    fireEvent.click(await findInlineAction('switch-on', 'pol-off'));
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
    await findPolicy('Enforcing Policy');
    expect(policyTable().getAllByText('Stopped Policy')).toHaveLength(1);
    expect(screen.queryByTestId('software-policies-inline-switch-on-pol-off')).toBeNull();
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
    expect(await findPolicy('Stopped Policy')).toBeInTheDocument();
  });
});

describe('Policies tab: how many there are', () => {
  it('shows the total of the server, and says when the list holds fewer', async () => {
    active = page([ON], 140);
    render(<ComplianceDashboard />);
    await findPolicy('Running Policy');
    expect(screen.getByTestId('software-policy-count')).toHaveTextContent('140');
    expect(screen.getByTestId('software-policy-rows-note')).toHaveTextContent('Showing 1 of 140 policies');
    await choose('all');
    await findPolicy('Stopped Policy');
    expect(screen.getByTestId('software-policy-rows-note')).toHaveTextContent('Showing 4 of 143 policies');
  });

  it('says nothing more when all of them are listed', async () => {
    render(<ComplianceDashboard />);
    await findPolicy('Running Policy');
    expect(screen.getByTestId('software-policy-count')).toHaveTextContent(/^1$/);
    expect(screen.queryByTestId('software-policy-rows-note')).toBeNull();
  });
});

describe('Policies tab on the software page', () => {
  it('stays on the tab when a security agent state is chosen', async () => {
    window.history.replaceState(null, '', '/software-inventory#policies');
    render(<SoftwarePage />);
    fireEvent.click(await screen.findByTestId('coverage-chip-gap'));
    expect(window.location.hash).toMatch(/^#policies(&size=50)?&coverage=gap$/);
    // The address drives the tab; let the hash change arrive.
    await waitFor(() => expect(screen.getByTestId('coverage-chip-gap')).toHaveAttribute('aria-pressed', 'true'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('inventory-tab')).toBeNull();
    fireEvent.click(screen.getByTestId('coverage-chip-gap'));
    expect(window.location.hash).toMatch(/^#policies(&size=50)?$/);
  });
});
