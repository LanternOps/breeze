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
    render(<OrgNotificationSettings notifications={{ useCustomSmtp: true, smtpPort: '587' }} onSave={onSave} />);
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
    expect(onSave).toHaveBeenLastCalledWith({ webhooks: { remove: [SAVED_A] } });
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
    expect(onSave).not.toHaveBeenCalled();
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

  it('lists saved webhooks without their URLs; removing one sends only its marker', () => {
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
      webhooks: { remove: [SAVED_A], add: ['https://hooks.example.com/new'] },
    }));
  });

  it('starts from the saved list after a save, so a typed webhook is not sent again', async () => {
    const onSave = vi.fn(async () => true);
    const { rerender } = render(<OrgNotificationSettings notifications={savedNotifications} onSave={onSave} />);

    fireEvent.change(screen.getByTestId('org-notifications-webhook-new'), { target: { value: 'https://c.example' } });
    fireEvent.click(screen.getByTestId('org-notifications-webhook-add'));
    save();
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ webhooks: { add: ['https://c.example'] } }));

    // The page re-reads the org after saving: the typed URL is now saved too.
    const savedC = '********:3333333333333333';
    await act(async () => {});
    rerender(<OrgNotificationSettings notifications={{ ...savedNotifications, webhooks: [SAVED_A, SAVED_B, savedC] }} onSave={onSave} />);
    save();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId('org-notifications-webhook-saved')).toHaveLength(3);
  });

  it('shows a webhook that someone else added meanwhile, and never sends it as removed (#15074)', () => {
    const onSave = vi.fn();
    const { rerender } = render(<OrgNotificationSettings notifications={savedNotifications} onSave={onSave} />);
    fireEvent.click(screen.getAllByTestId('org-notifications-webhook-remove')[0]!);
    const theirs = '********:4444444444444444';
    rerender(<OrgNotificationSettings notifications={{ ...savedNotifications, webhooks: [SAVED_A, SAVED_B, theirs] }} onSave={onSave} />);
    expect(screen.getAllByTestId('org-notifications-webhook-saved')).toHaveLength(2);
    save();
    expect(onSave).toHaveBeenLastCalledWith({ webhooks: { remove: [SAVED_A] } });
  });

  it('the list cannot be edited while a save runs, and nothing is unsaved when an added URL is dropped again', async () => {
    let finish!: (ok: boolean) => void;
    const onSave = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    render(<OrgNotificationSettings notifications={{ webhooks: [] }} onSave={onSave} />);
    const add = (url: string) => {
      fireEvent.change(screen.getByTestId('org-notifications-webhook-new'), { target: { value: url } });
      fireEvent.click(screen.getByTestId('org-notifications-webhook-add'));
    };
    add('https://a.example');
    fireEvent.click(screen.getByTestId('org-notifications-webhook-remove'));
    save();
    expect(onSave).not.toHaveBeenCalled();
    add('https://a.example');
    save();
    expect(screen.getByTestId('org-notifications-webhook-add')).toBeDisabled();
    expect(screen.getByTestId('org-notifications-webhook-remove')).toBeDisabled();
    await act(async () => { finish(true); });
    expect(screen.getByTestId('org-notifications-webhook-add')).toBeEnabled();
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

    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ webhooks: { add: ['https://b.example'] } }));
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
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(from!, { target: { value: 'help@example.com' } });
    save();
    expect(onSave).toHaveBeenLastCalledWith({ fromAddress: 'help@example.com' });
  });

  it("shows the partner's value in a field managed by the partner, and never sends that field", () => {
    const onSave = vi.fn();
    const { container } = render(
      <OrgNotificationSettings
        notifications={{ fromAddress: 'own@example.com', replyTo: 'old@example.com', slackChannel: '#own' }}
        effective={{ fromAddress: 'partner@example.com', slackChannel: '#partner' }}
        locked={['notifications.fromAddress', 'notifications.slackChannel']}
        onSave={onSave}
      />,
    );
    const from = container.querySelector('input[type="email"]') as HTMLInputElement;
    expect(from).toBeDisabled();
    expect(from.value).toBe('partner@example.com');
    expect(screen.getByDisplayValue('#partner')).toBeDisabled();

    fireEvent.change(screen.getByDisplayValue('old@example.com'), { target: { value: 'new@example.com' } });
    save();
    expect(onSave).toHaveBeenLastCalledWith({ replyTo: 'new@example.com' });
  });

  it('leaves out a field the partner locked after it was edited', () => {
    const onSave = vi.fn();
    const own = { fromAddress: 'own@example.com', replyTo: 'old@example.com' };
    const { rerender } = render(<OrgNotificationSettings notifications={own} onSave={onSave} />);
    fireEvent.change(screen.getByDisplayValue('own@example.com'), { target: { value: 'typed@example.com' } });
    fireEvent.change(screen.getByDisplayValue('old@example.com'), { target: { value: 'new@example.com' } });
    rerender(<OrgNotificationSettings notifications={own} effective={{ fromAddress: 'partner@example.com' }} locked={['notifications.fromAddress']} onSave={onSave} />);
    expect(screen.getByDisplayValue('partner@example.com')).toBeDisabled();
    save();
    expect(onSave).toHaveBeenLastCalledWith({ replyTo: 'new@example.com' });
  });
});

describe('OrgNotificationSettings: tells the page what is unsaved', () => {
  it('a value that is put back leaves nothing unsaved, also where nothing was stored', () => {
    const onDirty = vi.fn();
    const { container } = render(<OrgNotificationSettings notifications={{ replyTo: 'old@example.com' }} onDirty={onDirty} />);
    expect(onDirty).not.toHaveBeenCalled();
    const [from, replyTo] = Array.from(container.querySelectorAll('input[type="email"]')) as HTMLInputElement[];
    for (const [input, before] of [[from!, ''], [replyTo!, 'old@example.com']] as const) {
      fireEvent.change(input, { target: { value: 'new@example.com' } });
      expect(onDirty).toHaveBeenLastCalledWith(true);
      fireEvent.change(input, { target: { value: before } });
      expect(onDirty).toHaveBeenLastCalledWith(false);
    }
  });

  it('a webhook URL that was typed but not added is unsaved', () => {
    const onDirty = vi.fn();
    render(<OrgNotificationSettings notifications={{}} onDirty={onDirty} />);
    const url = screen.getByTestId('org-notifications-webhook-new');
    fireEvent.change(url, { target: { value: 'https://hooks.example.com/new' } });
    expect(onDirty).toHaveBeenLastCalledWith(true);
    fireEvent.change(url, { target: { value: '' } });
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });
});
