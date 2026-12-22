import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { i18n } from '../../lib/i18n';

import OrgNotificationSettings from './OrgNotificationSettings';

// What GET /orgs/organizations/:id returns for saved channel secrets.
const SAVED_A = '********:1111111111111111';
const SAVED_B = '********:2222222222222222';
const savedNotifications = {
  slackWebhookUrl: '********',
  slackChannel: '#ops-alerts',
  webhooks: [SAVED_A, SAVED_B],
};

function save() {
  fireEvent.click(screen.getByText(i18n.t('settings:orgNotificationSettings.save')));
}

describe('OrgNotificationSettings: saved channel secrets', () => {
  it('keeps a saved Slack URL out of the field and sends the marker back to keep it', () => {
    const onSave = vi.fn();
    render(<OrgNotificationSettings notifications={savedNotifications} onSave={onSave} />);

    const input = screen.getByTestId('org-notifications-slack-webhook');
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', i18n.t('settings:savedSecret.savedPlaceholder'));

    save();
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ slackWebhookUrl: '********' }));
  });

  it('shows the Slack field as unset once a removal has been saved', () => {
    const onSave = vi.fn();
    const { rerender } = render(<OrgNotificationSettings notifications={savedNotifications} onSave={onSave} />);

    fireEvent.click(screen.getByTestId('org-notifications-slack-webhook-remove'));
    save();
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ slackWebhookUrl: '' }));

    rerender(<OrgNotificationSettings notifications={{ ...savedNotifications, slackWebhookUrl: '' }} onSave={onSave} />);

    const input = screen.getByTestId('org-notifications-slack-webhook');
    expect(input).not.toHaveAttribute('placeholder', i18n.t('settings:savedSecret.removedPlaceholder'));
    expect(input).not.toHaveAttribute('placeholder', i18n.t('settings:savedSecret.savedPlaceholder'));
  });

  it('sends a typed Slack URL in place of the saved one', () => {
    const onSave = vi.fn();
    render(<OrgNotificationSettings notifications={savedNotifications} onSave={onSave} />);

    fireEvent.change(screen.getByTestId('org-notifications-slack-webhook'), {
      target: { value: 'https://hooks.slack.example/new' },
    });
    save();

    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ slackWebhookUrl: 'https://hooks.slack.example/new' }));
  });

  it('lists saved webhooks without their URLs; removing one sends back only the markers of the rest', () => {
    const onSave = vi.fn();
    render(<OrgNotificationSettings notifications={savedNotifications} onSave={onSave} />);

    const rows = screen.getAllByTestId('org-notifications-webhook-saved');
    expect(rows).toHaveLength(2);
    expect(screen.queryByText(SAVED_A)).toBeNull();

    fireEvent.click(screen.getAllByTestId('org-notifications-webhook-remove')[0]!);
    expect(screen.getAllByTestId('org-notifications-webhook-saved')).toHaveLength(1);

    fireEvent.change(screen.getByTestId('org-notifications-webhook-new'), {
      target: { value: 'https://hooks.example.com/new' },
    });
    fireEvent.click(screen.getByTestId('org-notifications-webhook-add'));
    save();

    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({
      webhooks: [SAVED_B, 'https://hooks.example.com/new'],
    }));
  });

  it('starts from the saved list after a save, so a typed webhook is not sent again', () => {
    const onSave = vi.fn();
    const { rerender } = render(<OrgNotificationSettings notifications={savedNotifications} onSave={onSave} />);

    fireEvent.change(screen.getByTestId('org-notifications-webhook-new'), { target: { value: 'https://c.example' } });
    fireEvent.click(screen.getByTestId('org-notifications-webhook-add'));
    save();
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ webhooks: [SAVED_A, SAVED_B, 'https://c.example'] }));

    // The page re-reads the org after saving: the typed URL is now saved too.
    const savedC = '********:3333333333333333';
    rerender(<OrgNotificationSettings notifications={{ ...savedNotifications, webhooks: [SAVED_A, SAVED_B, savedC] }} onSave={onSave} />);
    save();

    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ webhooks: [SAVED_A, SAVED_B, savedC] }));
    expect(screen.getAllByTestId('org-notifications-webhook-saved')).toHaveLength(3);
  });

  it('removes a webhook added in this session outright', () => {
    const onSave = vi.fn();
    render(<OrgNotificationSettings notifications={{ webhooks: [] }} onSave={onSave} />);

    fireEvent.change(screen.getByTestId('org-notifications-webhook-new'), { target: { value: 'https://a.example' } });
    fireEvent.click(screen.getByTestId('org-notifications-webhook-add'));
    fireEvent.change(screen.getByTestId('org-notifications-webhook-new'), { target: { value: 'https://b.example' } });
    fireEvent.click(screen.getByTestId('org-notifications-webhook-add'));
    fireEvent.click(screen.getAllByTestId('org-notifications-webhook-remove')[0]!);
    save();

    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ webhooks: ['https://b.example'] }));
  });

  it('leaves partner-managed Slack and webhook fields out of the save', () => {
    const onSave = vi.fn();
    render(
      <OrgNotificationSettings
        notifications={savedNotifications}
        onSave={onSave}
        locked={['notifications.slackWebhookUrl', 'notifications.webhooks']}
      />,
    );

    expect(screen.getByTestId('org-notifications-slack-webhook')).toBeDisabled();
    save();

    const payload = onSave.mock.calls.at(-1)![0];
    expect(payload).not.toHaveProperty('slackWebhookUrl');
    expect(payload).not.toHaveProperty('webhooks');
  });
});

describe('OrgNotificationSettings: says only what is true', () => {
  it('has no Slack test button, because nothing is sent', () => {
    render(<OrgNotificationSettings notifications={savedNotifications} />);
    expect(screen.queryByRole('button', { name: 'Test' })).toBeNull();
    expect(screen.queryByText(/Test sent/)).toBeNull();
  });

  it('says that these settings are not used yet and links to alert delivery', () => {
    render(<OrgNotificationSettings />);
    const note = screen.getByTestId('org-notifications-unused');
    expect(note).toHaveTextContent('not used yet');
    expect(note.querySelector('a')).toHaveAttribute('href', '/alerts/delivery');
  });

  it('shows empty fields for an organization that never set anything, and a save writes only what was typed', () => {
    const onSave = vi.fn();
    const { container } = render(<OrgNotificationSettings notifications={undefined} onSave={onSave} />);
    const [from, replyTo] = Array.from(container.querySelectorAll('input[type="email"]')) as HTMLInputElement[];
    expect(from!.value).toBe('');
    expect(replyTo!.value).toBe('');
    expect(screen.queryByDisplayValue('#ops-alerts')).toBeNull();
    expect(screen.getByTestId('org-notifications-preference-critical-email')).not.toBeChecked();

    save();
    expect(onSave).toHaveBeenLastCalledWith({});

    fireEvent.change(from!, { target: { value: 'help@example.com' } });
    save();
    expect(onSave).toHaveBeenLastCalledWith({ fromAddress: 'help@example.com' });
  });

  it("shows the partner's value in a field managed by the partner, and leaves the stored value as it is", () => {
    const onSave = vi.fn();
    const { container } = render(
      <OrgNotificationSettings
        notifications={{ fromAddress: 'own@example.com', slackChannel: '#own' }}
        effective={{ fromAddress: 'partner@example.com', slackChannel: '#partner' }}
        locked={['notifications.fromAddress', 'notifications.slackChannel']}
        onSave={onSave}
      />,
    );
    const from = container.querySelector('input[type="email"]') as HTMLInputElement;
    expect(from).toBeDisabled();
    expect(from.value).toBe('partner@example.com');
    expect(screen.getByDisplayValue('#partner')).toBeDisabled();

    save();
    expect(onSave).toHaveBeenLastCalledWith({ fromAddress: 'own@example.com', slackChannel: '#own' });
  });

  it('cannot take a mail server password, which has nowhere to be saved', () => {
    const { container } = render(<OrgNotificationSettings notifications={{ useCustomSmtp: true }} />);
    expect(container.querySelector('input[type="password"]#org-notifications-smtp-password')).toBeDisabled();
    expect(screen.getByText('A password cannot be saved here.')).toBeInTheDocument();
  });
});
