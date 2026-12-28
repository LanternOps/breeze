import { fireEvent, render, screen } from '@testing-library/react';
import type { DeviceOption } from '@breeze/shared';
import { describe, expect, it, vi } from 'vitest';
import type { UseDeviceOptionsResult } from '../../hooks/useDeviceOptions';
import { i18n, loadLocale } from '@/lib/i18n';
import { DeviceOptionPicker } from './DeviceOptionPicker';

function option(id: string, hostname = id): DeviceOption {
  return {
    id,
    hostname,
    displayName: null,
    osType: 'windows',
    status: 'online',
    siteId: null,
    siteName: null,
  };
}

function result(overrides: Partial<UseDeviceOptionsResult> = {}): UseDeviceOptionsResult {
  return {
    options: [],
    page: null,
    state: 'loading',
    error: null,
    canSubmit: false,
    loadMore: vi.fn().mockResolvedValue(undefined),
    retry: vi.fn(),
    ...overrides,
  };
}

describe('DeviceOptionPicker', () => {
  it('announces loading without rendering a false empty state', () => {
    render(
      <DeviceOptionPicker
        result={result()}
        selectedIds={[]}
        onSelectedIdsChange={vi.fn()}
        search=""
        onSearchChange={vi.fn()}
      />,
    );

    expect(screen.getByRole('status')).toHaveTextContent(/loading devices/i);
    expect(screen.queryByText(/no devices found/i)).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: /search devices/i })).toBeDisabled();
  });

  it('renders an accessible error with retry', () => {
    const retry = vi.fn();
    render(
      <DeviceOptionPicker
        result={result({ state: 'error', error: new Error('network down'), retry })}
        selectedIds={[]}
        onSelectedIdsChange={vi.fn()}
        search=""
        onSearchChange={vi.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/network down/i);
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('keeps stale labels visible, announces their state, and blocks submission', () => {
    const onCanSubmitChange = vi.fn();
    render(
      <DeviceOptionPicker
        result={result({
          options: [option('device-a', 'Old label')],
          state: 'stale',
        })}
        selectedIds={['device-a']}
        onSelectedIdsChange={vi.fn()}
        search="new scope"
        onSearchChange={vi.fn()}
        onCanSubmitChange={onCanSubmitChange}
      />,
    );

    expect(screen.getByText('Old label')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/updating device choices/i);
    expect(onCanSubmitChange).toHaveBeenLastCalledWith(false);
  });

  it('renders an empty state only after a settled empty response', () => {
    render(
      <DeviceOptionPicker
        result={result({ state: 'empty', canSubmit: true, page: {
          nextCursor: null,
          returned: 0,
          total: 0,
          hasMore: false,
          observedAt: '2026-08-24T12:00:00.000Z',
        } })}
        selectedIds={[]}
        onSelectedIdsChange={vi.fn()}
        search="missing"
        onSearchChange={vi.fn()}
      />,
    );

    expect(screen.getByText(/no devices found/i)).toBeInTheDocument();
  });

  it('blocks submission when any selected ID is unresolved', () => {
    const onCanSubmitChange = vi.fn();
    render(
      <DeviceOptionPicker
        result={result({
          options: [option('resolved')],
          state: 'ready',
          canSubmit: true,
        })}
        selectedIds={['resolved', 'missing']}
        onSelectedIdsChange={vi.fn()}
        search=""
        onSearchChange={vi.fn()}
        onCanSubmitChange={onCanSubmitChange}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/selected device.*could not be resolved/i);
    expect(onCanSubmitChange).toHaveBeenLastCalledWith(false);
  });

  it('shows load-more for truncated exhaustive results and select-all only when complete', () => {
    const loadMore = vi.fn().mockResolvedValue(undefined);
    const props = {
      selectedIds: [] as string[],
      onSelectedIdsChange: vi.fn(),
      search: '',
      onSearchChange: vi.fn(),
      showSelectAll: true,
    };
    const { rerender } = render(
      <DeviceOptionPicker
        {...props}
        result={result({
          options: [option('one')],
          state: 'truncated',
          page: {
            nextCursor: 'next',
            returned: 1,
            total: 2,
            hasMore: true,
            observedAt: '2026-08-24T12:00:00.000Z',
          },
          loadMore,
        })}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/more devices must be loaded/i);
    expect(screen.queryByRole('button', { name: /select all/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /load more/i }));
    expect(loadMore).toHaveBeenCalledTimes(1);

    rerender(
      <DeviceOptionPicker
        {...props}
        result={result({
          options: [option('one'), option('two')],
          state: 'ready',
          canSubmit: true,
          page: {
            nextCursor: null,
            returned: 2,
            total: 2,
            hasMore: false,
            observedAt: '2026-08-24T12:00:01.000Z',
          },
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /select all/i }));
    expect(props.onSelectedIdsChange).toHaveBeenLastCalledWith(['one', 'two']);
  });

  it('offers checkbox labels and toggles selection without deriving labels client-side', () => {
    const onChange = vi.fn();
    render(
      <DeviceOptionPicker
        result={result({ options: [option('device-a', 'Workstation A')], state: 'ready', canSubmit: true })}
        selectedIds={[]}
        onSelectedIdsChange={onChange}
        search=""
        onSearchChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('checkbox', { name: /workstation a/i }));
    expect(onChange).toHaveBeenCalledWith(['device-a']);
  });

  // The OS and status read as the Devices list reads them (#14388).
  it.each([
    ['macos', 'online', 'macOS', 'Online'],
    ['windows', 'offline', 'Windows', 'Offline'],
    ['linux', 'maintenance', 'Linux', 'Maintenance'],
  ])('shows osType %s and status %s as "%s" and "%s"', (osType, status, osLabel, statusLabel) => {
    render(
      <DeviceOptionPicker
        result={result({ state: 'ready', canSubmit: true, options: [{ ...option('device-a', 'mac-01'), osType, status }] })}
        selectedIds={[]}
        onSelectedIdsChange={vi.fn()}
        search=""
        onSearchChange={vi.fn()}
      />,
    );

    const row = screen.getByRole('checkbox', { name: /mac-01/i }).closest('label')!;
    expect(row).toHaveTextContent(osLabel);
    expect(row).toHaveTextContent(statusLabel);
    expect(row).not.toHaveTextContent(new RegExp(`\\b${osType}\\b`));
    expect(row).not.toHaveTextContent(new RegExp(`\\b${status}\\b`));
  });
});

describe('DeviceOptionPicker in another language', () => {
  const picker = (overrides: Partial<UseDeviceOptionsResult>, selectedIds: string[] = []) => (
    <DeviceOptionPicker result={result(overrides)} selectedIds={selectedIds} onSelectedIdsChange={vi.fn()} search="" onSearchChange={vi.fn()} showSelectAll />
  );
  const page = (hasMore: boolean) => ({ hasMore, total: 1, nextCursor: null }) as unknown as UseDeviceOptionsResult['page'];

  it('has no English text of its own', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      const { container, rerender } = render(picker({}));
      const words = () => [
        container.textContent,
        ...[...container.querySelectorAll('[aria-label], [placeholder]')].flatMap((el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder')]),
      ].join(' ');
      const english = /search|loading|updating|unable|retry|selected|more|devices|choices|select all/i;
      expect(screen.getByRole('searchbox')).toHaveAccessibleName('Geräte suchen');
      expect(words()).not.toMatch(english);
      rerender(picker({ state: 'empty' }));
      expect(words()).toContain('Keine Geräte gefunden.');
      for (const [state, selected] of [
        [{ state: 'empty' }], [{ state: 'stale' }], [{ state: 'error' }], [{ state: 'truncated', page: page(true), options: [option('pc-1')] }],
        [{ state: 'ready' }, ['x']], [{ state: 'ready' }, ['x', 'y']],
        [{ state: 'ready', canSubmit: true, page: page(false), options: [option('pc-1')] }],
      ] as [Partial<UseDeviceOptionsResult>, string[]?][]) {
        rerender(picker(state, selected));
        expect(words()).not.toMatch(english);
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
