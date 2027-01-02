import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import EventViewer, { type EventLogEntry, type EventPage } from './EventViewer';

const LONG = `The driver detected a controller error ${'x'.repeat(100)} the end.`;
const event = (recordId: string, message = `event ${recordId}`): EventLogEntry =>
  ({ recordId, logName: 'System', level: 'Error', timeCreated: '2026-02-08T10:00:00Z', source: 'Disk', eventId: 11, message });
const page = (events: EventLogEntry[], hasMore = false): EventPage => ({ events, hasMore, filterApplied: true });
const show = (onQueryEvents: (...args: never[]) => Promise<EventPage>) => render(
  <EventViewer deviceId="d" selectedLog="System" logs={[{ name: 'System', displayName: 'System' }, { name: 'Setup', displayName: 'Setup' }]} onQueryEvents={onQueryEvents as never} />,
);
const opener = async (message: string) => within((await screen.findByText(message)).closest('tr')!).getByRole('button');

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });

describe('the event log without a mouse', () => {
  it('Tab reaches an event, Enter opens its full text, and Escape gives the focus back', async () => {
    show(async () => page([event('9', LONG)]));
    await screen.findByText(/^The driver/);
    expect(screen.queryByText(LONG)).toBeNull();
    const open = screen.getByRole('button', { name: /^Show details: Error, Disk, 11, / });
    for (let i = 0; i < 30 && document.activeElement !== open; i += 1) await userEvent.tab();
    expect(open).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    const details = await screen.findByRole('dialog', { name: 'Event details' });
    expect(within(details).getByText(LONG)).toBeInTheDocument();
    await waitFor(() => expect(details).toContainElement(document.activeElement as HTMLElement));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(open).toHaveFocus();
  });

  it('the rows stay while the log is read again, and with them the focus; Refresh takes no second press', async () => {
    const again = Promise.withResolvers<EventPage>();
    const query = vi.fn().mockResolvedValueOnce(page([event('9')])).mockReturnValue(again.promise);
    show(query);
    await screen.findByText('event 9');
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    refresh.focus();
    await userEvent.keyboard('{Enter}{Enter}');
    expect(query).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveFocus();
    const open = await opener('event 9');
    open.focus();
    await act(async () => { again.resolve(page([event('10'), event('9')])); });
    expect(await opener('event 10')).toBeInTheDocument();
    expect(await opener('event 9')).toHaveFocus();
  });

  it('an event that is no longer listed gives the focus to the one in its place', async () => {
    const again = Promise.withResolvers<EventPage>();
    const query = vi.fn().mockResolvedValueOnce(page([event('9'), event('8')])).mockReturnValue(again.promise);
    show(query);
    const open = await opener('event 8');
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    open.focus();
    await act(async () => { again.resolve(page([event('20'), event('19')])); });
    await waitFor(async () => expect(await opener('event 19')).toHaveFocus());
  });

  it('a failed read says so once, and Retry keeps the focus until the events are there', async () => {
    const again = Promise.withResolvers<EventPage>();
    const query = vi.fn().mockRejectedValueOnce(new Error('The device is offline.')).mockReturnValue(again.promise);
    show(query);
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
    await waitFor(() => expect(region).toHaveTextContent('The device is offline.'));
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    await userEvent.keyboard('{Enter}{Enter}');
    expect(query).toHaveBeenCalledTimes(2);
    expect(region).toHaveTextContent('Loading…');
    expect(region).not.toHaveTextContent('offline');
    expect(retry).toHaveFocus();
    await act(async () => { again.resolve(page([event('9')])); });
    await waitFor(() => expect(screen.getByRole('heading', { name: 'System Log' })).toHaveFocus());
  });

  it('nothing of the log before stays under the name of the next one', async () => {
    show(vi.fn().mockResolvedValueOnce(page([event('9')])).mockReturnValue(new Promise(() => {})));
    await screen.findByText('event 9');
    await userEvent.click(screen.getByRole('button', { name: 'Setup' }));
    expect(screen.queryByText('event 9')).toBeNull();
  });

  it('events of one filter never show as the answer to another', async () => {
    const answer = Promise.withResolvers<EventPage>();
    show(vi.fn().mockResolvedValueOnce(page([event('9')])).mockReturnValue(answer.promise));
    await screen.findByText('event 9');
    await userEvent.click(screen.getByRole('button', { name: 'Filters' }));
    await userEvent.click(screen.getByRole('button', { name: 'Error' }));
    expect(screen.queryByText('event 9')).toBeNull();
    expect(screen.queryByTestId('events-coverage')).toBeNull();
    await act(async () => { answer.resolve(page([event('7')])); });
    expect(await screen.findByText('event 7')).toBeInTheDocument();
  });

  it('the failure of one filter never shows as the answer to another', async () => {
    const answer = Promise.withResolvers<EventPage>();
    show(vi.fn().mockRejectedValueOnce(new Error('The device is offline.')).mockReturnValue(answer.promise));
    await screen.findByText('The device is offline.');
    await userEvent.click(screen.getByRole('button', { name: 'Filters' }));
    await userEvent.click(screen.getByRole('button', { name: 'Error' }));
    expect(screen.queryByText('The device is offline.')).toBeNull();
    expect(screen.queryByText(/^No event/)).toBeNull();
    await act(async () => { answer.reject(new Error('The log is locked.')); });
    expect(await screen.findByText('The log is locked.')).toBeInTheDocument();
  });

  it('the log that is open already, chosen again, keeps its failure', async () => {
    show(vi.fn().mockRejectedValue(new Error('The device is offline.')));
    await screen.findByText('The device is offline.');
    await userEvent.click(screen.getByRole('button', { name: 'System' }));
    expect(screen.getByRole('status')).toHaveTextContent('The device is offline.');
  });

  it('the page buttons have names and keep the focus at the last page', async () => {
    show(async () => page(Array.from({ length: 30 }, (_, i) => event(String(100 - i)))));
    await screen.findByText('event 100');
    const next = screen.getByRole('button', { name: 'Next page' });
    next.focus();
    await userEvent.keyboard('{Enter}{Enter}');
    expect(screen.getByText('event 71')).toBeInTheDocument();
    expect(next).toHaveFocus();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeInTheDocument();
  });
});
