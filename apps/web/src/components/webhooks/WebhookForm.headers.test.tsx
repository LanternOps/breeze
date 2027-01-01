import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '../../lib/i18n';
import { describe, expect, it } from 'vitest';
import WebhookForm from './WebhookForm';

const headers = [{ key: 'X-One', value: '1' }, { key: 'X-Two', value: '2' }];
const show = () => {
  render(<WebhookForm defaultValues={{ name: 'Relay', url: 'https://hooks.example.com/alerts', headers }} />);
  return userEvent.setup();
};
const button = (name: string) => screen.getByRole('button', { name });

describe('WebhookForm headers', () => {
  it('names the fields of each header, and its bin with the key as it is now', async () => {
    const user = show();
    expect(screen.getByRole('textbox', { name: 'Header 1: key' })).toHaveValue('X-One');
    expect(screen.getByRole('textbox', { name: 'Header 1: value' })).toHaveValue('1');
    expect(screen.getByRole('textbox', { name: 'Header 2: key' })).toHaveValue('X-Two');
    expect(button('Remove header 2: X-Two')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Header 2: key' }), '-b');
    expect(button('Remove header 2: X-Two-b')).toBeInTheDocument();
    await user.clear(screen.getByRole('textbox', { name: 'Header 2: key' }));
    expect(button('Remove header 2')).toBeInTheDocument();
  });

  it('after a header is removed the focus is on the next one, then on the one before, then on Add header', async () => {
    const user = show();
    await user.click(button('Add Header'));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Header 3: key' })).toHaveFocus());

    button('Remove header 1: X-One').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Header 1: key' })).toHaveFocus());
    expect(document.activeElement).toHaveValue('X-Two');

    button('Remove header 2').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Header 1: key' })).toHaveFocus());

    button('Remove header 1: X-Two').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(button('Add Header')).toHaveFocus());
  });
});
