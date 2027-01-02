import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { confirmLeave } from '@/lib/unsavedWork';
import RegistryEditor, { type RegistryValue } from './RegistryEditor';
import { ActionError } from '@/lib/runAction';

const listed = <T,>(items: T[]) => ({ items, truncated: false });
const text = (name: string, data: string): RegistryValue => ({ name, type: 'REG_SZ', data, exact: true });
const KEYS = [{ name: 'A', path: 'A', hasChildren: false }];

const show = (props: Partial<React.ComponentProps<typeof RegistryEditor>> = {}) => {
  let values = [text('Shell', 'explorer'), text('Theme', 'dark')];
  const onGetValues = vi.fn(async () => listed(values));
  render(<RegistryEditor deviceId="d" initialPath={'HKLM\\A'} onGetKeys={vi.fn(async () => listed(KEYS))} onGetValues={onGetValues} {...props} />);
  return { onGetValues, hold: (next: RegistryValue[]) => { values = next; } };
};
const dialog = (name: string) => screen.findByRole('dialog', { name });
const button = (name: string) => screen.findByRole('button', { name });
const openWith = async (element: HTMLElement) => { element.focus(); await userEvent.keyboard('{Enter}'); };
const editShell = async () => {
  const edit = await button('Edit: Shell');
  await openWith(edit);
  return { edit, window: await dialog('Edit Value') };
};

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });

describe('the windows of the registry without a mouse', () => {
  it('editing a value: the focus starts in its data, stays inside, and Escape gives it back', async () => {
    show();
    const { edit, window } = await editShell();
    await waitFor(() => expect(within(window).getByLabelText('Value Data')).toHaveFocus());
    for (let i = 0; i < 8; i += 1) {
      await userEvent.tab();
      expect(window).toContainElement(document.activeElement as HTMLElement);
    }
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(edit).toHaveFocus();
  });

  it.each([
    ['registry-new-value', 'New Value'],
    ['registry-new-key', 'New Key'],
    ['registry-delete-key', 'Delete Key'],
    ['registry-delete-value', 'Delete Value'],
  ])('%s: every control has a name, and Escape gives the focus back', async (id, title) => {
    show();
    const opener = (await screen.findAllByTestId(id))[0]!;
    await screen.findByText('Shell');
    await openWith(opener);
    const window = await dialog(title);
    await waitFor(() => expect(window).toContainElement(document.activeElement as HTMLElement));
    for (const control of window.querySelectorAll('button,input,select,textarea')) expect(control).toHaveAccessibleName();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it.each<RegistryValue>([
    text('V', 'x'),
    { name: 'V', type: 'REG_DWORD', data: 5, exact: true },
    { name: 'V', type: 'REG_BINARY', data: [1, 2] as unknown as Uint8Array, exact: true },
    { name: 'V', type: 'REG_MULTI_SZ', data: ['a', 'b'], exact: true },
  ])('a value of the type $type: its fields have names, and nothing counts as changed', async (value) => {
    show({ onGetValues: vi.fn(async () => listed([value])) });
    await openWith(await button('Edit: V'));
    const window = await dialog('Edit Value');
    for (const label of ['Value Name', 'Type', 'Value Data']) expect(within(window).getByLabelText(label)).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('a changed value that is not saved', () => {
  it('Escape asks; no keeps what was typed and the focus, yes closes both', async () => {
    show();
    const { edit, window } = await editShell();
    const field = within(window).getByLabelText('Value Data');
    await userEvent.type(field, '!');
    await userEvent.keyboard('{Escape}');
    let question = await dialog('Discard unsaved changes?');
    expect(question).toHaveTextContent('Shell');
    await waitFor(() => expect(within(question).getByRole('button', { name: 'Keep editing' })).toHaveFocus());
    await userEvent.keyboard('{Enter}');
    expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).toBeNull();
    expect(field).toHaveValue('explorer!');
    expect(field).toHaveFocus();

    await userEvent.keyboard('{Escape}');
    question = await dialog('Discard unsaved changes?');
    await openWith(within(question).getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(edit).toHaveFocus();
  });

  it.each(['Close', 'Cancel'])('%s asks too', async (name) => {
    show();
    const { window } = await editShell();
    await userEvent.type(within(window).getByLabelText('Value Data'), '!');
    await openWith(within(window).getByRole('button', { name }));
    expect(await dialog('Discard unsaved changes?')).toBeInTheDocument();
  });

  it('a click beside the window does nothing', async () => {
    show();
    const { window } = await editShell();
    await userEvent.type(within(window).getByLabelText('Value Data'), '!');
    await userEvent.click(window.closest<HTMLElement>('[class*="inset-0"]')!);
    expect(screen.getAllByRole('dialog')).toEqual([window]);
  });

  it('a number in the other base is not a change', async () => {
    show({ onGetValues: vi.fn(async () => listed<RegistryValue>([{ name: 'V', type: 'REG_DWORD', data: 255, exact: true }])) });
    await openWith(await button('Edit: V'));
    await userEvent.click(within(await dialog('Edit Value')).getByLabelText('Decimal'));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the focus while the registry saves and reads again', () => {
  it('stays on Save, is not taken by Escape, and goes back to the row that stays while the key is read again', async () => {
    const write = Promise.withResolvers<void>();
    const onSetValue = vi.fn(() => write.promise);
    const { onGetValues } = show({ onSetValue });
    const { edit, window } = await editShell();
    const save = within(window).getByRole('button', { name: 'Save' });
    await openWith(save);
    await userEvent.keyboard('{Enter}');
    expect(onSetValue).toHaveBeenCalledTimes(1);
    expect(save).toHaveAttribute('aria-disabled', 'true');
    expect(save).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(window).toBeInTheDocument();

    const read = Promise.withResolvers<{ items: RegistryValue[]; truncated: boolean }>();
    onGetValues.mockReturnValueOnce(read.promise);
    await act(async () => { write.resolve(); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(edit).toBeInTheDocument();
    expect(edit).toHaveFocus();
    // The row still shows the old value: neither changing nor deleting that may start.
    await userEvent.keyboard('{Enter}');
    await openWith(await button('Delete: Shell'));
    expect(screen.queryByRole('dialog')).toBeNull();
    edit.focus();
    expect(edit).toHaveAttribute('aria-disabled', 'true');
    await act(async () => { read.resolve(listed([text('Shell', 'new'), text('Theme', 'dark')])); });
    expect(await screen.findByText('new')).toBeInTheDocument();
    expect(await button('Edit: Shell')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(within(await dialog('Edit Value')).getByLabelText('Value Data')).toHaveValue('new');
  });

  it('what is wrong with the input is said at its field, which has the focus, each time', async () => {
    show({ onGetValues: vi.fn(async () => listed<RegistryValue>([{ name: 'V', type: 'REG_DWORD', data: 5, exact: true }])) });
    await openWith(await button('Edit: V'));
    const window = await dialog('Edit Value');
    expect(within(window).getByRole('radiogroup', { name: 'Number base' })).toBeInTheDocument();
    const field = within(window).getByLabelText('Value Data');
    await userEvent.type(field, 'zz');
    for (let i = 0; i < 2; i += 1) {
      await openWith(within(window).getByRole('button', { name: 'Save' }));
      expect(field).toHaveFocus();
      expect(field).toBeInvalid();
      expect(field).toHaveAccessibleDescription(/32/);
    }
  });

  it('a new key without a name: the focus goes to the field', async () => {
    show();
    await openWith(await screen.findByTestId('registry-new-key'));
    const window = await dialog('New Key');
    await openWith(within(window).getByRole('button', { name: 'Create' }));
    expect(within(window).getByLabelText('Key Name')).toHaveFocus();
    expect(within(window).getByLabelText('Key Name')).toBeInvalid();
  });

  it('a refusal is shown in the window, and the focus stays on Save', async () => {
    show({ onSetValue: vi.fn().mockRejectedValue(new ActionError('The device is offline.', 409, 'DEVICE_OFFLINE')) });
    const { window } = await editShell();
    const save = within(window).getByRole('button', { name: 'Save' });
    await openWith(save);
    expect(await within(window).findByTestId('registry-action-error')).toHaveTextContent('The device is offline.');
    expect(save).toHaveFocus();
  });

  it('after a value was deleted the focus is on the row that took its place', async () => {
    const { hold } = show({ onDeleteValue: vi.fn().mockResolvedValue(undefined) });
    await openWith(await button('Delete: Shell'));
    const question = await dialog('Delete Value');
    await waitFor(() => expect(within(question).getByRole('button', { name: 'Cancel' })).toHaveFocus());
    hold([text('Theme', 'dark')]);
    await openWith(within(question).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('Shell')).toBeNull());
    await waitFor(async () => expect(await button('Edit: Theme')).toHaveFocus());
  });

  it('Retry keeps the focus while it reads, and takes no second press', async () => {
    const again = Promise.withResolvers<{ items: RegistryValue[]; truncated: boolean }>();
    const onGetValues = vi.fn().mockRejectedValueOnce(new Error('busy')).mockReturnValue(again.promise);
    show({ initialPath: undefined, onGetValues });
    const retry = await button('Retry');
    await openWith(retry);
    await userEvent.keyboard('{Enter}');
    expect(retry).toHaveFocus();
    expect(onGetValues).toHaveBeenCalledTimes(2);
    await act(async () => { again.resolve(listed([text('Shell', 'x')])); });
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Registry Editor' })).toHaveFocus());
  });
});

it('the number of values is said only once they are read', async () => {
  const answer = Promise.withResolvers<ReturnType<typeof listed<RegistryValue>>>();
  show({ onGetValues: () => answer.promise });
  await screen.findByRole('treeitem', { name: /A/ }).catch(() => null);
  expect(screen.queryByText(/^\d+ values?$/)).toBeNull();
  await act(async () => { answer.resolve(listed([text('Shell', 'explorer'), text('Theme', 'dark')])); });
  expect(screen.getByText('2 values')).toBeInTheDocument();
  // Above the values on a phone, below them from `sm` on.
  expect(screen.getByTestId('registry-status-bar')).toHaveClass('max-sm:order-1');
  expect(screen.getByRole('table').parentElement).toHaveClass('max-sm:order-2');
});

it('no number of values stands beside a failed read', async () => {
  show({ onGetValues: async () => { throw new Error('The device is offline.'); } });
  await screen.findByText(/The device is offline\./);
  expect(screen.queryByText(/^\d+ values?$/)).toBeNull();
});

describe('leaving the page with an entry that is not saved', () => {
  const held = () => {
    const leave = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const stays = !confirmLeave();
    leave.mockRestore();
    return stays;
  };

  it('a changed value holds the page until it is dropped', async () => {
    show();
    const { window } = await editShell();
    expect(held()).toBe(false);
    await userEvent.type(within(window).getByLabelText('Value Data'), '!');
    expect(held()).toBe(true);
    await userEvent.keyboard('{Escape}');
    await openWith(within(await dialog('Discard unsaved changes?')).getByRole('button', { name: 'Discard changes' }));
    expect(held()).toBe(false);
  });
});

describe('the name of a new key that is not created', () => {
  const openKey = async () => {
    show();
    const opener = await screen.findByTestId('registry-new-key');
    await openWith(opener);
    return { opener, window: await dialog('New Key') };
  };

  it('nothing typed: it closes without a question', async () => {
    await openKey();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each(['Escape', 'Close', 'Cancel'])('%s asks once, and the page is held', async (way) => {
    const { opener, window: shown } = await openKey();
    await userEvent.type(within(shown).getByLabelText('Key Name'), 'Settings');
    const leave = vi.spyOn(window, 'confirm').mockReturnValue(false);
    expect(confirmLeave()).toBe(false);
    leave.mockRestore();
    if (way === 'Escape') await userEvent.keyboard('{Escape}');
    else await openWith(within(shown).getByRole('button', { name: way }));
    await dialog('Discard unsaved changes?');
    expect(within(shown).getByLabelText('Key Name')).toHaveValue('Settings');
    await openWith(screen.getByTestId('settings-discard-confirm'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });
});
