import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  describe('export', () => {
    const files: Array<{ name: string; blob: Blob }> = [];
    let blob: Blob;
    const create = URL.createObjectURL;
    const revoke = URL.revokeObjectURL;
    beforeEach(() => {
      files.length = 0;
      URL.createObjectURL = vi.fn((made: Blob) => { blob = made; return 'blob:x'; }) as never;
      URL.revokeObjectURL = vi.fn();
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        files.push({ name: this.download, blob });
      });
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 0, 2, 12) });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      URL.createObjectURL = create;
      URL.revokeObjectURL = revoke;
    });
    const logs = [{ name: 'System', displayName: 'System' } as never, { name: 'Setup/Operational', displayName: 'Setup' } as never];
    const open = (list: EventLogEntry[], log = 'System') =>
      render(<EventViewer deviceId="d" deviceName="Büro PC/01" selectedLog={log} logs={logs} events={list} />);

    it('says how many events the file will hold, also after a search', () => {
      open(events(30));
      expect(screen.getByRole('button', { name: 'Export 30 events' })).toBeEnabled();
      const search = screen.getByPlaceholderText(/search/i);
      fireEvent.change(search, { target: { value: 'event number 7.' } });
      expect(screen.getByRole('button', { name: 'Export 1 event' })).toBeEnabled();
      fireEvent.change(search, { target: { value: 'nothing like it' } });
      expect(screen.getByRole('button', { name: 'Export 0 events' })).toBeDisabled();
    });

    it('writes the times as ISO with their zone and names the device, the log and the day', async () => {
      const [first, second, third] = events(3);
      open([first!, { ...second!, timeCreated: '2026-02-08T12:00:00+02:00' }, { ...third!, timeCreated: 'not a time' }], 'Setup/Operational');
      fireEvent.click(screen.getByRole('button', { name: 'Export 3 events' }));
      await waitFor(() => expect(files).toHaveLength(1));
      expect(files[0]!.name).toBe('büro-pc-01-setup-operational-events-2027-01-02.csv');
      const lines = (await files[0]!.blob.text()).split('\n');
      expect(lines[1]).toContain('"2026-02-08T10:00:00.000Z"');
      expect(lines[2]).toContain('"2026-02-08T10:00:00.000Z"');
      expect(lines[3]).toContain('"not a time"');
    });
  });
});
