/**
 * What the organization record does around its states: where focus goes, that
 * there is one first-level heading, and what its dialogs are opened for.
 */
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: () => undefined }) }));
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { showToast } from '@/components/shared/Toast';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import OrganizationRecordPage from './OrganizationRecordPage';

const perms = vi.hoisted(() => ({ current: [] as Array<{ resource: string; action: string }> }));
vi.mock('@/lib/permissions', async (orig) => {
  const real = await orig<typeof import('@/lib/permissions')>();
  return {
    ...real,
    usePermissions: () => ({
      permissions: perms.current,
      can: (r: never, a: never) => real.hasPermission(perms.current as never, r, a),
    }),
  };
});
const auth = vi.hoisted(() => ({ scope: 'partner' }));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: auth.scope, orgId: null, partnerId: 'p1' } }),
}));
vi.mock('@/stores/auth', async (orig) => ({ ...(await orig<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
const dialogs = vi.hoisted(() => ({ message: vi.fn(), merge: vi.fn() }));
vi.mock('@/components/endpointMessages/SendMessageDialog', () => ({
  default: (props: { open: boolean }) => {
    dialogs.message(props);
    return props.open ? <div data-testid="message-dialog" /> : null;
  },
}));
vi.mock('@/components/settings/MergeOrgModal', () => ({
  default: (props: unknown) => {
    dialogs.merge(props);
    return <div data-testid="merge-dialog" />;
  },
}));
vi.mock('./OrgOverviewTab', () => ({ default: () => <p>Overview</p> }));

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const RECORD = { id: ORG, name: 'Acme Dental', status: 'active', type: 'customer', createdAt: '2026-01-05T00:00:00.000Z' };
const ARCHIVED = { ...RECORD, status: 'archived', archived: true };
const SUSPENDED = { ...RECORD, partnerId: 'p1', status: 'suspended' };
const BETA = { id: OTHER, partnerId: 'p1', name: 'Beta Legal', status: 'active', createdAt: '' };
const SUMMARY = { orgId: ORG, sites: { count: 1 }, contacts: { count: 0, primary: null } };
const recordPath = `/orgs/organizations/${ORG}`;
const REPORTS = '/reports?limit=1';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
type Handler = (path: string, init?: RequestInit) => Response | Promise<Response> | undefined;
/** `handler` first; without an answer from it, the usual one. */
const serve = (handler: Handler = () => undefined) =>
  vi.mocked(fetchWithAuth).mockImplementation(async (path, init) => {
    const own = await handler(String(path), init);
    if (own) return own;
    if (path === recordPath) return json(RECORD);
    return json(path === `${recordPath}/summary` ? SUMMARY : { data: [] });
  });
const readsOf = (path: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => url === path);
const oneHeading = () => {
  const all = screen.getAllByRole('heading', { level: 1 });
  expect(all).toHaveLength(1);
  return all[0]!;
};
const open = (orgId = ORG) => render(<OrganizationRecordPage orgId={orgId} />);

beforeEach(() => {
  perms.current = [{ resource: '*', action: '*' }];
  auth.scope = 'partner';
  vi.spyOn(console, 'error').mockImplementation(() => {});
  dialogs.message.mockClear();
  dialogs.merge.mockClear();
  vi.mocked(showToast).mockClear();
  vi.mocked(fetchWithAuth).mockReset();
  serve();
  window.history.replaceState({ index: 1 }, '', `/organizations/${ORG}`);
  useOrgStore.setState({
    currentOrgId: OTHER,
    allOrgs: false,
    organizationsLoaded: true,
    serviceManagementMode: 'native',
    organizations: [BETA],
    fetchOrganizations: async () => undefined,
  } as never);
});

describe('focus after an archive or a restore', () => {
  /** The archive answers, and from then on the record read gives `after`. */
  const archiveThen = (after: () => Response) => {
    let done = false;
    serve((path, init) => {
      if (path === `${recordPath}/archive` && init?.method === 'POST') {
        done = true;
        return json({ status: 'archived', purgeAt: null }, 202);
      }
      return done && path === recordPath ? after() : undefined;
    });
  };
  const archive = async () => {
    const user = userEvent.setup();
    open();
    await user.click(await screen.findByTestId('org-record-more'));
    await user.click(screen.getByTestId('org-record-archive'));
    // The dialog takes focus once, some frames after it opened.
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    await user.click(screen.getByTestId('org-archive-submit'));
    return user;
  };

  it('the result of an archive has focus, and its Close gives it to the page heading', async () => {
    archiveThen(() => json(ARCHIVED));
    const user = await archive();
    expect(await screen.findByTestId('org-record-archived-banner')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Organization archived', { exact: false, selector: '#org-archive-done-title' })).toHaveFocus());
    await user.click(screen.getByTestId('org-archive-close'));
    await waitFor(() => expect(oneHeading()).toHaveFocus());
    expect(oneHeading()).toHaveTextContent('Acme Dental');
  });

  it('Close gives focus to a heading also when the record can no longer be read', async () => {
    archiveThen(() => json({}, 403));
    const user = await archive();
    expect(await screen.findByTestId('org-record-forbidden')).toBeInTheDocument();
    await user.click(screen.getByTestId('org-archive-close'));
    await waitFor(() => expect(oneHeading()).toHaveFocus());
  });

  const restoreAnswers = (answer: () => Response) => {
    let restored = false;
    serve((path, init) => {
      if (path === `${recordPath}/restore` && init?.method === 'POST') {
        const res = answer();
        restored = res.ok;
        return res;
      }
      return path === recordPath && !restored ? json(ARCHIVED) : undefined;
    });
  };

  it('a restore gives focus to the page heading when its button goes', async () => {
    restoreAnswers(() => json({ status: 'active', recreateRequired: [] }));
    open();
    await userEvent.click(await screen.findByTestId('org-record-restore'));
    await waitFor(() => expect(screen.queryByTestId('org-record-archived-banner')).toBeNull());
    await waitFor(() => expect(oneHeading()).toHaveFocus());
  });

  it('a restore says when it withdrew a confirmed permanent deletion', async () => {
    restoreAnswers(() => json({ status: 'active', recreateRequired: [], erasureWithdrawn: true }));
    open();
    await userEvent.click(await screen.findByTestId('org-record-restore'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning', message: expect.stringMatching(/^Acme Dental restored — status: Active\. A permanent deletion of this organization was confirmed/),
    })));
  });

  it('a restore refused after a deletion has begun names the organization and not its id', async () => {
    restoreAnswers(() => json({ error: `Organization ${ORG} cannot be restored`, code: 'ERASURE_BEGUN' }, 409));
    open();
    await userEvent.click(await screen.findByTestId('org-record-restore'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: expect.stringMatching(/^Acme Dental cannot be restored: its permanent deletion has begun/),
    })));
  });

  it('a restore to a suspended organization gives focus to the heading of its card, however late the card comes', async () => {
    let restored = false;
    let answerReports!: (res: Response) => void;
    serve((path, init) => {
      if (path === `${recordPath}/restore` && init?.method === 'POST') {
        restored = true;
        return json({ status: 'active', recreateRequired: [] });
      }
      if (path === REPORTS) return new Promise<Response>((resolve) => { answerReports = resolve; });
      return path === recordPath ? (restored ? json({}, 404) : json(ARCHIVED)) : undefined;
    });
    open();
    await userEvent.click(await screen.findByTestId('org-record-restore'));
    // The check is still running: focus is on the heading that stands in for it.
    await waitFor(() => expect(oneHeading()).toHaveFocus());
    await act(async () => answerReports(json({ data: [] })));
    expect(await screen.findByTestId('org-record-lifecycle')).toContainElement(oneHeading());
    await waitFor(() => expect(oneHeading()).toHaveFocus());
  });

  it('a restore that fails leaves focus on its button, which is never disabled and sends once', async () => {
    let answer!: (res: Response) => void;
    serve((path, init) => {
      if (init?.method === 'POST') return new Promise<Response>((resolve) => { answer = resolve; });
      return path === recordPath ? json(ARCHIVED) : undefined;
    });
    open();
    const restore = await screen.findByTestId('org-record-restore');
    await userEvent.click(restore);
    // A disabled button loses focus in a browser.
    expect(restore).toBeEnabled();
    expect(restore).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(restore);
    expect(readsOf(`${recordPath}/restore`)).toHaveLength(1);
    await act(async () => answer(json({ error: 'No' }, 500)));
    await waitFor(() => expect(restore).not.toHaveAttribute('aria-disabled'));
    await waitFor(() => expect(restore).toHaveFocus());
  });
});

describe('the page has exactly one first-level heading', () => {
  const notFound = (reports: number) =>
    serve((path) => (path === recordPath ? json({}, 404) : path === REPORTS ? json({ data: [] }, reports) : undefined));

  it('on the record, and while it is read', async () => {
    open();
    expect(screen.getByTestId('org-record-loading')).toBeInTheDocument();
    expect(oneHeading()).toHaveTextContent('Organization');
    await waitFor(() => expect(oneHeading()).toHaveTextContent('Acme Dental'));
  });

  it('on the card of an inactive organization: its name', async () => {
    useOrgStore.setState({ organizations: [SUSPENDED] } as never);
    notFound(200);
    open();
    expect(await screen.findByTestId('org-record-lifecycle')).toContainElement(oneHeading());
    expect(oneHeading()).toHaveTextContent('Acme Dental');
  });

  it('on the card for a person signed in to the organization itself', () => {
    auth.scope = 'organization';
    open();
    expect(screen.getByTestId('org-record-unavailable')).toContainElement(oneHeading());
  });

  it.each([
    ['refused', 403, 'org-record-forbidden'],
    ['failed', 500, 'org-record-error'],
    ['not found', 404, 'org-record-not-found'],
  ])('when the read was %s', async (_name, status, testId) => {
    serve((path) => (path === recordPath ? json({}, status) : path === REPORTS ? json({}, 403) : undefined));
    open();
    await screen.findByTestId(testId);
    expect(oneHeading()).toHaveTextContent('Organization');
  });
});

describe('a 404 whose check for readable reports fails', () => {
  const check = (answer: () => Response | Promise<Response>) =>
    serve((path) => (path === recordPath ? json({}, 404) : path === REPORTS ? answer() : undefined));

  it.each<[string, () => Response | Promise<Response>, string]>([
    ['a 500', () => json({ error: 'Database is away' }, 500), 'Database is away'],
    ['a timeout', () => json({}, 504), 'This took too long to load'],
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch')), 'This could not be loaded'],
  ])('%s says so, with a Retry that asks again', async (_name, answer, words) => {
    check(answer);
    open();
    expect(await screen.findByTestId('org-record-check-failed')).toHaveTextContent(words);
    expect(screen.queryByTestId('org-record-not-found')).toBeNull();
    oneHeading();
    check(() => json({ data: [] }));
    await userEvent.click(screen.getByTestId('org-record-check-failed-retry'));
    expect(await screen.findByTestId('org-record-lifecycle')).toBeInTheDocument();
    expect(screen.queryByTestId('org-record-check-failed')).toBeNull();
    await waitFor(() => expect(oneHeading()).toHaveFocus());
  });

  it.each([400, 404])('a %i would come again: no Retry, but the way to the list', async (status) => {
    check(() => json({}, status));
    open();
    expect(await screen.findByTestId('org-record-check-failed')).toHaveTextContent('This could not be loaded');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByTestId('org-record-check-failed-home')).toHaveAttribute('href', '/organizations');
    oneHeading();
  });

  it('an id that is none is not found, and the reports are not asked', async () => {
    serve((path) => (path.startsWith('/orgs/organizations/undefined') ? json({}, 404) : path === REPORTS ? json({}, 400) : undefined));
    open('undefined');
    expect(await screen.findByTestId('org-record-not-found')).toBeInTheDocument();
    expect(screen.getByTestId('org-record-not-found-home')).toHaveAttribute('href', '/organizations');
    expect(readsOf(REPORTS)).toHaveLength(0);
    oneHeading();
  });

  it('a 403 has nothing to say: the organization was not found', async () => {
    check(() => json({}, 403));
    open();
    expect(await screen.findByTestId('org-record-not-found')).toBeInTheDocument();
    expect(screen.queryByTestId('org-record-check-failed')).toBeNull();
  });

  it('shows the card when the list names the organization in the meantime', async () => {
    check(() => {
      useOrgStore.setState({ organizations: [SUSPENDED] } as never);
      return json({}, 500);
    });
    open();
    expect(await screen.findByTestId('org-record-lifecycle')).toHaveTextContent('Acme Dental');
  });

  it('an ended session is left to the sign-in redirect', async () => {
    check(() => json({}, 401));
    open();
    await waitFor(() => expect(screen.queryByTestId('org-record-loading')).toBeNull());
    expect(screen.queryByTestId('org-record-check-failed')).toBeNull();
    expect(screen.queryByTestId('org-record-not-found')).toBeNull();
    oneHeading();
  });
});

describe('Send message and Merge', () => {
  it('Send message goes to the whole organization of the record, not to the one in the switcher', async () => {
    open();
    await userEvent.click(await screen.findByTestId('org-record-send-message'));
    expect(screen.getByTestId('message-dialog')).toBeInTheDocument();
    expect(dialogs.message).toHaveBeenLastCalledWith(expect.objectContaining({ open: true, targets: { orgId: ORG } }));
  });

  it('an archived organization has no Send message', async () => {
    serve((path) => (path === recordPath ? json(ARCHIVED) : undefined));
    open();
    await screen.findByTestId('org-record-archived-banner');
    expect(screen.queryByTestId('org-record-send-message')).toBeNull();
  });

  it('in partner scope Merge takes this organization and offers the partner\'s others', async () => {
    open();
    await userEvent.click(await screen.findByTestId('org-record-more'));
    await userEvent.click(screen.getByTestId('org-record-merge'));
    expect(await screen.findByTestId('merge-dialog')).toBeInTheDocument();
    expect(dialogs.merge).toHaveBeenLastCalledWith(
      expect.objectContaining({ loserOrg: expect.objectContaining({ id: ORG, name: 'Acme Dental' }), orgs: [BETA] }),
    );
  });

  describe('after a merge of the organization that the header shows', () => {
    type MergeProps = {
      onMerged: (loserId: string, survivorId: string) => void;
      onProgressUnknown: (merge: { loser: object; survivor?: object; jobId: string }) => void;
    };
    const mergeProps = async () => {
      useOrgStore.setState({ currentOrgId: ORG, organizations: [{ ...BETA, id: ORG, name: 'Acme Dental' }, BETA] } as never);
      open();
      await userEvent.click(await screen.findByTestId('org-record-more'));
      await userEvent.click(screen.getByTestId('org-record-merge'));
      await screen.findByTestId('merge-dialog');
      return dialogs.merge.mock.lastCall![0] as MergeProps;
    };

    it('the surviving organization is selected, and the page says so', async () => {
      const { onMerged } = await mergeProps();
      act(() => onMerged(ORG, OTHER));
      expect(useOrgStore.getState()).toMatchObject({ currentOrgId: OTHER, allOrgs: false });
      expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Switched to Beta Legal' });
    });

    it('also when the dialog closed without the result', async () => {
      const { onProgressUnknown } = await mergeProps();
      act(() => onProgressUnknown({ loser: RECORD, survivor: BETA, jobId: 'j1' }));
      expect(useOrgStore.getState()).toMatchObject({ currentOrgId: OTHER, allOrgs: false });
    });

    it('all organizations when the survivor is not known', async () => {
      const { onMerged, onProgressUnknown } = await mergeProps();
      act(() => onMerged(ORG, 'not-in-the-list'));
      expect(useOrgStore.getState()).toMatchObject({ currentOrgId: null, allOrgs: true });
      act(() => useOrgStore.setState({ currentOrgId: ORG, allOrgs: false }));
      act(() => onProgressUnknown({ loser: RECORD, jobId: 'j1' }));
      expect(useOrgStore.getState()).toMatchObject({ currentOrgId: null, allOrgs: true });
      expect(showToast).not.toHaveBeenCalled();
    });
  });

  it('in system scope there is Archive and no Merge', async () => {
    auth.scope = 'system';
    open();
    await userEvent.click(await screen.findByTestId('org-record-more'));
    expect(screen.getByTestId('org-record-archive')).toBeInTheDocument();
    expect(screen.queryByTestId('org-record-merge')).toBeNull();
  });
});
