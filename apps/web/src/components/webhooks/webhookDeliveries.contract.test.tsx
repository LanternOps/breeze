// What the history of a webhook shows and does with one delivery. Written on the table before it used the shared one.
import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import WebhookDeliveryHistory, { normalizeDelivery } from './WebhookDeliveryHistory';

const delivery = (n: number, over: Record<string, unknown> = {}) => normalizeDelivery({
  id: `d-${n}`, status: 'failed', event: 'device.offline', responseStatus: 500, errorMessage: `reason ${n}`, attempt: 1, createdAt: '2026-10-02T12:00:00.000Z', ...over,
});
/** The table row; the same delivery is also a card for a phone. */
const row = (text: string) => screen.getAllByText(text).map((element) => element.closest('tr')).find((tr) => tr !== null)!;
const retry = (text: string) => within(row(text)).getByRole('button', { name: /^Retry/ });

describe('the deliveries of a webhook', () => {
  it('have the columns Timestamp, Event, Status and Response, and Retry at the end', () => {
    render(<WebhookDeliveryHistory deliveries={[delivery(1)]} onRetry={vi.fn()} />);
    expect(screen.getAllByRole('columnheader').map((header) => header.textContent).slice(0, 4)).toEqual(['Timestamp', 'Event', 'Status', 'Response']);
    expect(within(row('reason 1')).getAllByRole('cell')).toHaveLength(5);
  });

  it('say how many there are on all pages, with the way to them below', () => {
    render(<WebhookDeliveryHistory deliveries={[delivery(1)]} total={120} pager={<p>the pager</p>} />);
    expect(screen.getByText('120 delivery attempts')).toBeInTheDocument();
    expect(screen.getByText('the pager')).toBeInTheDocument();
  });

  it('Retry hands over the failed delivery', () => {
    const onRetry = vi.fn();
    render(<WebhookDeliveryHistory deliveries={[delivery(1), delivery(2)]} onRetry={onRetry} />);
    fireEvent.click(retry('reason 2'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ id: 'd-2' }));
  });

  it('Retry is off for one that did not fail, while a retry or a page is on its way, and with a reason', () => {
    const { rerender } = render(<WebhookDeliveryHistory deliveries={[delivery(1, { status: 'delivered' })]} onRetry={vi.fn()} />);
    expect(retry('reason 1')).toBeDisabled();
    for (const off of [{ busy: true }, { retryLocked: true }, { retryDisabledReason: 'The webhook is off' }]) {
      rerender(<WebhookDeliveryHistory deliveries={[delivery(1)]} onRetry={vi.fn()} {...off} />);
      expect(retry('reason 1')).toBeDisabled();
    }
    expect(retry('reason 1').closest('[title]')).toHaveAttribute('title', 'The webhook is off');
  });

  it('there is no Retry for someone who may not manage webhooks', () => {
    render(<WebhookDeliveryHistory deliveries={[delivery(1)]} />);
    expect(screen.queryByRole('button', { name: /^Retry/ })).toBeNull();
  });

  it('never show the body of a delivery', () => {
    const { container } = render(<WebhookDeliveryHistory deliveries={[delivery(1, { payload: { secret: 'customer text' }, responseBody: 'customer answer' })]} />);
    expect(container.innerHTML).not.toMatch(/customer (text|answer)/);
  });

  it('none yet, and none kept, are two texts', () => {
    const { rerender } = render(<WebhookDeliveryHistory deliveries={[]} />);
    expect(screen.getByTestId('webhook-deliveries-empty')).toHaveTextContent('No delivery attempts yet.');
    rerender(<WebhookDeliveryHistory deliveries={[]} hasCountedDeliveries />);
    expect(screen.getByTestId('webhook-deliveries-empty')).toHaveTextContent('Finished attempts are deleted after a while');
  });
});
