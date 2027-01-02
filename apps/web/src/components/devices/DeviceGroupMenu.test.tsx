/**
 * The Devices list Groups menu (#13184 W3b, contract C11): device groups in
 * "Created by me" and "All", chosen by reference, the per-browser default, the
 * legacy saved filters the conversion left, and Edit rule.
 */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { DeviceGroupMenu } from './DeviceGroupMenu';
import { useDeviceGroupMenuState } from './useDeviceGroupMenuState';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { i18n } from '@/lib/i18n';
import { showToast } from '../shared/Toast';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...await importOriginal<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const mockFetch = vi.mocked(fetchWithAuth);
const DEFAULT_KEY = 'breeze.devices.defaultView';
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: String(status), json: async () => body }) as Response;

const windowsRule: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };
const evaluated = { state: 'current', evaluatedAt: '2026-12-01T10:00:00Z', failedOrgs: 0 };
const mine = { id: 'g-mine', orgId: 'org-1', ownerScope: 'organization', name: 'My Windows desktops', type: 'dynamic', filterConditions: windowsRule, evaluation: evaluated, createdByMe: true, deviceCount: 3 };
const theirs = { id: 'g-theirs', orgId: 'org-1', ownerScope: 'organization', name: 'Front desk', type: 'static', filterConditions: null, evaluation: { state: 'current', evaluatedAt: null, failedOrgs: 0 }, createdByMe: false, deviceCount: 2 };
const partner = { id: 'g-partner', orgId: null, partnerId: 'p-1', ownerScope: 'partner', name: 'Every server', type: 'dynamic', filterConditions: windowsRule, evaluation: evaluated, createdByMe: false, deviceCount: 9 };
const redacted = { id: 'g-redacted', orgId: null, partnerId: 'p-1', ownerScope: 'partner', name: 'Partner set', type: 'dynamic', filterConditions: null, evaluation: null, description: null, createdByMe: false, deviceCount: 1 };
const legacy = { id: 'f-legacy', orgId: 'org-1', name: 'Old laptops', conditions: windowsRule, converted: false };
const convertedFilter = { id: 'g-mine', orgId: 'org-1', name: 'My Windows desktops', conditions: windowsRule, converted: true };

let groups: unknown[] = [];
let filtersResponse: Response = response({ data: [] });

function serve() {
  mockFetch.mockImplementation(async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST' && path.endsWith('/evaluate')) return response({ data: { evaluation: { state: 'pending', evaluatedAt: null, failedOrgs: 0 } } }, 202);
    if (path.startsWith('/device-groups')) return response({ data: groups, total: groups.length });
    if (path === '/filters') return filtersResponse;
    return response({ data: [] });
  });
}

function groupRef(id: string): FilterConditionGroup {
  return { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: id }] };
}

async function openMenu(value: FilterConditionGroup | null = null, onApply = vi.fn()) {
  render(<DeviceGroupMenu value={value} onApply={onApply} />);
  fireEvent.click(screen.getByTestId('device-group-menu-button'));
  await screen.findByTestId('device-group-menu');
  await waitFor(() => expect(screen.queryByTestId('device-group-menu-loading')).not.toBeInTheDocument());
  return onApply;
}

const DEVICES_WRITE = [{ resource: 'devices', action: 'write' }];

function signInAsPartner({ permissions = DEVICES_WRITE }: { permissions?: unknown[] } = {}) {
  useAuthStore.setState({ user: { canManagePartnerWide: true, permissions } as never, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'p-1' }))}.x` } as never });
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  groups = [mine, theirs, partner];
  filtersResponse = response({ data: [] });
  serve();
  signInAsPartner();
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer One' } as never] });
});

describe('DeviceGroupMenu', () => {
  it('is a menu button labelled Groups', () => {
    render(<DeviceGroupMenu value={null} onApply={vi.fn()} />);
    expect(screen.getByTestId('device-group-menu-button')).toHaveAccessibleName(i18n.t('devices:deviceGroupMenu.trigger'));
  });

  it('lists every visible group once: the caller\'s own under Created by me, the rest under All', async () => {
    await openMenu();
    expect(mockFetch).toHaveBeenCalledWith('/device-groups?ownerScope=all');
    const own = screen.getByTestId('device-group-menu-section-mine');
    const all = screen.getByTestId('device-group-menu-section-all');
    expect(within(own).getByTestId('device-group-menu-item-g-mine')).toBeInTheDocument();
    expect(within(own).queryByTestId('device-group-menu-item-g-theirs')).not.toBeInTheDocument();
    expect(within(all).getByTestId('device-group-menu-item-g-theirs')).toBeInTheDocument();
    expect(within(all).getByTestId('device-group-menu-item-g-partner')).toBeInTheDocument();
    expect(within(all).queryByTestId('device-group-menu-item-g-mine')).not.toBeInTheDocument();
  });

  it('marks a partner group with the All orgs badge', async () => {
    await openMenu();
    expect(within(screen.getByTestId('device-group-menu-item-g-partner')).getByTestId('group-owner-badge-g-partner')).toBeInTheDocument();
    expect(within(screen.getByTestId('device-group-menu-item-g-mine')).queryByTestId('group-owner-badge-g-mine')).not.toBeInTheDocument();
  });

  it('hides the Created by me section when the caller created none of the groups', async () => {
    groups = [theirs, partner];
    await openMenu();
    expect(screen.queryByTestId('device-group-menu-section-mine')).not.toBeInTheDocument();
    expect(screen.getByTestId('device-group-menu-item-g-theirs')).toBeInTheDocument();
  });

  it('searches group names', async () => {
    await openMenu();
    fireEvent.change(screen.getByTestId('device-group-menu-search'), { target: { value: 'front' } });
    expect(screen.getByTestId('device-group-menu-item-g-theirs')).toBeInTheDocument();
    expect(screen.queryByTestId('device-group-menu-item-g-mine')).not.toBeInTheDocument();
    expect(screen.queryByTestId('device-group-menu-item-g-partner')).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('device-group-menu-search'), { target: { value: 'no such group' } });
    expect(screen.getByTestId('device-group-menu-no-matches')).toBeInTheDocument();
  });

  it('filters the list by reference when a group is chosen, and does not copy its rule', async () => {
    const onApply = await openMenu();
    fireEvent.click(screen.getByTestId('device-group-menu-apply-g-mine'));
    expect(onApply).toHaveBeenCalledWith(groupRef('g-mine'));
    expect(onApply).not.toHaveBeenCalledWith(windowsRule);
  });

  it('shows the chosen group by name with its evaluated time and Refresh', async () => {
    await openMenu(groupRef('g-mine'));
    expect(screen.getByTestId('device-group-menu-button')).toHaveTextContent('My Windows desktops');
    const active = screen.getByTestId('device-group-menu-active');
    expect(within(active).getByTestId('group-evaluation-g-mine')).toBeInTheDocument();
    fireEvent.click(within(active).getByTestId('group-refresh-g-mine'));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/device-groups/g-mine/evaluate', expect.objectContaining({ method: 'POST' })));
  });

  it('offers no Refresh for a group with no rule', async () => {
    await openMenu(groupRef('g-theirs'));
    expect(screen.getByTestId('device-group-menu-active')).toBeInTheDocument();
    expect(screen.queryByTestId('group-refresh-g-theirs')).not.toBeInTheDocument();
  });

  it('offers no Refresh on a partner group to a caller who cannot write partner groups', async () => {
    useAuthStore.setState({ user: { canManagePartnerWide: false, permissions: DEVICES_WRITE } as never });
    await openMenu(groupRef('g-partner'));
    expect(within(screen.getByTestId('device-group-menu-active')).getByTestId('group-evaluation-g-partner')).toBeInTheDocument();
    expect(screen.queryByTestId('group-refresh-g-partner')).not.toBeInTheDocument();
  });

  it('lists a redacted partner group by name, with no Edit rule', async () => {
    groups = [mine, redacted];
    await openMenu();
    expect(screen.getByTestId('device-group-menu-item-g-redacted')).toBeInTheDocument();
    expect(screen.queryByTestId('device-group-menu-edit-rule-g-redacted')).not.toBeInTheDocument();
    expect(screen.getByTestId('device-group-menu-edit-rule-g-mine')).toBeInTheDocument();
  });

  it('Edit rule applies the group\'s rule as the list filter', async () => {
    const onApply = await openMenu();
    fireEvent.click(screen.getByTestId('device-group-menu-edit-rule-g-mine'));
    expect(onApply).toHaveBeenCalledWith(windowsRule, { stored: true });
  });

  it('offers no Edit rule on a static group', async () => {
    await openMenu();
    expect(screen.queryByTestId('device-group-menu-edit-rule-g-theirs')).not.toBeInTheDocument();
  });

  describe('default group', () => {
    it('stores the starred group id under the existing key', async () => {
      await openMenu();
      fireEvent.click(screen.getByTestId('device-group-menu-default-g-theirs'));
      expect(window.localStorage.getItem(DEFAULT_KEY)).toBe('g-theirs');
      expect(screen.getByTestId('device-group-menu-default-g-theirs')).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(screen.getByTestId('device-group-menu-default-g-theirs'));
      expect(window.localStorage.getItem(DEFAULT_KEY)).toBeNull();
    });

    it('applies the stored group by reference once, when no filter is active', async () => {
      window.localStorage.setItem(DEFAULT_KEY, 'g-theirs');
      const onApply = vi.fn();
      const { rerender } = render(<DeviceGroupMenu value={null} onApply={onApply} />);
      await waitFor(() => expect(onApply).toHaveBeenCalledWith(groupRef('g-theirs')));
      // The toolbar hands the menu a new callback on every render. The user
      // then picks a filter and clears it: the default must not come back.
      const later = vi.fn();
      rerender(<DeviceGroupMenu value={groupRef('g-theirs')} onApply={later} />);
      rerender(<DeviceGroupMenu value={windowsRule} onApply={later} />);
      rerender(<DeviceGroupMenu value={null} onApply={later} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onApply).toHaveBeenCalledTimes(1);
      expect(later).not.toHaveBeenCalled();
    });

    it('never replaces a filter that is already active', async () => {
      window.localStorage.setItem(DEFAULT_KEY, 'g-theirs');
      const onApply = vi.fn();
      render(<DeviceGroupMenu value={windowsRule} onApply={onApply} />);
      fireEvent.click(screen.getByTestId('device-group-menu-button'));
      // The groups have loaded (so the default was considered) before the check.
      await screen.findByTestId('device-group-menu-item-g-theirs');
      expect(onApply).not.toHaveBeenCalled();
    });

    it('does not take the place of a link filter that cannot be read, nor come back once it is cleared', async () => {
      window.localStorage.setItem(DEFAULT_KEY, 'g-theirs');
      const onApply = vi.fn();
      const { rerender } = render(<DeviceGroupMenu value={null} unreadable onApply={onApply} />);
      fireEvent.click(screen.getByTestId('device-group-menu-button'));
      await screen.findByTestId('device-group-menu-item-g-theirs');
      expect(onApply).not.toHaveBeenCalled();
      rerender(<DeviceGroupMenu value={null} onApply={onApply} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onApply).not.toHaveBeenCalled();
    });

    it('ignores a stored id that is not a visible group, and leaves it in place', async () => {
      window.localStorage.setItem(DEFAULT_KEY, 'f-legacy');
      filtersResponse = response({ data: [legacy] });
      const onApply = vi.fn();
      render(<DeviceGroupMenu value={null} onApply={onApply} />);
      fireEvent.click(screen.getByTestId('device-group-menu-button'));
      await screen.findByTestId('device-group-menu-item-g-theirs');
      await screen.findByTestId('device-group-menu-saved-filter-f-legacy');
      expect(onApply).not.toHaveBeenCalled();
      expect(window.localStorage.getItem(DEFAULT_KEY)).toBe('f-legacy');
    });
  });

  describe('legacy saved filters', () => {
    it('lists the saved filters that were not converted and applies their conditions', async () => {
      filtersResponse = response({ data: [legacy, convertedFilter] });
      const onApply = await openMenu();
      const section = await screen.findByTestId('device-group-menu-section-saved-filters');
      expect(within(section).getByTestId('device-group-menu-saved-filter-f-legacy')).toBeInTheDocument();
      expect(within(section).queryByTestId('device-group-menu-saved-filter-g-mine')).not.toBeInTheDocument();
      fireEvent.click(within(section).getByTestId('device-group-menu-saved-filter-f-legacy'));
      expect(onApply).toHaveBeenCalledWith(windowsRule, { stored: true });
    });

    it('is hidden when every saved filter was converted', async () => {
      filtersResponse = response({ data: [convertedFilter] });
      await openMenu();
      expect(screen.queryByTestId('device-group-menu-section-saved-filters')).not.toBeInTheDocument();
    });

    it.each([403, 404])('is hidden, with no toast, when /filters answers %s', async (status) => {
      filtersResponse = response({ error: 'gone' }, status);
      await openMenu();
      await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/filters'));
      expect(screen.queryByTestId('device-group-menu-section-saved-filters')).not.toBeInTheDocument();
      expect(showToast).not.toHaveBeenCalled();
    });

    it('offers no create, rename or delete for saved filters', async () => {
      filtersResponse = response({ data: [legacy] });
      await openMenu();
      await screen.findByTestId('device-group-menu-section-saved-filters');
      const writes = mockFetch.mock.calls.filter(([url, init]) => String(url).startsWith('/filters') && init?.method && init.method !== 'GET');
      expect(writes).toHaveLength(0);
      expect(within(screen.getByTestId('device-group-menu-section-saved-filters')).getAllByRole('button')).toHaveLength(1);
    });
  });

  it('re-reads the groups when the organization switcher changes, with no old group to pick while they load', async () => {
    const otherOrgGroup = { ...mine, id: 'g-org2', orgId: 'org-2', name: 'Org two laptops' };
    let releaseOrgTwo: (() => void) | null = null;
    mockFetch.mockImplementation(async (url) => {
      const path = String(url);
      if (path.startsWith('/device-groups')) {
        if (useOrgStore.getState().currentOrgId !== 'org-2') return response({ data: groups, total: groups.length });
        await new Promise<void>((resolve) => { releaseOrgTwo = resolve; });
        return response({ data: [otherOrgGroup], total: 1 });
      }
      return response({ data: [] });
    });
    await openMenu();
    expect(screen.getByTestId('device-group-menu-item-g-mine')).toBeInTheDocument();
    const groupReads = () => mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/device-groups')).length;
    const readsBefore = groupReads();

    act(() => {
      useOrgStore.setState({ currentOrgId: 'org-2', organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer One' } as never, { id: 'org-2', partnerId: 'p-1', name: 'Customer Two' } as never] });
    });
    await waitFor(() => expect(groupReads()).toBe(readsBefore + 1));
    expect(screen.queryByTestId('device-group-menu-item-g-mine')).not.toBeInTheDocument();
    expect(screen.getByTestId('device-group-menu-loading')).toBeInTheDocument();

    act(() => releaseOrgTwo!());
    expect(await screen.findByTestId('device-group-menu-item-g-org2')).toBeInTheDocument();
    expect(screen.queryByTestId('device-group-menu-item-g-mine')).not.toBeInTheDocument();
  });

  describe('a caller without devices.write', () => {
    it('is offered no Save as group and no Refresh, which the server would refuse', async () => {
      signInAsPartner({ permissions: [{ resource: 'devices', action: 'read' }] });
      render(<DeviceGroupMenu value={groupRef('g-mine')} onApply={vi.fn()} onSaveAsGroup={vi.fn()} />);
      fireEvent.click(screen.getByTestId('device-group-menu-button'));
      expect(await screen.findByTestId('group-evaluation-g-mine')).toBeInTheDocument();
      expect(screen.queryByTestId('group-refresh-g-mine')).not.toBeInTheDocument();
      expect(screen.queryByTestId('device-group-menu-save-as-group')).not.toBeInTheDocument();
      expect(screen.getByTestId('device-group-menu-manage')).toBeInTheDocument();
    });

    it('is offered Save as group with devices.write', async () => {
      render(<DeviceGroupMenu value={windowsRule} onApply={vi.fn()} onSaveAsGroup={vi.fn()} />);
      fireEvent.click(screen.getByTestId('device-group-menu-button'));
      expect(await screen.findByTestId('device-group-menu-save-as-group')).toBeEnabled();
    });
  });

  it('says the groups could not be loaded and retries', async () => {
    mockFetch.mockImplementation(async (url) => (String(url).startsWith('/device-groups') ? response({ error: 'down' }, 500) : response({ data: [] })));
    await openMenu();
    expect(screen.getByTestId('device-group-menu-error')).toBeInTheDocument();
    serve();
    fireEvent.click(screen.getByTestId('device-group-menu-retry'));
    expect(await screen.findByTestId('device-group-menu-item-g-mine')).toBeInTheDocument();
  });
});

describe('on a page with a filter wider than its devices (Alerts, #14888)', () => {
  function Host({ usesDefaultGroup, onApply }: { usesDefaultGroup?: boolean; onApply: () => void }) {
    const state = useDeviceGroupMenuState({ value: windowsRule, onApply, usesDefaultGroup });
    return (
      <DeviceGroupMenu value={windowsRule} onApply={onApply} state={state} onSaveAsGroup={vi.fn()}
        saveAsGroupText={{ label: 'Save these devices', title: 'Leaves the rest out' }} />
    );
  }

  it.each([[undefined, 1], [false, 0]] as const)('usesDefaultGroup %s: the default is offered %i time(s)', async (usesDefaultGroup, times) => {
    render(<Host usesDefaultGroup={usesDefaultGroup} onApply={vi.fn()} />);
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    await screen.findByTestId('device-group-menu-apply-g-mine');
    expect(screen.queryAllByTestId('device-group-menu-default-g-mine')).toHaveLength(times);
  });

  it('says what Save as group saves there', async () => {
    render(<Host onApply={vi.fn()} />);
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    const save = await screen.findByTestId('device-group-menu-save-as-group');
    expect(save).toHaveTextContent('Save these devices');
    expect(save).toHaveAttribute('title', 'Leaves the rest out');
  });
});

describe('on a page with a filter of its own (#15696)', () => {
  const siteRule = { label: 'Site: Main', filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: 's-1' }] } as FilterConditionGroup };
  const save = async () => {
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    return screen.findByTestId('device-group-menu-save-as-group');
  };

  it('offers Save as group for the page\'s filter alone', async () => {
    render(<DeviceGroupMenu value={null} pageRule={siteRule} onApply={vi.fn()} onSaveAsGroup={vi.fn()} />);
    expect(await save()).toBeEnabled();
  });

  it('says why a page\'s filter cannot be saved, not to build a filter first', async () => {
    render(<DeviceGroupMenu value={null} pageRule={{ label: 'Members', filter: null }} ruleBlockedReason="Members cannot be saved" onApply={vi.fn()} onSaveAsGroup={vi.fn()} />);
    const button = await save();
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'Members cannot be saved');
  });
});
