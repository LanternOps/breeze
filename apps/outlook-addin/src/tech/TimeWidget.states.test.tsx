/** The timer's own error box (19), labels (23) and the billing choice (7). */
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TimeWidget } from './TimeWidget';
import * as api from './api';

const props = (overrides: Partial<ComponentProps<typeof TimeWidget>> = {}) => ({
  linkedTicket: { id: 't-1', internalNumber: 'T-1' }, onBanner: vi.fn(), ...overrides,
});
const entry = (e: Partial<api.TimeEntry>) => e as api.TimeEntry;

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(api, 'fetchWorkTypes').mockResolvedValue({ workTypes: [] });
  vi.spyOn(api, 'fetchRunningTimer').mockResolvedValue({ running: null });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('TimeWidget states', () => {
  it('a timer that cannot be read is said once, in the widget, and not as "No timer running"', async () => {
    vi.useFakeTimers();
    const read = vi.spyOn(api, 'fetchRunningTimer').mockRejectedValue(new api.TechApiError(500, 'http_500'));
    const onBanner = vi.fn();
    render(<TimeWidget {...props({ onBanner })} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByTestId('time-read-error').textContent).not.toContain('http_500');
    expect(screen.queryByTestId('time-idle')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getAllByTestId('time-read-error')).toHaveLength(1);
    expect(onBanner).not.toHaveBeenCalled();
    read.mockResolvedValue({ running: null });
    fireEvent.click(screen.getByTestId('time-read-retry'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.queryByTestId('time-read-error')).toBeNull();
    expect(screen.getByTestId('time-idle')).toBeTruthy();
  });

  it('a read that began before the timer was started does not take the timer away', async () => {
    let answerRead!: (v: api.RunningTimerResponse) => void;
    vi.spyOn(api, 'fetchRunningTimer').mockReturnValue(new Promise((r) => { answerRead = r; }));
    vi.spyOn(api, 'startTimer').mockResolvedValue({
      entry: entry({ id: 'e-1', ticketId: 't-1', startedAt: '2026-08-15T10:00:00.000Z', description: null }), autoStopped: null,
    });
    render(<TimeWidget {...props()} />);
    fireEvent.click(screen.getByTestId('time-start-button'));
    await screen.findByTestId('time-running');
    await act(async () => { answerRead({ running: null }); });
    expect(screen.getByTestId('time-running')).toBeTruthy();
  });

  it('every field has a visible label', async () => {
    render(<TimeWidget {...props()} />);
    expect(screen.getByLabelText('Minutes')).toBe(screen.getByTestId('time-log-duration'));
    expect(screen.getByLabelText('What did you work on?')).toBe(screen.getByTestId('time-log-description'));
    expect(screen.getByLabelText('Billing')).toBe(screen.getByTestId('time-log-billable'));
    fireEvent.click(screen.getByTestId('time-log-mode-range'));
    expect(screen.getByLabelText('Start')).toBe(screen.getByTestId('time-log-start'));
    expect(screen.getByLabelText('End')).toBe(screen.getByTestId('time-log-end'));
    await waitFor(() => expect(screen.getByTestId('time-idle')).toBeTruthy());
  });

  it('says that the server decides about billing until someone chooses', async () => {
    const log = vi.spyOn(api, 'logTime').mockResolvedValue({ entry: entry({ durationMinutes: 1, isBillable: false }) });
    const onResult = vi.fn();
    render(<TimeWidget {...props({ onResult })} />);
    const billing = screen.getByTestId('time-log-billable') as HTMLSelectElement;
    expect(billing.selectedOptions[0]!.textContent).toContain('Default');
    fireEvent.change(billing, { target: { value: 'non_billable' } });
    fireEvent.change(screen.getByTestId('time-log-duration'), { target: { value: '1' } });
    fireEvent.change(screen.getByTestId('time-log-description'), { target: { value: 'x' } });
    fireEvent.click(screen.getByTestId('time-log-submit'));
    await waitFor(() => expect(onResult).toHaveBeenCalledWith('1 minute logged on T-1, not billable.'));
    expect(log.mock.calls[0]![0]).toMatchObject({ isBillable: false });
  });

  it('no answer to "Log time" is "not known" and keeps the fields', async () => {
    vi.spyOn(api, 'logTime').mockRejectedValue(new TypeError('Failed to fetch'));
    const onBanner = vi.fn();
    render(<TimeWidget {...props({ onBanner })} />);
    fireEvent.change(screen.getByTestId('time-log-duration'), { target: { value: '10' } });
    fireEvent.change(screen.getByTestId('time-log-description'), { target: { value: 'kept' } });
    fireEvent.click(screen.getByTestId('time-log-submit'));
    await waitFor(() => expect(onBanner).toHaveBeenCalledWith(expect.stringContaining('not known whether the time was logged')));
    expect((screen.getByTestId('time-log-description') as HTMLTextAreaElement).value).toBe('kept');
  });

  it('stopping says what was logged', async () => {
    vi.spyOn(api, 'fetchRunningTimer').mockResolvedValue({
      running: { id: 'e-1', ticketId: 't-5', ticketInternalNumber: 'T-5', startedAt: '2026-08-15T10:00:00.000Z', description: null },
    });
    vi.spyOn(api, 'stopTimer').mockResolvedValue({ entry: entry({ id: 'e-1', durationMinutes: 12, isBillable: true }) });
    const onResult = vi.fn();
    render(<TimeWidget {...props({ onResult })} />);
    fireEvent.click(await screen.findByTestId('time-stop-button'));
    await waitFor(() => expect(onResult).toHaveBeenCalledWith('12 minutes logged on T-5, billable.'));
  });

  it('says why an impossible range cannot be logged', async () => {
    render(<TimeWidget {...props()} />);
    fireEvent.click(screen.getByTestId('time-log-mode-range'));
    fireEvent.change(screen.getByTestId('time-log-start'), { target: { value: '2026-08-15T12:00' } });
    fireEvent.change(screen.getByTestId('time-log-end'), { target: { value: '2026-08-15T11:00' } });
    fireEvent.change(screen.getByTestId('time-log-description'), { target: { value: 'x' } });
    expect(screen.getByTestId('time-log-problem').textContent).toContain('end must be after the start');
    expect((screen.getByTestId('time-log-submit') as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(screen.getByTestId('time-idle')).toBeTruthy());
  });
});
