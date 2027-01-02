import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PamOverviewTab from './PamOverviewTab';
import PamPage from './PamPage';
import PamRequestsTab from './PamRequestsTab';
import PamRulesTab from './PamRulesTab';
import PamSignerGroupsTab from './PamSignerGroupsTab';
import { Pager } from './ui';
import type { ElevationRequest, PamRule, PamSignerGroup } from './types';
import { confirmLeave } from '@/lib/unsavedWork';
import { useOrgStore } from '../../stores/orgStore';
import { fetchWithAuth } from '../../stores/auth';
import { onDesktop } from './desktopTestKit';

onDesktop();

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (pick: (s: unknown) => unknown) => pick({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: true, subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => body }) as unknown as Response;
const sent = (method: string) => fetchMock.mock.calls.filter(([, init]) => init?.method === method);

const at = '2026-06-10T00:00:00.000Z';
const rule = (id: string, name: string, over: Partial<PamRule> = {}): PamRule => ({
  id, name, orgId: 'org-1', enabled: true, priority: 10, matchSigner: 'Example', verdict: 'auto_approve', createdAt: at, updatedAt: at, ...over,
});
const group = (id: string, name: string): PamSignerGroup => ({ id, name, orgId: 'org-1', description: null, signers: ['Example'], createdAt: at, updatedAt: at });
const request = (id: string, over: Partial<ElevationRequest> = {}): ElevationRequest => ({
  id, orgId: 'org-1', deviceId: `dev-${id}`, deviceHostname: `PC-${id}`, flowType: 'uac_intercept', subjectUsername: `user-${id}`,
  reason: null, targetExecutablePath: `C:\\${id}.exe`, status: 'pending', requestedAt: at, ...over,
} as ElevationRequest);

let rules: PamRule[];
let groups: PamSignerGroup[];
let requests: ElevationRequest[];
let total: number;
/** The list shows answered requests as well. */
let keepsAnswered: boolean;
let savePut: () => Response | Promise<Response>;

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  rules = [rule('a', 'Rule A'), rule('b', 'Rule B')];
  groups = [group('a', 'Group A'), group('b', 'Group B')];
  requests = [request('a'), request('b')];
  total = 2;
  keepsAnswered = false;
  savePut = () => answer({ success: true });
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Acme' }] as never, organizationsLoaded: true, error: null });
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const id = url.split('/').pop();
    if (method === 'DELETE') {
      if (url.startsWith('/pam/rules/')) rules = rules.filter((one) => one.id !== id);
      else groups = groups.filter((one) => one.id !== id);
      return answer({ success: true });
    }
    if (method === 'PATCH') {
      rules = rules.map((one) => (one.id === id ? { ...one, suspendedVerdict: null } : one));
      return answer({ success: true });
    }
    if (method === 'PUT') return savePut();
    if (method === 'POST') {
      const of = url.split('/')[3];
      requests = url.endsWith('/revoke') || !keepsAnswered
        ? requests.filter((one) => one.id !== of)
        : requests.map((one) => (one.id === of ? { ...one, status: 'denied' } : one));
      return answer({ success: true, status: url.endsWith('/revoke') ? 'revoked' : 'denied' });
    }
    if (url === '/pam/config') return answer({ config: { defaultUnmatchedVerdict: 'require_approval' } });
    if (url.startsWith('/pam/rules')) return answer({ rules });
    if (url.startsWith('/pam/signer-groups')) return answer({ signerGroups: groups });
    if (url.startsWith('/pam/active')) return answer({ active: requests });
    if (url.startsWith('/pam/elevation-requests')) {
      return answer({ requests: url.includes('status=') && !url.includes('status=pending') ? [] : requests, pagination: { page: 1, limit: 50, total } });
    }
    return answer({ data: [] });
  });
});

/** Reached with the Tab key, as a person does. */
async function tabTo(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  for (let i = 0; i < 60 && document.activeElement !== target; i += 1) await user.tab();
  expect(target).toHaveFocus();
}

describe('The default verdict is a draft', () => {
  const select = () => screen.findByTestId('pam-default-unmatched-verdict');
  const save = () => screen.getByRole('button', { name: 'Save: Default verdict' });
  const discard = () => screen.getByRole('button', { name: 'Discard: Default verdict' });

  it('a choice sends nothing until Save, which sends it once and keeps the focus', async () => {
    const user = userEvent.setup();
    render(<PamRulesTab />);
    await user.selectOptions(await select(), 'auto_deny');
    expect(sent('PUT')).toHaveLength(0);

    await tabTo(user, save());
    let settle!: (r: Response) => void;
    savePut = () => new Promise((resolve) => { settle = resolve; });
    await user.keyboard('{Enter}{Enter}');
    expect(sent('PUT')).toHaveLength(1);
    expect(JSON.parse(sent('PUT')[0]![1]!.body as string)).toEqual({ defaultUnmatchedVerdict: 'auto_deny' });
    expect(save()).toHaveFocus();
    await act(async () => settle(answer({ success: true })));
    expect(save()).toHaveFocus();
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    expect(await select()).toHaveValue('auto_deny');
  });

  it('Discard brings the saved verdict back, sends nothing and keeps the focus', async () => {
    const user = userEvent.setup();
    render(<PamRulesTab />);
    await user.selectOptions(await select(), 'auto_deny');
    await tabTo(user, discard());
    await user.keyboard('{Enter}');
    expect(await select()).toHaveValue('require_approval');
    expect(discard()).toHaveFocus();
    await user.click(save());
    expect(sent('PUT')).toHaveLength(0);
  });

  it('a failed save keeps the choice, to be sent again', async () => {
    const user = userEvent.setup();
    render(<PamRulesTab />);
    await user.selectOptions(await select(), 'auto_deny');
    savePut = () => answer({ error: 'x' }, 500);
    await tabTo(user, save());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(save()).toHaveAttribute('aria-disabled', 'false'));
    expect(await select()).toHaveValue('auto_deny');
    expect(save()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(sent('PUT')).toHaveLength(2);
  });

  it('asks before the page is left with a choice that is not saved, and only then', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const user = userEvent.setup();
    window.history.replaceState(null, '', '#rules');
    render(<PamPage />);
    await select();
    expect(confirmLeave()).toBe(true);
    await user.selectOptions(await select(), 'auto_deny');
    expect(confirmLeave()).toBe(false);
    expect(confirm).toHaveBeenCalledWith('You have unsaved changes. Leave this page and discard them?');
    await user.click(save());
    await waitFor(() => expect(save()).toHaveAttribute('aria-disabled', 'true'));
    expect(confirmLeave()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('offers no Save to a person limited to some sites', async () => {
    const limit = await import('../../lib/siteLimit');
    const spy = vi.spyOn(limit, 'useSiteLimit').mockReturnValue('limited');
    render(<PamRulesTab />);
    expect(await select()).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^(Save|Discard):/ })).toBeNull();
    spy.mockRestore();
  });
});

describe('After a delete the focus goes on', () => {
  const remove = async (user: ReturnType<typeof userEvent.setup>, button: HTMLElement, confirmId: string) => {
    await tabTo(user, button);
    await user.keyboard('{Enter}');
    const yes = await screen.findByTestId(confirmId);
    await waitFor(() => expect(yes).toHaveAttribute('aria-disabled', 'false'));
    await tabTo(user, yes);
    await user.keyboard('{Enter}');
  };

  it('in the rules: to the next rule, then to the heading of the empty list', async () => {
    const user = userEvent.setup();
    render(<PamRulesTab />);
    await remove(user, await screen.findByRole('button', { name: 'Delete: Rule A' }), 'pam-rule-delete-confirm');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit: Rule B' })).toHaveFocus());
    await remove(user, screen.getByRole('button', { name: 'Delete: Rule B' }), 'pam-rule-delete-confirm');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'No PAM rules yet' })).toHaveFocus());
  });

  it('in the signer groups: to the next group, then to the heading of the empty list', async () => {
    const user = userEvent.setup();
    render(<PamSignerGroupsTab />);
    await remove(user, await screen.findByRole('button', { name: 'Delete: Group A' }), 'pam-signer-group-delete-confirm');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit: Group B' })).toHaveFocus());
    await remove(user, screen.getByRole('button', { name: 'Delete: Group B' }), 'pam-signer-group-delete-confirm');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'No signer groups yet' })).toHaveFocus());
  });

  it('a rule that is re-approved keeps the focus in its row', async () => {
    rules = [rule('a', 'Rule A'), rule('b', 'Rule B', { suspendedVerdict: 'auto_approve' })];
    const user = userEvent.setup();
    render(<PamRulesTab />);
    await tabTo(user, await screen.findByRole('button', { name: 'Re-approve: Rule B' }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit: Rule B' })).toHaveFocus());
  });
});

describe('After an answer to a request the focus goes on', () => {
  const press = async (user: ReturnType<typeof userEvent.setup>, button: HTMLElement) => {
    await tabTo(user, button);
    await user.keyboard('{Enter}');
  };
  // The window takes the focus a moment after it opens.
  const inWindow = () => waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
  const deny = async (user: ReturnType<typeof userEvent.setup>, name: RegExp) => {
    await press(user, await screen.findByRole('button', { name }));
    await inWindow();
    await press(user, await screen.findByTestId('pam-respond-deny-toggle'));
    await press(user, screen.getByTestId('pam-respond-submit'));
  };
  const revoke = async (user: ReturnType<typeof userEvent.setup>, name: RegExp) => {
    await press(user, await screen.findByRole('button', { name }));
    await inWindow();
    const reason = await screen.findByTestId('pam-revoke-reason');
    await tabTo(user, reason);
    await user.keyboard('No longer needed');
    await press(user, screen.getByTestId('pam-revoke-submit'));
  };

  it('on the Requests tab: to Respond of the next request, then to the heading of the empty list', async () => {
    const user = userEvent.setup();
    render(<PamRequestsTab liveTick={0} />);
    await deny(user, /^Respond: user-a/);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Respond: user-b/ })).toHaveFocus());
    expect(screen.queryByTestId('pam-request-row-a')).toBeNull();
    await deny(user, /^Respond: user-b/);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'No elevation requests' })).toHaveFocus());
  });

  it('on the Requests tab: stays in the row of a request that is still listed', async () => {
    keepsAnswered = true;
    const user = userEvent.setup();
    render(<PamRequestsTab liveTick={0} />);
    await deny(user, /^Respond: user-a/);
    const row = screen.getByTestId('pam-request-row-a');
    await waitFor(() => expect(within(row).queryByRole('button', { name: /^Respond/ })).toBeNull());
    await waitFor(() => expect(within(row).getByRole('link', { name: 'PC-a' })).toHaveFocus());
  });

  it('on the Requests tab after Revoke', async () => {
    requests = [request('a', { status: 'approved' }), request('b', { status: 'approved' })];
    const user = userEvent.setup();
    render(<PamRequestsTab liveTick={0} />);
    await revoke(user, /^Revoke: user-a/);
    await waitFor(() => expect(screen.queryByTestId('pam-request-row-a')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('pam-request-row-b')).toContainElement(document.activeElement as HTMLElement));
  });

  it('on the Overview: to the next elevation, then to the heading of the section', async () => {
    requests = [request('a', { status: 'approved' }), request('b', { status: 'approved' })];
    const user = userEvent.setup();
    render(<PamOverviewTab liveTick={0} />);
    await revoke(user, /^Revoke: user-a/);
    await waitFor(() => expect(screen.queryByTestId('pam-active-row-a')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('pam-active-row-b')).toContainElement(document.activeElement as HTMLElement));
    await revoke(user, /^Revoke: user-b/);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Active elevations' })).toHaveFocus());
  });
});

describe('The buttons of a request say who, what and on which device', () => {
  it('on the Requests tab', async () => {
    requests = [request('a'), request('b', { status: 'approved' })];
    render(<PamRequestsTab liveTick={0} />);
    const first = within(await screen.findByTestId('pam-request-row-a'));
    expect(first.getByRole('button', { name: 'Respond: user-a, C:\\a.exe, PC-a' })).toBeInTheDocument();
    expect(first.getByRole('button', { name: 'Rule…: user-a, C:\\a.exe, PC-a' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revoke: user-b, C:\\b.exe, PC-b' })).toBeInTheDocument();
  });

  it('on the Overview', async () => {
    requests = [request('a', { status: 'approved', deviceDisplayName: 'Front desk' }), request('b', { status: 'approved' })];
    render(<PamOverviewTab liveTick={0} />);
    expect(await screen.findByRole('button', { name: 'Revoke: user-a, C:\\a.exe, Front desk' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revoke: user-b, C:\\b.exe, PC-b' })).toBeInTheDocument();
  });
});

describe('The pager', () => {
  it('keeps the focus on Next at the last page, goes no further, and says the page', async () => {
    total = 80;
    const user = userEvent.setup();
    render(<PamRequestsTab liveTick={0} />);
    const next = await screen.findByRole('button', { name: 'Next' });
    const page = screen.getByText('Page 1 of 2');
    expect(page).toHaveAttribute('role', 'status');
    await tabTo(user, next);
    await user.keyboard('{Enter}');
    expect(page).toHaveTextContent('Page 2 of 2');
    expect(next).toHaveFocus();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(page).toHaveTextContent('Page 2 of 2');
  });

  it('goes back no further than the first page', async () => {
    const onPrev = vi.fn();
    const onNext = vi.fn();
    const user = userEvent.setup();
    render(<Pager page={1} totalPages={3} onPrev={onPrev} onNext={onNext} prevLabel="Previous" nextLabel="Next" pageLabel="1/3" />);
    const previous = screen.getByRole('button', { name: 'Previous' });
    await tabTo(user, previous);
    await user.keyboard('{Enter}');
    expect(previous).toHaveFocus();
    expect(previous).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(onPrev).not.toHaveBeenCalled();
    expect(onNext).toHaveBeenCalledTimes(1);
  });
});
