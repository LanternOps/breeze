import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ManualAssetModal from './ManualAssetModal';
import type { Device } from './deviceTypes';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./ManualAssetLinkPicker', () => ({ ManualAssetLinkPicker: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;

const FIELDS = [
  'Organization', 'Site', 'Name', 'Asset type', 'Manufacturer', 'Model', 'Serial number',
  'Asset tag', 'Purchase date', 'Location', 'Assigned to', 'Tags', 'Notes',
];
const LINKED = {
  id: 'asset-1', deviceClass: 'manual', hostname: 'spare', displayName: 'Spare', orgId: 'org-1', siteId: 'site-1', tags: [], linkedDeviceId: 'dev-9',
} as unknown as Device;

let save: () => Promise<Response>;
beforeEach(() => {
  vi.clearAllMocks();
  save = async () => json({ id: 'new' }, 201);
  fetchMock.mockImplementation(async (input) =>
    String(input).includes('/contacts')
      ? json({ data: [{ id: 'c1', name: 'Front desk', email: null }, { id: 'c2', name: null, email: 'lab@example.com' }] })
      : save());
});

function open(props: Partial<Parameters<typeof ManualAssetModal>[0]> = {}) {
  const onClose = vi.fn();
  render(
    <ManualAssetModal isOpen onClose={onClose} onSaved={vi.fn()} organizationId="org-1" orgs={[{ id: 'org-1', name: 'Example Org' }]}
      sites={[{ id: 'site-1', name: 'HQ', orgId: 'org-1' }]} existing={null} linkableDevices={[]} {...props} />,
  );
  return { user: userEvent.setup(), onClose, dialog: within(screen.getByRole('dialog')) };
}
const saves = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/devices/manual'));

describe('the window of a manual asset with the keyboard', () => {
  it.each([
    ['of one organization', {}],
    ['with the organization to choose', { organizationId: null }],
    ['of a reader', { existing: LINKED, readOnly: true }],
  ])('names each of its thirteen fields (%s)', (_name, props) => {
    const { dialog } = open(props);
    const fields = [...screen.getByTestId('manual-asset-fields').querySelectorAll('input,select,textarea')];
    expect(fields).toHaveLength(13);
    expect(FIELDS.map((name) => dialog.getByLabelText(name))).toEqual(fields);
  });

  it('a chosen contact closes the list and gives the focus back to its field', async () => {
    const { user, dialog } = open();
    const contact = dialog.getByLabelText('Assigned to');
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    contact.focus();
    await dialog.findByRole('button', { name: 'Front desk' });
    await user.tab();
    await user.keyboard('{Enter}');
    expect(contact).toHaveValue('Front desk');
    expect(contact).toHaveFocus();
    expect(screen.queryByTestId('manual-asset-contact-options')).toBeNull();
  });

  it('Escape closes the list of contacts and not the window; leaving the field closes it too', async () => {
    const { user, dialog, onClose } = open();
    const contact = dialog.getByLabelText('Assigned to');
    contact.focus();
    await user.tab(); // the first contact
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('manual-asset-contact-options')).toBeNull();
    expect(contact).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.keyboard('f');
    expect(screen.getByTestId('manual-asset-contact-options')).toBeInTheDocument();
    await user.tab();
    await user.tab();
    expect(dialog.getByLabelText('Tags')).toHaveFocus();
    expect(screen.queryByTestId('manual-asset-contact-options')).toBeNull();
  });

  it('a contact can be chosen where a press focuses the window and not the button, and the field opens the list again', async () => {
    const { user, dialog } = open();
    const contact = dialog.getByLabelText('Assigned to');
    await user.click(contact);
    const option = await dialog.findByRole('button', { name: 'Front desk' });
    // Safari: the press would give the focus to the panel, unless the list keeps it.
    if (fireEvent.mouseDown(option)) act(() => screen.getByRole('dialog').focus());
    fireEvent.click(dialog.getByRole('button', { name: 'Front desk' }));
    expect(contact).toHaveValue('Front desk');
    expect(screen.queryByTestId('manual-asset-contact-options')).toBeNull();
    await user.click(contact);
    expect(screen.getByTestId('manual-asset-contact-options')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId('manual-asset-contact-options')).toBeInTheDocument();
  });

  it('the window stays while it saves: a late answer could close the window of another asset', async () => {
    let answer!: (r: Response) => void;
    save = () => new Promise((resolve) => { answer = resolve; });
    const { user, dialog, onClose } = open();
    await user.type(dialog.getByLabelText('Name'), 'Spare phone');
    screen.getByTestId('manual-asset-submit').focus();
    await user.keyboard('{Enter}{Escape}');
    const cancel = dialog.getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    await user.click(cancel);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => answer(json({ error: 'no' }, 400)));
    await user.click(cancel);
    await user.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Create keeps the focus while it runs and after a refusal, and takes no second press', async () => {
    let answer!: (r: Response) => void;
    save = () => new Promise((resolve) => { answer = resolve; });
    const { user, dialog } = open();
    await user.type(dialog.getByLabelText('Name'), 'Spare phone');
    const create = screen.getByTestId('manual-asset-submit');
    create.focus();
    await user.keyboard('{Enter}{Enter}');
    expect(saves()).toHaveLength(1);
    expect(create).toHaveFocus();
    expect(create).not.toBeDisabled();
    expect(create).toHaveAttribute('aria-disabled', 'true');
    await act(async () => answer(json({ error: 'no' }, 400)));
    expect(create).toHaveFocus();
    expect(create).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('Unlink keeps the focus while it runs and takes no second press', async () => {
    let answer!: (r: Response) => void;
    save = () => new Promise((resolve) => { answer = resolve; });
    const { user } = open({ existing: LINKED });
    const unlink = screen.getByTestId('manual-asset-unlink-button');
    unlink.focus();
    await user.keyboard('{Enter}{Enter}');
    expect(saves()).toHaveLength(1);
    expect(unlink).toHaveFocus();
    await act(async () => answer(json({ error: 'no' }, 400)));
    expect(unlink).toHaveFocus();
  });
});
