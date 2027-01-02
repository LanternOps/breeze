import '@/lib/i18n';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DeploymentTargetConfig, FilterConditionGroup } from '@breeze/shared';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DeviceTargetSelector } from './DeviceTargetSelector';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: null, refresh: vi.fn() }),
}));
const dialog = vi.hoisted(() => ({ onSaved: null as null | ((group: unknown) => void) }));
vi.mock('../devices/DeviceGroupFormDialog', () => ({
  DeviceGroupFormDialog: (props: { onSaved: (group: unknown) => void }) => {
    dialog.onSaved = props.onSaved;
    return null;
  },
}));

const fetchMock = vi.mocked(fetchWithAuth);
const respond = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const groups = [
  { id: 'g-ok', name: 'Front desk' },
  { id: 'g-named', name: 'Named hosts' },
  { id: 'g-other', name: 'Other' },
];

const verdictFor = (groupId: string) =>
  groupId === 'g-ok'
    ? { groupId, execution: { source: 'members', memberCount: 1 } }
    : { groupId, execution: { source: 'refused', reason: 'refused_fields', fields: ['hostname'], causeGroupId: groupId, memberCount: 1 } };

let verdictStatus = 200;

beforeEach(() => {
  vi.clearAllMocks();
  verdictStatus = 200;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/groups/execution-verdicts') {
      const { groupIds } = JSON.parse(String(init!.body)) as { groupIds: string[] };
      return respond({ data: groupIds.map(verdictFor) }, verdictStatus);
    }
    if (url.startsWith('/device-groups')) return respond({ data: groups });
    return respond({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '' } });
  });
});

const asked = () =>
  fetchMock.mock.calls
    .filter(([url]) => url === '/groups/execution-verdicts')
    .map(([, init]) => (JSON.parse(String(init!.body)) as { groupIds: string[] }).groupIds);

const onChangeSpy = vi.fn();
function Harness({ executionTarget = true, initial = { type: 'groups', groupIds: [] } as DeploymentTargetConfig }) {
  const [value, setValue] = useState(initial);
  return (
    <DeviceTargetSelector
      value={value}
      onChange={(next) => { onChangeSpy(next); setValue(next); }}
      executionTarget={executionTarget}
    />
  );
}

const tick = async (id: string) => fireEvent.click(await screen.findByTestId(`group-checkbox-${id}`));
const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

describe('DeviceTargetSelector group verdicts', () => {
  it('asks once per chosen group, not per listed group, and shows what a feature will do with it', async () => {
    render(<Harness />);
    await screen.findByTestId('group-checkbox-g-named');
    expect(asked()).toEqual([]);

    await tick('g-named');
    expect((await screen.findByTestId('group-execution-notice-g-named')).textContent).toContain('Hostname');
    await tick('g-ok');
    await flush();
    await tick('g-named');
    await tick('g-named');
    await flush();

    expect(asked()).toEqual([['g-named'], ['g-ok']]);
    expect(screen.queryByTestId('group-execution-notice-g-ok')).toBeNull();
    expect((screen.getByTestId('group-checkbox-g-other') as HTMLInputElement).disabled).toBe(false);
  });

  it('words a refusal that names no deciding group neutrally', async () => {
    fetchMock.mockImplementation(async (url: string) => url === '/groups/execution-verdicts'
      ? respond({ data: [{ groupId: 'g-named', execution: { source: 'refused', reason: 'unavailable', fields: [], memberCount: 2 } }] })
      : respond({ data: groups }));
    render(<Harness />);
    await tick('g-named');
    expect((await screen.findByTestId('group-execution-notice-g-named')).textContent).toContain('This group cannot be resolved: it, or a group its rules reference, is not available to you here. Review the groups its rules reference.');
  });

  it('shows nothing and keeps the choice when the request fails', async () => {
    verdictStatus = 500;
    render(<Harness />);
    await tick('g-named');
    await flush();
    expect(asked()).toEqual([['g-named']]);
    expect(screen.queryByTestId('group-execution-notice-g-named')).toBeNull();
    expect((screen.getByTestId('group-checkbox-g-named') as HTMLInputElement).checked).toBe(true);
  });

  it('asks nothing and shows nothing when the target is not an execution target', async () => {
    render(<Harness executionTarget={false} />);
    await tick('g-named');
    await flush();
    expect(asked()).toEqual([]);
    expect(screen.queryByTestId('group-execution-notice-g-named')).toBeNull();
  });
});

describe('DeviceTargetSelector saving the filter as a group', () => {
  const filter: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };
  const save = async (id: string) => {
    fireEvent.click(screen.getByTestId('target-save-as-group'));
    await act(async () => dialog.onSaved!({ id, name: id }));
    await flush();
  };

  it('switches to a saved group whose members run', async () => {
    render(<Harness initial={{ type: 'filter', filter }} />);
    await save('g-ok');
    expect(onChangeSpy).toHaveBeenLastCalledWith({ type: 'groups', groupIds: ['g-ok'] });
  });

  it('keeps the filter and says why for a saved group a feature would skip', async () => {
    render(<Harness initial={{ type: 'filter', filter }} />);
    await save('g-named');
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('target-saved-group-refused').textContent).toContain('Hostname');
  });

  it('switches when the answer cannot be read', async () => {
    verdictStatus = 500;
    render(<Harness initial={{ type: 'filter', filter }} />);
    await save('g-named');
    expect(onChangeSpy).toHaveBeenLastCalledWith({ type: 'groups', groupIds: ['g-named'] });
  });
});

describe('DeviceTargetSelector late answer for a saved group', () => {
  const filter: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };

  async function saveAndHold(props: { groupOwnerScope?: 'organization' | 'partner'; orgId?: string } = {}) {
    let release = () => {};
    fetchMock.mockImplementation((url: string) =>
      url === '/groups/execution-verdicts'
        ? new Promise<Response>((resolve) => { release = () => resolve(respond({ data: [verdictFor('g-ok')] })); })
        : Promise.resolve(respond({ data: [] })));
    const onChange = vi.fn();
    const view = (extra: typeof props) => (
      <DeviceTargetSelector value={{ type: 'filter', filter }} onChange={onChange} groups={[]} executionTarget {...extra} />
    );
    const rendered = render(view(props));
    fireEvent.click(screen.getByTestId('target-save-as-group'));
    await act(async () => dialog.onSaved!({ id: 'g-ok', name: 'g-ok' }));
    return { onChange, release: () => act(async () => release()), rerender: (next: typeof props) => rendered.rerender(view(next)), unmount: rendered.unmount };
  }

  it('leaves the target alone once the picker is gone', async () => {
    const held = await saveAndHold();
    held.unmount();
    await held.release();
    await flush();
    expect(held.onChange).not.toHaveBeenCalled();
  });

  it('leaves the target alone once the organization changed', async () => {
    const held = await saveAndHold({ orgId: 'org-1' });
    held.rerender({ orgId: 'org-2' });
    await held.release();
    await flush();
    expect(held.onChange).not.toHaveBeenCalled();
  });
});

describe('the review list of a partner-wide group', () => {
  it.each([['partner', 1], ['organization', 0]] as const)('a %s session: %i link', async (scope, links) => {
    useAuthStore.setState({ tokens: { accessToken: `x.${btoa(JSON.stringify({ scope, partnerId: 'p-1' }))}.y` } as never });
    fetchMock.mockImplementation(async (url: string) => url === '/groups/execution-verdicts'
      ? respond({ data: [{ groupId: 'g-all', execution: { source: 'admissions', memberCount: 4, admitted: 0, proposed: 4, removalProposed: 0 } }] })
      : url.startsWith('/device-groups')
        ? respond({ data: [{ id: 'g-all', name: 'All tagged devices', orgId: null, ownerScope: 'partner' }] })
        : respond({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '' } }));
    render(<DeviceTargetSelector value={{ type: 'groups', groupIds: ['g-all'] }} onChange={vi.fn()} executionTarget groupOwnerScope="partner" />);
    expect(await screen.findByTestId('group-execution-notice-g-all')).toHaveTextContent('Runs on 0 devices until members are admitted.');
    expect(screen.queryAllByTestId('group-execution-review-link')).toHaveLength(links);
  });
});
