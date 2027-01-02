import { describe, expect, it, vi } from 'vitest';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SenderIdentityDto, SendingDomainDto } from '@breeze/shared';
import SenderIdentitiesForm from './SenderIdentitiesForm';

function domain(over: Partial<SendingDomainDto> = {}): SendingDomainDto {
  return {
    id: 'd-1', domain: 'mail.acme.test', provider: 'fake', status: 'verified', statusReason: null,
    dnsRecords: [], verifiedAt: null, lastCheckedAt: null, lastTestAt: null, lastTestStatus: null,
    lastTestError: null, lastSendError: null, lastSendErrorAt: null, providerManaged: true,
    createdAt: '2026-09-17T12:00:00.000Z', statusChangedAt: '2026-09-17T12:00:00.000Z',
    ...over,
  };
}

function identity(over: Partial<SenderIdentityDto> = {}): SenderIdentityDto {
  return {
    id: 'i-1', stream: 'support', sendingDomainId: 'd-1', domain: 'mail.acme.test', localPart: 'help',
    displayName: 'Acme Help', replyTo: null, fromAddress: 'help@mail.acme.test',
    updatedAt: '2026-09-17T12:00:00.000Z',
    ...over,
  };
}

const INBOUND = { configured: true, address: 'acme@tickets.example.com' };

function renderForm(over: Partial<React.ComponentProps<typeof SenderIdentitiesForm>> = {}) {
  return render(
    <SenderIdentitiesForm
      domains={[domain()]}
      identities={[]}
      inbound={INBOUND}
      busy={false}
      onSave={vi.fn()}
      onClear={vi.fn()}
      {...over}
    />,
  );
}

describe('SenderIdentitiesForm', () => {
  it('tells the partner to verify a domain first when none is sendable', () => {
    renderForm({ domains: [domain({ status: 'pending' })] });
    expect(screen.getByTestId('sending-domains-identities-empty').textContent)
      .toBe('Verify a domain first, then choose sender addresses.');
    expect(screen.queryByTestId('sending-identity-support')).toBeNull();
  });

  it('renders all three streams with their suggested local parts', () => {
    renderForm();
    for (const [stream, suggested] of [['support', 'support'], ['billing', 'billing'], ['general', 'notifications']] as const) {
      expect((screen.getByTestId(`sending-identity-${stream}-localpart`) as HTMLInputElement).value).toBe(suggested);
    }
  });

  it('seeds a configured stream from its saved identity', () => {
    renderForm({ identities: [identity()] });
    expect((screen.getByTestId('sending-identity-support-localpart') as HTMLInputElement).value).toBe('help');
    expect((screen.getByTestId('sending-identity-support-displayname') as HTMLInputElement).value).toBe('Acme Help');
  });

  it('shows the exact From address the stream will send with', () => {
    renderForm({ identities: [identity()] });
    expect(screen.getByTestId('sending-identity-support-from').textContent)
      .toBe('Sends from help@mail.acme.test');
  });

  it('states where replies go for each stream', () => {
    renderForm();
    expect(screen.getByTestId('sending-identity-support-replies').textContent)
      .toContain('acme@tickets.example.com');
    expect(screen.getByTestId('sending-identity-billing-replies').textContent)
      .toContain('Reply-To to your billing email');
    expect(screen.getByTestId('sending-identity-general-replies').textContent)
      .toContain("Nothing here sets its own Reply-To");
  });

  it('does not promise a Reply-To for ticket mail while email-to-ticket is off', () => {
    renderForm({ inbound: { ...INBOUND, enabled: false } });
    expect(screen.getByTestId('sending-identity-support-replies').textContent)
      .toContain('Nothing here sets its own Reply-To');
    expect(screen.getByTestId('sending-identity-support-replies').textContent)
      .not.toContain('acme@tickets.example.com');
  });

  it('warns on the support stream when this instance has no inbound address', () => {
    renderForm({ inbound: { configured: false, address: null } });
    expect(screen.getByTestId('sending-identity-support-replies').textContent)
      .toContain('no inbound email address');
    expect(screen.getByTestId('sending-identity-support-replies').textContent)
      .toContain('a mailbox someone reads');
  });

  it('saves a stream with the composed values, never a full From address', async () => {
    const onSave = vi.fn();
    const user = userEvent.setup();
    renderForm({ onSave });

    await user.clear(screen.getByTestId('sending-identity-billing-localpart'));
    await user.type(screen.getByTestId('sending-identity-billing-localpart'), 'Invoices');
    await user.type(screen.getByTestId('sending-identity-billing-displayname'), 'Acme Billing');
    await user.click(screen.getByTestId('sending-identity-billing-save'));

    expect(onSave).toHaveBeenCalledWith({
      stream: 'billing', sendingDomainId: 'd-1', localPart: 'invoices',
      displayName: 'Acme Billing', replyTo: null,
    });
  });

  it('refuses a reserved local part client-side', async () => {
    const onSave = vi.fn();
    const user = userEvent.setup();
    renderForm({ onSave });

    await user.clear(screen.getByTestId('sending-identity-support-localpart'));
    await user.type(screen.getByTestId('sending-identity-support-localpart'), 'postmaster');
    await user.click(screen.getByTestId('sending-identity-support-save'));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByTestId('sending-identity-support-error').textContent)
      .toBe('postmaster, abuse and mailer-daemon are reserved.');
  });

  it('refuses a malformed local part client-side', async () => {
    const onSave = vi.fn();
    const user = userEvent.setup();
    renderForm({ onSave });

    await user.clear(screen.getByTestId('sending-identity-support-localpart'));
    await user.type(screen.getByTestId('sending-identity-support-localpart'), '.nope.');
    await user.click(screen.getByTestId('sending-identity-support-save'));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByTestId('sending-identity-support-error').textContent)
      .toContain('Use letters, numbers, dots');
  });

  it('refuses a display name that carries an address', async () => {
    const onSave = vi.fn();
    const user = userEvent.setup();
    renderForm({ onSave });

    await user.type(screen.getByTestId('sending-identity-support-displayname'), 'Acme billing@acme.test');
    await user.click(screen.getByTestId('sending-identity-support-save'));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByTestId('sending-identity-support-error').textContent)
      .toBe('A display name cannot contain an email address or a link.');
  });

  it('refuses an incomplete Reply-To address', async () => {
    const onSave = vi.fn();
    const user = userEvent.setup();
    renderForm({ onSave });

    await user.type(screen.getByTestId('sending-identity-support-replyto'), 'nope');
    await user.click(screen.getByTestId('sending-identity-support-save'));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByTestId('sending-identity-support-error').textContent)
      .toBe('Enter a complete email address.');
  });

  it('offers Clear only on a stream that is actually configured', async () => {
    const onClear = vi.fn();
    const user = userEvent.setup();
    renderForm({ identities: [identity()], onClear });

    expect(screen.queryByTestId('sending-identity-billing-clear')).toBeNull();
    await user.click(screen.getByTestId('sending-identity-support-clear'));
    expect(onClear).toHaveBeenCalledWith('support');
  });

  it('disables every control while the tab is busy', () => {
    renderForm({ busy: true });
    expect((screen.getByTestId('sending-identity-support-save') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('sending-identity-support-localpart') as HTMLInputElement).disabled).toBe(true);
  });
});

describe('SenderIdentitiesForm: with a screen reader and the keyboard', () => {
  const at = (part: string) => screen.getByTestId(`sending-identity-support-${part}`);
  const form = (over: Partial<React.ComponentProps<typeof SenderIdentitiesForm>> = {}) => (
    <SenderIdentitiesForm domains={[domain()]} identities={[]} inbound={INBOUND} busy={false} onSave={vi.fn()} onClear={vi.fn()} {...over} />
  );

  it.each([
    ['localpart', '.nope.', 'Use letters, numbers, dots, dashes, plus signs and underscores, and do not start or end with punctuation.'],
    ['displayname', 'Acme billing@acme.test', 'A display name cannot contain an email address or a link.'],
    ['replyto', 'nope', 'Enter a complete email address.'],
  ])('a refused Save puts the focus in %s, with the reason tied to it', async (field, text, reason) => {
    const user = userEvent.setup();
    renderForm();
    await user.clear(at(field));
    await user.type(at(field), text);
    at('save').focus();
    await user.keyboard('{Enter}');
    expect(at(field)).toHaveFocus();
    expect(at(field)).toBeInvalid();
    expect(at(field)).toHaveAccessibleDescription(reason);
    expect(screen.getByRole('alert')).toHaveTextContent(reason);
    for (const other of ['localpart', 'displayname', 'replyto'].filter((name) => name !== field)) expect(at(other)).not.toBeInvalid();
    await user.keyboard('x');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(at(field)).not.toBeInvalid();
  });

  it('keeps the focus on Save while and after it saves, and shows what the server stored', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const { rerender } = render(form({ onSave }));
    at('save').focus();
    await user.keyboard('{Enter}');
    rerender(form({ onSave, busy: true }));
    expect(at('save')).not.toBeDisabled();
    expect(at('save')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(onSave).toHaveBeenCalledTimes(1);
    // The list is read again before `busy` ends.
    rerender(form({ onSave, busy: true, identities: [identity({ localPart: 'stored' })] }));
    rerender(form({ onSave, identities: [identity({ localPart: 'stored' })] }));
    expect(at('localpart')).toHaveValue('stored');
    expect(at('save')).toHaveFocus();
    expect(at('save')).not.toHaveAttribute('aria-disabled');
  });

  it('after "Use the standard sender" the focus is on Save of the same stream', async () => {
    const user = userEvent.setup();
    const { rerender } = render(form({ identities: [identity()] }));
    at('clear').focus();
    await user.keyboard('{Enter}');
    rerender(form({ identities: [identity()], busy: true }));
    expect(at('clear')).toHaveFocus();
    expect(at('clear')).not.toBeDisabled();
    rerender(form({ busy: true }));
    rerender(form());
    expect(screen.queryByTestId('sending-identity-support-clear')).toBeNull();
    expect(at('save')).toHaveFocus();
    expect(at('localpart')).toHaveValue('support');
  });

  it('the fields of the row that saves keep the focus and cannot be changed; those of the other rows are off', async () => {
    const user = userEvent.setup();
    const two = [domain(), domain({ id: 'd-2', domain: 'post.example.com' })];
    const { rerender } = render(form({ domains: two }));
    await user.click(at('save'));
    rerender(form({ domains: two, busy: true }));
    for (const field of ['localpart', 'displayname', 'replyto']) {
      at(field).focus();
      expect(at(field)).toHaveFocus();
      expect(at(field)).toHaveAttribute('readonly');
      await user.keyboard('x');
    }
    expect(at('localpart')).toHaveValue('support');
    at('domain').focus();
    expect(at('domain')).toHaveFocus();
    expect(at('domain')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.change(at('domain'), { target: { value: 'd-2' } });
    expect(at('domain')).toHaveValue('d-1');
    expect(screen.getByTestId('sending-identity-billing-localpart')).toBeDisabled();

    rerender(form({ domains: two }));
    expect(at('localpart')).not.toHaveAttribute('readonly');
    expect(at('domain')).not.toHaveAttribute('aria-disabled');
  });

  it.each(['save', 'clear'])('a held Enter on "%s" does not press it again', (name) => {
    renderForm({ identities: [identity()] });
    const held = createEvent.keyDown(at(name), { key: 'Enter', repeat: true });
    fireEvent(at(name), held);
    expect(held.defaultPrevented).toBe(true);
  });
});
