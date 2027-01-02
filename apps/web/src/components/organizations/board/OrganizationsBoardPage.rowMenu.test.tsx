// apps/web/src/components/organizations/board/OrganizationsBoardPage.rowMenu.test.tsx
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OrganizationsBoardPage from './OrganizationsBoardPage';
import { fetchWithAuth } from '@/stores/auth';
import { ALPHA, BETA, GAMMA, flush, jsonResponse, mockBoardApi, readinessFor, renderedRowIds, signInForBoard } from './boardTestKit';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/shared/Toast', () => ({ showToast }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
const applyOrgSwitchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch: applyOrgSwitchMock, keepHashAcrossOrgSwitch: () => () => {} }));
// The workspace (OrgSwitcher) selection and the partner's Service Management
// mode, read through store selectors; mutate per test before rendering.
const store = vi.hoisted(() => ({
  currentOrgId: null as string | null,
  organizations: [] as Array<{ id: string; name: string }>,
  serviceManagementMode: 'native' as 'native' | 'external' | 'off',
  fetchOrganizations: vi.fn().mockResolvedValue(undefined),
  selectOrganization: vi.fn(),
  selectAllOrgs: vi.fn(),
}));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: Object.assign((selector?: (s: typeof store) => unknown) => (selector ? selector(store) : undefined), {
    getState: () => store,
  }),
}));
// Partner-scope gating (merge) and the tickets:write gate (New ticket).
const auth = vi.hoisted(() => ({
  scope: 'partner' as 'system' | 'partner' | 'organization' | null,
  permissions: [{ resource: '*', action: '*' }] as Array<{ resource: string; action: string }>,
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved' as const, claims: { scope: auth.scope, orgId: null, partnerId: 'partner-1' } }),
  getJwtClaims: () => ({ scope: auth.scope, orgId: null, partnerId: 'partner-1' }),
}));
vi.mock('@/lib/permissions', () => ({
  hasPermission: () => true,
  usePermissions: () => ({
    permissions: auth.permissions,
    can: (resource: string, action: string) =>
      auth.permissions.some((p) => (p.resource === resource || p.resource === '*') && (p.action === action || p.action === '*')),
  }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

function openMenu(id: string) {
  fireEvent.click(desktop().getByTestId(`org-board-menu-${id}`));
  return within(screen.getByRole('menu'));
}
const itemIds = (menu: ReturnType<typeof within>) =>
  menu.getAllByRole('menuitem').map((el: HTMLElement) => (el.getAttribute('data-testid') ?? '').split('-')[3]);

beforeEach(() => {
  signInForBoard();
  vi.useFakeTimers();
  fetchMock.mockReset();
  navigateTo.mockReset();
  applyOrgSwitchMock.mockReset();
  store.fetchOrganizations.mockClear();
  store.selectOrganization.mockClear();
  showToast.mockClear();
  window.location.hash = '';
  window.localStorage.clear();
  store.currentOrgId = null;
  store.serviceManagementMode = 'native';
  auth.scope = 'partner';
  auth.permissions = [{ resource: '*', action: '*' }];
});
afterEach(() => {
  vi.useRealTimers();
});

describe('OrganizationsBoardPage — row menu', () => {
  it('lists the full inventory for a partner in native mode with tickets:write', async () => {
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    const menu = openMenu(ALPHA.id);
    expect(itemIds(menu)).toEqual(['openRecord', 'contact', 'newTicket', 'workHere', 'settings', 'changeStatus', 'archive', 'merge']);
    const contact = menu.getByTestId(/^org-board-action-contact-/);
    expect(contact).toHaveTextContent('Contact Jane Doe');
    expect(contact).toHaveTextContent('jane@alpha.test · +1 555 0100');
    expect(menu.getByTestId(/^org-board-action-merge-/).className).toContain('text-destructive');
  });

  it('opens the record, a new ticket of the organization, and a mail to its contact', async () => {
    const opened: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      opened.push(this.href);
    });
    mockBoardApi(fetchMock, {
      readiness: { [BETA.id]: readinessFor(BETA, { account: { primaryContact: { name: 'Sam', email: null, phone: null, mobile: '+15550300' } } }) },
    });
    render(<OrganizationsBoardPage />);
    await flush();
    const choose = async (id: string, action: RegExp) => {
      fireEvent.click(openMenu(id).getByTestId(action));
      await flush();
    };
    await choose(ALPHA.id, /-openRecord-/);
    expect(navigateTo).toHaveBeenLastCalledWith(`/organizations/${ALPHA.id}`);
    await choose(ALPHA.id, /-newTicket-/);
    expect(navigateTo).toHaveBeenLastCalledWith(`/tickets/new#orgId=${ALPHA.id}`);
    await choose(ALPHA.id, /-contact-/);
    await choose(BETA.id, /-contact-/);
    expect(opened).toEqual(['mailto:jane@alpha.test', 'tel:+15550300']);
    click.mockRestore();
  });

  it('a nameless contact is named by its email, one with a name by its name', async () => {
    mockBoardApi(fetchMock, {
      readiness: {
        [ALPHA.id]: readinessFor(ALPHA, { account: { primaryContact: { name: null, email: 'ops@alpha.test', phone: null, mobile: null } } }),
        [BETA.id]: readinessFor(BETA, { account: { primaryContact: { name: 'Sam', email: null, phone: null, mobile: '+1 555 0300' } } }),
      },
    });
    render(<OrganizationsBoardPage />);
    await flush();
    const alpha = openMenu(ALPHA.id);
    expect(alpha.getByTestId(/^org-board-action-contact-/)).toHaveTextContent('Contact ops@alpha.test');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    const beta = openMenu(BETA.id);
    expect(beta.getByTestId(/^org-board-action-contact-/)).toHaveTextContent('Contact Sam');
  });

  it('hides Contact when there is no primary contact', async () => {
    mockBoardApi(fetchMock, { readiness: { [GAMMA.id]: readinessFor(GAMMA, { account: { primaryContact: null } }) } });
    render(<OrganizationsBoardPage />);
    await flush();
    expect(itemIds(openMenu(GAMMA.id))).not.toContain('contact');
  });

  it('hides New ticket outside native mode', async () => {
    mockBoardApi(fetchMock, { mode: 'external' });
    render(<OrganizationsBoardPage />);
    await flush();
    expect(itemIds(openMenu(ALPHA.id))).not.toContain('newTicket');
  });

  it('hides New ticket without tickets:write', async () => {
    auth.permissions = [{ resource: 'organizations', action: 'read' }, { resource: 'tickets', action: 'read' }];
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    expect(itemIds(openMenu(ALPHA.id))).not.toContain('newTicket');
  });

  it('hides Merge outside partner scope', async () => {
    auth.scope = 'organization';
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    const ids = itemIds(openMenu(ALPHA.id));
    expect(ids).toContain('archive');
    expect(ids).not.toContain('merge');
  });

  it('Work in this organization switches the workspace; Settings navigates to the org settings page', async () => {
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    fireEvent.click(openMenu(ALPHA.id).getByTestId(/^org-board-action-workHere-/));
    await flush();
    expect(applyOrgSwitchMock).toHaveBeenCalledWith(ALPHA.id, 'Switched to Alpha Ltd');
    fireEvent.click(openMenu(BETA.id).getByTestId(/^org-board-action-settings-/));
    await flush();
    expect(navigateTo).toHaveBeenCalledWith(`/settings/organizations/${BETA.id}`);
  });

  it('marks the workspace org’s row and nothing else', async () => {
    store.currentOrgId = BETA.id;
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    expect(within(desktop().getByTestId(`org-board-table-row-${BETA.id}`)).getByTestId('org-board-workspace-marker')).toHaveTextContent('Workspace');
    expect(within(desktop().getByTestId(`org-board-table-row-${ALPHA.id}`)).queryByTestId('org-board-workspace-marker')).not.toBeInTheDocument();
    expect(renderedRowIds()).toEqual([ALPHA.id, BETA.id, GAMMA.id]); // marker only, never pinned to the top
  });
});

describe('OrganizationsBoardPage — archive and merge dialogs', () => {
  it('Archive opens the real ArchiveOrgModal; on 202 the row leaves the list and the modal stays on its done summary until Close', async () => {
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    fireEvent.click(openMenu(ALPHA.id).getByTestId(/^org-board-action-archive-/));
    await flush();
    expect(screen.getByTestId('org-archive-modal')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('org-archive-submit'));
    await flush();
    expect(screen.getByTestId('org-archive-modal')).toBeInTheDocument();
    expect(screen.getByTestId('org-archive-done')).toBeInTheDocument();
    expect(renderedRowIds()).toEqual([BETA.id, GAMMA.id]);
    fireEvent.click(screen.getByTestId('org-archive-close'));
    await flush();
    expect(screen.queryByTestId('org-archive-modal')).not.toBeInTheDocument();
  });

  it('archiving refreshes the global org store so the header switcher drops the org (#8371)', async () => {
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    store.fetchOrganizations.mockClear();
    fireEvent.click(openMenu(ALPHA.id).getByTestId(/^org-board-action-archive-/));
    await flush();
    fireEvent.click(screen.getByTestId('org-archive-submit'));
    await flush();
    expect(store.fetchOrganizations).toHaveBeenCalledTimes(1);
  });

  it('Merge opens MergeOrgModal; completion drops the loser and the summary stays until Close', async () => {
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    fireEvent.click(openMenu(ALPHA.id).getByTestId(/^org-board-action-merge-/));
    await flush();
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: BETA.id } });
    await flush();
    fireEvent.change(screen.getByTestId('org-merge-confirm-input'), { target: { value: ALPHA.name } });
    fireEvent.click(screen.getByTestId('org-merge-submit'));
    await flush(); // merge POST (202) + the immediate first poll: 'completed'
    expect(screen.getByTestId('org-merge-modal')).toBeInTheDocument();
    expect(screen.getByTestId('org-merge-done')).toBeInTheDocument();
    expect(renderedRowIds()).toEqual([BETA.id, GAMMA.id]);
    fireEvent.click(screen.getByTestId('org-merge-close'));
    await flush();
    expect(screen.queryByTestId('org-merge-modal')).not.toBeInTheDocument();
  });

  async function mergeAlphaIntoBeta() {
    render(<OrganizationsBoardPage />);
    await flush();
    store.fetchOrganizations.mockClear();
    fireEvent.click(openMenu(ALPHA.id).getByTestId(/^org-board-action-merge-/));
    await flush();
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: BETA.id } });
    await flush();
    fireEvent.change(screen.getByTestId('org-merge-confirm-input'), { target: { value: ALPHA.name } });
    fireEvent.click(screen.getByTestId('org-merge-submit'));
    await flush();
    expect(screen.getByTestId('org-merge-done')).toBeInTheDocument();
  }

  it('a merge refreshes the header switcher, and leaves another selected organization alone', async () => {
    store.currentOrgId = GAMMA.id;
    mockBoardApi(fetchMock);
    await mergeAlphaIntoBeta();
    expect(store.fetchOrganizations).toHaveBeenCalledTimes(1);
    expect(store.selectOrganization).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Switched') }));
  });

  it('when the merged organization was selected, the selection goes to the one it was merged into, before the switcher reads again', async () => {
    store.currentOrgId = ALPHA.id;
    mockBoardApi(fetchMock);
    await mergeAlphaIntoBeta();
    expect(store.selectOrganization).toHaveBeenCalledWith(BETA.id);
    // The other way round the store would select the first organization of its new list.
    expect(store.selectOrganization.mock.invocationCallOrder[0]).toBeLessThan(store.fetchOrganizations.mock.invocationCallOrder[0]!);
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: `Switched to ${BETA.name}` });
  });

  it('an import refreshes the header switcher along with the list', async () => {
    mockBoardApi(fetchMock);
    const route = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/orgs/import/preview') {
        return jsonResponse({ rows: [{ index: 0, organization: 'New Co', annotation: 'create', slug: 'new-co', organizationId: null }] });
      }
      if (url === '/orgs/import') return jsonResponse({ imported: [{ index: 0 }], updated: [], skipped: [], errors: [] });
      return route(input, init);
    });
    render(<OrganizationsBoardPage />);
    await flush();
    store.fetchOrganizations.mockClear();
    fireEvent.click(screen.getByTestId('bulk-org-import-toggle'));
    const file = new File(['organization\nNew Co\n'], 'orgs.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve('organization\nNew Co\n') });
    fireEvent.change(screen.getByTestId('bulk-org-import-file-input'), { target: { files: [file] } });
    await flush();
    fireEvent.click(screen.getByTestId('bulk-org-import-preview'));
    await flush();
    fireEvent.click(screen.getByTestId('bulk-org-import-submit'));
    await flush();
    expect(store.fetchOrganizations).toHaveBeenCalledTimes(1);
  });
});
