import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import '@/lib/i18n';
import { SOFTWARE_TITLE_DEFAULT_COLUMNS, softwareTitleColumns } from './columns';
import { titleRowId, type SoftwareTitleRow } from './types';

function row(over: Partial<SoftwareTitleRow> = {}): SoftwareTitleRow {
  return {
    name: 'Chrome',
    vendor: 'Google',
    deviceCount: 1234,
    versions: [{ version: '1.0', count: 2 }],
    firstSeen: null,
    lastSeen: null,
    policyStatus: 'allowed',
    ...over,
  };
}
function cols(statusLines: Array<(r: SoftwareTitleRow) => React.ReactNode | null> = [], onOpen = vi.fn()) {
  return softwareTitleColumns({ onOpen, statusLines });
}
function cell(id: string, r: SoftwareTitleRow, c = cols()) {
  return render(<>{c.find((x) => x.id === id)!.cell(r)}</>);
}

describe('software title columns', () => {
  it('lists today\'s visible columns by default', () => {
    expect(SOFTWARE_TITLE_DEFAULT_COLUMNS).toEqual(['name', 'vendor', 'deviceCount', 'versions', 'policyStatus']);
    expect(cols().map((c) => c.id)).toEqual([
      'name', 'vendor', 'deviceCount', 'versions', 'firstSeen', 'lastSeen', 'policyStatus',
    ]);
  });

  it('name and devices buttons call onOpen with the row', () => {
    const onOpen = vi.fn();
    const r = row();
    const c = cols([], onOpen);
    const a = render(<>{c[0]!.cell(r)}</>);
    fireEvent.click(screen.getByTestId(`software-title-name-${titleRowId(r)}`));
    a.unmount();
    render(<>{c.find((x) => x.id === 'deviceCount')!.cell(r)}</>);
    fireEvent.click(screen.getByTestId(`software-title-devices-${titleRowId(r)}`));
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(onOpen).toHaveBeenNthCalledWith(1, r);
    expect(onOpen).toHaveBeenNthCalledWith(2, r);
  });

  // F12
  it('a version opens the devices that have it', () => {
    const onOpen = vi.fn();
    const r = row({ versions: [{ version: '2.1', count: 1200 }, { version: '1.0', count: 2 }] });
    cell('versions', r, cols([], onOpen));
    fireEvent.click(screen.getByRole('button', { name: 'Show the devices with version 2.1: 1,200' }));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(r, '2.1');
  });

  it('+2 more shows the other versions, and they open their devices too', () => {
    const onOpen = vi.fn();
    const r = row({ versions: Array.from({ length: 5 }, (_, i) => ({ version: `${i}.5`, count: 1 })) });
    const view = cell('versions', r, cols([], onOpen));
    expect(view.container.textContent).not.toContain('3.5');
    fireEvent.click(screen.getByRole('button', { name: '+2 more' }));
    fireEvent.click(screen.getByText('4.5'));
    expect(onOpen).toHaveBeenCalledWith(r, '4.5');
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(view.container.textContent).not.toContain('4.5');
  });

  it('a version whose list would show other devices than it counts stays text', () => {
    // The list compares 10.0 and 10.0.0 as one version; "Unknown" stands for a version that was not reported.
    cell('versions', row({ versions: [{ version: '10.0', count: 3 }, { version: '10.0.0', count: 2 }, { version: 'Unknown', count: 1 }] }));
    expect(screen.queryAllByRole('button')).toEqual([]);
    expect(screen.getByText('10.0.0')).toBeTruthy();
  });

  it('shows - for a title without a version', () => {
    expect(cell('versions', row({ versions: [] })).container.textContent).toBe('-');
  });

  it('draws status line output under the badge and nothing for null', () => {
    const r = row();
    cell('policyStatus', r, cols([() => <span data-testid="extra">extra</span>, () => null]));
    const wrap = screen.getByTestId(`software-title-status-${titleRowId(r)}`);
    expect(wrap.children).toHaveLength(2);
    expect(screen.getByTestId('extra')).toBeTruthy();
  });

  it('an allowed title that is required too says so', () => {
    for (const [allowedRequired, text] of [[true, 'Allowed, required'], [false, 'Allowed'], [undefined, 'Allowed']] as const) {
      const view = cell('policyStatus', row({ allowedRequired }));
      expect(view.container.textContent).toBe(text);
      view.unmount();
    }
  });

  it('marks a title that users installed for themselves, with the number of devices', () => {
    const none = cell('name', row({ perUserDeviceCount: 0 }));
    expect(none.container.textContent).toBe('Chrome');
    none.unmount();
    for (const [count, text] of [[1, 'Per-user on 1 device'], [1200, 'Per-user on 1,200 devices']] as const) {
      const r = row({ perUserDeviceCount: count });
      const view = cell('name', r);
      expect(screen.getByTestId(`software-title-per-user-${titleRowId(r)}`).textContent).toBe(text);
      expect(screen.getByRole('button').textContent).toBe('Chrome');
      view.unmount();
    }
  });

  it('marks a Store app', () => {
    const r = row({ name: 'Microsoft.Paint', storeApp: true });
    cell('name', r);
    expect(screen.getByTestId(`software-title-store-app-${titleRowId(r)}`).textContent).toBe('Store app');
  });

  it('falls back to No Policy for an unknown status', () => {
    cell('policyStatus', row({ policyStatus: 'weird' as never }));
    expect(screen.getByText('No Policy')).toBeTruthy();
  });

  it('sorts only on name, vendor, deviceCount and lastSeen', () => {
    expect(cols().filter((c) => c.sortKey).map((c) => c.id)).toEqual(['name', 'vendor', 'deviceCount', 'lastSeen']);
  });

  it('hides firstSeen and lastSeen by default', () => {
    const c = cols();
    expect(c.find((x) => x.id === 'firstSeen')!.defaultVisible).toBe(false);
    expect(c.find((x) => x.id === 'lastSeen')!.defaultVisible).toBe(false);
  });

  it('shows - for a null firstSeen', () => {
    const a = cell('firstSeen', row({ firstSeen: null }));
    expect(a.container.textContent).toBe('-');
  });
});
