import '@/lib/i18n';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: undefined, refresh: vi.fn() }),
}));

const mockFetch = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

const BASELINE = { id: 'p-base', name: 'Baseline' };
const PATCHING = { id: 'p-patch', name: 'Patching' };
const assigned = (policy: { id: string; name: string }, policyStatus = 'active') =>
  ({ assignment: { id: `a-${policy.id}`, configPolicyId: policy.id, level: 'device_group', targetId: 'g1', priority: 0 }, policyName: policy.name, policyStatus });

/** The list names one policy of a group at most. */
let listed: { id: string; name: string } | undefined;
let assignments: () => Response | Promise<Response>;
let policyPage: (page: number) => Response;
const POLICIES_READ = '/configuration-policies?';
const TARGET_READ = '/configuration-policies/assignments/target';
const reads = (start: string) => mockFetch.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(start));

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/devices/groups');
  listed = BASELINE;
  assignments = () => json({ data: [assigned(BASELINE)] });
  policyPage = () => json({ data: [BASELINE, PATCHING], pagination: { page: 1, limit: 100, total: 2 } });
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, error: null,
    organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer One' } as never],
  });
  mockFetch.mockImplementation(async (url, init) => {
    const [path, query] = String(url).split('?') as [string, string | undefined];
    if (path === '/device-groups') {
      return json({ data: [{ id: 'g1', name: 'Servers', type: 'static', deviceCount: 0, deviceIds: [], orgId: 'org-1', policy: listed }], total: 1 });
    }
    if (path === TARGET_READ) return assignments();
    if (path === '/configuration-policies') return policyPage(Number(new URLSearchParams(query).get('page') ?? 1));
    if (path === '/configuration-policies/p-patch/assignments/apply' && init?.method === 'POST') {
      return json({ added: [{}], updated: [], removed: [] }, 201);
    }
    return json({ data: [], total: 0 });
  });
});

const card = () => screen.findByTestId('group-policies-g1');
async function openPicker() {
  const user = userEvent.setup();
  render(<DeviceGroupsPage />);
  await user.click(await screen.findByRole('checkbox', { name: 'Select group Servers' }));
  await user.click(screen.getByRole('button', { name: 'Apply configuration policy' }));
  return { user, dialog: await screen.findByTestId('bulk-policy-dialog') };
}

describe('the configuration policies on the card of a group', () => {
  it('names every active one, each a link to its policy, and no inactive one', async () => {
    assignments = () => json({ data: [assigned(BASELINE), assigned({ id: 'p-old', name: 'Retired' }, 'inactive'), assigned(PATCHING)] });
    render(<DeviceGroupsPage />);
    const shown = await card();
    expect(await within(shown).findByRole('link', { name: 'Patching' })).toHaveAttribute('href', '/configuration-policies/p-patch');
    expect(within(shown).getByRole('link', { name: 'Baseline' })).toBeInTheDocument();
    expect(shown).toHaveTextContent('Configuration policies: Baseline, Patching');
    expect(screen.queryByText('Retired')).toBeNull();
    expect(reads(TARGET_READ)).toEqual([`${TARGET_READ}?level=device_group&targetId=g1`]);
  });

  it('says that there is none, and asks nothing more, for a group without one', async () => {
    listed = undefined;
    render(<DeviceGroupsPage />);
    expect(await card()).toHaveTextContent('No configuration policy');
    expect(reads(TARGET_READ)).toEqual([]);
  });

  it('a failed read keeps the one that is known, says that others may be missing, and Retry reads again', async () => {
    assignments = () => json({ error: 'boom' }, 500);
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    const shown = await card();
    expect(await within(shown).findByRole('alert')).toHaveTextContent('Other configuration policies of this group could not be read.');
    expect(within(shown).getByRole('link', { name: 'Baseline' })).toBeInTheDocument();
    assignments = () => json({ data: [assigned(BASELINE), assigned(PATCHING)] });
    await user.click(within(shown).getByRole('button', { name: 'Retry' }));
    expect(await within(shown).findByRole('link', { name: 'Patching' })).toBeInTheDocument();
    expect(within(shown).queryByRole('alert')).toBeNull();
  });
});

describe('applying a configuration policy to groups', () => {
  const pick = async (user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) => {
    await within(dialog).findByRole('option', { name: 'Patching' });
    await user.selectOptions(within(dialog).getByRole('combobox'), 'Patching');
    await user.click(within(dialog).getByRole('button', { name: 'Apply configuration policy' }));
    await waitFor(() => expect(screen.queryByTestId('bulk-policy-dialog')).toBeNull());
  };
  /** The reads of the groups after the first wait, and are answered by hand. */
  const holdGroupReads = () => {
    const answers = mockFetch.getMockImplementation()!;
    const held: Array<(response: Response) => void> = [];
    mockFetch.mockImplementation(async (url, init) => String(url).startsWith('/device-groups?')
      ? new Promise<Response>((resolve) => { held.push(resolve); }) : answers(url, init));
    return held;
  };
  const list = (name: string, policy = BASELINE) =>
    json({ data: [{ id: 'g1', name, type: 'static', deviceCount: 0, deviceIds: [], orgId: 'org-1', policy }], total: 1 });
  const applyTwice = async () => {
    const { user, dialog } = await openPicker();
    const held = holdGroupReads();
    await pick(user, dialog);
    await user.click(screen.getByRole('checkbox', { name: 'Select group Servers' }));
    await user.click(screen.getByRole('button', { name: 'Apply configuration policy' }));
    await pick(user, await screen.findByTestId('bulk-policy-dialog'));
    expect(held).toHaveLength(2);
    return held;
  };

  it('does not offer a policy of the MSP that this person may not assign, and offers the one of a site-restricted person', async () => {
    policyPage = () => json({
      data: [
        { ...BASELINE, access: { canEdit: false, reason: 'msp_managed_org_user' } },
        { id: 'p-two', name: 'Limited', access: { canEdit: false, reason: 'msp_managed_limited_access' } },
        { ...PATCHING, access: { canEdit: false, reason: 'site_restricted' } },
      ],
      pagination: { page: 1, limit: 100, total: 3 },
    });
    const { dialog } = await openPicker();
    await within(dialog).findByRole('option', { name: 'Patching' });
    expect(within(dialog).getAllByRole('option').map((option) => option.textContent)).toEqual(['Select a configuration policy', 'Patching']);
  });

  it('an older list of the groups never replaces a newer one', async () => {
    const held = await applyTwice();
    await act(async () => held[1]!(list('Newer name')));
    await act(async () => held[0]!(list('Older name')));
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Newer name');
  });

  it('a newer read that fails does not throw away the good answer of the one before it', async () => {
    const held = await applyTwice();
    await act(async () => held[1]!(json({ error: 'boom' }, 500)));
    await act(async () => held[0]!(list('Good name')));
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Good name');
    expect(screen.queryByText('Failed to fetch device groups')).toBeNull();
  });

  it('says so when the groups cannot be read again afterwards', async () => {
    const { user, dialog } = await openPicker();
    assignments = () => json({ data: [assigned(BASELINE), assigned(PATCHING)] });
    const held = holdGroupReads();
    await pick(user, dialog);
    await act(async () => held[0]!(json({ error: 'boom' }, 500)));
    expect(await screen.findByText('Failed to fetch device groups')).toBeInTheDocument();
    expect(await card()).toHaveTextContent('Patching');
  });

  it('an answer about the policies from before the change does not take the new one off the card', async () => {
    let before: (response: Response) => void = () => {};
    assignments = () => new Promise<Response>((resolve) => { before = resolve; });
    const { user, dialog } = await openPicker();
    await within(dialog).findByRole('option', { name: 'Patching' });
    const late = before;
    assignments = () => json({ data: [assigned(BASELINE), assigned(PATCHING)] });
    await pick(user, dialog);
    await act(async () => late(json({ data: [assigned(BASELINE)] })));
    expect(await card()).toHaveTextContent('Configuration policies: Baseline, Patching');
  });

  it('reads the policies again when the list names another one than before', async () => {
    const { user, dialog } = await openPicker();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    // Elsewhere Baseline was replaced by Patching; a save here reads the list again.
    listed = PATCHING;
    assignments = () => json({ data: [assigned(PATCHING)] });
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('button', { name: 'Save changes' }));
    await waitFor(async () => expect((await card()).textContent).toBe('Configuration policy: Patching'));
  });

  it('the card names the new one at once, beside the one it had', async () => {
    const { user, dialog } = await openPicker();
    await within(dialog).findByRole('option', { name: 'Patching' });
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Configuration policy' }), 'Patching');
    // The server has not answered yet what the group has now.
    let answer: (response: Response) => void = () => {};
    assignments = () => new Promise<Response>((resolve) => { answer = resolve; });
    await user.click(within(dialog).getByRole('button', { name: 'Apply configuration policy' }));
    await waitFor(() => expect(screen.queryByTestId('bulk-policy-dialog')).toBeNull());
    const shown = await card();
    expect(shown).toHaveTextContent('Configuration policies: Baseline, Patching');
    answer(json({ data: [assigned(PATCHING), assigned(BASELINE)] }));
    await waitFor(() => expect(shown).toHaveTextContent('Configuration policies: Patching, Baseline'));
    expect(screen.queryByText(/selected$/)).toBeNull();
  });

  it('a group that had none names it too', async () => {
    listed = undefined;
    const { user, dialog } = await openPicker();
    await within(dialog).findByRole('option', { name: 'Patching' });
    await user.selectOptions(within(dialog).getByRole('combobox'), 'Patching');
    assignments = () => json({ data: [assigned(PATCHING)] });
    await user.click(within(dialog).getByRole('button', { name: 'Apply configuration policy' }));
    await waitFor(async () => expect(await card()).toHaveTextContent('Configuration policy: Patching'));
  });

  it('offers every active policy, also those past the first hundred', async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, name: `Policy ${i}` }));
    policyPage = (page) => json({ data: page === 1 ? first : [PATCHING], pagination: { page, limit: 100, total: 101 } });
    const { dialog } = await openPicker();
    expect(await within(dialog).findByRole('option', { name: 'Patching' })).toBeInTheDocument();
    expect(within(dialog).getByRole('option', { name: 'Policy 0' })).toBeInTheDocument();
    const asked = reads(POLICIES_READ).map((url) => new URLSearchParams(url.split('?')[1]));
    expect(asked.map((query) => query.get('page'))).toEqual(['1', '2']);
    expect(asked.every((query) => query.get('status') === 'active')).toBe(true);
  });

  it('a read that fails says so in place of an empty choice, and Retry reads again', async () => {
    policyPage = () => json({ error: 'boom' }, 500);
    const { user, dialog } = await openPicker();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The configuration policies could not be loaded');
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Apply configuration policy' })).toBeDisabled();
    policyPage = () => json({ data: [PATCHING], pagination: { page: 1, limit: 100, total: 1 } });
    await user.click(within(dialog).getByRole('button', { name: 'Retry' }));
    expect(await within(dialog).findByRole('option', { name: 'Patching' })).toBeInTheDocument();
  });

  it('says when there is no active one to apply', async () => {
    policyPage = () => json({ data: [], pagination: { page: 1, limit: 100, total: 0 } });
    const { dialog } = await openPicker();
    expect(await within(dialog).findByText('There is no active configuration policy to apply.')).toBeInTheDocument();
  });

  it('a refusal stands in the dialog, with the choice and the groups kept', async () => {
    const { user, dialog } = await openPicker();
    const lists = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url, init) => String(url).endsWith('/assignments/apply')
      ? json({ error: 'assignment_conflict', message: 'Already assigned', entry: { op: 'add', index: 0 } }, 409)
      : lists(url, init));
    await within(dialog).findByRole('option', { name: 'Patching' });
    await user.selectOptions(within(dialog).getByRole('combobox'), 'Patching');
    await user.click(within(dialog).getByRole('button', { name: 'Apply configuration policy' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Nothing was applied. Servers: Already assigned');
    expect(within(dialog).getByRole('combobox')).toHaveValue('p-patch');
  });

  it('is not offered to a person who may not assign policies', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'read' }] } as never });
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    await user.click(await screen.findByRole('checkbox', { name: 'Select group Servers' }));
    expect(screen.getByText('1 group selected')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply configuration policy' })).toBeNull();
  });
});
