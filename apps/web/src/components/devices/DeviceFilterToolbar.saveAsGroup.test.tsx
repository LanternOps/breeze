/**
 * Save as group and New group on the Devices list (#13184 W3b Task 2): both
 * open the shared group dialog in place, prefilled with the list's filter, and
 * name the list state a group cannot hold. After a save the list shows the new
 * group by reference.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import type { FilterConditionGroup } from '@breeze/shared';
import { DeviceFilterToolbar } from './DeviceFilterToolbar';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { i18n } from '@/lib/i18n';
import { writeColumnVisibility } from './columnVisibility';
import { writePageSizePreference } from './pageSizePreference';
import type { DeviceGroupFormDialogProps } from './DeviceGroupFormDialog';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...await importOriginal<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

// The dialog is W3a's, with its own tests; here it shows what it was opened with.
const dialogProps = vi.hoisted(() => ({ current: null as DeviceGroupFormDialogProps | null }));
vi.mock('./DeviceGroupFormDialog', () => ({
  DeviceGroupFormDialog: (props: DeviceGroupFormDialogProps) => {
    dialogProps.current = props;
    return props.open ? (
      <div data-testid="group-dialog-stub">
        <button type="button" data-testid="group-dialog-stub-save" onClick={() => props.onSaved({ id: 'g-new', name: 'New', type: 'dynamic' })} />
        <button type="button" data-testid="group-dialog-stub-close" onClick={() => props.onClose()} />
      </div>
    ) : null;
  },
}));

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const windowsRule: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };

const notSavedLabel = (key: string) => i18n.t(/* i18n-dynamic */ `devices:deviceGroupMenu.notSaved.${key}`);

function renderToolbar(overrides: Partial<Parameters<typeof DeviceFilterToolbar>[0]> = {}) {
  const onChange = vi.fn();
  render(
    <DeviceFilterToolbar
      value={windowsRule}
      onChange={onChange}
      listFilters={{ search: '', vpn: 'all' }}
      onListFiltersChange={vi.fn()}
      {...overrides}
    />,
  );
  return { onChange };
}

async function saveAsGroupFromMenu() {
  fireEvent.click(screen.getByTestId('device-group-menu-button'));
  fireEvent.click(await screen.findByTestId('device-group-menu-save-as-group'));
  await screen.findByTestId('group-dialog-stub');
}

const DEVICES_WRITE = [{ resource: 'devices', action: 'write' }];

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { permissions: DEVICES_WRITE } as never });
  dialogProps.current = null;
  window.localStorage.clear();
  window.history.replaceState(null, '', '/devices');
  mockFetch.mockImplementation(async () => response({ data: [] }));
});

describe('Save as group', () => {
  it('names the page\'s own filter as not saved: the group would hold more devices than the list', async () => {
    renderToolbar({ presetChip: { label: 'Missing: Edge 131' } });
    await saveAsGroupFromMenu();
    expect(dialogProps.current!.notSaved).toEqual(['Missing: Edge 131']);
  });

  it('opens the group dialog in place with the list filter as its rule', async () => {
    renderToolbar();
    await saveAsGroupFromMenu();
    expect(dialogProps.current).toMatchObject({ open: true, mode: 'create', initialFilter: windowsRule });
    expect(window.location.pathname).toBe('/devices');
  });

  it('leaves the owner organization to the dialog when the list follows the switcher (the Devices page)', async () => {
    renderToolbar();
    await saveAsGroupFromMenu();
    expect(dialogProps.current!.ownerOrgId).toBeUndefined();
  });

  it('names nothing as not saved when the list has only a filter', async () => {
    renderToolbar();
    await saveAsGroupFromMenu();
    expect(dialogProps.current!.notSaved).toEqual([]);
  });

  it('names the search text, VPN filter, device class, sort, columns and page size a group cannot hold', async () => {
    window.history.replaceState(null, '', '/devices#deviceClass=agent&sort=cpu.desc');
    writeColumnVisibility(['hostname', 'status']);
    writePageSizePreference(50);
    renderToolbar({ listFilters: { search: 'web', vpn: 'any' }, deviceClass: 'agent' });
    await saveAsGroupFromMenu();
    expect(dialogProps.current!.notSaved).toEqual(
      ['search', 'vpn', 'deviceClass', 'sort', 'columns', 'pageSize'].map(notSavedLabel),
    );
  });

  it('is unavailable, with the reason, until the list has a filter', async () => {
    renderToolbar({ value: null });
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    const button = await screen.findByTestId('device-group-menu-save-as-group');
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', i18n.t('devices:deviceGroupMenu.buildFilterFirst'));
  });

  it('is unavailable, with the reason, while the list shows a group by reference', async () => {
    renderToolbar({ value: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: 'g-x' }] } });
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    const button = await screen.findByTestId('device-group-menu-save-as-group');
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', i18n.t('devices:deviceGroupMenu.listShowsGroup'));
  });

  it('is available for a filter that names a group among other conditions', async () => {
    renderToolbar({ value: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: 'g-x' }, { field: 'osType', operator: 'equals', value: 'windows' }] } });
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    expect(await screen.findByTestId('device-group-menu-save-as-group')).toBeEnabled();
  });

  it('shows the new group by reference after the save, and re-reads the groups', async () => {
    const { onChange } = renderToolbar();
    await saveAsGroupFromMenu();
    const groupReads = mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/device-groups')).length;
    fireEvent.click(screen.getByTestId('group-dialog-stub-save'));
    expect(onChange).toHaveBeenCalledWith({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: 'g-new' }] });
    expect(screen.queryByTestId('group-dialog-stub')).not.toBeInTheDocument();
    await waitFor(() => expect(mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/device-groups')).length).toBeGreaterThan(groupReads));
  });

  it('names the new group on its chip right after the save (#13568)', async () => {
    function Stateful() {
      const [value, setValue] = useState<FilterConditionGroup | null>(windowsRule);
      return <DeviceFilterToolbar value={value} onChange={setValue} listFilters={{ search: '', vpn: 'all' }} onListFiltersChange={vi.fn()} groups={[]} />;
    }
    render(<Stateful />);
    await saveAsGroupFromMenu();
    fireEvent.click(screen.getByTestId('group-dialog-stub-save'));
    const chip = await screen.findByTestId('filter-chip-groupId');
    expect(chip).toHaveTextContent('New');
    expect(chip).not.toHaveTextContent('g-new');
  });

  it('leaves the list as it was when the dialog is closed without saving', async () => {
    const { onChange } = renderToolbar();
    await saveAsGroupFromMenu();
    fireEvent.click(screen.getByTestId('group-dialog-stub-close'));
    expect(screen.queryByTestId('group-dialog-stub')).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('Groups menu through the toolbar', () => {
  it('copies a group\'s rule into the list exactly as stored (Edit rule is not merged by the chip rules)', async () => {
    // Two `equals` on one field: the chip bar would merge them into one `in`,
    // which widens the rule. A copied rule must keep its meaning.
    const stored: FilterConditionGroup = {
      operator: 'AND',
      conditions: [
        { field: 'status', operator: 'equals', value: 'online' },
        { field: 'status', operator: 'equals', value: 'offline' },
      ],
    };
    mockFetch.mockImplementation(async (url) => String(url).startsWith('/device-groups')
      ? response({ data: [{ id: 'g-1', orgId: 'org-1', ownerScope: 'organization', name: 'Odd rule', type: 'dynamic', filterConditions: stored, evaluation: null, createdByMe: true }] })
      : response({ data: [] }));
    const { onChange } = renderToolbar({ value: null });
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    fireEvent.click(await screen.findByTestId('device-group-menu-edit-rule-g-1'));
    expect(onChange).toHaveBeenLastCalledWith(stored, { stored: true });
  });
});

describe('New group', () => {
  it('opens the same dialog from the Add filter picker, without leaving the page', async () => {
    renderToolbar({ listFilters: { search: 'web', vpn: 'all' } });
    fireEvent.click(screen.getByTestId('filter-more-button'));
    const shortcut = screen.getByTestId('filter-add-new-group');
    expect(shortcut.tagName).toBe('BUTTON');
    fireEvent.click(shortcut);
    await screen.findByTestId('group-dialog-stub');
    expect(dialogProps.current).toMatchObject({ mode: 'create', initialFilter: windowsRule, notSaved: [notSavedLabel('search')] });
    expect(window.location.pathname).toBe('/devices');
  });

  it('opens an empty create dialog while the list shows a group by reference, not a rule of "in that group"', async () => {
    renderToolbar({ value: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: 'g-x' }] } });
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId('filter-add-new-group'));
    await screen.findByTestId('group-dialog-stub');
    expect(dialogProps.current!.initialFilter ?? null).toBeNull();
  });

  it('is not offered to a caller without devices.write, nor is Save as group', async () => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'read' }] } as never });
    renderToolbar();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(screen.queryByTestId('filter-add-new-group')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    await screen.findByTestId('device-group-menu');
    expect(screen.queryByTestId('device-group-menu-save-as-group')).not.toBeInTheDocument();
  });

  it('opens an empty create dialog when no filter is active', async () => {
    renderToolbar({ value: null });
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId('filter-add-new-group'));
    await screen.findByTestId('group-dialog-stub');
    expect(dialogProps.current!.initialFilter ?? null).toBeNull();
  });
});
