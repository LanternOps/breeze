import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import ContactsCard from './ContactsCard';

const fetchWithAuthMock = vi.fn();
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuthMock(...a),
}));

const navigateToMock = vi.fn();
vi.mock('@/lib/navigation', () => ({
  navigateTo: (...a: unknown[]) => navigateToMock(...a),
}));

const showToastMock = vi.fn();
vi.mock('../shared/Toast', () => ({
  showToast: (...a: unknown[]) => showToastMock(...a),
}));

const scopeChanged = vi.hoisted(() => ({ current: null as (() => void) | null }));
vi.mock('@/hooks/useScopeChange', () => ({ useScopeChange: (fn: () => void) => { scopeChanged.current = fn; } }));

const canMock = vi.fn((_resource: string, _action: string) => true);
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: canMock }) }));
// The start form of a recipe asks for it.
vi.mock('@/lib/siteLimit', () => ({ useSiteLimit: () => 'none' }));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const SITE_HQ = '22222222-2222-4222-8222-222222222222';
const SITE_DEPOT = '33333333-3333-4333-8333-333333333333';

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  );
}

const SITES = [
  { id: SITE_HQ, orgId: ORG_ID, name: 'HQ' },
  { id: SITE_DEPOT, orgId: ORG_ID, name: 'Depot' },
];

const CONTACTS = [
  {
    id: 'c-ada', orgId: ORG_ID, siteId: null, name: 'Ada Byron', email: 'ada@acme.test',
    phone: '555-0100', mobile: null, title: 'CTO', roles: ['technical', 'escalation'],
    isPrimary: true, notes: null, createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'c-grace', orgId: ORG_ID, siteId: SITE_HQ, name: 'Grace Hopper',
    email: 'grace@acme.test', phone: null, mobile: '555-0199', title: 'Site lead',
    roles: ['site'], isPrimary: true, notes: null, createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'c-alan', orgId: ORG_ID, siteId: SITE_DEPOT, name: 'Alan Turing',
    email: null, phone: '555-0111', mobile: null, title: null, roles: [],
    isPrimary: false, notes: null, createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

/** Routes by URL so the contacts list and the sites list can't shadow each other. */
function mockApi(options: {
  contacts?: unknown;
  contactsStatus?: number;
  sites?: unknown;
  sitesStatus?: number;
  portalUsers?: unknown;
  portalUsersStatus?: number;
} = {}) {
  fetchWithAuthMock.mockImplementation((url: string) => {
    if (url.includes('/portal-users')) {
      return jsonResponse(options.portalUsers ?? { data: [] }, options.portalUsersStatus ?? 200);
    }
    if (url.startsWith('/orgs/sites')) {
      return jsonResponse(
        options.sites ?? { data: SITES, pagination: { page: 1, limit: 50, total: SITES.length } },
        options.sitesStatus ?? 200,
      );
    }
    return jsonResponse(
      options.contacts
        ?? { data: CONTACTS, pagination: { page: 1, limit: 25, total: CONTACTS.length } },
      options.contactsStatus ?? 200,
    );
  });
}

const LIST_PREFIX = `/orgs/organizations/${ORG_ID}/contacts`;

/**
 * Every contacts-LIST GET requested so far, oldest first.
 *
 * Deliberately not "every URL containing /contacts": the create POST shares this
 * exact URL and the delete DELETE also matches that substring, so a looser
 * filter counts the mutation itself as the refetch and the "refetches" assertion
 * passes even with the refetch deleted.
 */
function listCalls(): string[] {
  return fetchWithAuthMock.mock.calls
    .filter((c) => {
      const url = c[0] as string;
      if (!url.startsWith(LIST_PREFIX)) return false;
      const method = (c[1] as RequestInit | undefined)?.method;
      return method === undefined || method.toUpperCase() === 'GET';
    })
    .map((c) => c[0] as string);
}

function mutationCalls(): Array<[string, RequestInit]> {
  return fetchWithAuthMock.mock.calls
    .filter((c) => typeof c[1] === 'object' && c[1] !== null && 'method' in (c[1] as object))
    .map((c) => [c[0] as string, c[1] as RequestInit]);
}

async function renderCard() {
  render(<ContactsCard orgId={ORG_ID} />);
  await waitFor(() => expect(screen.getByTestId('org-contacts-table')).toBeInTheDocument());
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/organizations/o1#contacts');
});

/** Presses Delete on a row and confirms the question. */
async function deleteContact(id: string) {
  fireEvent.click(screen.getByTestId(`org-contacts-delete-${id}`));
  fireEvent.click(await screen.findByTestId('org-contacts-delete-confirm'));
}

describe('ContactsCard list', () => {
  it('renders every contact with its site attribution and primary marker', async () => {
    mockApi();
    await renderCard();

    expect(screen.getByTestId('org-contacts-row-c-ada')).toHaveTextContent('Ada Byron');
    expect(screen.getByTestId('org-contacts-row-c-grace')).toHaveTextContent('Grace Hopper');

    // An org-level contact is attributed to the organization, not to a site.
    expect(screen.getByTestId('org-contacts-site-c-ada')).toHaveTextContent('Organization');
    // A site-pinned contact resolves to the site NAME, not its uuid.
    expect(screen.getByTestId('org-contacts-site-c-grace')).toHaveTextContent('HQ');
    expect(screen.getByTestId('org-contacts-site-c-alan')).toHaveTextContent('Depot');

    // Primary is per SCOPE: an org can hold an org-level primary and one per site.
    expect(screen.getByTestId('org-contacts-primary-c-ada')).toHaveTextContent('Primary (organization)');
    expect(screen.getByTestId('org-contacts-primary-c-grace')).toHaveTextContent('Primary (HQ)');
    expect(screen.queryByTestId('org-contacts-primary-c-alan')).not.toBeInTheDocument();
  });

  it('renders roles as badges', async () => {
    mockApi();
    await renderCard();
    const roles = screen.getByTestId('org-contacts-roles-c-ada');
    expect(roles).toHaveTextContent('Technical');
    expect(roles).toHaveTextContent('Escalation');
  });

  it('reads its sites from the tab organization, not the globally selected one', async () => {
    mockApi();
    await renderCard();
    const siteCall = fetchWithAuthMock.mock.calls.find((c) => (c[0] as string).startsWith('/orgs/sites'));
    expect(String(siteCall?.[0])).toContain(`/orgs/sites?organizationId=${ORG_ID}&`);
  });

  it('shows an empty state rather than a bare table', async () => {
    mockApi({ contacts: { data: [], pagination: { page: 1, limit: 25, total: 0 } } });
    render(<ContactsCard orgId={ORG_ID} />);
    await waitFor(() => expect(screen.getByTestId('org-contacts-empty')).toBeInTheDocument());
  });

  it('shows a retryable error when the list fails', async () => {
    mockApi({ contacts: { error: 'boom' }, contactsStatus: 500 });
    render(<ContactsCard orgId={ORG_ID} />);
    await waitFor(() => expect(screen.getByTestId('org-contacts-load-error')).toBeInTheDocument());
  });

  it('redirects to login on a 401 rather than rendering an error', async () => {
    mockApi({ contacts: { error: 'Unauthorized' }, contactsStatus: 401 });
    render(<ContactsCard orgId={ORG_ID} />);
    await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/login', { replace: true }));
    expect(screen.queryByTestId('org-contacts-load-error')).not.toBeInTheDocument();
  });
});

describe('ContactsCard filters', () => {
  it('sends siteId=none for the organization-level filter', async () => {
    mockApi();
    await renderCard();
    // The words of a filter stand apart from its select.
    for (const filter of ['site', 'role']) {
      expect(screen.getByTestId(`org-contacts-filter-${filter}`).closest('label')).toHaveClass('flex', 'gap-x-2');
    }
    fireEvent.change(screen.getByTestId('org-contacts-filter-site'), { target: { value: 'none' } });
    await waitFor(() => expect(listCalls().at(-1)).toContain('siteId=none'));
  });

  it('sends the site uuid when a site is picked', async () => {
    mockApi();
    await renderCard();
    fireEvent.change(screen.getByTestId('org-contacts-filter-site'), { target: { value: SITE_HQ } });
    await waitFor(() => expect(listCalls().at(-1)).toContain(`siteId=${SITE_HQ}`));
  });

  it('sends the role filter and omits it again when cleared', async () => {
    mockApi();
    await renderCard();
    fireEvent.change(screen.getByTestId('org-contacts-filter-role'), { target: { value: 'billing' } });
    await waitFor(() => expect(listCalls().at(-1)).toContain('role=billing'));

    fireEvent.change(screen.getByTestId('org-contacts-filter-role'), { target: { value: '' } });
    await waitFor(() => expect(listCalls().at(-1)).not.toContain('role='));
  });

  it('opens again on the filters and page the address names, with one read', async () => {
    mockApi({ contacts: { data: CONTACTS, pagination: { page: 2, limit: 25, total: 60 } } });
    window.history.replaceState(null, '', `/organizations/o1#contacts&contacts.site=${SITE_HQ}&contacts.role=billing&contacts.page=2`);
    await renderCard();
    expect(listCalls()).toHaveLength(1);
    expect(listCalls()[0]).toContain('page=2');
    expect(listCalls()[0]).toContain(`siteId=${SITE_HQ}`);
    expect(listCalls()[0]).toContain('role=billing');
    expect(screen.getByTestId('org-contacts-filter-role')).toHaveValue('billing');
  });

  it('shows a site the address names and the list of sites does not have, so it can be taken off', async () => {
    mockApi();
    const gone = '99999999-9999-4999-8999-999999999999';
    window.history.replaceState(null, '', `/organizations/o1#contacts&contacts.site=${gone}`);
    await renderCard();
    const select = screen.getByTestId('org-contacts-filter-site');
    await waitFor(() => expect(select).toHaveDisplayValue('Site unavailable'));
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(listCalls().at(-1)).not.toContain('siteId='));
  });

  it('says that no contact matches the filters, and clears them', async () => {
    mockApi({ contacts: { data: [], pagination: { page: 1, limit: 25, total: 0 } } });
    window.history.replaceState(null, '', '/organizations/o1#contacts&contacts.role=billing');
    render(<ContactsCard orgId={ORG_ID} />);
    expect(await screen.findByTestId('org-contacts-no-match')).toHaveTextContent('No contacts match');
    expect(screen.queryByTestId('org-contacts-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('org-contacts-no-match-clear-filters'));
    expect(await screen.findByTestId('org-contacts-empty')).toBeInTheDocument();
    expect(window.location.hash).toBe('#contacts');
  });

  it('leaves out a filter the address names that cannot exist', async () => {
    mockApi();
    window.history.replaceState(null, '', '/organizations/o1#contacts&contacts.site=nope&contacts.role=nope&contacts.page=-2');
    await renderCard();
    expect(listCalls()[0]).not.toMatch(/siteId=|role=/);
    expect(listCalls()[0]).toContain('page=1&');
  });

  it('returns to page 1 when a filter changes', async () => {
    mockApi({ contacts: { data: CONTACTS, pagination: { page: 2, limit: 25, total: 60 } } });
    await renderCard();
    fireEvent.click(screen.getByTestId('org-contacts-next'));
    await waitFor(() => expect(listCalls().at(-1)).toContain('page=2'));

    fireEvent.change(screen.getByTestId('org-contacts-filter-role'), { target: { value: 'admin' } });
    await waitFor(() => expect(listCalls().at(-1)).toContain('page=1'));
  });
});

describe('ContactsCard mutations', () => {
  async function openAddForm() {
    fireEvent.click(screen.getByTestId('org-contacts-add-button'));
    await waitFor(() => expect(screen.getByTestId('contact-form')).toBeInTheDocument());
  }

  it('creates a contact and refetches the list instead of patching state locally', async () => {
    mockApi();
    await renderCard();
    const listsBefore = listCalls().length;
    await openAddForm();

    fireEvent.change(screen.getByTestId('contact-form-name-input'), { target: { value: 'Katherine Johnson' } });
    fireEvent.change(screen.getByTestId('contact-form-email-input'), { target: { value: 'kj@acme.test' } });
    fireEvent.change(screen.getByTestId('contact-form-site-select'), { target: { value: SITE_HQ } });
    fireEvent.click(screen.getByTestId('contact-form-role-billing'));
    fireEvent.click(screen.getByTestId('contact-form-primary-input'));
    fireEvent.click(screen.getByTestId('contact-form-submit'));

    await waitFor(() => expect(mutationCalls().length).toBe(1));
    const [url, init] = mutationCalls()[0]!;
    expect(url).toBe(`/orgs/organizations/${ORG_ID}/contacts`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      siteId: SITE_HQ,
      name: 'Katherine Johnson',
      email: 'kj@acme.test',
      roles: ['billing'],
      isPrimary: true,
    });

    // Promoting a primary DEMOTES the previous one server-side, so the list is
    // refetched rather than patched — a local patch would leave two rows
    // claiming the same scope.
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(listsBefore));
  });

  it('updates a contact through the contact-scoped PATCH path, sending the whole form', async () => {
    mockApi();
    await renderCard();
    // c-ada carries roles and isPrimary, so a partial assertion here would miss
    // the fields the PATCH actually overwrites — the whole draft is sent.
    fireEvent.click(screen.getByTestId('org-contacts-edit-c-ada'));
    await waitFor(() => expect(screen.getByTestId('contact-form')).toBeInTheDocument());

    expect(screen.getByTestId('contact-form-name-input')).toHaveValue('Ada Byron');
    fireEvent.change(screen.getByTestId('contact-form-title-input'), { target: { value: 'Chief Analyst' } });
    fireEvent.click(screen.getByTestId('contact-form-submit'));

    await waitFor(() => expect(mutationCalls().length).toBe(1));
    const [url, init] = mutationCalls()[0]!;
    // The update route carries no organization — reach is re-asserted server-side.
    expect(url).toBe('/orgs/contacts/c-ada');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body as string)).toEqual({
      siteId: null,
      name: 'Ada Byron',
      email: 'ada@acme.test',
      phone: '555-0100',
      mobile: null,
      title: 'Chief Analyst',
      notes: null,
      roles: ['technical', 'escalation'],
      isPrimary: true,
    });
  });

  it('un-pins a site-scoped contact to organization level with an explicit null', async () => {
    mockApi();
    await renderCard();
    fireEvent.click(screen.getByTestId('org-contacts-edit-c-grace'));
    await waitFor(() => expect(screen.getByTestId('contact-form')).toBeInTheDocument());
    expect(screen.getByTestId('contact-form-site-select')).toHaveValue(SITE_HQ);

    fireEvent.change(screen.getByTestId('contact-form-site-select'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('contact-form-submit'));

    await waitFor(() => expect(mutationCalls().length).toBe(1));
    const body = JSON.parse(mutationCalls()[0]![1].body as string);
    expect(body.siteId).toBeNull();
    // Un-pinning must not quietly drop the rest of the person.
    expect(body.roles).toEqual(['site']);
    expect(body.isPrimary).toBe(true);
  });

  it('refetches after an isPrimary toggle, because the server demotes the old primary', async () => {
    mockApi();
    await renderCard();
    const listsBefore = listCalls().length;
    fireEvent.click(screen.getByTestId('org-contacts-edit-c-alan'));
    await waitFor(() => expect(screen.getByTestId('contact-form')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('contact-form-primary-input'));
    fireEvent.click(screen.getByTestId('contact-form-submit'));

    await waitFor(() => expect(mutationCalls().length).toBe(1));
    expect(JSON.parse(mutationCalls()[0]![1].body as string).isPrimary).toBe(true);
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(listsBefore));
  });

  it('closes the form once a create succeeds', async () => {
    mockApi();
    await renderCard();
    fireEvent.click(screen.getByTestId('org-contacts-add-button'));
    await waitFor(() => expect(screen.getByTestId('contact-form')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('contact-form-name-input'), { target: { value: 'Katherine Johnson' } });
    fireEvent.click(screen.getByTestId('contact-form-submit'));
    await waitFor(() => expect(screen.queryByTestId('contact-form')).not.toBeInTheDocument());
  });

  it('clears a field with an explicit null rather than an empty string', async () => {
    mockApi();
    await renderCard();
    fireEvent.click(screen.getByTestId('org-contacts-edit-c-ada'));
    await waitFor(() => expect(screen.getByTestId('contact-form')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('contact-form-phone-input'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('contact-form-submit'));

    await waitFor(() => expect(mutationCalls().length).toBe(1));
    const body = JSON.parse(mutationCalls()[0]![1].body as string);
    // An omitted key would leave the stored value alone; only an explicit null clears.
    expect(body.phone).toBeNull();
    // siteId null un-pins to organization level.
    expect(body.siteId).toBeNull();
  });

  it('deletes a contact after confirmation and refetches', async () => {
    mockApi();
    await renderCard();
    const listsBefore = listCalls().length;
    await deleteContact('c-alan');

    await waitFor(() => expect(mutationCalls().length).toBe(1));
    const [url, init] = mutationCalls()[0]!;
    expect(url).toBe('/orgs/contacts/c-alan');
    expect(init.method).toBe('DELETE');
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(listsBefore));
  });

  it('asks in the shared question, and does not delete when it is dismissed', async () => {
    const browserQuestion = vi.spyOn(window, 'confirm');
    mockApi();
    await renderCard();
    fireEvent.click(screen.getByTestId('org-contacts-delete-c-alan'));
    expect(await screen.findByTestId('org-contacts-delete-question')).toHaveTextContent('Alan Turing');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('org-contacts-delete-question')).toBeNull());
    expect(mutationCalls()).toHaveLength(0);
    expect(browserQuestion).not.toHaveBeenCalled();
  });

  it('says that the result is not known when no answer came, reads again and does not repeat', async () => {
    mockApi();
    await renderCard();
    const before = listCalls().length;
    fireEvent.click(screen.getByTestId('org-contacts-delete-c-alan'));
    fetchWithAuthMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(await screen.findByTestId('org-contacts-delete-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('Alan Turing') })));
    expect(showToastMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(before));
    expect(mutationCalls()).toHaveLength(1);
  });

  it('a change of the organization at the top closes the question and the form', async () => {
    mockApi();
    await renderCard();
    await openAddForm();
    fireEvent.click(screen.getByTestId('org-contacts-delete-c-alan'));
    await screen.findByTestId('org-contacts-delete-question');
    act(() => scopeChanged.current?.());
    await waitFor(() => expect(screen.queryByTestId('org-contacts-delete-question')).toBeNull());
    expect(screen.queryByTestId('contact-form')).toBeNull();
    expect(mutationCalls()).toHaveLength(0);
  });

  it('surfaces a server 400 through runAction and keeps the form filled', async () => {
    mockApi();
    await renderCard();
    await openAddForm();
    fireEvent.change(screen.getByTestId('contact-form-name-input'), { target: { value: 'Katherine Johnson' } });

    fetchWithAuthMock.mockReturnValueOnce(
      jsonResponse({ error: 'Site does not belong to this organization', code: 'site-not-in-org' }, 400),
    );
    fireEvent.click(screen.getByTestId('contact-form-submit'));

    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: 'Site does not belong to this organization',
        }),
      ),
    );
    // The form stays open with the operator's input intact — a refused save that
    // wipes the draft costs them the retype.
    expect(screen.getByTestId('contact-form')).toBeInTheDocument();
    expect(screen.getByTestId('contact-form-name-input')).toHaveValue('Katherine Johnson');
  });

  it('refuses to submit a contact with no identifier', async () => {
    mockApi();
    await renderCard();
    await openAddForm();
    expect(screen.getByTestId('contact-form-submit')).toBeDisabled();
    expect(screen.getByTestId('contact-form-identifier-hint')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('contact-form-phone-input'), { target: { value: '555-0000' } });
    expect(screen.getByTestId('contact-form-submit')).toBeEnabled();
  });

  it('routes a 401 on save to the login redirect without a toast', async () => {
    mockApi();
    await renderCard();
    await openAddForm();
    fireEvent.change(screen.getByTestId('contact-form-name-input'), { target: { value: 'Katherine' } });

    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ error: 'Unauthorized' }, 401));
    fireEvent.click(screen.getByTestId('contact-form-submit'));
    await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/login', { replace: true }));
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });
});

// #9954: the org record's header shows the primary contact from the summary,
// which this card cannot see. The card says when it wrote; the host refetches.
describe('ContactsCard — tells its host when contacts changed (#9954)', () => {
  async function renderWithCallback() {
    const onContactsChanged = vi.fn();
    render(<ContactsCard orgId={ORG_ID} onContactsChanged={onContactsChanged} />);
    await waitFor(() => expect(screen.getByTestId('org-contacts-table')).toBeInTheDocument());
    return onContactsChanged;
  }

  it('after a create succeeds', async () => {
    mockApi();
    const onContactsChanged = await renderWithCallback();
    fireEvent.click(screen.getByTestId('org-contacts-add-button'));
    await waitFor(() => expect(screen.getByTestId('contact-form')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('contact-form-name-input'), { target: { value: 'Katherine Johnson' } });
    fireEvent.click(screen.getByTestId('contact-form-submit'));
    await waitFor(() => expect(onContactsChanged).toHaveBeenCalledTimes(1));
  });

  it('after an edit succeeds', async () => {
    mockApi();
    const onContactsChanged = await renderWithCallback();
    fireEvent.click(screen.getByTestId('org-contacts-edit-c-alan'));
    await waitFor(() => expect(screen.getByTestId('contact-form')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('contact-form-primary-input'));
    fireEvent.click(screen.getByTestId('contact-form-submit'));
    await waitFor(() => expect(onContactsChanged).toHaveBeenCalledTimes(1));
  });

  it('after a delete succeeds', async () => {
    mockApi();
    const onContactsChanged = await renderWithCallback();
    await deleteContact('c-ada');
    await waitFor(() => expect(onContactsChanged).toHaveBeenCalledTimes(1));
  });

  it('not when the save is refused', async () => {
    mockApi();
    const onContactsChanged = await renderWithCallback();
    fireEvent.click(screen.getByTestId('org-contacts-add-button'));
    await waitFor(() => expect(screen.getByTestId('contact-form')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('contact-form-name-input'), { target: { value: 'Katherine Johnson' } });
    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ error: 'Nope' }, 400));
    fireEvent.click(screen.getByTestId('contact-form-submit'));
    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })),
    );
    expect(onContactsChanged).not.toHaveBeenCalled();
  });

  it('after a delete that may have happened (500 without a code)', async () => {
    mockApi();
    const onContactsChanged = await renderWithCallback();
    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ error: 'Internal Server Error' }, 500));
    await deleteContact('c-ada');
    await waitFor(() => expect(onContactsChanged).toHaveBeenCalledTimes(1));
    expect(showToastMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'warning' }));
  });

  it('not when the delete is refused', async () => {
    mockApi();
    const onContactsChanged = await renderWithCallback();
    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ error: 'Nope' }, 409));
    await deleteContact('c-ada');
    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })),
    );
    expect(onContactsChanged).not.toHaveBeenCalled();
  });

  it('a throwing host callback does not turn a saved contact into an error toast', async () => {
    mockApi();
    const onContactsChanged = vi.fn(() => { throw new Error('host broke'); });
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<ContactsCard orgId={ORG_ID} onContactsChanged={onContactsChanged} />);
    await waitFor(() => expect(screen.getByTestId('org-contacts-table')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('org-contacts-add-button'));
    await waitFor(() => expect(screen.getByTestId('contact-form')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('contact-form-name-input'), { target: { value: 'Katherine Johnson' } });
    fireEvent.click(screen.getByTestId('contact-form-submit'));
    await waitFor(() => expect(screen.queryByTestId('contact-form')).not.toBeInTheDocument());
    expect(onContactsChanged).toHaveBeenCalledTimes(1);
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(consoleSpy).toHaveBeenCalledWith('[ContactsCard] onContactsChanged threw', expect.any(Error));
    consoleSpy.mockRestore();
  });
});

describe('ContactsCard import panel', () => {
  it('toggles the CSV importer inline', async () => {
    mockApi();
    await renderCard();
    expect(screen.queryByTestId('bulk-contact-import-panel')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('org-contacts-import-button'));
    await waitFor(() =>
      expect(screen.getByTestId('bulk-contact-import-panel')).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByTestId('bulk-contact-import-close'));
    await waitFor(() =>
      expect(screen.queryByTestId('bulk-contact-import-panel')).not.toBeInTheDocument(),
    );
  });

  it('refetches the list, and tells its host, once the embedded importer actually writes', async () => {
    mockApi();
    const onContactsChanged = vi.fn();
    render(<ContactsCard orgId={ORG_ID} onContactsChanged={onContactsChanged} />);
    await waitFor(() => expect(screen.getByTestId('org-contacts-table')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('org-contacts-import-button'));
    await waitFor(() =>
      expect(screen.getByTestId('bulk-contact-import-panel')).toBeInTheDocument(),
    );

    const csv = 'Full Name,Email Address\nAda Byron,ada@acme.test\n';
    const file = new File([csv], 'contacts.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(screen.getByTestId('bulk-contact-import-file-input'), {
      target: { files: [file] },
    });
    await waitFor(() =>
      expect(screen.getByTestId('bulk-contact-import-map-name')).toBeInTheDocument(),
    );

    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({
      rows: [{
        index: 0, name: 'Ada Byron', email: 'ada@acme.test', annotation: 'create',
        organizationId: ORG_ID, siteId: null, contactId: null,
      }],
    }));
    fireEvent.click(screen.getByTestId('bulk-contact-import-preview'));
    await waitFor(() =>
      expect(screen.getByTestId('bulk-contact-import-table')).toBeInTheDocument(),
    );

    const listsBefore = listCalls().length;
    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({
      imported: [{ index: 0, organizationId: ORG_ID, contactId: 'c-new', name: 'Ada Byron', createdLink: false }],
      updated: [], skipped: [], errors: [],
    }));
    fireEvent.click(screen.getByTestId('bulk-contact-import-submit'));

    // onImported fires only when the commit actually wrote something.
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(listsBefore));
    expect(onContactsChanged).toHaveBeenCalledTimes(1);
  });
});

describe('ContactsCard sites', () => {
  it('keeps the contact list usable and says so when the sites call fails', async () => {
    mockApi({ sites: { error: 'boom' }, sitesStatus: 500 });
    await renderCard();

    expect(screen.getByTestId('org-contacts-sites-error')).toBeInTheDocument();
    // The contacts themselves are org-scoped and unaffected.
    expect(screen.getByTestId('org-contacts-row-c-ada')).toHaveTextContent('Ada Byron');
    // A site whose name never arrived reads as unavailable, not as a permission
    // verdict — the server already intersected the caller's allowed sites.
    expect(screen.getByTestId('org-contacts-site-c-grace')).toHaveTextContent('Site unavailable');
  });

  it('re-requests the sites when the notice is retried', async () => {
    mockApi({ sites: { error: 'boom' }, sitesStatus: 500 });
    await renderCard();
    const sitesBefore = fetchWithAuthMock.mock.calls
      .filter((c) => (c[0] as string).startsWith('/orgs/sites')).length;

    mockApi();
    fireEvent.click(screen.getByTestId('org-contacts-sites-retry'));
    await waitFor(() =>
      expect(screen.queryByTestId('org-contacts-sites-error')).not.toBeInTheDocument(),
    );
    expect(
      fetchWithAuthMock.mock.calls.filter((c) => (c[0] as string).startsWith('/orgs/sites')).length,
    ).toBeGreaterThan(sitesBefore);
    expect(screen.getByTestId('org-contacts-site-c-grace')).toHaveTextContent('HQ');
  });
});

describe('ContactsCard — every site, and links', () => {
  it('reads every page of the sites, so a contact at a late site has its name', async () => {
    const early = Array.from({ length: 100 }, (_, i) => ({ id: `s-${i}`, orgId: ORG_ID, name: `Site ${i}` }));
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.startsWith('/orgs/sites')) {
        const page = Number(new URLSearchParams(url.split('?')[1]).get('page') ?? '1');
        return jsonResponse({ data: page === 1 ? early : page === 2 ? [SITES[1]] : [], pagination: { page, limit: 100, total: 101 } });
      }
      return jsonResponse({ data: CONTACTS, pagination: { page: 1, limit: 25, total: CONTACTS.length } });
    });
    await renderCard();
    await waitFor(() => expect(screen.getByTestId('org-contacts-site-c-alan')).toHaveTextContent('Depot'));
    expect(screen.getByTestId('org-contacts-filter-site').querySelectorAll('option')).toHaveLength(103);
  });

  it('links e-mail, phone and site', async () => {
    mockApi();
    await renderCard();
    const ada = screen.getByTestId('org-contacts-row-c-ada');
    expect(ada.querySelector('a[href="mailto:ada@acme.test"]')).not.toBeNull();
    expect(ada.querySelector('a[href="tel:555-0100"]')).not.toBeNull();
    expect(screen.getByTestId('org-contacts-row-c-grace').querySelector('a[href="tel:555-0199"]')).not.toBeNull();
    await waitFor(() => expect(screen.getByTestId('org-contacts-site-c-grace').querySelector('a')).toHaveAttribute('href', `/sites/${SITE_HQ}`));
    expect(screen.getByTestId('org-contacts-row-c-alan').querySelector('a[href^="mailto:"]')).toBeNull();
  });

  it('shows the site as text to a person who may not open sites', async () => {
    canMock.mockImplementation((resource) => resource !== 'sites');
    mockApi();
    await renderCard();
    await waitFor(() => expect(screen.getByTestId('org-contacts-site-c-grace')).toHaveTextContent('HQ'));
    expect(screen.getByTestId('org-contacts-site-c-grace').querySelector('a')).toBeNull();
    canMock.mockImplementation(() => true);
  });
});

describe('ContactsCard pagination', () => {
  it('summarises the range and disables the bound the page sits on', async () => {
    mockApi({ contacts: { data: CONTACTS, pagination: { page: 1, limit: 25, total: 60 } } });
    await renderCard();
    expect(screen.getByTestId('org-contacts-page')).toHaveTextContent('Showing 1 to 25 of 60');
    expect(screen.getByTestId('org-contacts-prev')).toBeDisabled();
    expect(screen.getByTestId('org-contacts-next')).toBeEnabled();

    fireEvent.click(screen.getByTestId('org-contacts-next'));
    await waitFor(() => expect(listCalls().at(-1)).toContain('page=2'));
    fireEvent.click(screen.getByTestId('org-contacts-next'));
    await waitFor(() => expect(listCalls().at(-1)).toContain('page=3'));
    expect(screen.getByTestId('org-contacts-next')).toBeDisabled();
    expect(screen.getByTestId('org-contacts-prev')).toBeEnabled();
  });

  it('falls back to the last page when a delete empties the page it was on', async () => {
    const filler = Array.from({ length: 25 }, (_, i) => ({
      ...CONTACTS[2]!, id: `c-filler-${i}`, name: `Person ${i}`,
    }));
    const last = { ...CONTACTS[2]!, id: 'c-last', name: 'Last Person' };
    let deleted = false;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/orgs/sites')) {
        return jsonResponse({ data: SITES, pagination: { page: 1, limit: 50, total: SITES.length } });
      }
      if (init?.method === 'DELETE') {
        deleted = true;
        return jsonResponse({ success: true });
      }
      const page = new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('page');
      const total = deleted ? 25 : 26;
      const data = page === '2' ? (deleted ? [] : [last]) : filler;
      return jsonResponse({ data, pagination: { page: Number(page), limit: 25, total } });
    });

    await renderCard();
    fireEvent.click(screen.getByTestId('org-contacts-next'));
    await waitFor(() => expect(screen.getByTestId('org-contacts-row-c-last')).toBeInTheDocument());

    await deleteContact('c-last');

    // An empty page 2 must send the operator back to page 1, not to "No contacts yet".
    await waitFor(() => expect(listCalls().at(-1)).toContain('page=1'));
    await waitFor(() => expect(screen.getAllByTestId(/^org-contacts-row-/)).toHaveLength(25));
    expect(screen.queryByTestId('org-contacts-empty')).not.toBeInTheDocument();
  });
});

describe('ContactsCard in-flight states', () => {
  it('marks the first load so a slow list is distinguishable from an empty one', async () => {
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.startsWith('/orgs/sites')) {
        return jsonResponse({ data: SITES, pagination: { page: 1, limit: 50, total: SITES.length } });
      }
      return new Promise<Response>(() => { /* never settles */ });
    });
    render(<ContactsCard orgId={ORG_ID} />);
    await waitFor(() => expect(screen.getByTestId('org-contacts-loading')).toBeInTheDocument());
    expect(screen.queryByTestId('org-contacts-empty')).not.toBeInTheDocument();
  });

  it('disables the row delete button while its DELETE is in flight', async () => {
    let releaseDelete: ((r: Response) => void) | undefined;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/orgs/sites')) {
        return jsonResponse({ data: SITES, pagination: { page: 1, limit: 50, total: SITES.length } });
      }
      if (init?.method === 'DELETE') {
        return new Promise<Response>((resolve) => { releaseDelete = resolve; });
      }
      return jsonResponse({ data: CONTACTS, pagination: { page: 1, limit: 25, total: CONTACTS.length } });
    });
    await renderCard();

    await deleteContact('c-alan');
    await waitFor(() => expect(screen.getByTestId('org-contacts-delete-c-alan')).toBeDisabled());
    // A second press while the first is in flight would delete nothing but toast twice.
    fireEvent.click(screen.getByTestId('org-contacts-delete-confirm'));
    expect(mutationCalls()).toHaveLength(1);

    releaseDelete?.(new Response(JSON.stringify({ success: true }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));
    await waitFor(() => expect(screen.getByTestId('org-contacts-delete-c-alan')).toBeEnabled());
  });
});

describe('ContactsCard roles', () => {
  it('renders a role token it does not know rather than dropping it', async () => {
    mockApi({
      contacts: {
        data: [{ ...CONTACTS[0]!, roles: ['technical', 'chief_vibes'] }],
        pagination: { page: 1, limit: 25, total: 1 },
      },
    });
    await renderCard();
    const roles = screen.getByTestId('org-contacts-roles-c-ada');
    expect(roles).toHaveTextContent('Technical');
    expect(roles).toHaveTextContent('chief_vibes');
  });
});

describe('ContactsCard load failures', () => {
  it('re-requests the list when the error notice is retried', async () => {
    mockApi({ contacts: { error: 'boom' }, contactsStatus: 500 });
    render(<ContactsCard orgId={ORG_ID} />);
    await waitFor(() => expect(screen.getByTestId('org-contacts-load-error')).toBeInTheDocument());
    const before = listCalls().length;

    mockApi();
    fireEvent.click(screen.getByText('Try again'));
    await waitFor(() => expect(screen.getByTestId('org-contacts-table')).toBeInTheDocument());
    expect(listCalls().length).toBeGreaterThan(before);
  });

  /** The list is read once; every later read of it fails while `down`. */
  function failAfterFirstRead() {
    const state = { down: false };
    mockApi();
    const served = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') { state.down = true; return jsonResponse({ success: true }); }
      return state.down && url.startsWith(LIST_PREFIX) ? jsonResponse({ error: 'boom' }, 503) : served(url, init);
    });
    return state;
  }

  it('keeps the other contacts when they cannot be read again after a delete, and says so with a retry', async () => {
    const state = failAfterFirstRead();
    await renderCard();
    await deleteContact('c-alan');
    expect(await screen.findByTestId('org-contacts-load-error')).toHaveTextContent('This could not be refreshed. What is shown may be out of date.');
    expect(screen.getByTestId('org-contacts-row-c-ada')).toBeInTheDocument();
    expect(screen.queryByTestId('org-contacts-row-c-alan')).toBeNull();
    state.down = false;
    fireEvent.click(screen.getByText('Try again'));
    await waitFor(() => expect(screen.queryByTestId('org-contacts-load-error')).toBeNull());
    expect(screen.getByTestId('org-contacts-row-c-ada')).toBeInTheDocument();
  });

  it('does not keep the rows of one filter as the answer to another', async () => {
    const state = failAfterFirstRead();
    await renderCard();
    state.down = true;
    fireEvent.change(screen.getByTestId('org-contacts-filter-role'), { target: { value: 'billing' } });
    expect(await screen.findByTestId('org-contacts-load-error')).toHaveTextContent('Could not load the contacts');
    expect(screen.queryByTestId('org-contacts-table')).toBeNull();
  });
});

// Operator Recipe Library W06 R1b (#6171) — MOUNT proof for the contact launch
// point. A launcher, not a setting: it starts an Operator task for this contact.
describe('ContactsCard — Offboard a person launcher', () => {
  const workflow = (readiness: string) => ({
    recipeKey: 'identity_offboarding', recipeVersion: 4, name: 'Offboard a person', summary: 's',
    gateClass: 'deterministic', targetKinds: ['contact'], readiness, missingCapabilities: [],
    alwaysManualCapabilities: [], manualStepCount: 0, degradedEffects: [], agentId: null, agentKind: 'helpdesk',
  });

  async function resetFeatures() {
    const { useFeaturesStore } = await import('../../stores/featuresStore');
    useFeaturesStore.setState({
      features: { billing: false, support: false, aiOperatorTasks: false, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, toolSources: false, flows: false, preAssignmentEnrollment: false, callerVerification: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false },
      loaded: false,
    });
  }

  function mockWithOperator(opts: { flag: boolean; readiness?: string }) {
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url === '/config') return jsonResponse({ features: { aiOperatorTasks: opts.flag } });
      if (url.startsWith('/ai/operator/workflows')) return jsonResponse({ data: [workflow(opts.readiness ?? 'ready')] });
      if (url.startsWith('/devices')) return jsonResponse({ data: [] });
      if (url.startsWith('/orgs/sites')) {
        return jsonResponse({ data: SITES, pagination: { page: 1, limit: 50, total: SITES.length } });
      }
      return jsonResponse({ data: CONTACTS, pagination: { page: 1, limit: 25, total: CONTACTS.length } });
    });
  }

  beforeEach(async () => { await resetFeatures(); });

  it('renders per contact row and opens the form with that contact, read-only, and no ticket source', async () => {
    mockWithOperator({ flag: true });
    await renderCard();
    fireEvent.click(await screen.findByTestId('offboard-launcher-contact-c-ada'));
    expect(await screen.findByTestId('start-recipe-form')).toBeInTheDocument();
    expect(screen.getByTestId('start-recipe-person')).toHaveTextContent('Ada Byron');
    expect(screen.getByTestId('start-recipe-person')).toHaveTextContent('Started from this contact.');
    expect(screen.queryByTestId('start-recipe-person-hint')).toBeNull();
    expect(screen.queryByTestId('start-recipe-person-use-hint')).toBeNull();
    // The Library was read once for the org, not once per row.
    expect(fetchWithAuthMock.mock.calls.filter(([u]) => String(u).startsWith('/ai/operator/workflows'))).toHaveLength(1);
  });

  it.each([
    ['the server flag is off', { flag: false }],
    ['the recipe is unavailable', { flag: true, readiness: 'unavailable' }],
  ])('is absent when %s', async (_label, opts) => {
    mockWithOperator(opts);
    await renderCard();
    // Wait for the reads the launcher makes (the Library only when the flag is on), then let them commit.
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([u]) => String(u) === '/config')).toBe(true));
    if (opts.flag) {
      await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([u]) => String(u).startsWith('/ai/operator/workflows'))).toBe(true));
    }
    const { act } = await import('@testing-library/react');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByTestId('offboard-launcher-contact-c-ada')).not.toBeInTheDocument();
  });
});

// Operator Recipe Library W07 R2b (#6172, Task 18) — MOUNT proof for the org
// contacts page's "Onboard a person" action. Page-level, not per row: there is
// no row for a person who does not exist yet.
describe('ContactsCard — Onboard a person launcher', () => {
  const wf = (recipeKey: string, readiness: string) => ({
    recipeKey, recipeVersion: 4, name: recipeKey, summary: 's',
    gateClass: 'deterministic', targetKinds: ['contact'], readiness, missingCapabilities: [],
    alwaysManualCapabilities: [], manualStepCount: 0, degradedEffects: [], agentId: null, agentKind: 'helpdesk',
  });

  async function resetFeatures() {
    const { useFeaturesStore } = await import('../../stores/featuresStore');
    useFeaturesStore.setState({
      features: { billing: false, support: false, aiOperatorTasks: false, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, toolSources: false, flows: false, preAssignmentEnrollment: false, callerVerification: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false },
      loaded: false,
    });
  }

  function mockWithOperator(opts: { flag: boolean; readiness?: string }) {
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url === '/config') return jsonResponse({ features: { aiOperatorTasks: opts.flag } });
      if (url.startsWith('/ai/operator/workflows')) {
        return jsonResponse({ data: [wf('identity_offboarding', 'ready'), wf('identity_onboarding', opts.readiness ?? 'ready')] });
      }
      if (url.startsWith('/devices')) return jsonResponse({ data: [] });
      if (url.startsWith('/orgs/sites')) {
        return jsonResponse({ data: SITES, pagination: { page: 1, limit: 50, total: SITES.length } });
      }
      return jsonResponse({ data: CONTACTS, pagination: { page: 1, limit: 25, total: CONTACTS.length } });
    });
  }

  beforeEach(async () => { await resetFeatures(); });

  it('renders ONE page-level action that opens the onboarding form with every field empty', async () => {
    mockWithOperator({ flag: true, readiness: 'setup_required' });
    await renderCard();
    expect(await screen.findAllByTestId('launch-onboard-person-org')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('launch-onboard-person-org'));
    expect(await screen.findByTestId('start-recipe-form')).toHaveAttribute('data-recipe-key', 'identity_onboarding');
    expect((screen.getByTestId('start-recipe-display-name') as HTMLInputElement).value).toBe('');
    expect((screen.getByTestId('start-recipe-manager') as HTMLSelectElement).value).toBe('');
    expect(screen.queryByTestId('start-recipe-manager-prefill-note')).toBeNull();
    // The Library was read once for the org (shared with the per-row offboard launchers).
    expect(fetchWithAuthMock.mock.calls.filter(([u]) => String(u).startsWith('/ai/operator/workflows'))).toHaveLength(1);
  });

  it.each([
    ['the server flag is off', { flag: false }],
    ['onboarding is unavailable', { flag: true, readiness: 'unavailable' }],
  ])('is absent when %s', async (_label, opts) => {
    mockWithOperator(opts);
    await renderCard();
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([u]) => String(u) === '/config')).toBe(true));
    if (opts.flag) {
      await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([u]) => String(u).startsWith('/ai/operator/workflows'))).toBe(true));
    }
    const { act } = await import('@testing-library/react');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByTestId('launch-onboard-person-org')).not.toBeInTheDocument();
  });

  it('the org page hosts this card on its contacts tab, and the org page is a client:load island', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const astro = readFileSync(join(__dirname, '../../pages/organizations/[id].astro'), 'utf8');
    expect(astro).toMatch(/<OrganizationRecordPage[^>]*client:load/);
    const record = readFileSync(join(__dirname, '../organizations/record/OrganizationRecordPage.tsx'), 'utf8');
    expect(record).toMatch(/case 'contacts':\s*return <ContactsCard orgId=\{orgId\}/);
  });
});

describe('ContactsCard search', () => {
  /** A list the server pages: 25 or 100 to a page, as asked. */
  function serve(count: number, change: (i: number) => object = () => ({})) {
    const all = Array.from({ length: count }, (_, i) => ({
      ...CONTACTS[0], id: `c-${i}`, name: `Person ${String(i).padStart(3, '0')}`, email: `p${i}@acme.test`, phone: null, ...change(i),
    }));
    mockApi();
    const other = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (!url.startsWith(LIST_PREFIX)) return other(url, init);
      const query = new URLSearchParams(url.split('?')[1]);
      const page = Number(query.get('page'));
      const limit = Number(query.get('limit'));
      return jsonResponse({ data: all.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: all.length } });
    });
  }
  function searchFor(text: string) {
    const box = screen.getByTestId('org-contacts-search');
    fireEvent.change(box, { target: { value: text } });
    fireEvent.keyDown(box, { key: 'Enter' });
  }

  it('finds a contact that stands on a later page, by name, e-mail and phone', async () => {
    serve(130, (i) => (i === 127 ? { phone: '+1 (555) 010-7788' } : {}));
    await renderCard();
    expect(screen.queryByTestId('org-contacts-row-c-127')).toBeNull();

    for (const text of ['person 127', 'p127@acme', '555 0107788']) {
      searchFor(text);
      expect(await screen.findByTestId('org-contacts-row-c-127')).toBeInTheDocument();
      expect(screen.getAllByTestId(/^org-contacts-row-/)).toHaveLength(1);
      searchFor('');
      await waitFor(() => expect(screen.queryByTestId('org-contacts-row-c-127')).toBeNull());
    }
  });

  it('counts and pages what the search found, and reads the list once for more letters', async () => {
    serve(130, (i) => (i % 2 ? { name: `Odd ${i}` } : {}));
    await renderCard();
    fireEvent.click(screen.getByTestId('org-contacts-next'));
    await screen.findByTestId('org-contacts-row-c-25');
    searchFor('odd');
    expect(await screen.findByText('Showing 1 to 25 of 65')).toBeInTheDocument();
    const reads = listCalls().length;
    fireEvent.click(screen.getByTestId('org-contacts-next'));
    expect(screen.getByText('Showing 26 to 50 of 65')).toBeInTheDocument();
    searchFor('odd 129');
    expect(screen.getByTestId('org-contacts-row-c-129')).toBeInTheDocument();
    expect(listCalls()).toHaveLength(reads);
  });

  const params = () => new URLSearchParams(listCalls().at(-1)!.split('?')[1]);
  const asked = () => [params().get('page'), params().get('sort'), params().get('order')];

  it('sorts every contact on the server, starting again at page 1, and holds the order in the address', async () => {
    serve(130);
    await renderCard();
    expect(asked()).toEqual(['1', null, null]);
    fireEvent.click(screen.getByTestId('org-contacts-next'));
    await waitFor(() => expect(asked()).toEqual(['2', null, null]));
    fireEvent.click(screen.getByTestId('org-contacts-sort-title'));
    await waitFor(() => expect(asked()).toEqual(['1', 'title', 'asc']));
    expect(window.location.hash).toContain('contacts.sort=title');
    expect(window.location.hash).not.toContain('contacts.page');
    fireEvent.click(screen.getByTestId('org-contacts-next'));
    await waitFor(() => expect(asked()).toEqual(['2', 'title', 'asc']));
    fireEvent.click(screen.getByTestId('org-contacts-sort-title'));
    await waitFor(() => expect(asked()).toEqual(['1', 'title', 'desc']));
    fireEvent.click(screen.getByTestId('org-contacts-sort-title'));
    await waitFor(() => expect(asked()).toEqual(['1', null, null]));
    for (const key of ['name', 'email']) {
      fireEvent.click(screen.getByTestId(`org-contacts-sort-${key}`));
      await waitFor(() => expect(asked()).toEqual(['1', key, 'asc']));
    }
  });

  it('opens in the order the address names, leaves out one that cannot be, and a search keeps it', async () => {
    window.history.replaceState(null, '', '/organizations/o1#contacts&contacts.sort=-email');
    serve(130);
    await renderCard();
    expect(asked()).toEqual(['1', 'email', 'desc']);
    searchFor('person');
    await waitFor(() => expect(params().get('limit')).toBe('100'));
    expect(asked().slice(1)).toEqual(['email', 'desc']);
    cleanup();
    window.history.replaceState(null, '', '/organizations/o1#contacts&contacts.sort=notes');
    fetchWithAuthMock.mockClear();
    await renderCard();
    expect(asked()).toEqual(['1', null, null]);
  });

  it('searches again after a reload, and says when nothing matches', async () => {
    serve(130);
    window.history.replaceState(null, '', '/organizations/o1#contacts&contacts.q=nobody');
    render(<ContactsCard orgId={ORG_ID} />);
    fireEvent.click(await screen.findByTestId('org-contacts-no-match-clear-filters'));
    expect(await screen.findByTestId('org-contacts-row-c-0')).toBeInTheDocument();
    expect(screen.getByTestId('org-contacts-search')).toHaveValue('');
    expect(window.location.hash).toBe('#contacts');
  });

  it('does not search a part of a list that is too long, and says so', async () => {
    serve(501);
    await renderCard();
    searchFor('person 001');
    expect(await screen.findByTestId('org-contacts-search-too-many')).toHaveTextContent('501');
    expect(screen.queryByTestId('org-contacts-table')).toBeNull();
    expect(screen.queryByTestId('org-contacts-no-match')).toBeNull();
    // One answer is enough to know.
    expect(listCalls().filter((url) => url.includes('limit=100'))).toHaveLength(1);

    // Taking the search off shows the list again.
    searchFor('');
    expect(await screen.findByTestId('org-contacts-row-c-0')).toBeInTheDocument();
  });

  it('searches inside the chosen role, and says when a later page could not be read', async () => {
    serve(130);
    await renderCard();
    fireEvent.change(screen.getByTestId('org-contacts-filter-role'), { target: { value: 'billing' } });
    searchFor('person 127');
    await screen.findByTestId('org-contacts-row-c-127');
    expect(listCalls().filter((url) => url.includes('limit=100')).every((url) => url.includes('role=billing'))).toBe(true);

    searchFor('');
    await screen.findByTestId('org-contacts-row-c-0');
    const served = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) =>
      url.includes('page=2') ? jsonResponse({}, 500) : served(url, init));
    searchFor('person 127');
    expect(await screen.findByTestId('org-contacts-load-error')).toBeInTheDocument();
    expect(screen.queryByTestId('org-contacts-no-match')).toBeNull();
  });

  it('never shows the open page as the result while the whole list is still being read', async () => {
    serve(130);
    await renderCard();
    const served = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) =>
      url.includes('limit=100') ? new Promise(() => undefined) : served(url, init));
    searchFor('person');
    expect(await screen.findByTestId('org-contacts-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('org-contacts-table')).toBeNull();
    expect(screen.queryByTestId('org-contacts-no-match')).toBeNull();
  });

  it('shows the notes and both numbers to a person who may not change them', async () => {
    canMock.mockImplementation((resource: string, action: string) => !(resource === 'organizations' && action === 'write'));
    try {
      const both = { ...CONTACTS[0], phone: '555-0100', mobile: '555-0142', notes: 'Call before noon.\nSpeaks French.' };
      mockApi({ contacts: { data: [both, CONTACTS[1]], pagination: { page: 1, limit: 25, total: 2 } } });
      await renderCard();
      const ada = within(screen.getByTestId('org-contacts-row-c-ada'));
      expect(ada.getByRole('link', { name: '555-0100' })).toHaveAttribute('href', 'tel:555-0100');
      expect(ada.getByRole('link', { name: '555-0142' })).toHaveAttribute('href', 'tel:555-0142');
      expect(ada.getByText(/Mobile/)).toBeInTheDocument();
      const notes = ada.getByText(/Call before noon/);
      expect(notes).not.toBeVisible();
      fireEvent.click(ada.getByText('Notes'));
      expect(notes).toBeVisible();
      expect(notes).toHaveTextContent('Speaks French.');
      expect(ada.queryByRole('textbox')).toBeNull();
      // Nothing to open where nothing was written.
      expect(screen.queryByTestId('org-contacts-notes-c-grace')).toBeNull();
    } finally {
      canMock.mockImplementation(() => true);
    }
  });

  it('offers no import, add, edit, delete or portal access without organizations:write, and still lists the contacts', async () => {
    canMock.mockImplementation((resource: string, action: string) => !(resource === 'organizations' && action === 'write'));
    try {
      mockApi({ portalUsers: [] });
      render(<ContactsCard orgId={ORG_ID} />);
      await screen.findByText('Ada Byron');
      await screen.findByTestId('org-contacts-portal-status-c-ada');
      for (const id of [
        'org-contacts-import-button', 'org-contacts-add-button', 'org-contacts-edit-c-ada', 'org-contacts-delete-c-ada',
        'org-contacts-portal-give-c-ada', 'org-contacts-select-all', 'org-contacts-select-c-ada', 'contact-requester-confirm',
      ]) {
        expect(screen.queryByTestId(id), id).toBeNull();
      }
    } finally {
      canMock.mockImplementation(() => true);
    }
  });
});
