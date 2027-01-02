// The list of SNMP templates as the shared list: sort, search, pages, menu, delete and address.
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { showToast } from '../shared/Toast';
import SNMPTemplateList from './SNMPTemplateList';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const template = (id: string, over = {}) => ({ id, orgId: 'org-1', name: id, vendor: 'Juniper', deviceClass: 'Router', oidCount: 1, source: 'custom', ...over });
let templates: Array<ReturnType<typeof template>>;
let usage: Array<{ templateId: string; deviceCount: number }>;
let onDelete: () => Response | Promise<Response>;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const fetchMock = vi.mocked(fetchWithAuth);
const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => String(url));
const names = () => screen.queryAllByTestId(/^snmp-templates-table-row-/).map((tr) => tr.getAttribute('data-testid')!.replace('snmp-templates-table-row-', ''));
const openMenu = (id: string) => fireEvent.click(within(screen.getByTestId(`snmp-templates-table-row-${id}`)).getByTestId(`snmp-templates-menu-${id}`));
const askDelete = async (id: string) => {
  openMenu(id);
  fireEvent.click(await screen.findByTestId(`snmp-templates-action-delete-${id}`));
  return screen.findByRole('dialog');
};
const scope = (orgId: string | null) => useOrgStore.setState({
  currentOrgId: orgId, allOrgs: orgId === null, error: null, organizationsLoaded: true, sites: [],
  organizations: [{ id: 'org-1', name: 'Contoso' }, { id: 'org-2', name: 'Fabrikam' }],
} as never);

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/monitoring#templates');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  scope('org-1');
  vi.mocked(showToast).mockReset();
  templates = [template('edge', { oidCount: 12 }), template('core', { vendor: 'Cisco', deviceClass: 'Switch', source: 'builtin', orgId: null, oidCount: 24 }), template('ups', { vendor: 'APC', deviceClass: 'UPS', oidCount: 3 })];
  usage = [{ templateId: 'edge', deviceCount: 0 }];
  onDelete = () => json({ data: {} });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, init) => {
    if (init?.method === 'DELETE') return onDelete();
    if (String(url).startsWith('/snmp/dashboard')) return json({ data: { templateUsage: usage } });
    return json({ data: templates });
  });
});

describe('the list of SNMP templates', () => {
  it('sorts by a header, over all templates', async () => {
    render(<SNMPTemplateList />);
    await waitFor(() => expect(names()).toEqual(['core', 'edge', 'ups']));
    fireEvent.click(screen.getByTestId('snmp-templates-table-sort-oids'));
    expect(names()).toEqual(['ups', 'edge', 'core']);
    expect(window.location.hash).toContain('templates.sort=oids.asc');
  });

  it.each([['apc', 'ups'], ['switch', 'core'], ['EDG', 'edge']])('the search %s finds %s', async (text, found) => {
    render(<SNMPTemplateList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.change(screen.getByTestId('snmp-templates-filter-search'), { target: { value: text } });
    await waitFor(() => expect(names()).toEqual([found]));
    expect(window.location.hash).toContain('templates.q=');
  });

  it('says that the built-in templates cannot be changed, and offers only a look', async () => {
    render(<SNMPTemplateList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    expect(screen.getByTestId('snmp-templates-builtin-note')).toHaveTextContent('Built-in templates cannot be changed or deleted');
    const row = within(screen.getByTestId('snmp-templates-table-row-core'));
    expect(row.getByTestId('snmp-templates-inline-open-core')).toHaveTextContent('View');
    expect(row.queryByTestId('snmp-templates-menu-core')).toBeNull();
    expect(row.getAllByRole('button').map((button) => button.textContent)).toEqual(['core', 'View']);
  });

  it('does not say it where there is no built-in template', async () => {
    templates = [template('edge')];
    render(<SNMPTemplateList />);
    await waitFor(() => expect(names()).toEqual(['edge']));
    expect(screen.queryByTestId('snmp-templates-builtin-note')).toBeNull();
  });

  it('a click on the name opens the template, and the open one is marked', async () => {
    const onSelectTemplate = vi.fn();
    render(<SNMPTemplateList selectedTemplateId="ups" onSelectTemplate={onSelectTemplate} />);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.click(screen.getAllByRole('button', { name: 'edge' })[0]!);
    expect(onSelectTemplate).toHaveBeenCalledWith('edge');
    for (const part of ['table-row', 'cards-card']) {
      expect(screen.getByTestId(`snmp-templates-${part}-ups`)).toHaveAttribute('aria-current', 'true');
      expect(screen.getByTestId(`snmp-templates-${part}-edge`)).not.toHaveAttribute('aria-current');
    }
    // The row is the one mark.
    expect(screen.getAllByRole('button', { name: 'ups' })[0]).not.toHaveAttribute('aria-current');
  });

  it('names the organization of a template where several are in view', async () => {
    templates = [template('edge'), template('their', { orgId: 'org-2' }), template('core', { source: 'builtin', orgId: null })];
    scope(null);
    render(<SNMPTemplateList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    expect(screen.getByRole('columnheader', { name: /Organization/ })).toBeInTheDocument();
    expect(within(screen.getByTestId('snmp-templates-table-row-their')).getByRole('link', { name: 'Fabrikam' })).toHaveAttribute('href', '/organizations/org-2');
  });

  it('shows no organization where one is chosen', async () => {
    render(<SNMPTemplateList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    expect(screen.queryByRole('columnheader', { name: /Organization/ })).toBeNull();
  });
});

describe('deleting a template', () => {
  it('asks with the name, sends one request, says that it worked and keeps sort and search', async () => {
    window.history.replaceState(null, '', '/monitoring#templates&templates.sort=oids.desc&templates.q=u');
    render(<SNMPTemplateList />);
    await waitFor(() => expect(names()).toEqual(['edge', 'ups']));
    const dialog = await askDelete('ups');
    expect(dialog).toHaveTextContent('Delete SNMP Template');
    expect(dialog).toHaveTextContent('Are you sure you want to delete "ups"? Any devices using this template will need to be reassigned.');
    templates = templates.filter(({ id }) => id !== 'ups');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Template' }));
    await waitFor(() => expect(names()).toEqual(['edge']));
    expect(deletes()).toEqual(['/snmp/templates/ups']);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Template "ups" deleted' }));
    expect(window.location.hash).toContain('templates.sort=oids.desc');
    expect(window.location.hash).toContain('templates.q=u');
  });

  it('a refusal names the reason in a message, and the row stays', async () => {
    onDelete = () => json({ error: 'Access denied' }, 403);
    render(<SNMPTemplateList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.click(within(await askDelete('ups')).getByRole('button', { name: 'Delete Template' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Access denied' })));
    expect(names()).toContain('ups');
  });

  it('an answer of 200 that says it failed is a failure', async () => {
    const onTemplateDeleted = vi.fn();
    onDelete = () => json({ success: false, error: 'Not now' });
    render(<SNMPTemplateList onTemplateDeleted={onTemplateDeleted} />);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.click(within(await askDelete('ups')).getByRole('button', { name: 'Delete Template' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Not now' })));
    expect(onTemplateDeleted).not.toHaveBeenCalled();
  });

  it('the question keeps its template while the list is read again', async () => {
    const { rerender } = render(<SNMPTemplateList refreshToken={0} />);
    await waitFor(() => expect(names()).toHaveLength(3));
    const dialog = await askDelete('ups');
    templates = [template('first'), ...templates];
    await act(async () => rerender(<SNMPTemplateList refreshToken={1} />));
    await waitFor(() => expect(names()).toContain('first'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Template' }));
    await waitFor(() => expect(deletes()).toEqual(['/snmp/templates/ups']));
  });
});
