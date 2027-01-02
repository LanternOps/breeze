// What the list of SNMP templates asks for, offers and asks before a delete.
// Written against the page's own table, and unchanged by the move to the shared list.
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PALETTE_VIEWS } from '@/lib/palettePages';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { giveTabsRoom } from '@/testUtils/tabWidths';
import MonitoringPage from '../monitoring/MonitoringPage';
import SNMPTemplateList from './SNMPTemplateList';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('../monitoring/MonitoringAssetsDashboard', () => ({ default: () => null }));
vi.mock('./SNMPTemplateEditor', () => ({ default: ({ selectedTemplateId }: { selectedTemplateId?: string }) => <div data-testid="editor">{selectedTemplateId ?? 'none'}</div> }));

const TEMPLATES = [
  { id: 'tpl-2', orgId: 'org-1', name: 'Edge Custom', vendor: 'Juniper', deviceClass: 'Router', oidCount: 12, source: 'custom' },
  { id: 'tpl-1', orgId: null, name: 'Cisco Core', vendor: 'Cisco', deviceClass: 'Switch', oidCount: 24, source: 'builtin' },
];
const fetchMock = vi.mocked(fetchWithAuth);
const requests = () => fetchMock.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url)}`).filter((line) => line.includes('/snmp/'));
const signIn = (...permissions: string[]) => useAuthStore.setState({
  user: { id: 'u1', permissions: permissions.map((entry) => ({ resource: entry.split(':')[0], action: entry.split(':')[1] })) } as never, preferencesUnread: false,
});

giveTabsRoom();
beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/monitoring#templates');
  signIn('*:*');
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Contoso' }], sites: [] } as never);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) => new Response(JSON.stringify(
    String(url).startsWith('/snmp/dashboard') ? { data: { templateUsage: [{ templateId: 'tpl-2', deviceCount: 0 }] } } : { data: TEMPLATES },
  )));
});

describe('the list of SNMP templates', () => {
  it('reads the templates and their use in the organization, and nothing else', async () => {
    render(<SNMPTemplateList />);
    await screen.findAllByText('Edge Custom');
    expect(requests()).toEqual(['GET /snmp/templates', 'GET /snmp/dashboard?orgId=org-1']);
  });

  it('shows the columns in this order, and the templates by name', async () => {
    render(<SNMPTemplateList />);
    await screen.findAllByText('Edge Custom');
    expect(screen.getAllByRole('columnheader').map((th) => th.textContent?.trim()).slice(0, 5)).toEqual(['Name', 'Vendor', 'Device type', 'OID count', 'Usage']);
    const [, first, second] = within(screen.getByRole('table')).getAllByRole('row');
    expect(first).toHaveTextContent('Cisco Core');
    expect(second).toHaveTextContent('Edge Custom');
  });

  it('marks a built-in template', async () => {
    render(<SNMPTemplateList />);
    const [, builtin, custom] = within((await screen.findAllByText('Edge Custom'))[0]!.closest('table')!).getAllByRole('row');
    expect(builtin).toHaveTextContent('Built-in');
    expect(custom).not.toHaveTextContent('Built-in');
  });

  it('opens a template for a look with the right to read, for a change with the right to write', async () => {
    signIn('devices:read');
    const { unmount } = render(<SNMPTemplateList />);
    await screen.findAllByText('Edge Custom');
    expect(screen.getAllByRole('button', { name: /^View/ }).length).toBe(4);
    expect(screen.queryByRole('button', { name: 'Add template' })).toBeNull();
    unmount();
    signIn('devices:read', 'devices:write');
    render(<SNMPTemplateList />);
    await screen.findAllByText('Edge Custom');
    expect(screen.getAllByRole('button', { name: /^View/ }).length).toBe(2);
    expect(screen.getAllByRole('button', { name: /^Edit/ }).length).toBe(2);
    expect(screen.getByRole('button', { name: 'Add template' })).toBeInTheDocument();
  });
});

describe('addresses that lead to the SNMP templates', () => {
  it('the command palette opens them', async () => {
    const href = PALETTE_VIEWS.map((page) => page.href).find((entry) => entry.startsWith('/monitoring#templates'))!;
    window.history.replaceState(null, '', href);
    render(<MonitoringPage />);
    await screen.findAllByText('Edge Custom');
    fireEvent.click(screen.getAllByRole('button', { name: /^Edit/ })[0]!);
    await waitFor(() => expect(screen.getByTestId('editor')).toHaveTextContent('tpl-2'));
  });
});
