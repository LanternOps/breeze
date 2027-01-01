import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import '@/lib/i18n';
import MFASetupForm from './MFASetupForm';

function Page() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <MFASetupForm
      loading={loading}
      errorMessage={error}
      onSubmit={async () => {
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
