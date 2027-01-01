import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import WebhookList from './WebhookList';

describe('WebhookList status filter select accessible name (#7156)', () => {
  it('gives the status filter select a real accessible name', () => {
    render(<WebhookList webhooks={[]} />);
    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument();
  });

  it('drops its own title when the host already names the panel', () => {
    render(<WebhookList webhooks={[]} showTitle={false} />);
    expect(screen.queryByRole('heading', { name: 'Webhooks' })).toBeNull();
    expect(screen.getByText(/0 of 0/)).toBeTruthy();
  });
});

describe('WebhookList search', () => {
  it('narrows the list by name or URL with each key, and Escape shows all again', () => {
    const hook = (id: string, name: string, url: string) => ({ id, name, url, events: [], status: 'active' as const });
    render(<WebhookList webhooks={[hook('a', 'Alert relay', 'https://example.com/one'), hook('b', 'Ticket relay', 'https://example.com/two')]} />);
    const box = screen.getByRole('textbox', { name: 'Search by name or URL' });

    fireEvent.change(box, { target: { value: 'ticket' } });
    expect(screen.getByText('Ticket relay')).toBeInTheDocument();
    expect(screen.queryByText('Alert relay')).toBeNull();
    expect(screen.getByText(/1 of 2/)).toBeInTheDocument();

    fireEvent.change(box, { target: { value: '/ONE' } });
    expect(screen.getByText('Alert relay')).toBeInTheDocument();
    expect(screen.queryByText('Ticket relay')).toBeNull();

    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.getByText(/2 of 2/)).toBeInTheDocument();
  });
});

describe('WebhookList delivery stats (#9656)', () => {
  it('reads lastDeliveryAt and renders success/failed counts', () => {
    render(
      <WebhookList
        webhooks={[
          {
            id: 'w1',
            name: 'Hook',
            url: 'https://example.com/h',
            events: ['device.online'],
            status: 'active',
            lastDeliveryAt: '2026-02-08T10:00:00.000Z',
            successCount: 7,
            failureCount: 2,
          },
        ]}
      />
    );
    expect(screen.getByText(/7 success/i)).toBeInTheDocument();
    expect(screen.getByText(/2 failed/i)).toBeInTheDocument();
    expect(screen.queryByText('N/A')).not.toBeInTheDocument();
    expect(screen.getByText(/2026/)).toBeInTheDocument();
  });
});

it('names the search box (#12858)', () => {
  render(<WebhookList webhooks={[]} />);
  expect(screen.getByRole('textbox').getAttribute('aria-label')).toBeTruthy();
});
