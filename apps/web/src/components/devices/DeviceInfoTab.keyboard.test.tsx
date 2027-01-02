// Changing a device's own fields with the keyboard: every control says what it
// is for, and the focus is never left on the page's body.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceInfoTab from './DeviceInfoTab';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
// A person who may change the device; what a reader sees is in the *.readers.test.tsx files.
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./time/DeviceTimeSection', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const deviceId = '11111111-1111-1111-1111-111111111111';
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;

const field = (fieldKey: string, name: string, type: string, extra: Record<string, unknown> = {}) => ({
  id: fieldKey, name, fieldKey, type, options: null, required: false, defaultValue: null, deviceTypes: null, ...extra,
});
const FIELDS = [
  field('owner', 'Asset owner', 'text', { required: true }),
  field('desk', 'Desk', 'number'),
  field('leased', 'Leased', 'boolean'),
  field('tier', 'Support tier', 'dropdown', { options: { choices: [{ label: 'Gold', value: 'gold' }] } }),
  field('audited', 'Audited on', 'date'),
];

let patch: () => Promise<Response>;
const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH');

beforeEach(() => {
  vi.clearAllMocks();
  patch = async () => json({ success: true });
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === 'PATCH') return patch();
    if (url === `/devices/${deviceId}`) {
      return json({ hostname: 'TST-01', displayName: null, osType: 'windows', status: 'online', tags: [], customFields: { owner: 'Lab' } });
    }
    if (url === '/custom-fields') return json({ data: FIELDS });
    return json({}, 404);
  });
});

const ready = async () => {
  render(<DeviceInfoTab deviceId={deviceId} />);
  await screen.findByText('Support tier');
  return userEvent.setup();
};
const button = (name: string) => screen.getByRole('button', { name });
/** Long enough for a focus that is given back late. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); });

/** What opens each field, and the field's own name. */
const EDITORS: [pencil: string, name: string, role: string][] = [
  ['Edit display name', 'Display Name', 'textbox'],
  ['Change role', 'Role', 'combobox'],
  ['Change function', 'Function', 'combobox'],
  ['Edit purchase date', 'Purchase date', 'date'],
  ['Edit: Asset owner', 'Asset owner', 'textbox'],
  ['Edit: Desk', 'Desk', 'spinbutton'],
  ['Edit: Leased', 'Leased No', 'switch'],
  ['Edit: Support tier', 'Support tier', 'combobox'],
  ['Edit: Audited on', 'Audited on', 'date'],
];

describe('the fields of the Details tab with the keyboard', () => {
  it.each(EDITORS)('"%s" opens a field that says "%s" and has the focus; Cancel goes back to the pencil', async (pencil, name, role) => {
    const user = await ready();
    button(pencil).focus();
    await user.keyboard('{Enter}');
    // A date field has no role of its own.
    const control = role === 'date' ? screen.getByLabelText(name) : screen.getByRole(role, { name });
    expect(control).toHaveFocus();
    const cancel = button(`Cancel: ${name.replace(' No', '')}`);
    while (document.activeElement !== cancel) {
      await user.tab();
      expect(document.body).not.toHaveFocus();
    }
    await user.keyboard('{Enter}');
    await waitFor(() => expect(button(pencil)).toHaveFocus());
  });

  it.each(EDITORS.filter(([pencil]) => !['Change function', 'Edit purchase date'].includes(pencil)))(
    'Save of "%s" keeps the focus while it runs and then goes back to the pencil', async (pencil, name) => {
      let answer!: (r: Response) => void;
      patch = () => new Promise((resolve) => { answer = resolve; });
      const user = await ready();
      button(pencil).focus();
      await user.keyboard('{Enter}');
      const save = button(`Save: ${name.replace(' No', '')}`);
      save.focus();
      await user.keyboard('{Enter}');
      expect(save).toHaveFocus();
      expect(save).toHaveAttribute('aria-disabled', 'true');
      expect(save).not.toBeDisabled();
      await user.keyboard('{Enter}');
      expect(patches()).toHaveLength(1);
      await act(async () => answer(json({ success: true })));
      await waitFor(() => expect(button(pencil)).toHaveFocus());
    });

  // The function of the device has an editor of its own (DeviceFunctionField).
  const ESCAPED = EDITORS.filter(([pencil]) => pencil !== 'Change function');
  it.each(ESCAPED)('Escape in the field of "%s" closes it and goes back to the pencil', async (pencil) => {
    const user = await ready();
    button(pencil).focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('button', { name: pencil })).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(button(pencil)).toHaveFocus());
    expect(patches()).toHaveLength(0);
  });

  it.each([['Edit: Asset owner', 'Save: Asset owner'], ['Change role', 'Save: Role']])(
    'Escape does not close the field of "%s" while it is saved', async (pencil, save) => {
      let answer!: (r: Response) => void;
      patch = () => new Promise((resolve) => { answer = resolve; });
      const user = await ready();
      button(pencil).focus();
      await user.keyboard('{Enter}');
      button(save).focus();
      await user.keyboard('{Enter}{Escape}');
      expect(button(save)).toHaveFocus();
      await act(async () => answer(json({ success: true })));
      await waitFor(() => expect(button(pencil)).toHaveFocus());
    });

  it('a refused save keeps the focus on Save, and only the toast is an alert', async () => {
    patch = async () => json({ error: 'Too long' }, 400);
    const user = await ready();
    button('Edit display name').focus();
    await user.keyboard('{Enter}');
    await user.keyboard('Front desk');
    await user.tab();
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Too long')).toBeInTheDocument();
    await settle();
    expect(button('Save: Display Name')).toHaveFocus();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a save that ends late leaves the focus where the person went', async () => {
    let answer!: (r: Response) => void;
    patch = () => new Promise((resolve) => { answer = resolve; });
    const user = await ready();
    button('Edit display name').focus();
    await user.keyboard('{Enter}Front desk{Enter}');
    button('Edit: Asset owner').focus();
    await user.keyboard('{Enter}');
    await act(async () => answer(json({ success: true })));
    await settle();
    expect(screen.getByRole('textbox', { name: 'Asset owner' })).toHaveFocus();
  });

  it('a save that ends late does not close the field opened meanwhile', async () => {
    let answer!: (r: Response) => void;
    patch = () => new Promise((resolve) => { answer = resolve; });
    const user = await ready();
    button('Edit: Asset owner').focus();
    await user.keyboard('{Enter}');
    button('Save: Asset owner').focus();
    await user.keyboard('{Enter}');
    button('Edit: Desk').focus();
    await user.keyboard('{Enter}7');
    await act(async () => answer(json({ success: true })));
    await settle();
    expect(screen.getByRole('spinbutton', { name: 'Desk' })).toHaveValue(7);
    // What was saved is the value of the field that was saved.
    expect(screen.getByTestId('device-custom-field-value-owner')).toHaveTextContent('Lab');
  });

  it('Cancel of one custom field works while another is saved', async () => {
    let answer!: (r: Response) => void;
    patch = () => new Promise((resolve) => { answer = resolve; });
    const user = await ready();
    button('Edit: Asset owner').focus();
    await user.keyboard('{Enter}');
    button('Save: Asset owner').focus();
    await user.keyboard('{Enter}');
    button('Edit: Desk').focus();
    await user.keyboard('{Enter}');
    button('Cancel: Desk').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(button('Edit: Desk')).toHaveFocus());
    await act(async () => answer(json({ success: true })));
  });

  it('a save under way is not cancelled by Escape or Cancel', async () => {
    let answer!: (r: Response) => void;
    patch = () => new Promise((resolve) => { answer = resolve; });
    const user = await ready();
    button('Edit display name').focus();
    await user.keyboard('{Enter}Front desk{Enter}{Enter}{Escape}');
    expect(screen.getByRole('textbox', { name: 'Display Name' })).toBeInTheDocument();
    expect(patches()).toHaveLength(1);
    button('Cancel: Display Name').focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('textbox', { name: 'Display Name' })).toBeInTheDocument();
    await act(async () => answer(json({ success: true })));
    await waitFor(() => expect(button('Edit display name')).toHaveFocus());
  });

  it('says that a field is required, and keeps the star out of its name', async () => {
    const user = await ready();
    button('Edit: Asset owner').focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('textbox', { name: 'Asset owner' })).toBeRequired();
  });
});

describe('the purchase date with the keyboard', () => {
  const open = async () => {
    const user = await ready();
    button('Edit purchase date').focus();
    await user.keyboard('{Enter}');
    return { user, row: within(screen.getByTestId('device-purchase-date')) };
  };

  it('Save keeps the focus while it runs, takes no second press, and then goes back to the pencil', async () => {
    let answer!: (r: Response) => void;
    patch = () => new Promise((resolve) => { answer = resolve; });
    const { user, row } = await open();
    await user.type(row.getByLabelText('Purchase date'), '2024-01-05');
    const save = row.getByRole('button', { name: 'Save: Purchase date' });
    save.focus();
    await user.keyboard('{Enter}{Enter}');
    expect(save).toHaveFocus();
    expect(patches()).toHaveLength(1);
    row.getByLabelText('Purchase date').focus();
    await user.keyboard('{Escape}');
    expect(row.getByLabelText('Purchase date')).toBeInTheDocument();
    await act(async () => answer(json({ success: true })));
    await waitFor(() => expect(button('Edit purchase date')).toHaveFocus());
  });

  it('Escape goes back to the pencil', async () => {
    const { user } = await open();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(button('Edit purchase date')).toHaveFocus());
  });

  it('a refusal is said once and belongs to the field', async () => {
    patch = async () => json({ error: 'Purchase date is in the future' }, 400);
    const { user, row } = await open();
    await user.type(row.getByLabelText('Purchase date'), '2031-01-05');
    await user.keyboard('{Enter}');
    await row.findByText('Purchase date is in the future');
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(row.queryByRole('alert')).toBeNull();
    expect(row.getByLabelText('Purchase date')).toHaveAccessibleDescription(/Purchase date is in the future/);
  });
});

// jsdom has no layout: what these classes do at 360 px was measured in a browser.
describe('a phone', () => {
  it.each([
    ['the display name', 'display-name', 'Edit display name'],
    ['a custom field', 'owner', 'Edit: Asset owner'],
  ])('%s and its editor go below the label', async (_what, row, pencil) => {
    const user = await ready();
    const value = () => document.querySelector(`[data-focus-row="${row}"]`)!;
    expect(value()).toHaveClass('min-w-0', 'ml-auto');
    expect(value().parentElement).toHaveClass('max-sm:flex-wrap');
    await user.click(button(pencil));
    expect(value().parentElement).toHaveClass('max-sm:flex-wrap');
  });

  it('a long word of a custom field breaks', async () => {
    await ready();
    expect(screen.getByTestId('device-custom-field-value-owner')).toHaveClass('min-w-0', '[overflow-wrap:anywhere]');
  });
});
