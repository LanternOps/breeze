import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import EventViewer, { type EventLogEntry } from './EventViewer';

const events = (count: number) => Array.from({ length: count }, (_, i): EventLogEntry => ({
  recordId: String(1000 - i),
  logName: 'System',
  level: 'Error',
  timeCreated: '2026-02-08T10:00:00Z',
  source: 'Disk',
  eventId: 7,
  message: `event number ${i + 1}.`,
}));

describe('EventViewer', () => {
  it('stays on a page that exists when a refresh brings fewer events', async () => {
    const page = (count: number) => ({ events: events(count), hasMore: false, filterApplied: true });
    const onQueryEvents = vi.fn().mockResolvedValueOnce(page(60)).mockResolvedValue(page(3));
    render(<EventViewer deviceId="d" selectedLog="System" logs={[{ name: 'System', displayName: 'System' } as never]} onQueryEvents={onQueryEvents} />);
    await screen.findByText('event number 1.');
    fireEvent.click(screen.getByText('Page 1 of 3').parentElement!.querySelectorAll('button')[1]!);
    await screen.findByText('event number 30.');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(onQueryEvents).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('event number 3.')).toBeInTheDocument();
  });
});
