import { useState, type ReactElement } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import type { TenantVariableEntry } from '@/lib/tenantVariableTokens';
import { Dialog } from '../shared/Dialog';
import { Drawer } from '../shared/Drawer';
import VariableInput from './VariableInput';

const VARIABLES: TenantVariableEntry[] = [
  { key: 'vendor_token', description: 'Vendor portal token', isSecret: false },
  { key: 'api_password', description: 'Vendor API password', isSecret: true },
];

function InDialog({ initial = '', onClose = () => {} }: { initial?: string; onClose?: () => void }) {
  const [value, setValue] = useState(initial);
  return (
    <Dialog open onClose={onClose} title="Add package">
      <VariableInput value={value} onChange={setValue} tenantVariables={VARIABLES} placeholder="url" />
      <button type="button">Save</button>
    </Dialog>
  );
}

const field = () => screen.getByPlaceholderText<HTMLInputElement>('url');
const trigger = () => screen.getByRole('button', { name: /insert variable/i });
const items = () => screen.getAllByRole('menuitem');
const caret = () => [field().selectionStart, field().selectionEnd];
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

/** A dialog focuses its first field one frame after it opened; before that nobody can press a key. */
async function renderOpen(ui: ReactElement) {
  render(ui);
  await nextFrame();
}

/** From the field to its button, and the menu open. */
async function openByKeys(user: ReturnType<typeof userEvent.setup>) {
  await user.tab();
  expect(trigger()).toHaveFocus();
  await user.keyboard('{Enter}');
}

describe('Insert variable, with the keyboard, in a dialog', () => {
  it('goes into the menu, and the arrows, Home and End walk its rows, also a secret one', async () => {
    const user = userEvent.setup();
    await renderOpen(<InDialog />);
    await user.click(field());
    await openByKeys(user);

    expect(items()[0]).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(items()[1]).toHaveFocus();
    await user.keyboard('{End}');
    expect(screen.getByRole('menuitem', { name: /Vendor API password/ })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(field()).toHaveValue('');
    await user.keyboard('{ArrowDown}');
    expect(items()[0]).toHaveFocus();
    await user.keyboard('{ArrowUp}{Home}');
    expect(items()[0]).toHaveFocus();
  });

  it('opens with the arrow down too', async () => {
    const user = userEvent.setup();
    await renderOpen(<InDialog />);
    await user.click(field());
    await user.tab();
    await user.keyboard('{ArrowDown}');
    expect(items()[0]).toHaveFocus();
  });

  it.each(['{Enter}', ' '])('puts the variable at the cursor and goes back to the field (%j)', async (key) => {
    const user = userEvent.setup();
    await renderOpen(<InDialog initial="AB" />);
    await user.click(field());
    await user.keyboard('{Home}{ArrowRight}');
    expect(caret()).toEqual([1, 1]);
    await openByKeys(user);
    await user.keyboard('{End}{ArrowUp}');
    await user.keyboard(key);

    expect(screen.queryByRole('menu')).toBeNull();
    expect(field()).toHaveValue('A{{var.vendor_token}}B');
    expect(field()).toHaveFocus();
    await nextFrame();
    const after = 1 + '{{var.vendor_token}}'.length;
    expect(caret()).toEqual([after, after]);
  });

  // Tab into a field selects its whole text. Nobody asked to replace it.
  it('keeps the text of a field that was only walked through with Tab', async () => {
    const user = userEvent.setup();
    await renderOpen(<InDialog initial="https://example.com/" />);
    field().focus();
    field().select();
    await openByKeys(user);
    await user.keyboard('{End}{ArrowUp}{Enter}');
    expect(field()).toHaveValue('https://example.com/{{var.vendor_token}}');
  });

  it('replaces the whole text when the person selected it', async () => {
    const user = userEvent.setup();
    await renderOpen(<InDialog initial="old" />);
    await user.click(field());
    await user.keyboard('{Control>}a{/Control}');
    expect(caret()).toEqual([0, 3]);
    await openByKeys(user);
    await user.keyboard('{End}{ArrowUp}{Enter}');
    expect(field()).toHaveValue('{{var.vendor_token}}');
  });

  // The press starts in the field, and the mouse is let go outside it.
  it('replaces a text that was selected by dragging out of the field', async () => {
    const user = userEvent.setup();
    await renderOpen(<InDialog initial="old" />);
    await user.pointer([{ keys: '[MouseLeft>]', target: field() }, { target: document.body }, { keys: '[/MouseLeft]', target: document.body }]);
    field().select();
    await user.click(trigger());
    await user.keyboard('{End}{ArrowUp}{Enter}');
    expect(field()).toHaveValue('{{var.vendor_token}}');
  });

  it('an Enter that is held does not pick a row, nor go on to the form', async () => {
    const user = userEvent.setup();
    await renderOpen(<InDialog />);
    await user.click(trigger());
    expect(fireEvent.keyDown(items()[0]!, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(trigger(), { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(field(), { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(field(), { key: 'Enter' })).toBe(true);
  });

  it('works in a drawer, and Escape leaves the drawer open', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onChange = vi.fn();
    await renderOpen(
      <Drawer open onClose={onClose} title="Package">
        <VariableInput value="" onChange={onChange} placeholder="url" />
      </Drawer>,
    );
    await user.click(field());
    await openByKeys(user);
    expect(items()[0]).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Enter}{Enter}');
    expect(onChange).toHaveBeenCalledWith('{{org.name}}');
    expect(field()).toHaveFocus();
  });

  it('Escape closes the menu and not the dialog', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    await renderOpen(<InDialog onClose={onClose} />);
    await user.click(field());
    await openByKeys(user);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger()).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Tab closes the menu and goes on in the dialog', async () => {
    const user = userEvent.setup();
    await renderOpen(<InDialog />);
    await user.click(field());
    await openByKeys(user);
    await user.tab();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('button', { name: 'Save' })).toHaveFocus();
  });

  it('names the menu and its groups', async () => {
    const user = userEvent.setup();
    await renderOpen(<InDialog />);
    await user.click(trigger());
    expect(screen.getByRole('menu', { name: /insert a deploy-time variable/i })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Variables' })).toContainElement(
      screen.getByRole('menuitem', { name: /Vendor portal token/ }),
    );
  });
});
