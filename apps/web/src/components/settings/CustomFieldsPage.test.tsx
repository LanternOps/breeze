import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { i18n, loadLocale } from '@/lib/i18n';
import CustomFieldsPage from './CustomFieldsPage';

const session = vi.hoisted(() => ({ permissions: [] as { resource: string; action: string }[] }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: unknown }) => unknown) =>
      selector({ user: { permissions: session.permissions } }),
    { getState: () => ({ tokens: null }) },
  ),
}));

import { fetchWithAuth } from '../../stores/auth';

const mockedFetchWithAuth = vi.mocked(fetchWithAuth);

function jsonResponse(body: unknown, ok = true) {
  return {
    ok,
    json: async () => body
  } as Response;
}

function customField(overrides: Record<string, unknown> = {}) {
  return {
    id: 'f1',
    name: 'RAM slot type',
    fieldKey: 'ram_slot_type',
    type: 'text',
    required: false,
    scriptWrite: false,
    defaultValue: null,
    deviceTypes: null,
    options: null,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    ...overrides
  };
}

const table = () => within(screen.getByTestId('custom-fields-table'));
const rowIds = () => screen.queryAllByTestId(/^custom-fields-table-row-/).map((el) => el.getAttribute('data-testid')!.replace('custom-fields-table-row-', ''));
const openEdit = async (id = 'f1') => {
  fireEvent.click(within(await screen.findByTestId(`custom-fields-table-row-${id}`)).getByRole('button', { name: /^Edit: / }));
  await screen.findByRole('dialog');
};
const search = (value: string) => {
  const box = screen.getByTestId('custom-field-search');
  fireEvent.change(box, { target: { value } });
  fireEvent.keyDown(box, { key: 'Enter' });
};
beforeEach(() => {
  session.permissions = [{ resource: 'devices', action: 'write' }];
  window.location.hash = '';
  window.localStorage.clear();
});

describe('CustomFieldsPage type filter select accessible name (#7156)', () => {
  beforeEach(() => {
    mockedFetchWithAuth.mockReset();
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: [] }));
  });

  it('gives the field-type filter select a real accessible name', async () => {
    render(<CustomFieldsPage />);
    expect(await screen.findByRole('combobox', { name: 'Field type' })).toBeInTheDocument();
  });
});

describe('CustomFieldsPage script-write toggle', () => {
  beforeEach(() => {
    mockedFetchWithAuth.mockReset();
    // Initial GET /custom-fields on mount.
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: [] }));
  });

  it('sends scriptWrite in the create payload when the toggle is on', async () => {
    render(<CustomFieldsPage />);

    await waitFor(() => expect(mockedFetchWithAuth).toHaveBeenCalled());

    fireEvent.click(await screen.findByTestId('custom-field-add'));
    fireEvent.change(screen.getByTestId('custom-field-name'), { target: { value: 'RAM slot type' } });
    fireEvent.change(screen.getByTestId('custom-field-key'), { target: { value: 'ram_slot_type' } });
    fireEvent.click(screen.getByTestId('custom-field-script-write'));

    // The POST resolves like a normal create, then the page re-fetches.
    mockedFetchWithAuth.mockResolvedValueOnce(jsonResponse({ data: { id: 'f1' } }));
    mockedFetchWithAuth.mockResolvedValueOnce(jsonResponse({ data: [] }));

    fireEvent.click(screen.getByTestId('custom-field-submit'));

    await waitFor(() => {
      const postCall = mockedFetchWithAuth.mock.calls.find(
        (call) => (call[1] as RequestInit | undefined)?.method === 'POST'
      );
      expect(postCall).toBeDefined();
    });

    const postCall = mockedFetchWithAuth.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'POST'
    )!;
    const body = JSON.parse(String((postCall[1] as RequestInit).body));
    expect(body.scriptWrite).toBe(true);
  });

  it('defaults scriptWrite to false when the toggle is left off', async () => {
    render(<CustomFieldsPage />);

    await waitFor(() => expect(mockedFetchWithAuth).toHaveBeenCalled());

    fireEvent.click(await screen.findByTestId('custom-field-add'));
    fireEvent.change(screen.getByTestId('custom-field-name'), { target: { value: 'Asset Tag' } });
    fireEvent.change(screen.getByTestId('custom-field-key'), { target: { value: 'asset_tag' } });

    mockedFetchWithAuth.mockResolvedValueOnce(jsonResponse({ data: { id: 'f2' } }));
    mockedFetchWithAuth.mockResolvedValueOnce(jsonResponse({ data: [] }));

    fireEvent.click(screen.getByTestId('custom-field-submit'));

    await waitFor(() => {
      const postCall = mockedFetchWithAuth.mock.calls.find(
        (call) => (call[1] as RequestInit | undefined)?.method === 'POST'
      );
      expect(postCall).toBeDefined();
    });

    const postCall = mockedFetchWithAuth.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'POST'
    )!;
    const body = JSON.parse(String((postCall[1] as RequestInit).body));
    expect(body.scriptWrite).toBe(false);
  });

  it('preserves scriptWrite:true through the edit (PATCH) path when left untouched', async () => {
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: [customField({ scriptWrite: true })] }));

    render(<CustomFieldsPage />);

    await openEdit();
    // The toggle should already be checked, seeded from field.scriptWrite.
    expect(screen.getByTestId('custom-field-script-write')).toBeChecked();

    mockedFetchWithAuth.mockResolvedValueOnce(jsonResponse({ data: { id: 'f1' } }));
    mockedFetchWithAuth.mockResolvedValueOnce(jsonResponse({ data: [] }));

    fireEvent.click(screen.getByTestId('custom-field-submit'));

    await waitFor(() => {
      const patchCall = mockedFetchWithAuth.mock.calls.find(
        (call) => (call[1] as RequestInit | undefined)?.method === 'PATCH'
      );
      expect(patchCall).toBeDefined();
    });

    const patchCall = mockedFetchWithAuth.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'PATCH'
    )!;
    const body = JSON.parse(String((patchCall[1] as RequestInit).body));
    expect(body.scriptWrite).toBe(true);
  });

  it('turns scriptWrite off through the edit (PATCH) path when unchecked', async () => {
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: [customField({ scriptWrite: true })] }));

    render(<CustomFieldsPage />);

    await openEdit();
    fireEvent.click(screen.getByTestId('custom-field-script-write'));
    expect(screen.getByTestId('custom-field-script-write')).not.toBeChecked();

    mockedFetchWithAuth.mockResolvedValueOnce(jsonResponse({ data: { id: 'f1' } }));
    mockedFetchWithAuth.mockResolvedValueOnce(jsonResponse({ data: [] }));

    fireEvent.click(screen.getByTestId('custom-field-submit'));

    await waitFor(() => {
      const patchCall = mockedFetchWithAuth.mock.calls.find(
        (call) => (call[1] as RequestInit | undefined)?.method === 'PATCH'
      );
      expect(patchCall).toBeDefined();
    });

    const patchCall = mockedFetchWithAuth.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'PATCH'
    )!;
    const body = JSON.parse(String((patchCall[1] as RequestInit).body));
    expect(body.scriptWrite).toBe(false);
  });

  it('says Yes under Script write only for fields with scriptWrite:true', async () => {
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: [customField({ scriptWrite: true }), customField({ id: 'f2', name: 'Asset tag', fieldKey: 'asset_tag' })] }));
    render(<CustomFieldsPage />);
    expect(await screen.findByTestId('custom-fields-table-row-f1')).toHaveTextContent('Yes');
    expect(screen.getByTestId('custom-fields-table-row-f2')).not.toHaveTextContent('Yes');
  });
});

describe('CustomFieldsPage — field key help (issue #4198)', () => {
  beforeEach(() => {
    mockedFetchWithAuth.mockReset();
    mockedFetchWithAuth.mockResolvedValue(jsonResponse([]));
  });

  it('shows a help affordance next to Field Key explaining how scripts read/write it', async () => {
    render(<CustomFieldsPage />);

    await waitFor(() => expect(mockedFetchWithAuth).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole('button', { name: 'Add your first custom field' }));

    const trigger = await screen.findByRole('button', { name: 'About using this field in scripts' });
    fireEvent.click(trigger);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(/PATCH request/i);
  });
});

describe('CustomFieldsPage dropdown choice value auto-fill (#9677)', () => {
  beforeEach(() => {
    mockedFetchWithAuth.mockReset();
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: [] }));
  });

  it('keeps Value tracking the Label across keystrokes until Value is edited', async () => {
    render(<CustomFieldsPage />);
    await waitFor(() => expect(mockedFetchWithAuth).toHaveBeenCalled());
    fireEvent.click(await screen.findByTestId('custom-field-add'));
    fireEvent.click(screen.getByRole('button', { name: /^Dropdown/ }));
    fireEvent.click(screen.getByText('Add Choice'));
    const label = screen.getByPlaceholderText('Label');
    const value = screen.getByPlaceholderText('Value') as HTMLInputElement;
    fireEvent.change(label, { target: { value: 'S' } });
    fireEvent.change(label, { target: { value: 'Standard' } });
    expect(value.value).toBe('standard');
    fireEvent.change(value, { target: { value: 'std' } });
    fireEvent.change(label, { target: { value: 'Standard Plus' } });
    expect(value.value).toBe('std');
  });

  it('keeps saved choice Values on Label edit and sends no valueTouched in the PATCH body', async () => {
    mockedFetchWithAuth.mockResolvedValue(
      jsonResponse({
        data: [
          customField({
            type: 'dropdown',
            options: { choices: [{ label: 'Standard', value: 's' }, { label: 'Gold', value: 'gold' }] }
          })
        ]
      })
    );
    render(<CustomFieldsPage />);
    await openEdit();

    const labels = screen.getAllByPlaceholderText('Label');
    const values = screen.getAllByPlaceholderText('Value') as HTMLInputElement[];
    fireEvent.change(labels[0], { target: { value: 'Standard Plus' } });
    expect(values[0].value).toBe('s');

    mockedFetchWithAuth.mockResolvedValueOnce(jsonResponse({ data: { id: 'f1' } }));
    mockedFetchWithAuth.mockResolvedValueOnce(jsonResponse({ data: [] }));
    fireEvent.click(screen.getByTestId('custom-field-submit'));

    await waitFor(() => {
      expect(
        mockedFetchWithAuth.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'PATCH')
      ).toBeDefined();
    });
    const patch = mockedFetchWithAuth.mock.calls.find(
      (c) => (c[1] as RequestInit | undefined)?.method === 'PATCH'
    )!;
    const body = JSON.parse(String((patch[1] as RequestInit).body));
    expect(body.options.choices).toEqual([
      { label: 'Standard Plus', value: 's' },
      { label: 'Gold', value: 'gold' }
    ]);
  });
});

describe('CustomFieldsPage reading and searching', () => {
  const rows = [customField(), customField({ id: 'f2', name: 'Building', fieldKey: 'building' })];

  beforeEach(() => mockedFetchWithAuth.mockReset());

  it('a failed read is one error with Retry, not also "no custom fields"', async () => {
    mockedFetchWithAuth.mockResolvedValueOnce({ ...jsonResponse({ error: 'down' }, false), status: 500 } as Response);
    render(<CustomFieldsPage />);
    expect(await screen.findByTestId('custom-fields-error')).toBeInTheDocument();
    expect(screen.queryByText(/No custom fields defined yet/)).toBeNull();

    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: rows }));
    fireEvent.click(screen.getByTestId('custom-fields-error-retry'));
    expect((await screen.findAllByText('Building'))[0]).toBeInTheDocument();
    expect(screen.queryByTestId('custom-fields-error')).toBeNull();
  });

  it.each([
    ['is not JSON', () => new Response('<!doctype html><html></html>', { status: 200 })],
    ['holds no list', () => jsonResponse({ error: 'maintenance' })],
  ])('an answer that %s is a failure with Retry, not "no custom fields"', async (_what, answer) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockedFetchWithAuth.mockResolvedValueOnce(answer());
    render(<CustomFieldsPage />);
    const retry = await screen.findByTestId('custom-fields-error-retry');
    expect(screen.queryByText(/No custom fields defined yet/)).toBeNull();

    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: rows }));
    fireEvent.click(retry);
    expect((await screen.findAllByText('Building'))[0]).toBeInTheDocument();
    expect(screen.queryByTestId('custom-fields-error')).toBeNull();
  });

  it('typing in the search filters the loaded fields and keeps the box', async () => {
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: rows }));
    render(<CustomFieldsPage />);
    await screen.findAllByText('Building');
    const box = screen.getByTestId('custom-field-search');
    box.focus();
    search('buil');
    expect(screen.getByTestId('custom-field-search')).toBe(box);
    expect(document.activeElement).toBe(box);
    expect(rowIds()).toEqual(['f2']);
    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('shows all fields for a type in the address that does not exist, as the filter says', async () => {
    window.location.hash = '#class=foo';
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: rows }));
    render(<CustomFieldsPage />);
    await screen.findAllByText('Building');
    expect(screen.getByRole('combobox', { name: 'Field type' })).toHaveValue('');
    expect(rowIds()).toHaveLength(rows.length);
  });
});

describe('CustomFieldsPage rules of a field', () => {
  beforeEach(() => mockedFetchWithAuth.mockReset());

  const submitted = async () => {
    await waitFor(() => expect(mockedFetchWithAuth.mock.calls.some((c) => (c[1] as RequestInit | undefined)?.method === 'PATCH')).toBe(true));
    const call = mockedFetchWithAuth.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'PATCH')!;
    return JSON.parse(String((call[1] as RequestInit).body)) as { options: Record<string, unknown> };
  };

  it('shows the minimum length beside the maximum, and saves it', async () => {
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: [customField({ options: { minLength: 3, maxLength: 6 } })] }));
    render(<CustomFieldsPage />);
    await openEdit();
    const min = screen.getByLabelText('Min Length (optional)');
    expect(min).toHaveValue(3);
    fireEvent.change(min, { target: { value: '7' } });
    fireEvent.click(screen.getByTestId('custom-field-submit'));
    expect(await screen.findByText(/minimum/i, { selector: '.text-destructive, .text-destructive *' })).toBeInTheDocument();
    fireEvent.change(min, { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('custom-field-submit'));
    expect((await submitted()).options).toEqual({ minLength: 2, maxLength: 6 });
  });

  it('counts only choices with a label and a value as choices', async () => {
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({
      data: [customField({ type: 'dropdown', options: { choices: [{ label: 'Gold', value: 'gold' }, { label: 'Silver', value: 'silver' }] } })],
    }));
    render(<CustomFieldsPage />);
    await openEdit();
    fireEvent.change(screen.getAllByPlaceholderText('Value')[1]!, { target: { value: ' ' } });
    fireEvent.click(screen.getByTestId('custom-field-submit'));
    expect(await screen.findByText('Dropdown fields need at least 2 choices with a label and a value')).toBeInTheDocument();
    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getAllByPlaceholderText('Value')[1]!, { target: { value: 's' } });
    fireEvent.click(screen.getByTestId('custom-field-submit'));
    expect((await submitted()).options.choices).toEqual([{ label: 'Gold', value: 'gold' }, { label: 'Silver', value: 's' }]);
  });
});

describe('CustomFieldsPage words and dialogs', () => {
  beforeEach(() => {
    mockedFetchWithAuth.mockReset();
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: [customField()] }));
  });

  it('calls a custom field by one name', async () => {
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: [] }));
    render(<CustomFieldsPage />);
    await screen.findByText(/No custom fields defined yet/);
    fireEvent.click(screen.getByTestId('custom-field-add'));
    expect(screen.getByRole('dialog')).toHaveTextContent('Define a new custom field for devices.');
    expect(document.body).not.toHaveTextContent(/attribute/i);
  });

  it('asks before a typed field is dropped, and closes at once without typing', async () => {
    render(<CustomFieldsPage />);
    await screen.findAllByText('RAM slot type');
    fireEvent.click(screen.getByTestId('custom-field-add'));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('custom-field-name')).not.toBeInTheDocument());
    fireEvent.click(screen.getByTestId('custom-field-add'));
    fireEvent.change(screen.getByTestId('custom-field-name'), { target: { value: 'Asset tag' } });
    fireEvent.click(screen.getByTestId('custom-field-cancel'));
    expect(screen.getByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('custom-field-name')).toHaveValue('Asset tag');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('custom-field-name')).not.toBeInTheDocument());
  });

  it('asks before another page is opened over a typed field', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<CustomFieldsPage />);
    await screen.findAllByText('RAM slot type');
    fireEvent.click(screen.getByTestId('custom-field-add'));
    fireEvent.change(screen.getByTestId('custom-field-name'), { target: { value: 'Asset tag' } });
    const leave = new Event('astro:before-preparation', { cancelable: true });
    act(() => { document.dispatchEvent(leave); });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(leave.defaultPrevented).toBe(true);
    confirm.mockRestore();
  });

  it('asks before a field is deleted, and stays open with the reason when that is refused', async () => {
    render(<CustomFieldsPage />);
    await screen.findAllByText('RAM slot type');
    fireEvent.click(table().getByRole('button', { name: 'Actions for RAM slot type' }));
    fireEvent.click(await screen.findByTestId('custom-fields-action-delete-f1'));
    expect(await screen.findByTestId('custom-field-delete-dialog')).toHaveTextContent('RAM slot type');
    mockedFetchWithAuth.mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ error: 'Not allowed here' }) } as Response);
    fireEvent.click(screen.getByTestId('custom-field-delete-confirm'));
    expect(await within(screen.getByTestId('custom-field-delete-dialog')).findByText('Not allowed here')).toBeInTheDocument();
    expect(mockedFetchWithAuth).toHaveBeenCalledWith('/custom-fields/f1', { method: 'DELETE' });
  });
});

describe('CustomFieldsPage — the list', () => {
  const FIELDS = [
    customField({ deviceTypes: ['macos', 'plan9'] }),
    customField({ id: 'f2', name: 'Building', fieldKey: 'building', type: 'dropdown' }),
    customField({ id: 'f3', name: 'Asset tag', fieldKey: 'asset_tag', type: 'hologram' }),
  ];
  beforeEach(() => {
    mockedFetchWithAuth.mockReset();
    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: FIELDS }));
  });

  it('is sorted by a column and narrowed by type, and its address opens the same rows', async () => {
    const first = render(<CustomFieldsPage />);
    await screen.findByTestId('custom-fields-table-row-f1');
    fireEvent.click(screen.getByTestId('custom-fields-table-sort-name'));
    expect(rowIds()).toEqual(['f3', 'f2', 'f1']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Field type' }), { target: { value: 'dropdown' } });
    expect(rowIds()).toEqual(['f2']);
    const link = window.location.hash;
    first.unmount();
    window.localStorage.clear();
    window.location.hash = link;
    render(<CustomFieldsPage />);
    await screen.findByTestId('custom-fields-table-row-f2');
    expect(rowIds()).toEqual(['f2']);
    expect(screen.getByRole('combobox', { name: 'Field type' })).toHaveValue('dropdown');
  });

  it('Edit and Delete act on the row that was used, also after the list was sorted', async () => {
    render(<CustomFieldsPage />);
    await screen.findByTestId('custom-fields-table-row-f1');
    fireEvent.click(screen.getByTestId('custom-fields-table-sort-name'));
    expect(rowIds()).toEqual(['f3', 'f2', 'f1']);
    await openEdit('f3');
    expect(screen.getByTestId('custom-field-name')).toHaveValue('Asset tag');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(table().getByRole('button', { name: 'Actions for Asset tag' }));
    fireEvent.click(await screen.findByTestId('custom-fields-action-delete-f3'));
    expect(await screen.findByTestId('custom-field-delete-dialog')).toHaveTextContent('Asset tag');
    fireEvent.click(screen.getByTestId('custom-field-delete-confirm'));
    await waitFor(() => expect(mockedFetchWithAuth).toHaveBeenCalledWith('/custom-fields/f3', { method: 'DELETE' }));
  });

  it('offers no Add, Import, Edit or Delete without devices:write', async () => {
    session.permissions = [{ resource: 'devices', action: 'read' }];
    const view = render(<CustomFieldsPage />);
    await screen.findByTestId('custom-fields-table-row-f1');
    expect(screen.queryByTestId('custom-field-add')).toBeNull();
    expect(screen.queryByTestId('custom-field-import-rmm')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Edit/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Actions for/ })).toBeNull();
    view.unmount();

    mockedFetchWithAuth.mockResolvedValue(jsonResponse({ data: [] }));
    render(<CustomFieldsPage />);
    expect(await screen.findByText('No custom fields defined yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add/i })).toBeNull();
  });

  it('names types and device types in the language of the reader, and shows a type it does not know as it is', async () => {
    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    try {
      render(<CustomFieldsPage />);
      const row = await screen.findByTestId('custom-fields-table-row-f1');
      expect(within(row).getByText(i18n.t('settings:customFieldsPage.fieldTypes.text.label'))).toBeInTheDocument();
      expect(row).toHaveTextContent('macOS, plan9');
      expect(screen.getByTestId('custom-fields-table-row-f2')).toHaveTextContent(i18n.t('settings:customFieldsPage.fieldTypes.dropdown.label'));
      expect(within(screen.getByTestId('custom-fields-table-row-f3')).getByText('hologram')).toBeInTheDocument();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  it('closing the import keeps the search in the address', async () => {
    render(<CustomFieldsPage />);
    await screen.findByTestId('custom-fields-table-row-f1');
    search('building');
    fireEvent.click(screen.getByTestId('custom-field-import-rmm'));
    fireEvent.click(await screen.findByTestId('rmm-import-close'));
    await waitFor(() => expect(screen.queryByTestId('rmm-import-wizard')).toBeNull());
    expect(window.location.hash).toContain('q=building');
    expect(rowIds()).toEqual(['f2']);
  });
});
