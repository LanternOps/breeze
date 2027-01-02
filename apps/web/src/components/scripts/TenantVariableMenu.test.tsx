import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FormEvent } from 'react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import TenantVariableMenu from './TenantVariableMenu';

const VARIABLES = [
  { key: 'api_password', description: 'Vendor API password', isSecret: true },
  { key: 'vendor_token', description: 'Vendor portal token', isSecret: false },
  { key: 'site_code', description: 'Site code', isSecret: false },
];
const trigger = () => screen.getByRole('button', { name: /variables/i });
const row = (name: RegExp) => screen.getByRole('menuitem', { name });

describe('TenantVariableMenu with the keyboard', () => {
  it('goes to the first row that can be picked, and the arrows walk the rows', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<TenantVariableMenu variables={VARIABLES} onSelect={onSelect} />);
    await user.tab();
    await user.keyboard('{Enter}');
    expect(row(/Vendor portal token/)).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(row(/Site code/)).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('site_code');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it('stops at a row that cannot be picked and reads why; Enter, Space and a click do nothing there', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const submit = vi.fn((event: FormEvent) => event.preventDefault());
    render(<form onSubmit={submit}><TenantVariableMenu variables={VARIABLES} onSelect={onSelect} /></form>);
    await user.click(trigger());
    expect(row(/Vendor portal token/)).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    const secret = row(/Vendor API password/);
    expect(secret).toHaveFocus();
    expect(secret).toHaveAccessibleName(/secret variable/i);
    expect(secret).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter} ');
    await user.click(secret);
    expect(onSelect).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(secret).toHaveFocus();
    await user.keyboard('{End}{ArrowDown}');
    expect(secret).toHaveFocus();
  });

  it('leaves the focus where the caller put it', async () => {
    const user = userEvent.setup();
    render(
      <>
        <input aria-label="Editor" />
        <TenantVariableMenu variables={VARIABLES} onSelect={() => screen.getByLabelText('Editor').focus()} />
      </>,
    );
    await user.click(trigger());
    await user.keyboard('{Enter}');
    expect(screen.getByLabelText('Editor')).toHaveFocus();
  });

  it('goes back to its button with Escape and with Tab', async () => {
    const user = userEvent.setup();
    render(
      <>
        <TenantVariableMenu variables={VARIABLES} onSelect={() => {}} />
        <button type="button">Next</button>
      </>,
    );
    await user.tab();
    await user.keyboard('{Enter}{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger()).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.tab();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus();
  });

  it('says why when no row can be picked', async () => {
    const user = userEvent.setup();
    render(<TenantVariableMenu variables={VARIABLES.slice(0, 1)} onSelect={() => {}} />);
    await user.click(trigger());
    expect(row(/Vendor API password/)).toHaveFocus();
    expect(row(/Vendor API password/)).toHaveAccessibleName(/secret variable/i);
  });

  it('says that there are none, can be left again, and goes to rows that come later', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<TenantVariableMenu variables={[]} onSelect={() => {}} />);
    await user.click(trigger());
    expect(screen.getByRole('menu')).toHaveFocus();
    expect(screen.getByRole('menu')).toHaveAccessibleDescription(/no variables/i);
    rerender(<TenantVariableMenu variables={VARIABLES} onSelect={() => {}} />);
    expect(row(/Vendor portal token/)).toHaveFocus();
    rerender(<TenantVariableMenu variables={[]} onSelect={() => {}} />);
    await user.tab();
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
