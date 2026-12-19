import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RecordJumpOffs, { type JumpOff } from './RecordJumpOffs';

const granted = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));

const base: JumpOff = { id: 'devices', label: 'Devices', href: '/x#devices' };

describe('RecordJumpOffs', () => {
  afterEach(() => granted.clear());

  it('renders label and href', () => {
    render(<RecordJumpOffs entries={[base]} couldNotLoadLabel="Could not load" />);
    const link = screen.getByTestId('record-jump-off-devices');
    expect(link).toHaveTextContent('Devices');
    expect(link).toHaveAttribute('href', '/x#devices');
  });

  it('omits an entry without permission, shows it with permission', () => {
    const gated: JumpOff = { ...base, id: 'gated', label: 'Gated', permission: { resource: 'devices', action: 'read' } };
    const { unmount } = render(<RecordJumpOffs entries={[gated]} couldNotLoadLabel="Could not load" />);
    expect(screen.queryByTestId('record-jump-off-gated')).toBeNull();
    unmount();
    granted.add('devices:read');
    render(<RecordJumpOffs entries={[gated]} couldNotLoadLabel="Could not load" />);
    expect(screen.getByTestId('record-jump-off-gated')).toBeInTheDocument();
  });

  it('renders a count only when given one', () => {
    render(
      <RecordJumpOffs
        entries={[base, { ...base, id: 'counted', label: 'Counted', count: 7 }]}
        couldNotLoadLabel="Could not load"
      />,
    );
    expect(screen.getByTestId('record-jump-off-counted-count')).toHaveTextContent('7');
    expect(screen.queryByTestId('record-jump-off-devices-count')).toBeNull();
  });

  it('a failed count shows "Could not load" with its own Retry and keeps the link', () => {
    const onRetry = vi.fn();
    render(
      <RecordJumpOffs
        entries={[{ ...base, countFailed: true, onRetry }]}
        couldNotLoadLabel="Could not load"
      />,
    );
    expect(screen.getByTestId('record-jump-off-devices')).toHaveAttribute('href', '/x#devices');
    expect(screen.getByText('Could not load')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('record-jump-off-devices-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('an entry whose href is null is not drawn', () => {
    render(<RecordJumpOffs entries={[{ ...base, href: null }]} couldNotLoadLabel="Could not load" />);
    expect(screen.queryByTestId('record-jump-off-devices')).toBeNull();
  });

  it('a real zero count renders, and a failed count hides a stale one', () => {
    const { unmount } = render(<RecordJumpOffs entries={[{ ...base, count: 0 }]} couldNotLoadLabel="x" />);
    expect(screen.getByTestId('record-jump-off-devices-count')).toHaveTextContent('0');
    unmount();
    render(<RecordJumpOffs entries={[{ ...base, count: 5, countFailed: true }]} couldNotLoadLabel="x" />);
    expect(screen.queryByTestId('record-jump-off-devices-count')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-devices-retry')).toBeNull();
  });
});
