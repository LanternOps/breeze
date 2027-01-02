import { describe, expect, it, vi } from 'vitest';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SendingDomainDto } from '@breeze/shared';
import TestSendControl from './TestSendControl';
import { expectReady, expectWaiting } from '@/testUtils/waitingButton';

function domain(over: Partial<SendingDomainDto> = {}): SendingDomainDto {
  return {
    id: 'd-1', domain: 'mail.acme.test', provider: 'fake', status: 'verified', statusReason: null,
    dnsRecords: [], verifiedAt: null, lastCheckedAt: null, lastTestAt: null, lastTestStatus: null,
    lastTestError: null, lastSendError: null, lastSendErrorAt: null, providerManaged: true,
    createdAt: '2026-09-17T12:00:00.000Z', statusChangedAt: '2026-09-17T12:00:00.000Z',
    ...over,
  };
}

describe('TestSendControl', () => {
  it('explains what the test does and sends on click', async () => {
    const onSend = vi.fn();
    const user = userEvent.setup();
    render(<TestSendControl domain={domain()} busy={false} onSend={onSend} />);

    expect(screen.getByTestId('sending-domain-d-1-test').textContent)
      .toContain('to your own sign-in address');

    await user.click(screen.getByTestId('sending-domain-d-1-test-submit'));
    expect(onSend).toHaveBeenCalledWith('d-1');
  });

  it('shows no result line before the first test', () => {
    render(<TestSendControl domain={domain()} busy={false} onSend={vi.fn()} />);
    expect(screen.queryByTestId('sending-domain-d-1-test-result')).toBeNull();
  });

  it('reports an in-flight test and takes no second one', async () => {
    const onSend = vi.fn();
    render(<TestSendControl domain={domain({ lastTestStatus: 'pending' })} busy={false} onSend={onSend} />);
    expect(screen.getByTestId('sending-domain-d-1-test-result').textContent).toBe('Test email in progress…');
    expect(screen.getByTestId('sending-domain-d-1-test-submit')).toHaveAttribute('aria-disabled', 'true');
    await userEvent.setup().click(screen.getByTestId('sending-domain-d-1-test-submit'));
    expect(onSend).not.toHaveBeenCalled();
  });

  it('reports a sent test with its timestamp', () => {
    render(<TestSendControl
      domain={domain({ lastTestStatus: 'sent', lastTestAt: '2026-09-17T12:30:00.000Z' })}
      busy={false}
      onSend={vi.fn()}
    />);
    expect(screen.getByTestId('sending-domain-d-1-test-result').textContent).toContain('Last test sent');
  });

  it('reports a failed test with the relay error verbatim', () => {
    render(<TestSendControl
      domain={domain({ lastTestStatus: 'failed', lastTestAt: '2026-09-17T12:30:00.000Z', lastTestError: '553 sender rejected' })}
      busy={false}
      onSend={vi.fn()}
    />);
    const result = screen.getByTestId('sending-domain-d-1-test-result');
    expect(result.textContent).toContain('Last test failed');
    expect(result.textContent).toContain('553 sender rejected');
  });

  it('disables the button while the tab is busy', () => {
    render(<TestSendControl domain={domain()} busy onSend={vi.fn()} />);
    expect((screen.getByTestId('sending-domain-d-1-test-submit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps the focus from the press until the message has gone out', async () => {
    const onSend = vi.fn();
    const user = userEvent.setup();
    const control = (busy: boolean, d = domain()) => <TestSendControl domain={d} busy={busy} onSend={onSend} />;
    const { rerender } = render(control(false));
    const button = screen.getByTestId('sending-domain-d-1-test-submit');
    button.focus();
    await user.keyboard('{Enter}');
    rerender(control(true));
    expectWaiting(button);
    await user.keyboard('{Enter}');
    // Taken by the server, and not sent yet.
    rerender(control(false, domain({ lastTestStatus: 'pending' })));
    expectWaiting(button);
    await user.keyboard('{Enter}');
    expect(onSend).toHaveBeenCalledTimes(1);
    rerender(control(false, domain({ lastTestStatus: 'sent' })));
    expectReady(button);

    const held = createEvent.keyDown(button, { key: 'Enter', repeat: true });
    fireEvent(button, held);
    expect(held.defaultPrevented).toBe(true);
  });
});
