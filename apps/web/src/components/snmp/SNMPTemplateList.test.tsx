import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SNMPTemplateList from './SNMPTemplateList';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import ToastContainer from '../shared/Toast';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));

const grants = vi.hoisted(() => ({ write: true }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: () => grants.write }) }));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

// The usage is counted for the chosen organization; with none, see MonitoringPage.allOrgs.test.tsx.
beforeEach(() => {
  window.history.replaceState(null, '', '/monitoring#templates');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'write' }] } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false });
});
/** The row in the table; the card of a phone repeats it. */
const rowOf = (id: string) => within(screen.getByTestId(`snmp-templates-table-row-${id}`));
const askDelete = async (id: string) => {
  fireEvent.click(rowOf(id).getByTestId(`snmp-templates-menu-${id}`));
  fireEvent.click(await screen.findByTestId(`snmp-templates-action-delete-${id}`));
};

describe('SNMPTemplateList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, 'confirm').mockImplementation(() => true);
  });

  it('loads templates from API and wires select/create actions', async () => {
    const onSelectTemplate = vi.fn();
    const onCreateTemplate = vi.fn();

    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url === '/snmp/templates' && method === 'GET') {
        return makeJsonResponse({
          data: [
            { id: 'tpl-1', name: 'Cisco Core', vendor: 'Cisco', deviceClass: 'Core Switch', oidCount: 24, source: 'builtin' },
            { id: 'tpl-2', name: 'Edge Custom', vendor: 'Juniper', deviceClass: 'Edge Router', oidCount: 12, source: 'custom' }
          ]
        });
      }

      if (url === '/snmp/dashboard?orgId=org-1' && method === 'GET') {
        return makeJsonResponse({
          data: {
            templateUsage: [
              { templateId: 'tpl-1', deviceCount: 9 },
              { templateId: 'tpl-2', deviceCount: 4 }
            ]
          }
        });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(
      <SNMPTemplateList
        selectedTemplateId="tpl-1"
        onSelectTemplate={onSelectTemplate}
        onCreateTemplate={onCreateTemplate}
      />
    );

    // ResponsiveTable renders both the desktop table and the mobile card list
    // (CSS hides one, but jsdom ignores media queries), so text/buttons appear twice.
    await screen.findAllByText('Cisco Core');
    expect(screen.getAllByText('Edge Custom').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Add template' }));
    expect(onCreateTemplate).toHaveBeenCalledTimes(1);

    // One per surface: a built-in template can only be looked at.
    const editButtons = screen.getAllByRole('button', { name: 'Edit' });
    expect(editButtons).toHaveLength(2);
    fireEvent.click(editButtons[0]!);
    await waitFor(() => expect(onSelectTemplate).toHaveBeenCalledWith('tpl-2'));
    fireEvent.click(screen.getAllByRole('button', { name: /^View/ })[0]!);
    await waitFor(() => expect(onSelectTemplate).toHaveBeenCalledWith('tpl-1'));
  });

  it('offers a user who may only read nothing but a look', async () => {
    grants.write = false;
    try {
      fetchWithAuthMock.mockImplementation(async (input) => makeJsonResponse(String(input).startsWith('/snmp/dashboard')
        ? { data: { templateUsage: [] } }
        : { data: [{ id: 'tpl-2', name: 'Edge Custom', source: 'custom' }] }));
      render(<SNMPTemplateList />);
      expect((await screen.findAllByRole('button', { name: /^View/ })).length).toBeGreaterThan(0);
      for (const name of ['Edit', 'Delete', 'Add template']) expect(screen.queryByRole('button', { name })).toBeNull();
    } finally {
      grants.write = true;
    }
  });

  it('deletes custom templates through API and refreshes list', async () => {
    let templates = [
      { id: 'tpl-1', name: 'Cisco Core', vendor: 'Cisco', deviceClass: 'Core Switch', oidCount: 24, source: 'builtin' },
      { id: 'tpl-2', name: 'Edge Custom', vendor: 'Juniper', deviceClass: 'Edge Router', oidCount: 12, source: 'custom' }
    ];

    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url === '/snmp/templates' && method === 'GET') {
        return makeJsonResponse({ data: templates });
      }

      if (url === '/snmp/dashboard?orgId=org-1' && method === 'GET') {
        return makeJsonResponse({ data: { templateUsage: [] } });
      }

      if (url === '/snmp/templates/tpl-2' && method === 'DELETE') {
        templates = templates.filter((template) => template.id !== 'tpl-2');
        return makeJsonResponse({ data: { id: 'tpl-2' } });
      }

      return makeJsonResponse({}, false, 404);
    });

    const onTemplateDeleted = vi.fn();
    render(<SNMPTemplateList onTemplateDeleted={onTemplateDeleted} />);
    await screen.findAllByText('Edge Custom');

    await askDelete('tpl-2');

    // …then confirm it from the ConfirmDialog.
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Template' }));

    await waitFor(() => {
      const deleteCalls = fetchWithAuthMock.mock.calls.filter(([url, options]) =>
        String(url) === '/snmp/templates/tpl-2' && options?.method === 'DELETE'
      );
      expect(deleteCalls).toHaveLength(1);
    });

    await waitFor(() => {
      expect(screen.queryAllByText('Edge Custom')).toHaveLength(0);
    });
    expect(onTemplateDeleted).toHaveBeenCalledWith('tpl-2');
  });
});

describe('SNMPTemplateList — reads that failed', () => {
  const TEMPLATES = { data: [
    { id: 'tpl-1', name: 'Cisco Core', vendor: 'Cisco', deviceClass: 'Core Switch', oidCount: 24, source: 'builtin' },
    { id: 'tpl-2', name: 'Edge Custom', vendor: 'Juniper', deviceClass: 'Edge Router', oidCount: 12, source: 'custom' },
  ] };
  const USAGE = { data: { templateUsage: [{ templateId: 'tpl-1', deviceCount: 9 }, { templateId: 'tpl-2', deviceCount: 4 }] } };
  type Answer = () => Promise<Response>;
  const ok = (payload: unknown): Answer => async () => makeJsonResponse(payload);
  const fails = (status = 500): Answer => async () => makeJsonResponse({}, false, status);
  const wire = (templates: Answer, usage: Answer) => fetchWithAuthMock.mockImplementation(async (input, init) => {
    if (init?.method) return makeJsonResponse({});
    return String(input).startsWith('/snmp/dashboard') ? usage() : templates();
  });
  const customRow = () => rowOf('tpl-2');
  const deleteItem = async () => {
    fireEvent.click(customRow().getByTestId('snmp-templates-menu-tpl-2'));
    return screen.findByTestId('snmp-templates-action-delete-tpl-2');
  };

  beforeEach(() => vi.clearAllMocks());

  it.each<[string, Answer]>([
    ['refused with a 500', fails()],
    ['that threw', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['without the usage in its answer', ok({ data: {} })],
  ])('a usage read %s: no number, and no delete', async (_name, usage) => {
    wire(ok(TEMPLATES), usage);
    render(<SNMPTemplateList />);
    await screen.findAllByText('Edge Custom');
    expect(customRow().getByText('Unknown')).toBeInTheDocument();
    expect(customRow().queryByText('0')).toBeNull();
    expect(customRow().getByTestId('snmp-templates-inline-open-tpl-2')).toBeEnabled();
    const del = await deleteItem();
    expect(del).toHaveAttribute('aria-disabled', 'true');
    expect(del).toHaveTextContent(/not known how many devices use/);
    fireEvent.click(del);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a delete refused because the template is in use says so, and reads the usage again', async () => {
    let refused = false;
    const usage = (deviceCount: number) => ({ data: { templateUsage: [{ templateId: 'tpl-2', deviceCount }] } });
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      if (init?.method === 'DELETE') {
        refused = true;
        return makeJsonResponse({ error: 'raw text', code: 'TEMPLATE_IN_USE' }, false, 409);
      }
      return makeJsonResponse(String(input).startsWith('/snmp/dashboard') ? usage(refused ? 3 : 0) : TEMPLATES);
    });
    render(<><SNMPTemplateList /><ToastContainer /></>);
    await screen.findAllByText('Edge Custom');
    expect(customRow().getByText('0')).toBeInTheDocument();
    await askDelete('tpl-2');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Template' }));
    expect(await screen.findByText(/"Edge Custom" was not deleted: SNMP devices still use it/)).toBeInTheDocument();
    expect(screen.queryByText('raw text')).toBeNull();
    expect(customRow().getByText('3')).toBeInTheDocument();
  });

  it('Retry reads the usage again, and gives the number and the delete back', async () => {
    wire(ok(TEMPLATES), fails());
    render(<SNMPTemplateList />);
    const state = await screen.findByTestId('snmp-templates-usage-error');
    wire(ok(TEMPLATES), ok(USAGE));
    fireEvent.click(within(state).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(customRow().getByText('4')).toBeInTheDocument());
    expect(await deleteItem()).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByTestId('snmp-templates-usage-error')).toBeNull();
  });

  it('a template that the answer does not name is used by no device', async () => {
    wire(ok(TEMPLATES), ok({ data: { templateUsage: [{ templateId: 'tpl-1', deviceCount: 9 }] } }));
    render(<SNMPTemplateList />);
    await screen.findAllByText('Edge Custom');
    expect(customRow().getByText('0')).toBeInTheDocument();
    expect(await deleteItem()).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('a failed read of the templates stands in place of the list and its count', async () => {
    wire(fails(), ok(USAGE));
    render(<SNMPTemplateList />);
    const state = await screen.findByTestId('snmp-templates-load-error');
    expect(screen.queryByText(/templates available/)).toBeNull();
    expect(screen.queryByTestId('snmp-templates-table')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add template' })).toBeInTheDocument();
    wire(ok(TEMPLATES), ok(USAGE));
    fireEvent.click(within(state).getByRole('button', { name: 'Retry' }));
    expect(await screen.findAllByText('Edge Custom')).not.toHaveLength(0);
  });

  it('a read of the templates that took too long says so in the words of the page', async () => {
    wire(async () => new Response('{}', { status: 504 }), ok(USAGE));
    render(<SNMPTemplateList />);
    expect(await screen.findByTestId('snmp-templates-load-error')).toHaveTextContent('Failed to load SNMP templates');
    expect(screen.getByTestId('snmp-templates-load-error')).toHaveTextContent('Try again in a moment.');
  });

  it('a refresh that read only the usage does not leave the old usage on the kept rows', async () => {
    wire(ok(TEMPLATES), ok({ data: { templateUsage: [] } }));
    const { rerender } = render(<SNMPTemplateList refreshToken={0} />);
    await screen.findAllByText('Edge Custom');
    expect(customRow().getByText('0')).toBeInTheDocument();
    wire(fails(), ok(USAGE));
    rerender(<SNMPTemplateList refreshToken={1} />);
    await screen.findByTestId('snmp-templates-stale');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(customRow().getByText('4')).toBeInTheDocument();
  });

  it('a refresh that read neither holds the delete on the kept rows', async () => {
    wire(ok(TEMPLATES), ok(USAGE));
    const { rerender } = render(<SNMPTemplateList refreshToken={0} />);
    await screen.findAllByText('Edge Custom');
    wire(fails(), fails());
    rerender(<SNMPTemplateList refreshToken={1} />);
    await screen.findByTestId('snmp-templates-stale');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(await deleteItem()).toHaveAttribute('aria-disabled', 'true');
  });
});
