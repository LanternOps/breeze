import '../../lib/i18n';
import { useState } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import AlertList, { type Alert } from './AlertList';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

const alert = (id: string, title: string): Alert => ({
  id, title, message: '', severity: 'critical', status: 'active', deviceId: `d-${id}`, deviceName: `web-${id}`, triggeredAt: '2026-07-17T00:00:00Z',
});

/** The list as the page drives it: one request per alert, answered by the test. */
function setup(afterwards: (alerts: Alert[], id: string) => Alert[], start = [alert('1', 'CPU high'), alert('2', 'Disk full'), alert('3', 'Service stopped')]) {
  const sent = vi.fn();
  let answer: (accepted?: boolean) => void = () => {};
  function Host() {
    const [alerts, setAlerts] = useState(start);
    const [submitting, setSubmitting] = useState<ReadonlySet<string>>(new Set());
    return (
      <AlertList
        alerts={alerts} total={alerts.length} page={1} onPageChange={vi.fn()} submittingIds={submitting}
        onAcknowledge={({ id }) => {
          sent(id);
          setSubmitting(new Set([id]));
          answer = (accepted = true) => {
            setSubmitting(new Set());
            if (accepted) setAlerts((rows) => afterwards(rows, id));
          };
        }}
        onSuppress={({ id }) => sent(`suppress ${id}`)}
      />
    );
  }
  render(<Host />);
  return { user: userEvent.setup(), sent, answer: (accepted?: boolean) => act(async () => answer(accepted)) };
}
const acknowledged = (rows: Alert[], id: string) => rows.map((row) => (row.id === id ? { ...row, status: 'acknowledged' as const } : row));
const gone = (rows: Alert[], id: string) => rows.filter((row) => row.id !== id);
const ack = (title: string) => screen.getByRole('button', { name: `Acknowledge: ${title}` });

describe('AlertList: the place after Acknowledge', () => {
  it('keeps the button and the focus while it saves, and takes no second press', async () => {
    const { user, sent } = setup(acknowledged);
    ack('CPU high').focus();
    await user.keyboard('{Enter}');
    expect(ack('CPU high')).toHaveFocus();
    expect(ack('CPU high')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(sent).toHaveBeenCalledTimes(1);

    // The menu of the row can be opened, and what it holds waits as well.
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('menuitem', { name: /^Suppress/ })).toHaveAttribute('aria-disabled', 'true');
  });

  it('an open menu of the row closes when the alert changes, and its button has the focus', async () => {
    const { user, answer } = setup(acknowledged);
    ack('CPU high').focus();
    await user.keyboard('{Enter}');
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('menuitem', { name: /^Resolve/ })).toHaveFocus();
    await answer();
    await waitFor(() => expect(screen.getByTestId('alert-menu-1')).toHaveFocus());
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('puts the focus on the row that changed', async () => {
    const { user, answer } = setup(acknowledged);
    ack('CPU high').focus();
    await user.keyboard('{Enter}');
    await answer();
    await waitFor(() => expect(screen.getByRole('link', { name: 'CPU high' })).toHaveFocus());
    // On to the next alert with Tab alone.
    for (let i = 0; i < 12 && document.activeElement !== ack('Disk full'); i++) await user.tab();
    expect(ack('Disk full')).toHaveFocus();
  });

  it('puts the focus on the next row when the alert left the list, and on the one before after the last', async () => {
    const { user, answer } = setup(gone);
    ack('Disk full').focus();
    await user.keyboard('{Enter}');
    await answer();
    await waitFor(() => expect(screen.getByRole('link', { name: 'Service stopped' })).toHaveFocus());
    ack('Service stopped').focus();
    await user.keyboard('{Enter}');
    await answer();
    await waitFor(() => expect(screen.getByRole('link', { name: 'CPU high' })).toHaveFocus());
  });

  it('keeps the focus in the list when its only alert left', async () => {
    const { user, answer } = setup(gone, [alert('1', 'CPU high')]);
    ack('CPU high').focus();
    await user.keyboard('{Enter}');
    await answer();
    await waitFor(() => expect(screen.getByRole('group', { name: 'Alerts' })).toHaveFocus());
  });

  it('a refused Acknowledge keeps the focus on the button, which can be pressed again', async () => {
    const { user, sent, answer } = setup(acknowledged);
    ack('CPU high').focus();
    await user.keyboard('{Enter}');
    await answer(false);
    expect(ack('CPU high')).toHaveFocus();
    expect(ack('CPU high')).not.toHaveAttribute('aria-disabled');
    await user.keyboard('{Enter}');
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('leaves alone a person who went on to another row while it saved', async () => {
    const { user, answer } = setup(acknowledged);
    ack('CPU high').focus();
    await user.keyboard('{Enter}');
    ack('Disk full').focus();
    await answer();
    await act(() => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(ack('Disk full')).toHaveFocus();
  });
});
