import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';
import MFASetupForm from './MFASetupForm';

function Page({ check }: { check?: (code: string) => void }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <MFASetupForm
      loading={loading}
      errorMessage={error}
      onSubmit={async (code) => {
        check?.(code);
        setLoading(true);
        setError(undefined);
        await Promise.resolve();
        setError('Invalid MFA code');
        setLoading(false);
      }}
    />
  );
}

it('names the boxes, says a wrong code, and starts again in the first box', async () => {
  const user = userEvent.setup();
  render(<Page />);
  const region = screen.getByRole('alert');
  expect(region).toBeEmptyDOMElement();
  expect(screen.getByRole('textbox', { name: 'Digit 1 of 6' })).toHaveFocus();
  await user.keyboard('123456{Enter}');
  expect(region).toHaveTextContent('Invalid MFA code');
  expect(screen.getByRole('group', { name: 'Verification code' })).toHaveAccessibleDescription(/Invalid MFA code/);
  expect(screen.getByRole('textbox', { name: 'Digit 1 of 6' })).toHaveFocus();
});

it.each(['129870', '123456'])('takes %s after 123456 was refused', async (next) => {
  const user = userEvent.setup();
  const check = vi.fn();
  render(<Page check={check} />);
  await user.keyboard('123456{Enter}');
  expect(screen.getAllByRole('textbox').map((el) => (el as HTMLInputElement).value).join('')).toBe('');
  await user.keyboard(`${next}{Enter}`);
  expect(check.mock.calls).toEqual([['123456'], [next]]);
});
