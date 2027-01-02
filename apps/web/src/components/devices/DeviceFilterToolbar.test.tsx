import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { applyLocale } from '@/lib/i18n';
import { DeviceFilterToolbar } from './DeviceFilterToolbar';
import { PageFilterFieldsContext } from './pageFilterFields';
import { securityFilterField } from '../security/securityDeviceList';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(async () => ({
    ok: true,
    json: async () => ({ data: [] }),
  })),
  // New group needs devices.write (lib/permissions reads the user's grants).
  useAuthStore: (selector: (state: { user: { permissions: unknown[] } }) => unknown) =>
    selector({ user: { permissions: [{ resource: 'devices', action: 'write' }] } }),
}));

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign(
    (selector?: (state: { currentOrgId: string | null }) => unknown) => {
      const state = { currentOrgId: null };
      return selector ? selector(state) : state;
    },
    { getState: () => ({ currentOrgId: null }) },
  ),
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

vi.mock('./DeviceGroupMenu', () => ({
  DeviceGroupMenu: () => null,
}));
vi.mock('./useDeviceGroupMenuState', () => ({ useDeviceGroupMenuState: () => ({}) }));

describe('DeviceFilterToolbar — device search', () => {
  it('labels the quick search as device search and writes into listFilters.search', () => {
    const onListFiltersChange = vi.fn();

    render(
      <DeviceFilterToolbar
        value={null}
        onChange={vi.fn()}
        listFilters={{ search: '' }}
        onListFiltersChange={onListFiltersChange}
      />
    );

    const input = screen.getByLabelText('Search devices');
    expect(input).toHaveAttribute('placeholder', 'Search devices');

    fireEvent.change(input, { target: { value: 'Reception' } });

    expect(onListFiltersChange).toHaveBeenCalledWith({ search: 'Reception' });
  });

  // #14316: at 1024 px the fixed 224 px search left one clipped chip. Below xl the
  // search is narrower so the strip keeps three whole chips (measured in a browser).
  it('narrows the search box below xl so the quick chips keep room', () => {
    render(<DeviceFilterToolbar value={null} onChange={vi.fn()} listFilters={{ search: '' }} onListFiltersChange={vi.fn()} />);
    const searchBox = screen.getByTestId('device-filter-search').parentElement!;
    expect(searchBox).toHaveClass('sm:w-44', 'xl:w-56');
  });

  it('localizes the live quick-filter toolbar without changing canonical filters', async () => {
    await applyLocale('pt-BR');
    const onChange = vi.fn();

    render(
      <DeviceFilterToolbar
        value={null}
        onChange={onChange}
        listFilters={{ search: '' }}
        onListFiltersChange={vi.fn()}
      />
    );

    expect(screen.getByText('Servidores')).toBeInTheDocument();
    expect(screen.getByText('Precisa de patches')).toBeInTheDocument();
    expect(screen.getByText('Reinicialização necessária')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Servidores'));
    expect(onChange).toHaveBeenCalledWith({
      operator: 'AND',
      conditions: [{ field: 'deviceRole', operator: 'equals', value: 'server' }],
    });

    await applyLocale('en');
  });

  // The `groups` prop was accepted and discarded (`groups: _groups`) after the
  // chip-bar rewrite; this pins the toolbar → Chip → summarizeCondition path.
  it('resolves a groupId chip to the group name through the toolbar', () => {
    const groups = [{ id: '33333333-3333-3333-3333-333333333333', name: 'Domain Controllers', type: 'static' as const, deviceCount: 3 }];
    render(
      <DeviceFilterToolbar
        value={{ operator: 'AND', conditions: [{ field: 'groupId', operator: 'in', value: [groups[0].id] }] }}
        onChange={vi.fn()}
        listFilters={{ search: '' }}
        onListFiltersChange={vi.fn()}
        groups={groups}
      />
    );
    const chip = screen.getByTestId('filter-chip-groupId');
    expect(chip.textContent).toContain('Domain Controllers');
    expect(chip.textContent).not.toContain('33333333');
  });
});

// #9037: when the quick-chip strip overflows, a fade alone is not a cue a
// user can act on. An explicit scroll button appears at the clipped edge.
describe('DeviceFilterToolbar — quick-chip overflow cue (#9037)', () => {
  const layout: Record<string, PropertyDescriptor | undefined> = {};
  const define = (name: string, descriptor: PropertyDescriptor) => {
    layout[name] = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name);
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, ...descriptor });
  };
  const restore = () => {
    for (const [name, descriptor] of Object.entries(layout)) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    }
  };

  it('shows a right-scroll button when chips are clipped on the right, and scrolls the strip on click', () => {
    let scrollLeft = 0;
    define('scrollWidth', { get: () => 900 });
    define('clientWidth', { get: () => 300 });
    define('scrollLeft', { get: () => scrollLeft, set: (v: number) => { scrollLeft = v; } });
    const scrollBy = vi.fn();
    define('scrollBy', { value: scrollBy, writable: true });
    try {
      render(
        <DeviceFilterToolbar value={null} onChange={vi.fn()} listFilters={{ search: '' }} onListFiltersChange={vi.fn()} />,
      );
      const right = screen.getByRole('button', { name: 'Scroll filters right' });
      expect(screen.queryByRole('button', { name: 'Scroll filters left' })).toBeNull();
      fireEvent.click(right);
      expect(scrollBy).toHaveBeenCalledTimes(1);
      expect((scrollBy.mock.calls[0][0] as { left: number }).left).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });

  it('shows no scroll buttons when every chip fits', () => {
    define('scrollWidth', { get: () => 300 });
    define('clientWidth', { get: () => 300 });
    try {
      render(
        <DeviceFilterToolbar value={null} onChange={vi.fn()} listFilters={{ search: '' }} onListFiltersChange={vi.fn()} />,
      );
      expect(screen.queryByRole('button', { name: /Scroll filters/ })).toBeNull();
    } finally {
      restore();
    }
  });
});

// "Add filter → New group…" opens the shared group dialog in place
// (#13184 W3b; DeviceFilterToolbar.saveAsGroup.test.tsx covers the dialog).
// An inline create modal once made empty static groups with no org owner
// (#9865); the shared dialog has the owner and org pickers.
describe('DeviceFilterToolbar — New group shortcut', () => {
  it('is an in-place action, not a link to another page', () => {
    render(
      <DeviceFilterToolbar
        value={null}
        onChange={vi.fn()}
        listFilters={{ search: '' }}
        onListFiltersChange={vi.fn()}
      />
    );

    fireEvent.click(screen.getByTestId('filter-more-button'));
    const shortcut = screen.getByTestId('filter-add-new-group');
    expect(shortcut.tagName).toBe('BUTTON');
    expect(shortcut).not.toHaveAttribute('href');
  });
});

describe('DeviceFilterToolbar — adding a filter field (#14049)', () => {
  const renderToolbar = (props: Partial<React.ComponentProps<typeof DeviceFilterToolbar>> = {}) => {
    const onChange = vi.fn();
    render(
      <DeviceFilterToolbar value={null} onChange={onChange} listFilters={{ search: '' }} onListFiltersChange={vi.fn()} {...props} />,
    );
    return onChange;
  };
  const pick = (key: string) => {
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId(`filter-add-field-${key}`));
  };

  it('opens the new field for a value and applies nothing until it has one', () => {
    const onChange = renderToolbar();
    pick('lastUser');
    expect(onChange).not.toHaveBeenCalled();
    // The editor is open on the new field.
    expect(screen.getByTestId('filter-chip-apply')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('dialog').querySelector('input[type="text"]')!, { target: { value: 'alice' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('filter-chip-apply'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toEqual({
      operator: 'AND',
      conditions: [expect.objectContaining({ field: 'lastUser', value: 'alice' })],
    });
  });

  it('a new field closed without a value is dropped, never applied', () => {
    const onChange = renderToolbar();
    pick('lastUser');
    fireEvent.click(screen.getByTestId('filter-chip-apply'));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByTestId('filter-chip-lastUser')).toBeNull();
  });

  it('a yes/no field is applied at Yes untouched (#13852)', () => {
    const firewall = securityFilterField('firewallEnabled', 'Firewall', 'boolean');
    const onChange = vi.fn();
    render(
      <PageFilterFieldsContext.Provider value={[firewall]}>
        <DeviceFilterToolbar value={null} onChange={onChange} listFilters={{ search: '' }} onListFiltersChange={vi.fn()} />
      </PageFilterFieldsContext.Provider>,
    );
    pick('securityStatus.firewallEnabled');
    expect(onChange).toHaveBeenCalledWith({
      operator: 'AND',
      conditions: [{ field: 'securityStatus.firewallEnabled', operator: 'equals', value: true }],
    });
  });

  it.each(['isNull', 'isNotNull'])('applies the value-less operator %s from Add filter (#14308)', (operator) => {
    const onChange = renderToolbar();
    pick('lastUser');
    fireEvent.change(screen.getByRole('dialog').querySelector('select')!, { target: { value: operator } });
    fireEvent.click(screen.getByTestId('filter-chip-apply'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toEqual({
      operator: 'AND',
      conditions: [expect.objectContaining({ field: 'lastUser', operator })],
    });
  });

  it('leaves out the fields the list names as hidden (an organization tab has no Organization field)', () => {
    renderToolbar({ hiddenFields: ['orgId'] });
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(screen.queryByTestId('filter-add-field-orgId')).toBeNull();
    expect(screen.getByTestId('filter-add-field-siteId')).toBeInTheDocument();
  });

  it('drops the standard quick chips whose field is hidden (a list pinned to Online, #14316)', () => {
    renderToolbar({ hiddenFields: ['status'] });
    expect(screen.queryByTestId('quick-add-online')).toBeNull();
    expect(screen.queryByTestId('quick-add-offline')).toBeNull();
    expect(screen.getByTestId('quick-add-servers')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(screen.queryByTestId('filter-add-field-status')).toBeNull();
  });

  it('leaves hidden fields out of the Advanced drawer field select too', () => {
    renderToolbar({
      hiddenFields: ['orgId'],
      value: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'srv' }] },
    });
    fireEvent.click(screen.getByTestId('filter-advanced-toggle'));
    fireEvent.click(screen.getByTestId('condition-field-button'));
    const values = [...document.querySelectorAll('[data-testid^="condition-field-"]')].map((o) => o.getAttribute('data-testid')!.slice('condition-field-'.length));
    expect(values).not.toContain('orgId');
    expect(values).toContain('siteId');
  });
});
