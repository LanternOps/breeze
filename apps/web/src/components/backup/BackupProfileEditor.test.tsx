import { act, render, screen, waitFor, within } from '@testing-library/react';
import { fetchWithAuth } from '../../stores/auth';
import { expectReady, expectWaiting, held } from '../../testUtils/waitingButton';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { BackupProfileEditor } from './BackupProfileEditor';
import { emptySelections } from './backupProfileDraft';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
}));

const open = () => {
  const selections = emptySelections();
  selections.file.enabled = true;
  selections.file.paths = ['C:\\Data'];
  selections.mssql.enabled = true;
  selections.hyperv.enabled = true;
  render(
    <BackupProfileEditor
      profile={null}
      startWith={() => selections}
      allOrganizations={false}
      canManagePartnerWide
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />,
  );
};

describe('BackupProfileEditor: fields with their label (#14905)', () => {
  it('no switch is squeezed beside a long text', () => {
    open();
    for (const control of screen.getAllByRole('switch')) expect(control).toHaveClass('shrink-0');
  });

  it('names the backup type of SQL Server', async () => {
    open();
    const type = screen.getByRole('combobox', { name: 'Backup type' });
    await userEvent.setup().selectOptions(type, 'log');
    expect(type).toHaveValue('log');
  });

  it.each([
    ['Paths', 'C:\\Data'],
    ['Exclusion patterns', '*.tmp'],
    ['Exclude databases', 'tempdb'],
    ['Exclude VMs', 'VM-Dev-01'],
  ])('names the field of a list and the bin of each entry: %s', async (name, entry) => {
    open();
    const user = userEvent.setup();
    const list = within(screen.getByRole('group', { name }));
    const field = list.getByRole('textbox', { name });
    if (!list.queryByText(entry)) {
      // userEvent reads { and [ as keys; none of these entries has one.
      await user.type(field, `${entry}{Enter}`);
    }
    await user.type(field, 'second{Enter}');
    await user.click(list.getByRole('button', { name: `Remove: ${entry}` }));
    expect(list.queryByText(entry)).toBeNull();
    expect(list.getByRole('button', { name: 'Remove: second' })).toBeInTheDocument();
  });

  it('names the choice of who the profile is for', () => {
    open();
    const group = screen.getByRole('radiogroup', { name: 'Availability' });
    expect(within(group).getAllByRole('radio')).toHaveLength(2);
  });

  it.each(['Paths', 'Exclusion patterns', 'Exclude databases', 'Exclude VMs'])(
    'says which list a field to add to belongs to: %s',
    (name) => {
      open();
      expect(within(screen.getByRole('group', { name })).getByRole('textbox')).toBeTruthy();
    },
  );
});

describe('BackupProfileEditor: Save', () => {
  it('two presses send one request, and the button keeps the focus when it is refused', async () => {
    const { promise, answer } = held<Response>();
    vi.mocked(fetchWithAuth).mockImplementation((_url, options) => (options?.method === 'POST'
      ? promise
      : Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)));
    open();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: /^Name/ }), 'Servers');
    const save = screen.getByRole('button', { name: 'Save' });
    save.focus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    expectWaiting(save);
    expect(vi.mocked(fetchWithAuth).mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
    await act(async () => answer({ ok: false, status: 409, json: async () => ({ error: 'This name is taken' }) } as Response));
    await waitFor(() => expectReady(save));
    expect(save).toHaveFocus();
  });
});

describe('BackupProfileEditor: leaving', () => {
  it('asks about leaving the page, not about closing a window (SB28)', async () => {
    open();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: /^Name/ }), 'Servers');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    const question = await screen.findByTestId('settings-discard-dialog');
    expect(question).toHaveTextContent('Leave this page and discard them?');
    expect(question).not.toHaveTextContent(/window/);
  });

  it('names what each Add button adds', () => {
    open();
    for (const name of ['Paths', 'Exclusion patterns', 'Exclude databases', 'Exclude VMs']) {
      expect(screen.getByRole('button', { name: `Add: ${name}` })).toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
  });
});
