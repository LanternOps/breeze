import { fireEvent, render, screen } from '@testing-library/react';
import type { DeviceOption } from '@breeze/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UseDeviceOptionsResult } from '../../hooks/useDeviceOptions';
import { i18n } from '@/lib/i18n';
import { useOrgStore, type Organization } from '../../stores/orgStore';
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
    // A search that finds nothing goes back to loading at the next key: the box must keep the focus.
    expect(screen.getByRole('searchbox', { name: /search devices/i })).toBeEnabled();
  });

  it('says in the language of the page that the devices could not be loaded, with retry', () => {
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

    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('devices:deviceOptionPicker.failed'));
    expect(screen.getByRole('alert')).not.toHaveTextContent('network down');
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('gives the reason that the page has in words of its own', () => {
    render(
      <DeviceOptionPicker
        result={result({ state: 'error', error: new Error('network down') })}
        errorText="This filter has too many conditions."
        selectedIds={[]}
        onSelectedIdsChange={vi.fn()}
        search=""
        onSearchChange={vi.fn()}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('This filter has too many conditions.');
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

  it('does not call a selected device unreachable when the list itself could not be read', () => {
    render(<DeviceOptionPicker result={result({ state: 'error', error: new Error('down') })} selectedIds={['a']} onSelectedIdsChange={vi.fn()} search="" onSearchChange={vi.fn()} />);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('devices:deviceOptionPicker.failed'));
  });

  it('says nothing about a chosen device the list lacks when the page answers for it, and still says that nothing was found', () => {
    const props = { selectedIds: ['gone'], onSelectedIdsChange: vi.fn(), search: '', onSearchChange: vi.fn(), result: result({ state: 'truncated' }) };
    const { rerender } = render(<DeviceOptionPicker {...props} />);
    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('devices:deviceOptionPicker.unresolved', { count: 1 }));
    rerender(<DeviceOptionPicker {...props} showUnresolved={false} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(i18n.t('devices:deviceOptionPicker.empty'))).toBeInTheDocument();
  });

  it('takes no more devices than the maximum, and says why the others cannot be ticked', () => {
    const onChange = vi.fn();
    const props = { onSelectedIdsChange: onChange, search: '', onSearchChange: vi.fn(), maxSelected: 2, limitText: 'Limit reached' };
    const ready = result({ state: 'ready', canSubmit: true, options: [option('a'), option('b'), option('c')] });
    const { rerender } = render(<DeviceOptionPicker result={ready} selectedIds={['a']} {...props} />);
    expect(screen.getByRole('checkbox', { name: /^c/ })).toBeEnabled();
    expect(screen.queryByText('Limit reached')).toBeNull();
    rerender(<DeviceOptionPicker result={ready} selectedIds={['a', 'b']} {...props} />);
    expect(screen.getByRole('checkbox', { name: /^c/ })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /^c.*Limit reached/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /^a/ }));
    expect(onChange).toHaveBeenCalledWith(['b']);
  });

  it('names the site of a device where the page asks for it', () => {
    const ready = result({ state: 'ready', options: [{ ...option('a'), siteName: 'Main site' }] });
    const props = { selectedIds: [], onSelectedIdsChange: vi.fn(), search: '', onSearchChange: vi.fn() };
    const { rerender } = render(<DeviceOptionPicker result={ready} {...props} />);
    expect(screen.queryByText(/Main site/)).toBeNull();
    rerender(<DeviceOptionPicker result={ready} {...props} showSite />);
    expect(screen.getByText('Windows · Main site')).toBeInTheDocument();
  });
});

describe('DeviceOptionPicker: whose a device is', () => {
  const NORTH = 'Association of Independent Municipal Waterworks, Northern Region';
  const SOUTH = 'Association of Independent Municipal Waterworks, Southern Region';
  const orgs = [{ id: 'north', name: NORTH }, { id: 'south', name: SOUTH }] as Organization[];
  const start = useOrgStore.getState();
  afterEach(() => useOrgStore.setState(start, true));
  const desk = (id: string, orgId?: string): DeviceOption => ({ ...option(id, 'FRONTDESK-01'), orgId, siteName: 'Archive' });
  const show = (options: DeviceOption[], more: { showSite?: boolean } = {}) => render(
    <DeviceOptionPicker result={result({ state: 'ready', options })} selectedIds={[]} onSelectedIdsChange={vi.fn()} search="" onSearchChange={vi.fn()} {...more} />,
  );

  it('tells two devices of the same name apart by organization and site with all organizations', () => {
    useOrgStore.setState({ organizations: orgs, currentOrgId: null, allOrgs: true });
    show([desk('a', 'north'), desk('b', 'south')]);
    // In the accessible name too: a screen reader hears which one it ticks.
    expect(screen.getByRole('checkbox', { name: new RegExp(`FRONTDESK-01.*${NORTH} · Archive · Windows`) })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: new RegExp(`FRONTDESK-01.*${SOUTH} · Archive · Windows`) })).toBeInTheDocument();
  });

  it('leaves out an organization that it does not know', () => {
    useOrgStore.setState({ organizations: orgs, currentOrgId: null, allOrgs: true });
    show([desk('a', 'gone'), desk('b')]);
    expect(screen.getAllByText('Archive · Windows')).toHaveLength(2);
  });

  it('names no organization where there is one, or the header is on one', () => {
    useOrgStore.setState({ organizations: orgs.slice(0, 1), currentOrgId: null, allOrgs: true });
    const one = show([desk('a', 'north')]);
    expect(screen.getByText('Windows')).toBeInTheDocument();
    one.unmount();
    useOrgStore.setState({ organizations: orgs, currentOrgId: 'north', allOrgs: false });
    show([desk('a', 'north')], { showSite: true });
    expect(screen.getByText('Windows · Archive')).toBeInTheDocument();
  });

  it('names it where the list reaches beyond the organization of the header', () => {
    useOrgStore.setState({ organizations: orgs, currentOrgId: 'north', allOrgs: false });
    show([desk('a', 'north'), desk('b', 'south')]);
    expect(screen.getByText(`${SOUTH} · Archive · Windows`)).toBeInTheDocument();
  });

  it('names it on a page that the header does not limit, such as the scripts', () => {
    window.history.replaceState(null, '', '/scripts');
    useOrgStore.setState({ organizations: orgs, currentOrgId: 'north', allOrgs: false });
    show([desk('a', 'north')]);
    window.history.replaceState(null, '', '/');
    expect(screen.getByText(`${NORTH} · Archive · Windows`)).toBeInTheDocument();
  });

  it('cuts no name', () => {
    useOrgStore.setState({ organizations: orgs, currentOrgId: null, allOrgs: true });
    show([{ ...desk('a', 'north'), displayName: 'A front desk with a long name' }]);
    for (const text of ['A front desk with a long name', 'FRONTDESK-01', `${NORTH} · Archive · Windows`]) {
      expect(screen.getByText(text)).not.toHaveClass('truncate');
      expect(screen.getByText(text)).toHaveClass('wrap-anywhere');
    }
  });
});
