/**
 * Changing an opened group's rule (#13184 W3b Task 4, spec §4.2): after Edit
 * rule, a changed filter offers "Save as new group" and, to a caller who may
 * write the group, "Update group" behind a confirmation, because the group may
 * be the target of other features.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { DeviceGroupMenu, type DeviceGroupMenuProps } from './DeviceGroupMenu';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { i18n } from '@/lib/i18n';
import { showToast } from '../shared/Toast';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...await importOriginal<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: String(status), json: async () => body }) as Response;
const evaluated = { state: 'current', evaluatedAt: '2026-12-01T10:00:00Z', failedOrgs: 0 };
const windowsRule: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };
const changedRule: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }, { field: 'status', operator: 'equals', value: 'online' }],
};
const legacyRule: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'macos' }] };
const LOADED_AT = '2026-12-01T09:00:00.123Z';
const orgGroup = { id: 'g-org', orgId: 'org-1', ownerScope: 'organization', name: 'Windows desktops', type: 'dynamic', filterConditions: windowsRule, evaluation: evaluated, createdByMe: true, updatedAt: LOADED_AT };
const partnerGroup = { id: 'g-partner', orgId: null, partnerId: 'p-1', ownerScope: 'partner', name: 'Every Windows desktop', type: 'dynamic', filterConditions: windowsRule, evaluation: evaluated, createdByMe: false };

let groups: unknown[] = [];
let patchResponse: Response = response({ data: { ...orgGroup, filterConditions: changedRule } });
// The single-group re-read the Update group confirmation makes.
let rereadResponse: Response = response({ data: orgGroup });
const onApply = vi.fn();
const onSaveAsGroup = vi.fn();

function Harness({ pageRule }: { pageRule?: DeviceGroupMenuProps['pageRule'] } = {}) {
  const [value, setValue] = useState<FilterConditionGroup | null>(null);
  return (
    <>
      <DeviceGroupMenu
        value={value}
        onApply={(next) => {
          onApply(next);
          setValue(next);
        }}
        onSaveAsGroup={onSaveAsGroup}
        pageRule={pageRule}
      />
      <button type="button" data-testid="harness-change-rule" onClick={() => setValue(changedRule)} />
      <button type="button" data-testid="harness-other-rule" onClick={() => setValue(legacyRule)} />
    </>
  );
}

function signIn({ partnerWide = true, canWriteDevices = true }: { partnerWide?: boolean; canWriteDevices?: boolean } = {}) {
  const permissions = canWriteDevices ? [{ resource: 'devices', action: 'write' }] : [{ resource: 'devices', action: 'read' }];
  useAuthStore.setState({ user: { canManagePartnerWide: partnerWide, permissions } as never, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'p-1' }))}.x` } as never });
}

async function editRuleThenChange(groupId: string, change = true) {
  render(<Harness />);
  fireEvent.click(screen.getByTestId('device-group-menu-button'));
  fireEvent.click(await screen.findByTestId(`device-group-menu-edit-rule-${groupId}`));
  expect(onApply).toHaveBeenLastCalledWith(windowsRule);
  if (change) fireEvent.click(screen.getByTestId('harness-change-rule'));
  fireEvent.click(screen.getByTestId('device-group-menu-button'));
  await screen.findByTestId('device-group-menu');
}

const writes = () => mockFetch.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');

/** Opens the Update group confirmation and waits for its re-read of the group. */
async function openUpdateConfirm() {
  fireEvent.click(screen.getByTestId('device-group-menu-update-group'));
  const dialog = await screen.findByTestId('update-group-confirm');
  await waitFor(() => expect(screen.getByTestId('update-group-confirm-button')).toBeEnabled());
  return dialog;
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  groups = [orgGroup, partnerGroup];
  patchResponse = response({ data: { ...orgGroup, filterConditions: changedRule } });
  rereadResponse = response({ data: orgGroup });
  mockFetch.mockImplementation(async (url, init) => {
    const path = String(url);
    if (init?.method === 'PATCH') return patchResponse;
    if (path === '/device-groups/g-org' && !init?.method) return rereadResponse;
    if (path.startsWith('/device-groups')) return response({ data: groups, total: groups.length });
    if (path === '/filters') return response({ data: [{ id: 'f-legacy', name: 'Old laptops', conditions: legacyRule, converted: false }] });
    return response({ data: [] });
  });
  signIn();
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer One' } as never] });
});

describe('changing an opened group\'s rule', () => {
  it('names the group whose rule is being edited, with nothing to save while the rule is unchanged', async () => {
    await editRuleThenChange('g-org', false);
    expect(screen.getByTestId('device-group-menu-editing')).toHaveTextContent(i18n.t('devices:deviceGroupMenu.editingRule', { name: 'Windows desktops' }));
    expect(screen.queryByTestId('device-group-menu-save-as-new-group')).not.toBeInTheDocument();
    expect(screen.queryByTestId('device-group-menu-update-group')).not.toBeInTheDocument();
  });

  it('offers Save as new group, which opens the group dialog with no confirmation', async () => {
    await editRuleThenChange('g-org');
    fireEvent.click(screen.getByTestId('device-group-menu-save-as-new-group'));
    expect(onSaveAsGroup).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('update-group-confirm')).not.toBeInTheDocument();
    expect(writes()).toHaveLength(0);
  });

  it('asks before Update group, saying the rule applies everywhere the group is used', async () => {
    await editRuleThenChange('g-org');
    expect(await openUpdateConfirm()).toHaveTextContent(i18n.t('devices:deviceGroupMenu.updateConfirmMessage'));
    expect(writes()).toHaveLength(0);
  });

  it('drops the Update group confirmation when the list\'s filter changes under it', async () => {
    await editRuleThenChange('g-org');
    await openUpdateConfirm();
    fireEvent.click(screen.getByTestId('harness-other-rule'));
    await waitFor(() => expect(screen.queryByTestId('update-group-confirm')).not.toBeInTheDocument());
    expect(writes()).toHaveLength(0);
  });

  describe('a rule changed by someone else since Edit rule', () => {
    it('re-reads the group and warns that updating replaces the other change', async () => {
      rereadResponse = response({ data: { ...orgGroup, filterConditions: legacyRule } });
      await editRuleThenChange('g-org');
      const dialog = await openUpdateConfirm();
      expect(mockFetch).toHaveBeenCalledWith('/device-groups/g-org');
      expect(screen.getByTestId('update-group-confirm-stale')).toHaveTextContent(i18n.t('devices:deviceGroupMenu.updateConfirmStale'));
      expect(dialog).toHaveTextContent(i18n.t('devices:deviceGroupMenu.updateConfirmMessage'));
      expect(screen.getByTestId('update-group-confirm-button')).toHaveTextContent(i18n.t('devices:deviceGroupMenu.updateConfirm'));
    });

    it('gives no warning when the stored rule is the one Edit rule loaded', async () => {
      // Same rule, keys in another order, as a jsonb column returns it.
      rereadResponse = response({ data: { ...orgGroup, filterConditions: { conditions: [{ value: 'windows', operator: 'equals', field: 'osType' }], operator: 'AND' } } });
      await editRuleThenChange('g-org');
      await openUpdateConfirm();
      expect(mockFetch).toHaveBeenCalledWith('/device-groups/g-org');
      expect(screen.queryByTestId('update-group-confirm-stale')).not.toBeInTheDocument();
    });

    it('shows the normal confirmation, and still updates, when the re-read fails', async () => {
      rereadResponse = response({ error: 'Internal error' }, 500);
      await editRuleThenChange('g-org');
      const dialog = await openUpdateConfirm();
      expect(dialog).toHaveTextContent(i18n.t('devices:deviceGroupMenu.updateConfirmMessage'));
      expect(screen.queryByTestId('update-group-confirm-stale')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('update-group-confirm-button'));
      await waitFor(() => expect(writes()).toHaveLength(1));
    });

    it('closes the confirmation and says the group was not found when it was deleted', async () => {
      rereadResponse = response({ error: 'Group not found' }, 404);
      await editRuleThenChange('g-org');
      fireEvent.click(screen.getByTestId('device-group-menu-update-group'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Group not found' })));
      await waitFor(() => expect(screen.queryByTestId('update-group-confirm')).not.toBeInTheDocument());
      expect(writes()).toHaveLength(0);
    });
  });

  it('updates the group\'s rule on confirm and shows the group by reference', async () => {
    await editRuleThenChange('g-org');
    await openUpdateConfirm();
    fireEvent.click(screen.getByTestId('update-group-confirm-button'));
    await waitFor(() => expect(writes()).toHaveLength(1));
    const [url, init] = writes()[0]!;
    expect(url).toBe('/device-groups/g-org');
    expect(init!.method).toBe('PATCH');
    expect(JSON.parse(String(init!.body))).toEqual({ filterConditions: changedRule, expectedUpdatedAt: LOADED_AT });
    await waitFor(() => expect(onApply).toHaveBeenLastCalledWith({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: 'g-org' }] }));
    expect(screen.queryByTestId('update-group-confirm')).not.toBeInTheDocument();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  describe('the update precondition (#13450)', () => {
    const patches = () => writes().filter(([, init]) => init?.method === 'PATCH');
    const rereads = () => mockFetch.mock.calls.filter(([url, init]) => url === '/device-groups/g-org' && !init?.method);

    it('sends the updatedAt of the group the confirmation read', async () => {
      rereadResponse = response({ data: { ...orgGroup, filterConditions: legacyRule, updatedAt: '2026-12-02T08:00:00.000Z' } });
      await editRuleThenChange('g-org');
      await openUpdateConfirm();
      fireEvent.click(screen.getByTestId('update-group-confirm-button'));
      await waitFor(() => expect(patches()).toHaveLength(1));
      expect(JSON.parse(String(patches()[0]![1]!.body))).toEqual({ filterConditions: changedRule, expectedUpdatedAt: '2026-12-02T08:00:00.000Z' });
    });

    it('sends the updatedAt Edit rule loaded when the re-read fails', async () => {
      rereadResponse = response({ error: 'Internal error' }, 500);
      await editRuleThenChange('g-org');
      await openUpdateConfirm();
      fireEvent.click(screen.getByTestId('update-group-confirm-button'));
      await waitFor(() => expect(patches()).toHaveLength(1));
      expect(JSON.parse(String(patches()[0]![1]!.body))).toEqual({ filterConditions: changedRule, expectedUpdatedAt: LOADED_AT });
    });

    it('on 409 GROUP_CHANGED keeps the filter, says nothing was saved, and offers a reload that re-reads the group', async () => {
      patchResponse = response({ error: 'This group was changed after you loaded it', code: 'GROUP_CHANGED' }, 409);
      await editRuleThenChange('g-org');
      await openUpdateConfirm();
      fireEvent.click(screen.getByTestId('update-group-confirm-button'));

      const conflict = await screen.findByTestId('update-group-confirm-conflict');
      expect(conflict).toHaveTextContent(i18n.t('devices:deviceGroupMenu.updateConflict'));
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
      expect(onApply).not.toHaveBeenCalledWith({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: 'g-org' }] });
      const button = screen.getByTestId('update-group-confirm-button');
      expect(button).toHaveTextContent(i18n.t('devices:deviceGroupMenu.reload'));

      // Someone else changed the rule; the reload shows it and the next update is sent against it.
      rereadResponse = response({ data: { ...orgGroup, filterConditions: legacyRule, updatedAt: '2026-12-03T07:00:00.000Z' } });
      patchResponse = response({ data: { ...orgGroup, filterConditions: changedRule } });
      const readsBefore = rereads().length;
      fireEvent.click(button);
      await waitFor(() => expect(rereads().length).toBe(readsBefore + 1));
      await screen.findByTestId('update-group-confirm-stale');
      expect(screen.queryByTestId('update-group-confirm-conflict')).not.toBeInTheDocument();
      await waitFor(() => expect(screen.getByTestId('update-group-confirm-button')).toHaveTextContent(i18n.t('devices:deviceGroupMenu.updateConfirm')));

      fireEvent.click(screen.getByTestId('update-group-confirm-button'));
      await waitFor(() => expect(patches()).toHaveLength(2));
      expect(JSON.parse(String(patches()[1]![1]!.body))).toEqual({ filterConditions: changedRule, expectedUpdatedAt: '2026-12-03T07:00:00.000Z' });
      await waitFor(() => expect(screen.queryByTestId('update-group-confirm')).not.toBeInTheDocument());
    });
  });

  it('keeps the refusal and Reload when the reload cannot read the group', async () => {
    patchResponse = response({ error: 'changed', code: 'GROUP_CHANGED' }, 409);
    await editRuleThenChange('g-org');
    await openUpdateConfirm();
    fireEvent.click(screen.getByTestId('update-group-confirm-button'));
    await screen.findByTestId('update-group-confirm-conflict');

    rereadResponse = response({ error: 'Internal error' }, 500);
    fireEvent.click(screen.getByTestId('update-group-confirm-button'));
    await waitFor(() => expect(screen.getByTestId('update-group-confirm-button')).toHaveTextContent(i18n.t('devices:deviceGroupMenu.reload')));
    expect(screen.getByTestId('update-group-confirm-conflict')).toBeInTheDocument();
    expect(writes().filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
  });

  it('can be closed while Reload reads the group, which changes nothing', async () => {
    patchResponse = response({ error: 'changed', code: 'GROUP_CHANGED' }, 409);
    await editRuleThenChange('g-org');
    await openUpdateConfirm();
    fireEvent.click(screen.getByTestId('update-group-confirm-button'));
    await screen.findByTestId('update-group-confirm-conflict');

    rereadResponse = new Promise<Response>(() => {}) as unknown as Response;
    fireEvent.click(screen.getByTestId('update-group-confirm-button'));
    await waitFor(() => expect(screen.getByTestId('update-group-confirm-button')).toHaveAttribute('aria-busy', 'true'));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common:actions.cancel') }));
    await waitFor(() => expect(screen.queryByTestId('update-group-confirm')).not.toBeInTheDocument());
  });

  it('stays open while the update is sent', async () => {
    patchResponse = new Promise<Response>(() => {}) as unknown as Response;
    await editRuleThenChange('g-org');
    await openUpdateConfirm();
    fireEvent.click(screen.getByTestId('update-group-confirm-button'));
    await waitFor(() => expect(screen.getByTestId('update-group-confirm-button')).toHaveAttribute('aria-busy', 'true'));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common:actions.cancel') }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.getByTestId('update-group-confirm')).toBeInTheDocument();
  });

  it('changes nothing when the confirmation is cancelled', async () => {
    await editRuleThenChange('g-org');
    await openUpdateConfirm();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common:actions.cancel') }));
    await waitFor(() => expect(screen.queryByTestId('update-group-confirm')).not.toBeInTheDocument());
    expect(writes()).toHaveLength(0);
    expect(onApply).toHaveBeenLastCalledWith(windowsRule);
  });

  it('keeps the changed filter and the dialog when the update is refused', async () => {
    patchResponse = response({ error: 'Invalid filter conditions' }, 400);
    await editRuleThenChange('g-org');
    await openUpdateConfirm();
    fireEvent.click(screen.getByTestId('update-group-confirm-button'));
    // The server's reason, not only the generic failure.
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Invalid filter conditions' })));
    expect(screen.getByTestId('update-group-confirm')).toBeInTheDocument();
    expect(onApply).not.toHaveBeenCalledWith({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: 'g-org' }] });
  });

  it('offers Update group only to a caller who may write the group', async () => {
    signIn({ partnerWide: false });
    await editRuleThenChange('g-partner');
    expect(screen.getByTestId('device-group-menu-save-as-new-group')).toBeInTheDocument();
    expect(screen.queryByTestId('device-group-menu-update-group')).not.toBeInTheDocument();
  });

  it('offers neither Update group nor Save as new group to a caller without devices.write', async () => {
    signIn({ canWriteDevices: false });
    await editRuleThenChange('g-org');
    expect(screen.getByTestId('device-group-menu-editing')).toBeInTheDocument();
    expect(screen.queryByTestId('device-group-menu-update-group')).not.toBeInTheDocument();
    expect(screen.queryByTestId('device-group-menu-save-as-new-group')).not.toBeInTheDocument();
  });

  it('stops naming the group once a saved filter replaces the rule, so Update group cannot write the saved filter into it', async () => {
    await editRuleThenChange('g-org');
    fireEvent.click(await screen.findByTestId('device-group-menu-saved-filter-f-legacy'));
    expect(onApply).toHaveBeenLastCalledWith(legacyRule);
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    await screen.findByTestId('device-group-menu');
    expect(screen.queryByTestId('device-group-menu-editing')).not.toBeInTheDocument();
    expect(screen.queryByTestId('device-group-menu-update-group')).not.toBeInTheDocument();
  });

  it('stops naming the group once the list shows a group by reference', async () => {
    await editRuleThenChange('g-org');
    fireEvent.click(screen.getByTestId('device-group-menu-apply-g-partner'));
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    await screen.findByTestId('device-group-menu');
    expect(screen.queryByTestId('device-group-menu-editing')).not.toBeInTheDocument();
  });
});

describe('on a page with a filter of its own (#15696)', () => {
  it('offers a new group, whose dialog shows the whole rule, and no update with the person\'s part alone', async () => {
    render(<Harness pageRule={{ label: 'Site: Main', filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: 's-1' }] } }} />);
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    fireEvent.click(await screen.findByTestId('device-group-menu-edit-rule-g-org'));
    fireEvent.click(screen.getByTestId('harness-change-rule'));
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    const editing = await screen.findByTestId('device-group-menu-editing');
    expect(screen.getByTestId('device-group-menu-save-as-new-group')).toBeInTheDocument();
    expect(screen.queryByTestId('device-group-menu-update-group')).not.toBeInTheDocument();
    expect(editing).toHaveTextContent(i18n.t('devices:deviceGroupMenu.updateGroupPageFilter', { name: 'Site: Main' }));
  });
});
