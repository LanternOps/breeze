import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const user = vi.hoisted(() => ({ permissions: [] as Array<{ resource: string; action: string }> }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user }),
}));

import '@/lib/i18n';
import { RunContextSelect, type RunContextValue } from './RunContext';

const enabled = () => screen.getAllByRole<HTMLOptionElement>('option').filter((option) => !option.disabled).map((option) => option.value);
const show = (value: RunContextValue | null, allowScriptDefault = true) => {
  const onChange = vi.fn();
  render(<RunContextSelect value={value} onChange={onChange} allowScriptDefault={allowScriptDefault} />);
  return onChange;
};

describe('RunContextSelect for someone who may not edit scripts', () => {
  beforeEach(() => { user.permissions = [{ resource: 'scripts', action: 'execute' }]; });

  it('offers only the saved identity, and says why', () => {
    show(null);
    expect(enabled()).toEqual(['']);
    expect(screen.getByTestId('run-context-permission-hint')).toHaveTextContent('permission to edit scripts');
  });

  it.each([['system', true, ['', 'system']], ['user', false, ['user']], ['elevated', true, ['']]] as const)(
    'keeps a stored %s visible and lets it go back to the script default',
    async (value, allowScriptDefault, options) => {
      const onChange = show(value, allowScriptDefault);
      expect(enabled()).toEqual(options);
      expect(screen.getByTestId('run-context-select')).toHaveValue(value);
      if (!allowScriptDefault) return;
      await userEvent.selectOptions(screen.getByTestId('run-context-select'), '');
      expect(onChange).toHaveBeenCalledWith(null);
    },
  );
});

it('offers every identity to someone who may edit scripts, without a remark', () => {
  user.permissions = [{ resource: 'scripts', action: 'write' }];
  show(null);
  expect(enabled()).toEqual(['', 'system', 'user']);
  expect(screen.queryByTestId('run-context-permission-hint')).not.toBeInTheDocument();
});
