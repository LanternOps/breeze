import { useState } from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { ApprovalReauthEntry, type ApprovalReauthMode } from './ApprovalReauthField';

const onChange = vi.fn();
const onModeChange = vi.fn();
let setDeciding: (deciding: boolean) => void;

function Entry({ mode }: { mode: ApprovalReauthMode }) {
  const [deciding, set] = useState(false);
  setDeciding = set;
  return (
    <ApprovalReauthEntry
      approvalId="a1"
      mode={mode}
      modes={['password', 'totp']}
      value="typed"
      disabled={deciding}
      onChange={onChange}
      onModeChange={onModeChange}
    />
  );
}

it.each(['password', 'totp'] as const)('%s: the field keeps the focus while it decides, and takes nothing', async (mode) => {
  const user = userEvent.setup();
  onChange.mockClear();
  onModeChange.mockClear();
  render(<Entry mode={mode} />);
  const field = screen.getByTestId(mode === 'password' ? 'approval-reauth-password-a1' : 'approval-reauth-code-a1');
  await user.click(field);
  act(() => setDeciding(true));
  expect(field).toBeEnabled();
  expect(field).toHaveFocus();
  expect(field).toHaveAttribute('aria-disabled', 'true');
  await user.keyboard('x');
  expect(onChange).not.toHaveBeenCalled();

  act(() => setDeciding(false));
  expect(field).toHaveFocus();
  expect(field).not.toHaveAttribute('aria-disabled', 'true');
  await user.keyboard('x');
  expect(onChange).toHaveBeenCalledTimes(1);
});

it('the switch to the other factor waits while it decides, and keeps the focus', async () => {
  const user = userEvent.setup();
  onModeChange.mockClear();
  render(<Entry mode="password" />);
  const other = screen.getByTestId('approval-reauth-switch-a1');
  other.focus();
  act(() => setDeciding(true));
  expect(other).toHaveFocus();
  expect(other).toHaveAttribute('aria-disabled', 'true');
  await user.keyboard('{Enter}');
  expect(onModeChange).not.toHaveBeenCalled();
  act(() => setDeciding(false));
  await user.keyboard('{Enter}');
  expect(onModeChange).toHaveBeenCalledWith('totp');
});
