/** The windows of the admin pages: each is the shared one, keeps what was typed, and says why its request failed. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'operator-1' }, tokens: null };
  const useAuthStore = Object.assign((select: (s: typeof state) => unknown) => select(state), {
    getState: () => state,
    setState: vi.fn(),
    subscribe: () => () => {},
  });
  return { fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args), useAuthStore, registerOrgIdProvider: vi.fn() };
});
const org = vi.hoisted(() => ({ select: (_id: string) => {} }));
vi.mock('../../stores/orgStore', async () => {
  const { create } = await import('zustand');
  const useOrgStore = create(() => ({
    currentOrgId: 'org 1',
    organizations: [{ id: 'org 1', name: 'Example Customer' }, { id: 'org 2', name: 'Other Customer' }],
    sites: [],
  }));
  org.select = (id) => useOrgStore.setState({ currentOrgId: id });
  return { useOrgStore };
});
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...args: unknown[]) => showToast(...args) }));

import AccountDeletionRequestDetail from './AccountDeletionRequestDetail';
import AiKillSwitch from './AiKillSwitch';
import LlmProviderCatalog from './LlmProviderCatalog';
import OrgConnectedAppsPage from './OrgConnectedAppsPage';
import ThirdPartyCatalog from './ThirdPartyCatalog';
import TrustQueue from './TrustQueue';
import UserDevicesPage from './UserDevicesPage';
import { adminRow, adminRowAction } from './adminListTestKit';
import { answer, blockedApp, catalogEntry, connectedApp, deletionRequest, hold, killState, partner, phone, rowAction, serve, writesOf } from './adminPagesTestServer';

const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const button = (name: string) => screen.findByRole('button', { name });
const dialog = (name: string | RegExp) => screen.findByRole('dialog', { name });
const confirmIn = (box: HTMLElement, name: string) => fireEvent.click(within(box).getByRole('button', { name }));

interface AdminWindow {
  title: string;
  page: () => React.ReactElement;
  /** What the page reads in place of the usual. */
  reads?: Record<string, unknown>;
  /** The control that opens it. */
  opener: () => Promise<HTMLElement>;
  /** A window that comes before this one. */
  before?: () => Promise<void>;
  name: string | RegExp;
  /** What the window says about the record and what happens. */
  says: RegExp[];
  /** Fills in what the action needs. */
  fill?: (box: HTMLElement) => void;
  confirm: string;
}

const openDeletion = (action: string) => async () => {
  await screen.findByText('Leaving');
  const direct = screen.queryByRole('button', { name: action });
  if (direct) return direct;
  fireEvent.click(await button('More actions'));
  return screen.findByRole('menuitem', { name: action });
};
const fillDeletion = (box: HTMLElement) => {
  type(within(box).getByLabelText("Type the user's email to confirm"), 'person@example.com');
  type(within(box).getByLabelText(/^Note/), 'Checked');
};
const reason = (box: HTMLElement) => type(within(box).getByLabelText(/^Reason/), 'Checked by hand');

const trustAction = async (name: string) => adminRowAction(await adminRow('Example MSP'), name)!;
const onProbation = { '/admin/trust/queue': { partners: [{ ...partner, trustState: 'probation', fraudFlagRestore: null, deviceCount: 3 }], nextCursor: null } };
/** Approve asks for the reason first; for a restricted partner the override is the second question. */
const reasonForOverride = async () => {
  const box = await dialog('Approve Example MSP?');
  reason(box);
  confirmIn(box, 'Continue');
};

const WINDOWS: AdminWindow[] = [
  {
    title: 'approve a deletion request', page: () => <AccountDeletionRequestDetail requestId="req/1" />, opener: openDeletion('Approve and queue for processing'),
    name: 'Approve deletion?', says: [/person@example\.com/, /queues this account for deletion/], fill: fillDeletion, confirm: 'Approve',
  },
  {
    title: 'reject a deletion request', page: () => <AccountDeletionRequestDetail requestId="req/1" />, opener: openDeletion('Reject'),
    name: 'Reject deletion?', says: [/person@example\.com/, /cancels the request/], fill: fillDeletion, confirm: 'Reject',
  },
  {
    title: 'stop AI for everyone', page: () => <AiKillSwitch />, opener: () => screen.findByTestId('ai-kill-switch-toggle'),
    name: 'Kill AI actions platform-wide?', says: [/for every partner/], fill: reason, confirm: 'Kill AI actions',
  },
  {
    title: 'start AI again', page: () => <AiKillSwitch />, reads: { '/admin/ai-kill-state': { data: { ...killState, killed: true } } }, opener: () => screen.findByTestId('ai-kill-switch-toggle'),
    name: 'Restore AI actions?', says: [/for every partner/], fill: reason, confirm: 'Restore AI actions',
  },
  {
    title: 'delist a provider', page: () => <LlmProviderCatalog />, opener: () => screen.findByTestId('llm-catalog-row-entry-1-delist'),
    name: 'Delist Example AI?', says: [/Example AI/, /AI stops/], confirm: 'Delist',
  },
  {
    title: 'a new revision', page: () => <LlmProviderCatalog />, opener: () => screen.findByTestId('llm-catalog-row-entry-1-add-revision'),
    name: 'Add revision for "Example AI"', says: [/Base URL/], confirm: 'Create revision',
    fill: () => {
      type(screen.getByTestId('llm-catalog-revision-baseurl'), 'https://new.example.com');
      fireEvent.click(screen.getByTestId('llm-catalog-modelmap-model-a-included'));
      for (const part of ['input', 'output', 'cacheread', 'cachewrite']) type(screen.getByTestId(`llm-catalog-modelmap-model-a-${part}`), '1');
    },
  },
  {
    title: 'run a verification', page: () => <LlmProviderCatalog />,
    opener: async () => {
      fireEvent.click(await screen.findByTestId('llm-catalog-row-entry-1-toggle'));
      return screen.findByTestId('llm-catalog-revision-rev-1-model-a-verify');
    },
    name: 'Run verification — model-a', says: [/never stored/], fill: () => type(screen.getByTestId('llm-catalog-verify-apikey'), 'typed-key'), confirm: 'Run',
  },
  {
    title: 'block an app', page: () => <OrgConnectedAppsPage />, opener: () => button('Block org-wide: Example App'),
    name: 'Block Example App?', says: [/Example Customer/, /2 users currently authorized/], fill: reason, confirm: 'Block org-wide',
  },
  {
    title: 'unblock an app', page: () => <OrgConnectedAppsPage />, reads: { '/admin/orgs/org%201/oauth-clients': { clients: [blockedApp] } }, opener: () => button('Unblock: Example App'),
    name: 'Unblock Example App?', says: [/every user must sign in fresh/], confirm: 'Unblock',
  },
  {
    title: "block a user's phone", page: () => <UserDevicesPage userId="user/1" />, opener: () => button('Block this device: Example Phone'),
    name: 'Block device', says: [/Example Phone/, /Example Person/], fill: reason, confirm: 'Block device',
  },
  {
    title: 'delete a catalog entry', page: () => <ThirdPartyCatalog />, opener: () => rowAction('catalog', 'app-1', 'delete'),
    name: 'Delete Example App from the catalog?', says: [/Example\.App/, /every customer/], confirm: 'Delete',
  },
  {
    title: 'test a catalog entry', page: () => <ThirdPartyCatalog />, opener: () => rowAction('catalog', 'app-1', 'retest'),
    name: 'Run smoke test for Example App?', says: [/Example\.App/, /test machine/], fill: () => type(screen.getByTestId('catalog-test-version'), '2.0'), confirm: 'Run smoke test',
  },
  {
    title: 'change a catalog entry', page: () => <ThirdPartyCatalog />, opener: () => rowAction('catalog', 'app-1', 'edit'),
    name: 'Edit catalog entry', says: [/Package ID cannot be changed/], fill: () => type(screen.getByTestId('catalog-editor-vendor'), 'Changed'), confirm: 'Save changes',
  },
  {
    title: 'approve with an override', page: () => <TrustQueue />, opener: () => trustAction('Approve'), before: reasonForOverride,
    name: 'Approve Example MSP with an override?', says: [/Example MSP/, /restricted/], confirm: 'Approve with override',
  },
  {
    title: 'approve a partner', page: () => <TrustQueue />, reads: onProbation, opener: () => trustAction('Approve'),
    name: 'Approve Example MSP?', says: [/becomes trusted/, /At least 8 characters/], fill: reason, confirm: 'Approve',
  },
  {
    title: 'restrict a partner', page: () => <TrustQueue />, reads: onProbation, opener: () => trustAction('Restrict'),
    name: 'Restrict Example MSP?', says: [/stays in the queue as restricted/, /At least 8 characters/], fill: reason, confirm: 'Restrict',
  },
  {
    title: 'suspend a partner', page: () => <TrustQueue />, reads: onProbation, opener: () => trustAction('Suspend'),
    name: 'Suspend Example MSP?', says: [/uninstall is queued for its devices \(3\)/, /offline.*keeps the agent/, /At least 10 characters/],
    fill: (box) => {
      reason(box);
      type(within(box).getByLabelText('Your own account email'), 'admin@example.com');
    },
    confirm: 'Suspend',
  },
  {
    title: 'restore a partner', page: () => <TrustQueue />, opener: () => trustAction('Restore'),
    name: 'Restore Example MSP?', says: [/trusted/, /Checkouts closed by the restriction are not reopened/], confirm: 'Restore',
  },
];

async function open(w: AdminWindow, written?: () => Response | Promise<Response>) {
  serve(fetchWithAuth, w.reads, written);
  render(w.page());
  const opener = await w.opener();
  act(() => opener.focus());
  fireEvent.click(opener);
  await w.before?.();
  return { opener, box: await dialog(w.name) };
}
// Not 409 or 404: a deletion request is then read again (adminReads.test.tsx).
const refusal = () => answer({ error: 'Refused by the server' }, 422);

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
  window.location.hash = '';
  org.select('org 1');
  vi.spyOn(window, 'confirm').mockImplementation(() => { throw new Error('A browser window asked'); });
  vi.spyOn(window, 'prompt').mockImplementation(() => { throw new Error('A browser window asked'); });
});
afterEach(() => vi.restoreAllMocks());

describe.each(WINDOWS)('$title', (w) => {
  it('is a dialog that says what will happen and to what, with focus in it', async () => {
    const { box } = await open(w);
    for (const text of w.says) expect(box).toHaveTextContent(text);
    await waitFor(() => expect(box).toContainElement(document.activeElement as HTMLElement));
    expect(writesOf(fetchWithAuth)).toEqual([]);
  });

  it('Escape closes it and sends nothing', async () => {
    const { box, opener } = await open(w);
    await waitFor(() => expect(box).toContainElement(document.activeElement as HTMLElement));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writesOf(fetchWithAuth)).toEqual([]);
    // A menu item is gone by then: focus goes to the menu's button.
    await waitFor(() => {
      if (opener.isConnected) expect(opener).toHaveFocus();
      else expect(document.activeElement).toHaveAccessibleName(/^(More actions|Actions for )/);
    });
  });

  it('a refused request leaves it open and says why', async () => {
    const { box } = await open(w, refusal);
    w.fill?.(box);
    confirmIn(box, w.confirm);
    await waitFor(() => expect(writesOf(fetchWithAuth)).toHaveLength(1));
    expect(await within(box).findByRole('alert')).toHaveTextContent('Refused by the server');
    expect(showToast).not.toHaveBeenCalled();
    expect(box).toBeInTheDocument();
    // And it can be sent again.
    confirmIn(box, w.confirm);
    await waitFor(() => expect(writesOf(fetchWithAuth)).toHaveLength(2));
  });

  it('does not close while its request runs', async () => {
    const { box } = await open(w, () => new Promise(() => {}));
    w.fill?.(box);
    confirmIn(box, w.confirm);
    await waitFor(() => expect(writesOf(fetchWithAuth)).toHaveLength(1));
    for (const field of box.querySelectorAll<HTMLInputElement>('input, textarea, select')) {
      expect(field.readOnly || field.matches(':disabled'), `${field.id} can still be changed`).toBe(true);
    }
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(await dialog(w.name)).toBe(box);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });
});

describe.each(WINDOWS.filter((w) => w.fill))('$title, with something typed', (w) => {
  it('asks before the text is lost, and keeps it when the answer is no', async () => {
    const { box } = await open(w);
    w.fill!(box);
    fireEvent.keyDown(box, { key: 'Escape' });
    const question = await dialog('Discard unsaved changes?');
    confirmIn(question, 'Cancel');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).toBeNull());
    expect(box).toBeInTheDocument();
    fireEvent.keyDown(box, { key: 'Escape' });
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writesOf(fetchWithAuth)).toEqual([]);
  });
});

describe('after the action', () => {
  it('a deleted catalog entry is said to be deleted, and the list is read again', async () => {
    const { box } = await open(WINDOWS.find((w) => w.title === 'delete a catalog entry')!);
    confirmIn(box, 'Delete');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Example App deleted from the catalog.' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fetchWithAuth.mock.calls.filter(([url]) => url === '/third-party-catalog?limit=50&offset=0')).toHaveLength(2);
  });

  it('a saved catalog entry is said to be saved', async () => {
    const w = WINDOWS.find((x) => x.title === 'change a catalog entry')!;
    const { box } = await open(w);
    w.fill!(box);
    confirmIn(box, 'Save changes');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Example App saved.' }));
  });

  it('a blocked phone stays on the page as blocked while the list is read, and focus stays on the page', async () => {
    const w = WINDOWS.find((x) => x.title === "block a user's phone")!;
    const { box } = await open(w);
    const reads = hold(fetchWithAuth, '/admin/users/user%2F1/mobile-devices');
    w.fill!(box);
    confirmIn(box, 'Block device');
    await waitFor(() => expect(reads).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // The read has not answered yet.
    expect(screen.getByText('Example Phone')).toBeInTheDocument();
    expect(screen.getByText('Blocked', { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Block this device/ })).toBeNull();
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: expect.stringContaining('Device blocked. Example Person') });
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());

    await act(async () => reads[0]!.answer({ devices: [{ ...phone, status: 'blocked' }] }));
    expect(screen.getByText('Blocked', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  });
});

it('an override that needs a second factor is told in the window, with the queue still there', async () => {
  const { box } = await open(WINDOWS.find((w) => w.title === 'approve with an override')!, () => answer({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403));
  confirmIn(box, 'Approve with override');
  expect(await within(box).findByRole('alert')).toHaveTextContent('Sign in again with your second factor.');
  expect(screen.getAllByTestId('trust-queue-fraud-restore-partner/1')[0]).toBeInTheDocument();
});

describe('after a yes', () => {
  it('the kill switch takes its card away while the state is read, then shows the new state, and focus stays on the page', async () => {
    const w = WINDOWS.find((x) => x.title === 'stop AI for everyone')!;
    const { box } = await open(w, () => answer({ data: { killed: true, epoch: 5 } }));
    w.fill!(box);
    const reads = hold(fetchWithAuth, '/admin/ai-kill-state');
    confirmIn(box, 'Kill AI actions');
    await waitFor(() => expect(reads).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // The read has not answered yet: no state is shown, and not the old one.
    expect(screen.queryByTestId('ai-kill-switch-status-badge')).toBeNull();
    expect(screen.queryByTestId('ai-kill-switch-toggle')).toBeNull();
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());

    // Were the read to fail, what the switch itself answered stays.
    await act(async () => reads[0]!.fail());
    expect(screen.getByTestId('ai-kill-switch-status-badge')).toHaveTextContent('Unattended AI actions killed');
    expect(screen.getByTestId('ai-kill-switch-epoch')).toHaveTextContent('5');
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  it('a finished verification can be closed while the list is still being read', async () => {
    const w = WINDOWS.find((x) => x.title === 'run a verification')!;
    const { box } = await open(w, () => answer({ passed: true, steps: [] }));
    w.fill!(box);
    const before = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => (init?.method ? before(url, init) : new Promise(() => {})));
    confirmIn(box, 'Run');
    await within(box).findByText('Passed');
    confirmIn(box, 'Cancel');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

it('the override question shows the typed reason, and a no keeps it for the next time', async () => {
  const { box, opener } = await open(WINDOWS.find((w) => w.title === 'approve with an override')!);
  expect(box).toHaveTextContent('Checked by hand');
  confirmIn(box, 'Cancel');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(opener);
  const again = await dialog('Approve Example MSP?');
  expect(within(again).getByLabelText(/^Reason/)).toHaveValue('Checked by hand');
  // Nothing was typed in this window yet: it closes without a question.
  fireEvent.keyDown(again, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('the question keeps the entry it was opened for when the list is read again', async () => {
  const { box } = await open(WINDOWS.find((w) => w.title === 'delete a catalog entry')!);
  serve(fetchWithAuth, { '/third-party-catalog': { items: [{ ...catalogEntry, id: 'app-2', friendlyName: 'Another App' }], total: 1 } });
  fireEvent.click(screen.getByTestId('catalog-refresh'));
  await screen.findAllByText('Another App');
  confirmIn(box, 'Delete');
  await waitFor(() => expect(writesOf(fetchWithAuth).map(([url]) => url)).toEqual(['/third-party-catalog/app-1']));
});

it('a form keeps what was typed when the list is read again', async () => {
  const w = WINDOWS.find((x) => x.title === 'a new revision')!;
  const { box } = await open(w);
  w.fill!(box);
  serve(fetchWithAuth, { '/admin/llm-provider-catalog': [] });
  fireEvent.click(screen.getByTestId('llm-catalog-refresh'));
  await screen.findByTestId('llm-catalog-empty');
  expect(screen.getByTestId('llm-catalog-revision-baseurl')).toHaveValue('https://new.example.com');
});

it.each(WINDOWS.filter((w) => w.fill && !w.title.includes('revision')).map((w) => [w.title, w] as const))('%s opens in a field or on its first control, not on the scrolling part', async (_title, w) => {
  const { box } = await open(w);
  await waitFor(() => expect(box).toContainElement(document.activeElement as HTMLElement));
  expect(document.activeElement?.matches('input, textarea, select, button')).toBe(true);
});

it.each(WINDOWS.filter((w) => ['approve with an override', 'restrict a partner', 'suspend a partner', 'restore a partner', 'delete a catalog entry'].includes(w.title)).map((w) => [w.title, w] as const))(
  '%s: on a low screen the text scrolls and the buttons stay, and it opens on Cancel',
  async (_title, w) => {
    const { box } = await open(w);
    const text = within(box).getByRole('group', { name: w.name });
    expect(text).toHaveClass('overflow-y-auto');
    expect(text).not.toContainElement(within(box).getByRole('button', { name: w.confirm }));
    await waitFor(() => expect(within(box).getByRole('button', { name: 'Cancel' })).toHaveFocus());
  },
);

describe('another organization is selected', () => {
  const urlOf = (id: string) => `/admin/orgs/${id}/oauth-clients`;

  it('closes the question about an app of the former one', async () => {
    const { box } = await open(WINDOWS.find((w) => w.title === 'block an app')!);
    serve(fetchWithAuth, { [urlOf('org%202')]: { clients: [{ ...connectedApp, clientId: 'c2', displayName: 'Other App' }] } });
    act(() => org.select('org 2'));
    await screen.findByText('Other App');
    expect(box).not.toBeInTheDocument();
    expect(screen.queryByText('Example App')).toBeNull();
  });

  it('drops the late answer of the former one', async () => {
    let late!: (r: Response) => void;
    fetchWithAuth.mockImplementation((url: string) =>
      url === urlOf('org%201')
        ? new Promise((resolve) => { late = resolve; })
        : Promise.resolve(answer({ clients: [{ ...connectedApp, clientId: 'c2', displayName: 'Other App' }] })));
    render(<OrgConnectedAppsPage />);
    act(() => org.select('org 2'));
    await screen.findByText('Other App');
    await act(async () => late(answer({ clients: [connectedApp] })));
    expect(screen.queryByText('Example App')).toBeNull();
    expect(screen.getByText('Other App')).toBeInTheDocument();
  });

  it('a block that is refused after the switch is told with the name of its organization', async () => {
    let settle!: (r: Response) => void;
    const w = WINDOWS.find((x) => x.title === 'block an app')!;
    const { box } = await open({ ...w, reads: { [urlOf('org%202')]: { clients: [] } } }, () => new Promise((resolve) => { settle = resolve; }));
    w.fill!(box);
    confirmIn(box, 'Block org-wide');
    await waitFor(() => expect(writesOf(fetchWithAuth)).toHaveLength(1));
    act(() => org.select('org 2'));
    await act(async () => settle(refusal()));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'Example Customer: Refused by the server' }));
  });
});

it('a request whose user is gone cannot be decided, and says so', async () => {
  serve(fetchWithAuth, { '/admin/account-deletion-requests/req%2F1': { ...deletionRequest, user: null } });
  render(<AccountDeletionRequestDetail requestId="req/1" />);
  const approve = await openDeletion('Approve and queue for processing')();
  expect(approve).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getAllByText('The user of this request no longer exists.').length).toBeGreaterThan(0);
});
