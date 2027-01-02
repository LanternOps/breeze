import { createRef } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import TicketComposerZone from './TicketComposerZone';
import type { RunningTimer } from '../../lib/timerActions';
import type { TicketDetail } from './ticketConfig';
import { makeTicketDetail as makeTicket } from './ticketRecordTestHelpers';
import { expectReadable, PANE_BASES } from '../../testUtils/themeContrast';

// What the resolve form says about work that is still open.

const state = vi.hoisted(() => ({ timer: undefined as unknown, denied: new Set<string>() }));
const askToStopTimer = vi.hoisted(() => vi.fn());
vi.mock('../../lib/timerActions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/timerActions')>()),
  useRunningTimer: () => state.timer,
  askToStopTimer,
}));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !state.denied.has(`${r}:${a}`) }) }));
vi.mock('./TicketComposer', () => ({ default: () => null }));

const timerOn = (ticketId: string | null) => ({ id: 'te-1', ticketId, startedAt: '2026-06-01T10:00:00.000Z' }) as RunningTimer;
const link = (n: number, alertStatus: string | null) => ({ id: `l-${n}`, alertId: `al-${n}`, linkType: 'attached', alertTitle: `Alert ${n}`, alertSeverity: 'high', alertStatus }) as unknown as TicketDetail['alertLinks'][number];

const onSubmit = vi.fn();
const onShowAlert = vi.fn();
function zone(ticket: TicketDetail) {
  const noteRef = createRef<HTMLTextAreaElement>();
  const note = createStore(() => 'Done');
  return (
    <TicketComposerZone
      ticket={ticket} merged={false} canWrite
      resolve={{ open: true, note, noteRef, onCancel: vi.fn(), onSubmit, onShowAlert }}
      pending={{ open: null, reason: createStore(() => ''), onCancel: vi.fn(), onSubmit: vi.fn() }}
      checklistConfirm={null} checklistCounts={null} onChecklistConfirmCancel={vi.fn()} onChecklistConfirmAccept={vi.fn()}
      onSend={vi.fn()} onUploadAttachment={vi.fn()} templates={[]} templateVars={{}}
    />
  );
}

beforeEach(() => { vi.clearAllMocks(); state.timer = null; state.denied.clear(); });

it('the words on Resolve can be read on its green in both modes', () => {
  render(zone(makeTicket()));
  expectReadable('Resolve', screen.getByTestId('ticket-workbench-resolve-submit').className, [], PANE_BASES);
});

describe('the timer of this person on this ticket', () => {
  it('is said, and can be stopped; resolving leaves it alone', () => {
    state.timer = timerOn('tk-1');
    render(zone(makeTicket()));
    const line = screen.getByTestId('ticket-resolve-timer');
    expect(line).toHaveTextContent('Your timer is still running on this ticket. Resolving does not stop it.');
    const note = screen.getByTestId('ticket-workbench-resolve-note');
    expect(note).toHaveAccessibleDescription(/Your timer is still running/);
    fireEvent.click(screen.getByTestId('ticket-resolve-stop-timer'));
    // The line goes with the timer, and the button with it: the note gets the focus back.
    expect(askToStopTimer).toHaveBeenCalledWith(note);
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(askToStopTimer).toHaveBeenCalledTimes(1);
  });

  it.each([['none runs', null], ['it is not known', undefined], ['it runs on another ticket', timerOn('tk-2')], ['it runs without a ticket', timerOn(null)]])('no line when %s', (_name, timer) => {
    state.timer = timer;
    render(zone(makeTicket()));
    expect(screen.queryByTestId('ticket-resolve-timer')).toBeNull();
    expect(screen.getByTestId('ticket-workbench-resolve-note')).not.toHaveAttribute('aria-describedby');
  });

  it('goes when the timer is stopped', () => {
    state.timer = timerOn('tk-1');
    const { rerender } = render(zone(makeTicket()));
    state.timer = null;
    act(() => rerender(zone(makeTicket())));
    expect(screen.queryByTestId('ticket-resolve-timer')).toBeNull();
  });

  it('offers no stop to a person who may not write time', () => {
    state.timer = timerOn('tk-1');
    state.denied.add('time_entries:write');
    render(zone(makeTicket()));
    expect(screen.queryByTestId('ticket-resolve-stop-timer')).toBeNull();
  });
});

describe('the linked alerts that are still open', () => {
  it('are counted, active and acknowledged ones, with a way to the first', () => {
    render(zone(makeTicket({ alertLinks: [link(1, 'resolved'), link(2, 'acknowledged'), link(3, 'active'), link(4, 'dismissed'), link(5, 'suppressed'), link(6, null)] })));
    expect(screen.getByTestId('ticket-resolve-alerts')).toHaveTextContent('2 linked alerts are still open. Resolving the ticket does not close them.');
    expect(screen.getByTestId('ticket-workbench-resolve-note')).toHaveAccessibleDescription(/2 linked alerts/);
    fireEvent.click(screen.getByTestId('ticket-resolve-show-alerts'));
    expect(onShowAlert).toHaveBeenCalledWith('al-2');
  });

  it('one is one', () => {
    render(zone(makeTicket({ alertLinks: [link(3, 'active')] })));
    expect(screen.getByTestId('ticket-resolve-alerts')).toHaveTextContent('1 linked alert is still open. Resolving the ticket does not close it.');
  });

  it('none: no line', () => {
    render(zone(makeTicket({ alertLinks: [link(1, 'resolved')] })));
    expect(screen.queryByTestId('ticket-resolve-alerts')).toBeNull();
  });
});
