/**
 * Save as group and New group on the Devices list (#13184 W3b Task 2): both
 * open the shared group dialog in place, prefilled with the list's filter, and
 * name the list state a group cannot hold. After a save the list shows the new
 * group by reference.
 */
import '@/lib/i18n';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

  it('sort, columns and page size are still listed as not saved', async () => {
    window.history.replaceState(null, '', '/devices#class=agent&sort=cpu.desc');
    writeColumnVisibility(['hostname', 'status']);
    writePageSizePreference(50);
    renderToolbar({ listFilters: { search: '', vpn: 'any' }, deviceClass: 'agent' });
    await saveAsGroupFromMenu();
    expect(dialogProps.current!.notSaved).toEqual(
      ['vpn', 'sort', 'columns', 'pageSize'].map(notSavedLabel),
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

// A group can start work on its members, so it never holds more devices than the list showed (#15696).
describe('Save as group on a narrowed list', () => {
  const siteRule: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: 's-1' }] };
  const both: FilterConditionGroup = { operator: 'AND', conditions: [...siteRule.conditions, ...windowsRule.conditions] };
  const sitePage = { label: 'Site: Main', filter: siteRule };
  const lockedPage = { label: 'OneDrive reported', filter: null };
  const groupRef: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: 'g-x' }] };
  const reason = (key: string, vars?: Record<string, string>) => i18n.t(/* i18n-dynamic */ `devices:deviceGroupMenu.${key}`, vars);
  const saveButton = async () => {
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    return screen.findByTestId('device-group-menu-save-as-group');
  };
  const newGroup = () => {
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId('filter-add-new-group'));
  };

  it('the rule is the page\'s filter and the person\'s, page first, and nothing is named as not saved', async () => {
    renderToolbar({ pageRule: sitePage, presetChip: { label: sitePage.label } });
    await saveAsGroupFromMenu();
    expect(dialogProps.current).toMatchObject({ initialFilter: both, notSaved: [] });
  });

  it('keeps an "any of" filter of the person\'s one condition beside the page\'s', async () => {
    const either: FilterConditionGroup = { operator: 'OR', conditions: [...windowsRule.conditions, { field: 'osType', operator: 'equals', value: 'macos' }] };
    renderToolbar({ pageRule: sitePage, value: either });
    await saveAsGroupFromMenu();
    expect(dialogProps.current!.initialFilter).toEqual({ operator: 'AND', conditions: [...siteRule.conditions, either] });
  });

  it('is offered on a page with only its own filter', async () => {
    renderToolbar({ pageRule: sitePage, value: null });
    await saveAsGroupFromMenu();
    expect(dialogProps.current!.initialFilter).toEqual(siteRule);
  });

  it('New group starts with the same rule', async () => {
    renderToolbar({ pageRule: sitePage });
    newGroup();
    await screen.findByTestId('group-dialog-stub');
    expect(dialogProps.current!.initialFilter).toEqual(both);
  });

  it.each([['with', windowsRule], ['without', null]])('is off when the page\'s filter cannot be a rule, and names it (%s a filter of the person\'s)', async (_name, value) => {
    renderToolbar({ pageRule: lockedPage, value });
    const button = await saveButton();
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', reason('saveAsGroupPageFilter', { name: lockedPage.label }));
    expect(button.title).toContain(lockedPage.label);
  });

  it('is off while a search is typed, and says to remove it', async () => {
    renderToolbar({ pageRule: sitePage, listFilters: { search: 'w' } });
    const button = await saveButton();
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', reason('saveAsGroupSearch'));
  });

  it('a search of spaces narrows nothing and does not block', async () => {
    renderToolbar({ listFilters: { search: '  ' } });
    expect(await saveButton()).toBeEnabled();
  });

  it.each(['network', 'manual'] as const)('is off while the class is %s, and names it', async (deviceClass) => {
    renderToolbar({ deviceClass });
    const button = await saveButton();
    const name = i18n.t(/* i18n-dynamic */ `devices:deviceClassSegment.segments.${deviceClass}`);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', reason('saveAsGroupClass', { name }));
    expect(button.title).toContain(name);
  });

  it.each(['all', 'agent', undefined] as const)('the class %s does not block: a group holds agent devices only', async (deviceClass) => {
    renderToolbar({ deviceClass });
    await saveAsGroupFromMenu();
    expect(dialogProps.current).toMatchObject({ initialFilter: windowsRule, notSaved: [] });
  });

  it('says the first reason that applies: the page\'s filter, then the search, then the class, then the wait', async () => {
    const all = { pageRule: lockedPage, listFilters: { search: 'web' }, deviceClass: 'network' as const, rowsCurrent: false };
    const network = i18n.t('devices:deviceClassSegment.segments.network');
    for (const [props, title] of [
      [all, reason('saveAsGroupPageFilter', { name: lockedPage.label })],
      [{ ...all, pageRule: sitePage }, reason('saveAsGroupSearch')],
      [{ ...all, pageRule: sitePage, listFilters: { search: '' } }, reason('saveAsGroupClass', { name: network })],
      [{ ...all, pageRule: sitePage, listFilters: { search: '' }, deviceClass: 'agent' as const }, reason('waitForList')],
    ] as const) {
      cleanup();
      renderToolbar(props);
      expect(await saveButton()).toHaveAttribute('title', title);
    }
  });

  it.each([
    ['a search', { listFilters: { search: 'web' } }],
    ['another class', { deviceClass: 'manual' as const }],
    ['a page filter that cannot be a rule', { pageRule: lockedPage }],
    ['a group shown by reference', { pageRule: sitePage, value: groupRef }],
  ])('New group starts empty under %s', async (_name, props) => {
    renderToolbar(props);
    newGroup();
    await screen.findByTestId('group-dialog-stub');
    expect(dialogProps.current!.initialFilter ?? null).toBeNull();
  });

  it('the dialog says where a group reads a part of the rule differently from the list', async () => {
    const online: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] };
    renderToolbar({ pageRule: { label: 'Online', filter: online } });
    await saveAsGroupFromMenu();
    expect(dialogProps.current!.notSaved).toEqual([notSavedLabel('maintenance')]);
  });

  it('is off for a group shown by reference, also on a page with its own filter', async () => {
    renderToolbar({ pageRule: sitePage, value: groupRef });
    expect(await saveButton()).toBeDisabled();
  });

  it('is off while the link\'s filter cannot be read: the page\'s filter alone is wider', async () => {
    renderToolbar({ pageRule: sitePage, value: null, unreadable: true });
    const button = await saveButton();
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', reason('waitForList'));
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(screen.getByTestId('filter-add-new-group')).toBeDisabled();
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
    renderToolbar();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    const shortcut = screen.getByTestId('filter-add-new-group');
    expect(shortcut.tagName).toBe('BUTTON');
    fireEvent.click(shortcut);
    await screen.findByTestId('group-dialog-stub');
    expect(dialogProps.current).toMatchObject({ mode: 'create', initialFilter: windowsRule, notSaved: [] });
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
