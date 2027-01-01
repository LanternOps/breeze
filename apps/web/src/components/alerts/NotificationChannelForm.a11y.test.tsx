import '../../lib/i18n';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import NotificationChannelForm, { type NotificationChannelFormValues } from './NotificationChannelForm';

type Values = Partial<NotificationChannelFormValues>;
function open(defaultValues: Values, onSubmit: (values: NotificationChannelFormValues) => void | Promise<void> = vi.fn()) {
  render(<NotificationChannelForm onSubmit={onSubmit} submitLabel="Save" defaultValues={{ name: 'On-call', ...defaultValues }} />);
  return userEvent.setup();
}
const field = (name: string) => screen.getByRole('textbox', { name });
const saveButton = () => screen.getByRole('button', { name: /^Sav/ });
async function pressSave(user: ReturnType<typeof userEvent.setup>) {
  saveButton().focus();
  await user.keyboard('{Enter}');
}
/** The message is in an alert region, belongs to the field, and the field has the focus. */
async function expectFault(wrong: HTMLElement, message: RegExp | string) {
  await waitFor(() => expect(wrong).toHaveFocus());
  expect(wrong).toHaveAttribute('aria-invalid', 'true');
  expect(wrong).toHaveAccessibleDescription(message);
  expect(screen.getByText(message).closest('[role="alert"]')).not.toBeNull();
}

describe('NotificationChannelForm: an error is heard, and the focus goes to the first wrong field', () => {
  it('an email channel without an address', async () => {
    const user = open({ type: 'email' });
    // The regions are there before the message comes.
    const regions = screen.getAllByRole('alert');
    expect(regions.every((region) => region.textContent === '')).toBe(true);
    await pressSave(user);
    await expectFault(field('Recipient 1'), /at least one email recipient is required/i);
    expect(regions.some((region) => region.textContent !== '')).toBe(true);

    await user.keyboard('ops@example.com');
    await waitFor(() => expect(field('Recipient 1')).not.toHaveAttribute('aria-invalid'));
    await waitFor(() => expect(screen.queryByText(/email recipient|valid email/i)).toBeNull());
    // It does not come back in the middle of a word: the next Save says it.
    await user.keyboard(' x');
    expect(screen.queryByText(/email recipient|valid email/i)).toBeNull();
  });

  it('of several addresses only the wrong one', async () => {
    const user = open({ type: 'email', emailRecipients: [{ value: 'a@example.com' }, { value: 'wrong' }, { value: '' }] });
    await pressSave(user);
    await expectFault(field('Recipient 2'), /must be valid email addresses/i);
    for (const name of ['Recipient 1', 'Recipient 3']) expect(field(name)).not.toHaveAttribute('aria-invalid');
  });

  it('the name comes before the address', async () => {
    const user = open({ name: '', type: 'email' });
    await pressSave(user);
    await expectFault(screen.getByLabelText(/channel name/i), /name is required/i);
    expect(field('Recipient 1')).toHaveAttribute('aria-invalid', 'true');
  });

  it('a text message channel: no number, and a wrong one', async () => {
    const user = open({ type: 'sms', smsPhoneNumbers: [{ value: '' }, { value: '' }] });
    await pressSave(user);
    await expectFault(field('Phone number 1'), /at least one phone number is required/i);
    await user.keyboard('+15555550100');
    await user.type(field('Phone number 2'), '12');
    await pressSave(user);
    await expectFault(field('Phone number 2'), /all sms phone numbers must use/i);
    expect(field('Phone number 1')).not.toHaveAttribute('aria-invalid');
  });

  it('a wrong sender number', async () => {
    const user = open({ type: 'sms', smsPhoneNumbers: [{ value: '+15555550100' }], smsFrom: '12' });
    await pressSave(user);
    await expectFault(screen.getByLabelText(/from number/i), /from number must be/i);
  });

  it('a webhook without an address', async () => {
    const user = open({ type: 'webhook' });
    await pressSave(user);
    await expectFault(screen.getByLabelText('URL'), 'Enter the URL.');
  });

  it('the same error again takes the focus again', async () => {
    const user = open({ type: 'email' });
    await pressSave(user);
    await waitFor(() => expect(field('Recipient 1')).toHaveFocus());
    await pressSave(user);
    await waitFor(() => expect(field('Recipient 1')).toHaveFocus());
  });
});

describe('NotificationChannelForm: the bins', () => {
  it('say what they remove, and the focus goes to the address that took its place', async () => {
    const user = open({ type: 'email', emailRecipients: [{ value: 'a@example.com' }, { value: 'b@example.com' }, { value: '' }] });
    expect(screen.getByRole('button', { name: 'Remove: Recipient 3' })).toBeInTheDocument();
    screen.getByRole('button', { name: 'Remove: a@example.com' }).focus();
    await user.keyboard('{Enter}');
    expect(field('Recipient 1')).toHaveValue('b@example.com');
    expect(field('Recipient 1')).toHaveFocus();
    // A press by mouse or touch opens no on-screen keyboard.
    await user.click(screen.getByRole('button', { name: 'Remove: Recipient 2' }));
    expect(screen.getByRole('button', { name: /add recipient/i })).toHaveFocus();
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
  });

  it('of phone numbers', async () => {
    open({ type: 'sms', smsPhoneNumbers: [{ value: '+15555550100' }, { value: '' }] });
    expect(screen.getByRole('button', { name: 'Remove: +15555550100' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove: Phone number 2' })).toBeInTheDocument();
  });

  it('of headers, and after the last one the focus is on Add header', async () => {
    const user = open({ type: 'webhook', webhookUrl: 'https://example.com/hook', webhookHeaders: [{ key: 'X-Team', value: 'ops' }] });
    expect(field('Header 1: key')).toHaveValue('X-Team');
    expect(field('Header 1: value')).toHaveValue('ops');
    expect(screen.getByRole('combobox', { name: 'Authentication' })).toBeInTheDocument();
    screen.getByRole('button', { name: 'Remove: X-Team' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
    expect(screen.getByRole('button', { name: /add header/i })).toHaveFocus();
  });
});

it('Save keeps the focus while it saves, and sends once', async () => {
  let finish: () => void = () => {};
  const onSubmit = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  const user = open({ type: 'email', emailRecipients: [{ value: 'ops@example.com' }] }, onSubmit);
  saveButton().focus();
  await user.keyboard('{Enter}{Enter}');
  await waitFor(() => expect(saveButton()).toHaveAttribute('aria-disabled', 'true'));
  expect(saveButton()).toHaveFocus();
  await user.keyboard('{Enter}');
  await user.type(field('Recipient 1'), '{Enter}');
  expect(onSubmit).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  await waitFor(() => expect(saveButton()).not.toHaveAttribute('aria-disabled'));
  saveButton().focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
  expect(within(document.body).getAllByRole('alert').every((region) => region.textContent === '')).toBe(true);
});
