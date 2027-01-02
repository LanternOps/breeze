import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import WebhookList from './WebhookList';

// The list draws each webhook also as a card for a phone: WebhookList.shared.test.tsx.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));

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
    expect(screen.getByText('1 of 2 webhooks')).toBeInTheDocument();

    fireEvent.change(box, { target: { value: '/ONE' } });
    expect(screen.getByText('Alert relay')).toBeInTheDocument();
    expect(screen.queryByText('Ticket relay')).toBeNull();

    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.getByText('2 of 2 webhooks')).toBeInTheDocument();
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

describe('WebhookList sorting and pages', () => {
  const hook = (id: string, over: Record<string, unknown> = {}) => ({
    id, name: id, url: `https://example.com/${id}`, events: [], status: 'active' as const, ...over,
  });
  const shown = () => screen.getAllByRole('row').slice(1).map((row) => row.querySelector('td')!.textContent);

  it('sorts by name, URL, status and last delivery', () => {
    render(<WebhookList webhooks={[
      hook('Bravo', { url: 'https://a.example.com', status: 'paused', lastDeliveryAt: '2026-02-02T00:00:00Z' }),
      hook('Alpha', { url: 'https://c.example.com', lastDeliveryAt: '2026-02-03T00:00:00Z' }),
      hook('Charlie', { url: 'https://b.example.com', lastDeliveryAt: null }),
    ]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Name' }));
    expect(shown()).toEqual(['Alpha', 'Bravo', 'Charlie']);
    fireEvent.click(screen.getByRole('button', { name: 'Sort by URL' }));
    expect(shown()).toEqual(['Bravo', 'Charlie', 'Alpha']);
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Status' }));
    expect(shown()).toEqual(['Alpha', 'Charlie', 'Bravo']);
    // A webhook that never delivered stands last, in both directions.
    fireEvent.click(screen.getByTestId('webhooks-table-sort-delivered'));
    expect(shown()).toEqual(['Bravo', 'Alpha', 'Charlie']);
    fireEvent.click(screen.getByTestId('webhooks-table-sort-delivered'));
    expect(shown()).toEqual(['Alpha', 'Bravo', 'Charlie']);
  });

  it('has pages, and a search starts at the first one', () => {
    render(<WebhookList webhooks={Array.from({ length: 60 }, (_, i) => hook(`Hook ${i}`))} />);
    expect(shown()).toHaveLength(50);
    fireEvent.click(screen.getByTestId('webhooks-pager-next'));
    expect(shown()).toHaveLength(10);
    fireEvent.change(screen.getByTestId('webhooks-search'), { target: { value: 'hook' } });
    expect(shown()[0]).toBe('Hook 0');
    expect(shown()).toHaveLength(50);
  });
});

describe('WebhookList opens a webhook without a mouse', () => {
  const hook = { id: 'a', name: 'Alert relay', url: 'https://example.com/one', events: [], status: 'active' as const };

  it('the name is a button that opens the webhook once', () => {
    const onSelect = vi.fn();
    render(<WebhookList webhooks={[hook]} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Alert relay' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(hook);
  });

  it('offers no button where there is nothing to open', () => {
    render(<WebhookList webhooks={[hook]} />);
    expect(screen.getByText('Alert relay')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Alert relay' })).toBeNull();
  });
});
