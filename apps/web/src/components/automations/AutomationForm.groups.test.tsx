import '@/lib/i18n';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AutomationForm from './AutomationForm';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const ORG = '11111111-1111-4111-8111-111111111111';

const groups = [
  { id: 'g-1', name: 'Front desk', type: 'static', filterFieldsUsed: [], deviceCount: 3 },
  { id: 'g-2', name: 'Windows servers', type: 'dynamic', filterFieldsUsed: ['osType'], deviceCount: 5 },
  { id: 'g-3', name: 'Named hosts', type: 'dynamic', filterFieldsUsed: ['hostname'], deviceCount: 1 },
];

function respond(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** The server's verdicts: the groups keyed on host name are skipped, every other one runs. */
const HOSTNAME_GROUPS = new Set(['g-3', 'p-2', 'g-new-hosts']);
function verdicts(init?: RequestInit) {
  const { groupIds } = JSON.parse(String(init?.body)) as { groupIds: string[] };
  return respond({
    data: groupIds.map((groupId) => ({
      groupId,
      execution: HOSTNAME_GROUPS.has(groupId)
        ? { source: 'refused', reason: 'refused_fields', fields: ['hostname'], causeGroupId: groupId, memberCount: 1 }
        : { source: 'members', memberCount: 1 },
    })),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/groups/execution-verdicts') return verdicts(init);
    if (url.startsWith('/device-groups')) return respond({ data: groups });
    return respond({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '' } });
  });
});

const advancedDefaults = { name: 'Tidy', targetConfig: { type: 'all' as const } };

describe('AutomationForm groups target mode (#8599)', () => {
  it('offers Device Groups for an org-owned automation, scoped to the owner org, and submits groupIds', async () => {
    const onSubmit = vi.fn();
    render(
      <AutomationForm
        onSubmit={onSubmit}
        ownerOrgId={ORG}
        defaultValues={{ ...advancedDefaults, ownerScope: 'organization' }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Device Groups/i }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Front desk/ }));

    expect(fetchMock.mock.calls.some(([url]) => url === `/device-groups?orgId=${ORG}`)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]![0].targetConfig).toEqual({ type: 'groups', groupIds: ['g-1'] });
  });

  it('flags dynamic groups and says what will happen to a chosen group the server would skip', async () => {
    render(<AutomationForm ownerOrgId={ORG} defaultValues={{ ...advancedDefaults, ownerScope: 'organization' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Device Groups/i }));

    fireEvent.click(await screen.findByRole('checkbox', { name: /Named hosts/ }));
    expect((await screen.findByTestId('group-execution-notice-g-3')).textContent).toContain('Hostname');
    expect(screen.getByTestId('group-dynamic-g-2')).toBeTruthy();
  });

  it('blocks saving a partner-wide automation that targets specific devices', () => {
    const onSubmit = vi.fn();
    render(
      <AutomationForm
        onSubmit={onSubmit}
        defaultValues={{ name: 'Old', ownerScope: 'partner', targetConfig: { type: 'devices', deviceIds: ['d-1'] } }}
      />,
    );
    expect(screen.getByTestId('automation-target-partner-blocked')).toBeTruthy();
    const save = screen.getByRole('button', { name: /Save job/i }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

// A blocked submit would otherwise run the async handleSubmit; give it time.
const flushSubmit = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('AutomationForm empty groups target (#13184)', () => {
  it.each(['organization', 'partner'] as const)(
    'blocks saving a %s automation whose groups target names no group, says why, and lifts the block once one is selected',
    async (ownerScope) => {
      if (ownerScope === 'partner') {
        fetchMock.mockImplementation(async (url: string) => {
          if (url === '/device-groups?ownerScope=partner') {
            return respond({ data: [{ id: 'p-1', name: 'All web servers', type: 'dynamic', ownerScope: 'partner', filterFieldsUsed: ['osType'], deviceCount: 12 }] });
          }
          if (url.startsWith('/device-groups')) return respond({ data: groups });
          return respond({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '' } });
        });
      }
      const onSubmit = vi.fn();
      render(<AutomationForm onSubmit={onSubmit} ownerOrgId={ORG} defaultValues={{ ...advancedDefaults, ownerScope }} />);

      fireEvent.click(screen.getByRole('button', { name: /Device Groups/i }));
      const notice = await screen.findByTestId('automation-target-groups-empty');
      expect(notice.getAttribute('role')).toBe('alert');
      expect(notice.textContent).toMatch(/at least one device group/i);
      const save = screen.getByRole('button', { name: /Save job/i }) as HTMLButtonElement;
      expect(save.disabled).toBe(true);
      fireEvent.click(save);
      await flushSubmit();
      expect(onSubmit).not.toHaveBeenCalled();

      fireEvent.click(await screen.findByRole('checkbox', { name: ownerScope === 'partner' ? /All web servers/ : /Front desk/ }));
      expect(screen.queryByTestId('automation-target-groups-empty')).toBeNull();
      expect(save.disabled).toBe(false);
    },
  );
});

describe('AutomationForm partner groups for a partner-wide automation (#13184 W4b)', () => {
  const partnerGroups = [
    { id: 'p-1', name: 'All web servers', type: 'dynamic', ownerScope: 'partner', filterFieldsUsed: ['osType'], deviceCount: 12 },
    { id: 'p-2', name: 'Named partner hosts', type: 'dynamic', ownerScope: 'partner', filterFieldsUsed: ['hostname'], deviceCount: 2 },
  ];

  beforeEach(() => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/groups/execution-verdicts') return verdicts(init);
      if (url === '/device-groups?ownerScope=partner') return respond({ data: partnerGroups });
      if (url.startsWith('/device-groups')) return respond({ data: groups });
      return respond({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '' } });
    });
  });

  const groupRequests = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/device-groups'));

  it("offers the partner's groups, never an organization's, and submits groupIds", async () => {
    const onSubmit = vi.fn();
    render(<AutomationForm onSubmit={onSubmit} ownerOrgId={ORG} defaultValues={{ ...advancedDefaults, ownerScope: 'partner' }} />);

    fireEvent.click(screen.getByRole('button', { name: /Device Groups/i }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /All web servers/ }));
    expect(screen.queryByRole('checkbox', { name: /Front desk/ })).toBeNull();
    expect(groupRequests()).toEqual(['/device-groups?ownerScope=partner']);
    expect(screen.queryByTestId('automation-target-partner-blocked')).toBeNull();
    // The note that partner-wide automations cannot target groups is retired:
    // neither its text nor its key renders, whatever element would carry it.
    expect(document.body.textContent).not.toContain('cannot target specific device groups');
    expect(document.body.textContent).not.toContain('partnerGroupsNote');

    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]![0].targetConfig).toEqual({ type: 'groups', groupIds: ['p-1'] });
  });

  it('says what will happen to a chosen partner group the server would skip', async () => {
    render(<AutomationForm defaultValues={{ ...advancedDefaults, ownerScope: 'partner' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Device Groups/i }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Named partner hosts/ }));
    expect((await screen.findByTestId('group-execution-notice-p-2')).textContent).toContain('Hostname');
  });

  it("keeps a stored target of the partner's groups savable", async () => {
    const onSubmit = vi.fn();
    render(
      <AutomationForm
        onSubmit={onSubmit}
        defaultValues={{ name: 'Old', ownerScope: 'partner', targetConfig: { type: 'groups', groupIds: ['p-1'] } }}
      />,
    );
    expect(((await screen.findByTestId('group-checkbox-p-1')) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByTestId('automation-target-partner-blocked')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]![0].targetConfig).toEqual({ type: 'groups', groupIds: ['p-1'] });
  });

  it('blocks saving a stored organization group on a partner-wide automation and explains how to fix it', async () => {
    const onSubmit = vi.fn();
    render(
      <AutomationForm
        onSubmit={onSubmit}
        defaultValues={{ name: 'Old', ownerScope: 'partner', targetConfig: { type: 'groups', groupIds: ['p-1', 'g-1'] } }}
      />,
    );
    expect(await screen.findByTestId('group-unavailable-g-1')).toBeTruthy();
    const notice = await screen.findByTestId('automation-target-partner-blocked');
    expect(notice.textContent).toMatch(/organization's device groups/i);
    const save = screen.getByRole('button', { name: /Save job/i }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(onSubmit).not.toHaveBeenCalled();

    // Removing the organization group lifts the block.
    fireEvent.click(screen.getByTestId('group-checkbox-g-1'));
    await waitFor(() => expect(screen.queryByTestId('automation-target-partner-blocked')).toBeNull());
    expect(save.disabled).toBe(false);
  });

  it.each([
    ['nothing is picked', { targetConfig: { type: 'groups' as const, groupIds: [] } }],
    ['the target is all devices', { targetConfig: { type: 'all' as const } }],
  ])('changes the owner without a question while %s', async (_name, target) => {
    render(<AutomationForm showOwnerScope ownerOrgId={ORG} defaultValues={{ ...advancedDefaults, ownerScope: 'organization', ...target }} />);
    fireEvent.click(screen.getByTestId('automation-owner-partner'));
    expect(screen.queryByTestId('target-owner-change')).toBeNull();
    expect((screen.getByTestId('automation-owner-partner') as HTMLInputElement).checked).toBe(true);
  });

  it('asks before it takes out the site of a simple condition, and Save then waits for another one', async () => {
    const onSubmit = vi.fn();
    const conditions = [{ type: 'site' as const, operator: 'is' as const, value: 'site-1' }, { type: 'os' as const, operator: 'is' as const, value: 'windows' }];
    render(<AutomationForm onSubmit={onSubmit} showOwnerScope ownerOrgId={ORG} defaultValues={{ name: 'Job', ownerScope: 'organization', conditions }} />);
    fireEvent.click(screen.getByTestId('automation-owner-partner'));
    fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    await waitFor(() => expect(screen.queryByDisplayValue('site-1')).toBeNull());
    expect(screen.getByDisplayValue('windows')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));
    await flushSubmit();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('clears the selected groups when the owner changes', async () => {
    const onSubmit = vi.fn();
    render(
      <AutomationForm
        onSubmit={onSubmit}
        showOwnerScope
        ownerOrgId={ORG}
        defaultValues={{ ...advancedDefaults, ownerScope: 'organization' }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Device Groups/i }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Front desk/ }));

    fireEvent.click(screen.getByTestId('automation-owner-partner'));
    // Nothing is taken away before the answer, and Cancel leaves it all as it was.
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect((screen.getByTestId('automation-owner-org') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: /Front desk/ }) as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByTestId('automation-owner-partner'));
    fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    expect(await screen.findByRole('checkbox', { name: /All web servers/ })).toBeTruthy();
    expect(screen.queryByTestId('group-unavailable-g-1')).toBeNull();
    expect(screen.queryByTestId('automation-target-partner-blocked')).toBeNull();

    // No group is selected any more: an empty groups target is not saved.
    expect(screen.getByTestId('automation-target-groups-empty').textContent).toMatch(/at least one device group/i);
    const save = screen.getByRole('button', { name: /Save job/i }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    await flushSubmit();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('AutomationForm Save as group from the target picker (#13184)', () => {
  const osFilter = { operator: 'AND' as const, conditions: [{ field: 'osType', operator: 'equals' as const, value: 'windows' }] };

  function serveSave(saved: Record<string, unknown> | { status: number; body: unknown }) {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/groups/execution-verdicts') return verdicts(init);
      if (url === '/device-groups' && init?.method === 'POST') {
        if ('status' in saved && typeof saved.status === 'number') {
          return new Response(JSON.stringify(saved.body), { status: saved.status, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ data: saved }), { status: 201, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('/device-groups')) return respond({ data: groups });
      return respond({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '' } });
    });
  }

  async function saveAsGroup(name: string) {
    fireEvent.click(screen.getByTestId('target-save-as-group'));
    fireEvent.change(await screen.findByTestId('group-name-input'), { target: { value: name } });
    fireEvent.click(screen.getByTestId('group-form-submit'));
  }

  // A bubbled submit runs the automation's async handleSubmit; give it time.
  const flush = () => new Promise((resolve) => setTimeout(resolve, 50));

  it('saving the group does not submit the automation, and the target switches to the group by reference', async () => {
    serveSave({ id: 'g-new', name: 'Windows fleet', type: 'dynamic', filterFieldsUsed: ['osType'], deviceCount: 4 });
    const onSubmit = vi.fn();
    render(
      <AutomationForm
        onSubmit={onSubmit}
        ownerOrgId={ORG}
        defaultValues={{ name: 'Tidy', ownerScope: 'organization', targetConfig: { type: 'filter', filter: osFilter } }}
      />,
    );

    await saveAsGroup('Windows fleet');
    await waitFor(() => expect(screen.queryByTestId('device-group-form-dialog')).toBeNull());
    await flush();
    expect(onSubmit).not.toHaveBeenCalled();

    expect(((await screen.findByTestId('group-checkbox-g-new')) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].targetConfig).toEqual({ type: 'groups', groupIds: ['g-new'] });
  });

  it('lists the saved group with its device count', async () => {
    serveSave({ id: 'g-new', name: 'Windows fleet', type: 'dynamic', filterFieldsUsed: ['osType'], deviceCount: 4 });
    render(
      <AutomationForm
        ownerOrgId={ORG}
        defaultValues={{ name: 'Tidy', ownerScope: 'organization', targetConfig: { type: 'filter', filter: osFilter } }}
      />,
    );

    await saveAsGroup('Windows fleet');
    const checkbox = (await screen.findByTestId('group-checkbox-g-new')) as HTMLInputElement;
    await waitFor(() => expect(checkbox.checked).toBe(true));
    expect(checkbox.closest('label')!.textContent).toContain('4 devices');
  });

  it('does not switch to a saved group the automation would skip, and says why', async () => {
    serveSave({ id: 'g-new-hosts', name: 'Web hosts', type: 'dynamic', filterFieldsUsed: ['hostname'], deviceCount: 2 });
    const onSubmit = vi.fn();
    render(<AutomationForm onSubmit={onSubmit} ownerOrgId={ORG} defaultValues={{ ...advancedDefaults, ownerScope: 'organization' }} />);

    fireEvent.click(screen.getByRole('button', { name: /Advanced Filter/i }));
    fireEvent.change(screen.getByTestId('value-text-input'), { target: { value: 'web' } });
    await saveAsGroup('Web hosts');
    await waitFor(() => expect(screen.queryByTestId('device-group-form-dialog')).toBeNull());

    // Still on the filter tab, with the reason shown.
    expect(screen.getByTestId('target-save-as-group')).toBeTruthy();
    const note = await screen.findByTestId('target-saved-group-refused');
    expect(note.textContent).toContain('Web hosts');
    expect(note.textContent).toContain('will skip this group');
    expect(note.textContent).toContain('Hostname');

    // The target is still the filter.
    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].targetConfig).toMatchObject({
      type: 'filter',
      filter: { conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }] },
    });

    // The group is listed, unticked.
    fireEvent.click(screen.getByRole('button', { name: /Device Groups/i }));
    expect((screen.getByTestId('group-checkbox-g-new-hosts') as HTMLInputElement).checked).toBe(false);
  });

  it('a refused save leaves the picker on the filter tab with the target unchanged', async () => {
    serveSave({ status: 400, body: { error: 'A group with this name already exists' } });
    const onSubmit = vi.fn();
    render(
      <AutomationForm
        onSubmit={onSubmit}
        ownerOrgId={ORG}
        defaultValues={{ name: 'Tidy', ownerScope: 'organization', targetConfig: { type: 'filter', filter: osFilter } }}
      />,
    );

    await saveAsGroup('Windows fleet');
    expect((await screen.findByTestId('group-form-error')).textContent).toContain('already exists');
    fireEvent.click(within(screen.getByTestId('device-group-form-dialog')).getByRole('button', { name: /^Cancel$/i }));
    // The window holds a typed name, so it asks first.
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('device-group-form-dialog')).toBeNull());
    await flush();
    expect(onSubmit).not.toHaveBeenCalled();

    expect(screen.getByTestId('target-save-as-group')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].targetConfig).toEqual({ type: 'filter', filter: osFilter });
  });
});
