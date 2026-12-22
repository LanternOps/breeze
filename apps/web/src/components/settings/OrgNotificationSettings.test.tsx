import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  it('sends only the field that was edited, and nothing before that', async () => {
    const onSave = vi.fn(async () => true);
    render(<OrgNotificationSettings notifications={{ ...savedNotifications, fromAddress: 'a@example.com' }} onSave={onSave} />);
    const button = screen.getByText(i18n.t('settings:orgNotificationSettings.save')).closest('button')!;
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByDisplayValue('a@example.com'), { target: { value: 'b@example.com' } });
    fireEvent.click(button);
    expect(onSave).toHaveBeenCalledWith({ fromAddress: 'b@example.com' });
    await waitFor(() => expect(button).toBeDisabled());
  });

  it('shows a cleared field as cleared, as it is sent', () => {
    const onSave = vi.fn();
    render(<OrgNotificationSettings notifications={{ useCustomSmtp: true }} onSave={onSave} />);
    const port = screen.getByDisplayValue('587');
    fireEvent.change(port, { target: { value: '' } });
    expect(port).toHaveValue('');
    save();
    expect(onSave).toHaveBeenLastCalledWith({ smtpPort: '' });
  });

  it('offers the SMTP fields that are stored, and no password', () => {
    const { container } = render(
      <OrgNotificationSettings notifications={{ useCustomSmtp: true, smtpHost: 'mail.example.com', smtpPort: '2525', smtpUsername: 'mailer' }} />,
    );
    for (const value of ['mail.example.com', '2525', 'mailer']) expect(screen.getByDisplayValue(value)).toBeEnabled();
    // The Slack URL is the one secret of the card.
    expect([...container.querySelectorAll('input[type="password"]')]).toEqual([screen.getByTestId('org-notifications-slack-webhook')]);
  });

  it('keeps a saved Slack URL out of the field, and does not send it with another edit', () => {
    const onSave = vi.fn();
    render(<OrgNotificationSettings notifications={savedNotifications} onSave={onSave} />);

    const input = screen.getByTestId('org-notifications-slack-webhook');
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', i18n.t('settings:savedSecret.savedPlaceholder'));

    fireEvent.click(screen.getAllByTestId('org-notifications-webhook-remove')[0]!);
    save();
    expect(onSave).toHaveBeenLastCalledWith({ webhooks: [SAVED_B] });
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

  it('emptying a URL typed while another was saved keeps the saved one', () => {
    const onSave = vi.fn();
    const { rerender } = render(<OrgNotificationSettings notifications={{}} onSave={onSave} />);
    fireEvent.change(screen.getByTestId('org-notifications-slack-webhook'), { target: { value: 'https://hooks.slack.example/two' } });
    // The save of an earlier URL arrives.
    rerender(<OrgNotificationSettings notifications={{ slackWebhookUrl: '********' }} onSave={onSave} />);
    fireEvent.change(screen.getByTestId('org-notifications-slack-webhook'), { target: { value: '' } });
    expect(screen.getByTestId('org-notifications-slack-webhook')).toHaveAttribute('placeholder', i18n.t('settings:savedSecret.savedPlaceholder'));
    save();
    expect(onSave).toHaveBeenLastCalledWith({ slackWebhookUrl: '********' });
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

  it('starts from the saved list after a save, so a typed webhook is not sent again', async () => {
    const onSave = vi.fn(async () => true);
    const { rerender } = render(<OrgNotificationSettings notifications={savedNotifications} onSave={onSave} />);

    fireEvent.change(screen.getByTestId('org-notifications-webhook-new'), { target: { value: 'https://c.example' } });
    fireEvent.click(screen.getByTestId('org-notifications-webhook-add'));
    save();
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ webhooks: [SAVED_A, SAVED_B, 'https://c.example'] }));

    // The page re-reads the org after saving: the typed URL is now saved too.
    const savedC = '********:3333333333333333';
    await act(async () => {});
    rerender(<OrgNotificationSettings notifications={{ ...savedNotifications, webhooks: [SAVED_A, SAVED_B, savedC] }} onSave={onSave} />);
    save();

    expect(onSave).toHaveBeenCalledTimes(1);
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
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    save();

    const payload = onSave.mock.calls.at(-1)![0];
    expect(payload).not.toHaveProperty('slackWebhookUrl');
    expect(payload).not.toHaveProperty('webhooks');
  });
});
