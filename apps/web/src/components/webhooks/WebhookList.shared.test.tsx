/**
 * The webhooks are drawn by the shared list: rows that take the focus, cards on
 * a phone, and the actions in the column that stays in view.
 */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebhookList from './WebhookList';

const hook = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: `Relay ${id}`, url: `https://example.com/${id}`, events: ['alert.triggered'], status: 'active' as const, ...over,
});
const handlers = () => ({ onEdit: vi.fn(), onDelete: vi.fn(), onTest: vi.fn(), onToggle: vi.fn(), onSelect: vi.fn() });
const row = (id: string) => screen.getByTestId(`webhooks-table-row-${id}`);
const card = (id: string) => screen.getByTestId(`webhooks-cards-card-${id}`);

afterEach(() => { window.location.hash = ''; });

describe('WebhookList is the shared list', () => {
  it('keeps its columns and their order, with the actions last', () => {
    render(<WebhookList webhooks={[hook('a')]} {...handlers()} />);
    expect(screen.getAllByRole('columnheader').map((head) => head.textContent)).toEqual([
      'Name', 'URL', 'Events', 'Status', 'Last Triggered', 'Row actions',
    ]);
  });

  it('marks each row and card for the focus, and the one whose details are open', () => {
    render(<WebhookList webhooks={[hook('a'), hook('b')]} selectedWebhookId="b" {...handlers()} />);
    for (const at of [row, card]) {
      expect(at('a')).toHaveAttribute('data-focus-row', 'a');
      expect(at('a')).not.toHaveAttribute('aria-current');
      expect(at('b')).toHaveAttribute('aria-current', 'true');
    }
  });

  it('draws a card with every field and the same actions', async () => {
    const on = handlers();
    const webhook = hook('a', { partnerId: 'p-1', lastDeliveryAt: '2026-02-08T10:00:00.000Z', successCount: 7, failureCount: 2 });
    render(<WebhookList webhooks={[webhook]} {...on} />);
    const shown = within(card('a'));
    for (const text of ['https://example.com/a', /2026/, /7 success/, /2 failed/]) expect(shown.getByText(text)).toBeInTheDocument();
    expect(shown.getByTestId('webhook-partner-badge')).toBeInTheDocument();
    fireEvent.click(shown.getByRole('button', { name: 'Relay a' }));
    expect(on.onSelect).toHaveBeenCalledExactlyOnceWith(webhook);
    fireEvent.click(shown.getByRole('button', { name: 'Test' }));
    await waitFor(() => expect(on.onTest).toHaveBeenCalledExactlyOnceWith(webhook));
    expect(shown.getByTestId('webhooks-menu-a')).toHaveAccessibleName('Actions for Relay a');
  });

  it('offers edit and delete in the menu of the row', async () => {
    const on = handlers();
    const webhook = hook('a');
    render(<WebhookList webhooks={[webhook]} {...on} />);
    fireEvent.click(within(row('a')).getByTestId('webhooks-menu-a'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit webhook' }));
    await waitFor(() => expect(on.onEdit).toHaveBeenCalledExactlyOnceWith(webhook));
    fireEvent.click(within(row('a')).getByTestId('webhooks-menu-a'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete webhook' }));
    await waitFor(() => expect(on.onDelete).toHaveBeenCalledExactlyOnceWith(webhook));
  });

  it('draws no action at all for a person who may only read', () => {
    render(<WebhookList webhooks={[hook('a')]} />);
    expect(screen.queryByRole('columnheader', { name: 'Row actions' })).toBeNull();
    expect(within(row('a')).queryAllByRole('button')).toEqual([]);
    expect(within(card('a')).queryAllByRole('button')).toEqual([]);
  });

  it('leaves the address alone when it is sorted, searched and paged', () => {
    window.location.hash = 'webhooks?ownerScope=partner';
    render(<WebhookList webhooks={Array.from({ length: 60 }, (_, i) => hook(String(i), { partnerId: 'p-1' }))} ownerScope="partner" />);
    fireEvent.click(screen.getByTestId('webhooks-table-sort-url'));
    fireEvent.click(screen.getByTestId('webhooks-pager-next'));
    fireEvent.change(screen.getByTestId('webhooks-search'), { target: { value: 'relay' } });
    expect(window.location.hash).toBe('#webhooks?ownerScope=partner');
  });
});

describe('WebhookList while an answer is on its way', () => {
  it('sends one test for two presses, and each row waits for its own', async () => {
    const ends: Record<string, () => void> = {};
    const onTest = vi.fn(({ id }: { id: string }) => new Promise<void>((resolve) => { ends[id] = resolve; }));
    render(<WebhookList webhooks={[hook('a'), hook('b')]} onTest={onTest} />);
    const button = (id: string) => within(row(id)).getByRole('button', { name: 'Test' });
    fireEvent.click(button('a'));
    await waitFor(() => expect(button('a')).toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(button('a'));
    fireEvent.click(button('b'));
    await waitFor(() => expect(onTest).toHaveBeenCalledTimes(2));
    await act(async () => ends.b!());
    expect(button('b')).not.toHaveAttribute('aria-disabled');
    expect(button('a')).toHaveAttribute('aria-disabled', 'true');
    await act(async () => ends.a!());
    expect(button('a')).not.toHaveAttribute('aria-disabled');
  });

  it('turns a switch once for two presses and keeps the focus on it', async () => {
    let end!: () => void;
    const onToggle = vi.fn(() => new Promise<void>((resolve) => { end = resolve; }));
    render(<WebhookList webhooks={[hook('a')]} onToggle={onToggle} />);
    const control = within(row('a')).getByRole('button', { name: 'Active' });
    control.focus();
    fireEvent.click(control);
    expect(control).not.toBeDisabled();
    expect(control).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(control);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(control).toHaveFocus();
    await act(async () => end());
    expect(control).not.toHaveAttribute('aria-disabled');
  });
});
