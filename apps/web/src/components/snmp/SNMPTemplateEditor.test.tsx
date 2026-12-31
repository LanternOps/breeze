import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SNMPTemplateEditor from './SNMPTemplateEditor';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn()
}));
const grants = vi.hoisted(() => ({ write: true }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: () => grants.write }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

describe('SNMPTemplateEditor OID browser and validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('loads OID browser results and adds selected OID into template rows', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/snmp/templates') {
        return makeJsonResponse({
          data: [
            {
              id: 'tpl-1',
              name: 'Default Router',
              vendor: 'Cisco',
              deviceClass: 'Router',
              description: 'Core router profile',
              oids: []
            }
          ]
        });
      }

      if (url.startsWith('/snmp/oids/browse')) {
        return makeJsonResponse({
          data: {
            results: [
              {
                oid: '1.3.6.1.2.1.1.3.0',
                name: 'sysUpTime',
                type: 'TimeTicks',
                description: 'System uptime',
                source: 'catalog'
              }
            ]
          }
        });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<SNMPTemplateEditor />);

    await screen.findByText('sysUpTime');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => {
      expect(screen.getByDisplayValue('1.3.6.1.2.1.1.3.0')).not.toBeNull();
    });

    expect(screen.queryByText('OID browser and validator placeholder')).toBeNull();
  });

  it('validates OIDs before save and prevents submit on invalid validation result', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);

      if (url === '/snmp/templates') {
        return makeJsonResponse({
          data: [
            {
              id: 'tpl-1',
              name: 'Default Router',
              vendor: 'Cisco',
              deviceClass: 'Router',
              description: 'Core router profile',
              oids: [
                {
                  id: 'oid-1',
                  oid: '1.3.6.1.2.1.1.3.0',
                  name: 'sysUpTime',
                  type: 'TimeTicks',
                  description: 'System uptime'
                }
              ]
            }
          ]
        });
      }

      if (url.startsWith('/snmp/oids/browse')) {
        return makeJsonResponse({ data: { results: [] } });
      }

      if (url === '/snmp/oids/validate' && init?.method === 'POST') {
        return makeJsonResponse({
          data: {
            valid: false,
            results: [
              {
                id: 'oid-1',
                oid: '1.3.6.1.2.1.1.3.0',
                valid: false,
                errors: ['OID must use dotted numeric format (e.g. 1.3.6.1.2.1.1.3.0).']
              }
            ]
          }
        });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<SNMPTemplateEditor />);

    await screen.findByDisplayValue('1.3.6.1.2.1.1.3.0');
    fireEvent.click(screen.getByRole('button', { name: 'Save template' }));

    const validationErrors = await screen.findAllByText('OID must use dotted numeric format (e.g. 1.3.6.1.2.1.1.3.0).');
    expect(validationErrors.length).toBeGreaterThan(0);

    const saveCalls = fetchWithAuthMock.mock.calls.filter(([url, init]) =>
      String(url) === '/snmp/templates/tpl-1' && init?.method === 'PATCH'
    );
    expect(saveCalls).toHaveLength(0);
  });

  it('offers no import: there is no file to import from', async () => {
    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({ data: [] }));
    render(<SNMPTemplateEditor />);
    expect(await screen.findByRole('button', { name: 'Add OID' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /import/i })).toBeNull();
  });
});

describe('SNMPTemplateEditor — what may be changed, and what is lost', () => {
  const oid = { id: 'o1', oid: '1.3.6.1.2.1.1.3.0', name: 'sysUpTime', type: 'TimeTicks', description: '' };
  const CUSTOM = { id: 'tpl-1', name: 'Edge Custom', vendor: 'Juniper', deviceClass: 'Router', description: '', source: 'custom', oids: [oid] };
  const OTHER = { ...CUSTOM, id: 'tpl-2', name: 'Lab Custom' };
  const BUILTIN = { ...CUSTOM, id: 'tpl-3', name: 'Generic Printer', source: 'builtin' };
  const browse = { data: { total: 1, results: [oid] } as { total: number; results: unknown[] } };
  const nameBox = () => screen.getByRole('textbox', { name: 'Name' });
  const saves = () => fetchWithAuthMock.mock.calls.filter(([url, init]) => /^\/snmp\/templates/.test(String(url)) && init?.method);

  beforeEach(() => {
    vi.clearAllMocks();
    grants.write = true;
    useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [] });
    browse.data = { total: 1, results: [oid] };
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/snmp/oids/browse')) return makeJsonResponse(browse);
      if (url === '/snmp/oids/validate') return makeJsonResponse({ data: { results: [{ id: 'o1', oid: oid.oid, valid: true }] } });
      if (init?.method) return makeJsonResponse({ data: { ...CUSTOM, ...JSON.parse(String(init.body)), id: init.method === 'POST' ? 'tpl-9' : 'tpl-1' } });
      return makeJsonResponse({ data: [CUSTOM, OTHER, BUILTIN] });
    });
  });

  it('shows a built-in template without a way to change it, and offers a copy', async () => {
    render(<SNMPTemplateEditor selectedTemplateId="tpl-3" />);
    await waitFor(() => expect(nameBox()).toHaveValue('Generic Printer'));
    expect(nameBox()).toBeDisabled();
    expect(screen.getByTestId('snmp-template-read-only')).toHaveTextContent('Built-in templates cannot be changed');
    for (const name of ['Save template', 'Add OID', 'Remove', 'Add']) expect(screen.queryByRole('button', { name })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Make a copy' }));
    expect(nameBox()).toBeEnabled();
    expect(nameBox()).toHaveValue('Generic Printer (copy)');
    fireEvent.click(screen.getByRole('button', { name: 'Save template' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]![0]).toBe('/snmp/templates');
    expect(saves()[0]![1]!.method).toBe('POST');
    // The route takes the organization of a new template from the body alone.
    expect(JSON.parse(String(saves()[0]![1]!.body))).toMatchObject({ orgId: 'org-1', name: 'Generic Printer (copy)' });
  });

  it('offers no change to a user who may only read', async () => {
    grants.write = false;
    render(<SNMPTemplateEditor selectedTemplateId="tpl-1" />);
    await waitFor(() => expect(nameBox()).toHaveValue('Edge Custom'));
    expect(nameBox()).toBeDisabled();
    for (const name of ['Save template', 'New Template', 'Make a copy']) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('says that the template was saved', async () => {
    const onTemplateSaved = vi.fn();
    render(<SNMPTemplateEditor selectedTemplateId="tpl-1" onTemplateSaved={onTemplateSaved} />);
    await waitFor(() => expect(nameBox()).toHaveValue('Edge Custom'));
    fireEvent.change(nameBox(), { target: { value: 'Edge 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save template' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Template "Edge 2" saved' })));
    expect(onTemplateSaved).toHaveBeenCalledWith('tpl-1');
  });

  it('asks before another template replaces unsaved changes', async () => {
    const onSelectTemplate = vi.fn();
    const { rerender } = render(<SNMPTemplateEditor selectedTemplateId="tpl-1" onSelectTemplate={onSelectTemplate} />);
    await waitFor(() => expect(nameBox()).toHaveValue('Edge Custom'));
    fireEvent.change(nameBox(), { target: { value: 'Half typed' } });
    rerender(<SNMPTemplateEditor selectedTemplateId="tpl-2" onSelectTemplate={onSelectTemplate} />);

    const question = await screen.findByRole('dialog');
    expect(question).toHaveTextContent('Half typed');
    fireEvent.click(within(question).getByRole('button', { name: 'Keep editing' }));
    expect(nameBox()).toHaveValue('Half typed');
    // The list marks the template that is still open.
    expect(onSelectTemplate).toHaveBeenLastCalledWith('tpl-1');

    rerender(<SNMPTemplateEditor selectedTemplateId="tpl-1" onSelectTemplate={onSelectTemplate} />);
    rerender(<SNMPTemplateEditor selectedTemplateId="tpl-2" onSelectTemplate={onSelectTemplate} />);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard changes' }));
    expect(nameBox()).toHaveValue('Lab Custom');
  });

  it('asks before its own list and "New template" replace them too', async () => {
    render(<SNMPTemplateEditor />);
    await waitFor(() => expect(nameBox()).toHaveValue('Edge Custom'));
    fireEvent.change(nameBox(), { target: { value: 'Half typed' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Select template...' }), { target: { value: 'tpl-2' } });
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Keep editing' }));
    fireEvent.click(screen.getByRole('button', { name: 'New Template' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard changes' }));
    expect(nameBox()).toHaveValue('');
  });

  it('keeps the typed text when the templates are read again', async () => {
    const { rerender } = render(<SNMPTemplateEditor selectedTemplateId="tpl-1" refreshToken={0} />);
    await waitFor(() => expect(nameBox()).toHaveValue('Edge Custom'));
    fireEvent.change(nameBox(), { target: { value: 'Half typed' } });
    await act(async () => rerender(<SNMPTemplateEditor selectedTemplateId="tpl-1" refreshToken={1} />));
    expect(nameBox()).toHaveValue('Half typed');
  });

  // What the API stores beside the fields of the form (`oidSchema`), and one that no form knows.
  const FULL = {
    ...CUSTOM,
    oids: [
      { oid: '1.3.6.1.2.1.43.11.1.1.6', name: 'supplyName', type: 'string', description: 'Supply', label: 'Supply name', unit: 'text', mode: 'walk', cadence: 'slow', later: 7 },
      { oid: '1.3.6.1.2.1.43.11.1.1.9', name: 'supplyLevel', type: 'table', label: 'Level', unit: null, mode: 'walk', cadence: 'fast' },
    ],
  };
  const serveTemplates = (...templates: object[]) => {
    const read = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation(async (input, init) => (String(input) === '/snmp/templates' && !init?.method ? makeJsonResponse({ data: templates }) : read(input, init)));
  };
  const sent = () => JSON.parse(String(saves()[0]![1]!.body));
  const save = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save template' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
  };
  const SUPPLY_NAME = { oid: '1.3.6.1.2.1.43.11.1.1.6', name: 'supplyName', type: 'string', description: 'Supply', label: 'Supply name', unit: 'text', mode: 'walk', cadence: 'slow', later: 7 };
  const SUPPLY_LEVEL = { oid: '1.3.6.1.2.1.43.11.1.1.9', name: 'supplyLevel', type: 'table', description: '', label: 'Level', mode: 'walk', cadence: 'fast' };

  it('a copy keeps every stored field of its OIDs', async () => {
    serveTemplates({ ...FULL, id: 'tpl-3', name: 'Xerox', source: 'builtin' });
    render(<SNMPTemplateEditor selectedTemplateId="tpl-3" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Make a copy' }));
    await save();
    expect(sent().oids).toEqual([SUPPLY_NAME, SUPPLY_LEVEL]);
  });

  it('an edit keeps every stored field, a new row has none, and a removed row takes its own away', async () => {
    serveTemplates(FULL);
    render(<SNMPTemplateEditor selectedTemplateId="tpl-1" />);
    fireEvent.change(await screen.findByDisplayValue('supplyName'), { target: { value: 'supply' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[1]!);
    fireEvent.click(screen.getByRole('button', { name: 'Add OID' }));
    fireEvent.change(screen.getAllByPlaceholderText('1.3.6.1.2.1.1.3.0')[1]!, { target: { value: '1.3.6.1.2.1.43.11.1.1.9' } });
    fireEvent.change(screen.getAllByPlaceholderText('System Uptime')[1]!, { target: { value: 'level' } });
    await save();
    expect(saves()[0]![1]!.method).toBe('PATCH');
    expect(sent().oids).toEqual([
      { ...SUPPLY_NAME, name: 'supply' },
      { oid: '1.3.6.1.2.1.43.11.1.1.9', name: 'level', type: 'Gauge', description: '' },
    ]);
  });

  it('shows the stored type of an OID as it is, and changes it only when the person does', async () => {
    const { type: _type, ...untyped } = FULL.oids[1]!;
    serveTemplates({ ...FULL, id: 'tpl-3', source: 'builtin', oids: [...FULL.oids, untyped] });
    render(<SNMPTemplateEditor selectedTemplateId="tpl-3" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Make a copy' }));
    const types = () => screen.getAllByRole<HTMLSelectElement>('combobox', { name: 'Type' });
    expect(types().map((select) => select.selectedOptions[0]!.textContent)).toEqual(['string', 'table', '—']);
    fireEvent.change(types()[0]!, { target: { value: 'Counter64' } });
    // The stored one can be chosen again.
    expect(within(types()[0]!).getByRole('option', { name: 'string' })).toBeInTheDocument();
    await save();
    expect(sent().oids.map((row: { type?: string }) => row.type)).toEqual(['Counter64', 'table', undefined]);
  });

  it('with all organizations selected the person chooses the organization of a copy here', async () => {
    const organization = (id: string, name: string) => ({ id, partnerId: 'p', name, status: 'active', createdAt: '' });
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizations: [organization('org-1', 'Acme'), organization('org-2', 'Globex')] as never });
    render(<SNMPTemplateEditor selectedTemplateId="tpl-3" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Make a copy' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save template' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose the organization that this template belongs to');
    expect(saves()).toHaveLength(0);

    fireEvent.change(screen.getByRole('combobox', { name: 'Organization' }), { target: { value: 'org-2' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(nameBox()).toHaveValue('Generic Printer (copy)');
    await save();
    expect(sent()).toMatchObject({ orgId: 'org-2', name: 'Generic Printer (copy)' });
  });

  it('asks for no organization when the header shows one', async () => {
    render(<SNMPTemplateEditor selectedTemplateId="" />);
    await waitFor(() => expect(nameBox()).toHaveValue(''));
    expect(screen.queryByRole('combobox', { name: 'Organization' })).toBeNull();
  });

  it('takes no change while it saves', async () => {
    const read = fetchWithAuthMock.getMockImplementation()!;
    let answer: () => void = () => {};
    fetchWithAuthMock.mockImplementation((input, init) => (init?.method === 'PATCH'
      ? new Promise((resolve) => { answer = () => resolve(read(input, init)); })
      : read(input, init)));
    const { rerender } = render(<SNMPTemplateEditor selectedTemplateId="tpl-1" />);
    await waitFor(() => expect(nameBox()).toHaveValue('Edge Custom'));
    await screen.findByText('sysUpTime', { selector: 'p' });
    fireEvent.change(nameBox(), { target: { value: 'Edge 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save template' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(nameBox()).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Select template...' })).toBeDisabled();
    for (const name of ['New Template', 'Add']) expect(screen.getByRole('button', { name })).toBeDisabled();
    // A choice in the list beside it waits for the answer.
    rerender(<SNMPTemplateEditor selectedTemplateId="tpl-2" />);
    expect(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard changes' })).toHaveAttribute('aria-disabled', 'true');
    await act(async () => answer());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(nameBox()).toHaveValue('Edge 2');
  });

  it('reads the templates again when it does not know the chosen one', async () => {
    const read = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation(async (input, init) => (String(input) === '/snmp/templates' ? makeJsonResponse({}, false) : read(input, init)));
    const { rerender } = render(<SNMPTemplateEditor />);
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    fetchWithAuthMock.mockImplementation(read);
    rerender(<SNMPTemplateEditor selectedTemplateId="tpl-2" />);
    await waitFor(() => expect(nameBox()).toHaveValue('Lab Custom'));
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('typed changes to a template that was deleted are saved as a new one', async () => {
    const read = fetchWithAuthMock.getMockImplementation()!;
    const { rerender } = render(<SNMPTemplateEditor selectedTemplateId="tpl-1" refreshToken={0} />);
    await waitFor(() => expect(nameBox()).toHaveValue('Edge Custom'));
    fireEvent.change(nameBox(), { target: { value: 'Half typed' } });
    fetchWithAuthMock.mockImplementation(async (input, init) => (String(input) === '/snmp/templates' && !init?.method ? makeJsonResponse({ data: [OTHER] }) : read(input, init)));
    await act(async () => rerender(<SNMPTemplateEditor selectedTemplateId="tpl-1" refreshToken={1} />));
    expect(nameBox()).toHaveValue('Half typed');
    fireEvent.click(screen.getByRole('button', { name: 'Save template' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]![1]!.method).toBe('POST');
  });

  it('says when the OID browser holds more than it shows', async () => {
    browse.data = { total: 140, results: [oid] };
    render(<SNMPTemplateEditor />);
    expect(await screen.findByTestId('snmp-oid-browser-more')).toHaveTextContent('Showing 1 of 140');
  });

  it('an older OID search never replaces a newer one', async () => {
    const answers: Array<(r: Response) => void> = [];
    render(<SNMPTemplateEditor />);
    await screen.findByText('sysUpTime', { selector: 'p' });
    fetchWithAuthMock.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    const box = screen.getByPlaceholderText(/or sysUpTime/);
    fireEvent.change(box, { target: { value: 'old' } });
    await waitFor(() => expect(answers).toHaveLength(1));
    fireEvent.change(box, { target: { value: 'new' } });
    await waitFor(() => expect(answers).toHaveLength(2));
    const found = (name: string) => makeJsonResponse({ data: { total: 1, results: [{ ...oid, name }] } });
    await act(async () => answers[1]!(found('newer')));
    await act(async () => answers[0]!(found('older')));
    expect(screen.getByText('newer')).toBeInTheDocument();
    expect(screen.queryByText('older')).toBeNull();
  });
});
