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

  describe('onClick', () => {
    it('is called on a plain click', () => {
      const seen: Array<EventTarget | null> = [];
      const onClick = vi.fn((e: { currentTarget: EventTarget | null }) => void seen.push(e.currentTarget));
      render(<RecordJumpOffs entries={[{ ...base, onClick }]} couldNotLoadLabel="Could not load" />);
      fireEvent.click(screen.getByTestId('record-jump-off-devices'));
      expect(onClick).toHaveBeenCalledTimes(1);
      expect(seen[0]).toBe(screen.getByTestId('record-jump-off-devices'));
    });

    it('an entry without a handler still navigates by its href (not default-prevented)', () => {
      render(<RecordJumpOffs entries={[base]} couldNotLoadLabel="Could not load" />);
      expect(fireEvent.click(screen.getByTestId('record-jump-off-devices'))).toBe(true);
    });

    it.each([
      ['ctrl click', { ctrlKey: true }],
      ['meta click', { metaKey: true }],
      ['middle click', { button: 1 }],
    ])('the component does not default-prevent a %s', (_name, init) => {
      const onClick = vi.fn();
      render(<RecordJumpOffs entries={[{ ...base, onClick }]} couldNotLoadLabel="Could not load" />);
      expect(fireEvent.click(screen.getByTestId('record-jump-off-devices'), init)).toBe(true);
    });
  });
});

describe('RecordJumpOffs zero in words (#14524)', () => {
  it('says a zero in words when given a zeroLabel, and a non-zero count stays a number', () => {
    render(
      <RecordJumpOffs
        entries={[
          { id: 'none', label: 'Alerts', href: '/a', count: 0, zeroLabel: 'No open alerts' },
          { id: 'some', label: 'Devices', href: '/d', count: 3, zeroLabel: 'No devices' },
        ]}
        couldNotLoadLabel="x"
      />,
    );
    expect(screen.getByTestId('record-jump-off-none-count')).toHaveTextContent('No open alerts');
    expect(screen.getByTestId('record-jump-off-some-count')).toHaveTextContent('3');
  });
});
