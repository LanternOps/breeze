import { hashAsks } from '@/lib/__tests__/windowAsks';
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DR_STEP_TYPES, normalizeDrStepType } from '@breeze/shared';
import { confirmLeave } from '@/lib/unsavedWork';
import DRPlanEditor from './DRPlanEditor';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';

const scrollWithinNearest = vi.hoisted(() => vi.fn<typeof import('@/lib/scrollWithin').scrollWithinNearest>(() => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const deviceOptionsPayload = {
  data: [
    { id: 'd-99', hostname: 'zzz-dr-device', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null },
  ],
  page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '' },
};

// Two DR step types belong to hidden features in the feature maturity registry
// (vm_restore_from_backup, vm_instant_boot); these tests preview both so every
// step type stays selectable.
beforeEach(() => {
  useFeaturesStore.setState({
    loaded: true,
    configOk: true,
    previewFeatures: ['backup_vm_restore_new', 'backup_instant_boot'],
  });
});

describe('DRPlanEditor device options', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(makeJsonResponse(deviceOptionsPayload));
  });

  it('lets each recovery group search authorized server options', async () => {
    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText('zzz-dr-device')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => /^\/devices(?:\?|$)/.test(String(url)))).toBe(false);
  });
});

describe('DRPlanEditor step type', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('refuses to save a group without a step type', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse(deviceOptionsPayload));
    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Plan A' } });
    fireEvent.change(screen.getByPlaceholderText('Core services'), { target: { value: 'Tier 1' } });
    const deviceRow = await screen.findByText('zzz-dr-device');
    fireEvent.click(deviceRow.closest('label')!.querySelector('input')!);

    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);

    expect(await screen.findByText('Choose a step type for each recovery group.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url, init]) => String(url) === '/dr/plans' && (init as RequestInit | undefined)?.method === 'POST')).toBe(false);
  });

  it('scrolls to the error banner on every repeat submit, even when the same validation error recurs', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse(deviceOptionsPayload));
    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());

    // First submit with an empty plan name: handleSave sets the error from
    // undefined -> 'Plan name is required.', a genuine transition, so this
    // scroll has always worked.
    fireEvent.click(save);
    expect(await screen.findByText('Plan name is required.')).toBeInTheDocument();
    await waitFor(() => expect(scrollWithinNearest).toHaveBeenCalledTimes(1));
    expect(scrollWithinNearest).toHaveBeenCalledWith(screen.getByText('Plan name is required.'), { block: 'center', behavior: 'smooth' });

    // Second submit still has an empty name: handleSave calls setError(undefined)
    // then setError('Plan name is required.') in the same handler — React
    // batches those into one commit, so useScrollToError never observes the
    // transition through `undefined` and must not skip the re-scroll.
    fireEvent.click(save);
    await waitFor(() => expect(scrollWithinNearest).toHaveBeenCalledTimes(2));
  });

  it('serialises BARE_METAL_REBUILD options into restoreConfig on save', async () => {
    const onSaved = vi.fn();
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans' && method === 'POST') return makeJsonResponse({ data: { id: 'plan-1', groups: [{ id: 'group-1' }] } });
      return makeJsonResponse({}, false, 404);
    });

    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Plan A' } });
    fireEvent.change(screen.getByPlaceholderText('Core services'), { target: { value: 'Tier 1' } });
    fireEvent.change(screen.getByTestId('dr-group-step-type'), { target: { value: 'BARE_METAL_REBUILD' } });

    const deviceRows = await screen.findAllByText('zzz-dr-device');
    // First picker is the group device selection (multi), second the Linux rebuild host (single).
    fireEvent.click(deviceRows[0]!.closest('label')!.querySelector('input')!);
    fireEvent.click(deviceRows[1]!.closest('label')!.querySelector('input')!);
    fireEvent.change(screen.getByTestId('dr-group-rebuild-output-dir'), { target: { value: '/srv/rebuild' } });
    fireEvent.change(screen.getByTestId('dr-group-rebuild-wait-timeout'), { target: { value: '90' } });

    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const groupCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/dr/plans' && (init as RequestInit | undefined)?.method === 'POST'
    );
    expect(groupCall).toBeDefined();
    const body = JSON.parse(String((groupCall![1] as RequestInit).body)).groups[0];
    expect(body.devices).toEqual(['d-99']);
    expect(body.restoreConfig).toEqual({
      commandType: 'BARE_METAL_REBUILD',
      snapshotSelection: 'latest_restorable',
      rebuildHostDeviceId: 'd-99',
      outputDir: '/srv/rebuild',
      waitTimeoutMinutes: 90,
    });
  });

  // #7087: a group whose timeout the operator never touched must carry the
  // 24 h default, not the old 4 h one that cancelled large rehearsals.
  it('saves a new rebuild group with the 1440-minute default wait timeout (#7087)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans' && method === 'POST') return makeJsonResponse({ data: { id: 'plan-1', groups: [{ id: 'group-1' }] } });
      return makeJsonResponse({}, false, 404);
    });
    const onSaved = vi.fn();

    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Plan A' } });
    fireEvent.change(screen.getByPlaceholderText('Core services'), { target: { value: 'Tier 1' } });
    fireEvent.change(screen.getByTestId('dr-group-step-type'), { target: { value: 'BARE_METAL_REBUILD' } });
    const deviceRows = await screen.findAllByText('zzz-dr-device');
    fireEvent.click(deviceRows[0]!.closest('label')!.querySelector('input')!);
    expect((screen.getByTestId('dr-group-rebuild-wait-timeout') as HTMLInputElement).value).toBe('1440');

    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const groupCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/dr/plans' && (init as RequestInit | undefined)?.method === 'POST'
    );
    expect(JSON.parse(String((groupCall![1] as RequestInit).body)).groups[0].restoreConfig.waitTimeoutMinutes).toBe(1440);
  });

  it('reads restoreConfig back into the form when editing and keeps the payload in a changed step', async () => {
    const onSaved = vi.fn();
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') {
        return makeJsonResponse({
          data: {
            id: 'plan-1',
            name: 'Plan A',
            description: null,
            status: 'draft',
            rpoTargetMinutes: 60,
            rtoTargetMinutes: 240,
            groups: [
              {
                id: 'group-1',
                name: 'Tier 1',
                sequence: 0,
                dependsOnGroupId: null,
                devices: ['d-99'],
                estimatedDurationMinutes: 30,
                restoreConfig: { commandType: 'MSSQL_RESTORE', payload: { snapshotId: 'snap-1', databaseName: 'erp' } },
              },
            ],
          },
        });
      }
      if (url === '/dr/plans/plan-1' && method === 'PATCH') return makeJsonResponse({ data: { id: 'plan-1' } });
      if (url === '/dr/plans/plan-1/groups/group-1' && method === 'PATCH') return makeJsonResponse({ data: { id: 'group-1' } });
      return makeJsonResponse({}, false, 404);
    });

    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} />);
    const select = (await screen.findByTestId('dr-group-step-type')) as HTMLSelectElement;
    // The stored upper-case spelling (#11856) loads as the canonical step type.
    expect(select.value).toBe('mssql_restore');
    fireEvent.change(select, { target: { value: 'hyperv_restore' } });

    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);
    await waitFor(() => expect(onSaved).toHaveBeenCalled());

    const groupCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/dr/plans/plan-1/groups/group-1' && (init as RequestInit | undefined)?.method === 'PATCH'
    );
    const body = JSON.parse(String((groupCall![1] as RequestInit).body));
    expect(body.restoreConfig).toEqual({ commandType: 'hyperv_restore', payload: { snapshotId: 'snap-1', databaseName: 'erp' } });
  });

  /** A plan with one stored group; its writes succeed. */
  async function openStoredGroup(restoreConfig: Record<string, unknown>) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (method !== 'GET') return makeJsonResponse({ data: { id: 'x' } });
      return makeJsonResponse({
        data: {
          id: 'plan-1', name: 'Plan A', description: null, status: 'draft', rpoTargetMinutes: null, rtoTargetMinutes: null,
          groups: [{ id: 'group-1', name: 'Tier 1', sequence: 0, dependsOnGroupId: null, devices: ['d-99'], estimatedDurationMinutes: null, restoreConfig }],
        },
      });
    });
    const onSaved = vi.fn();
    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} />);
    const select = (await screen.findByTestId('dr-group-step-type')) as HTMLSelectElement;
    const save = async () => {
      const button = screen.getByText('Save plan').closest('button')!;
      await waitFor(() => expect(button).not.toBeDisabled());
      fireEvent.click(button);
    };
    return { select, save, onSaved };
  }
  const writes = () => fetchMock.mock.calls
    .filter(([, init]) => ['POST', 'PATCH', 'DELETE'].includes((init as RequestInit | undefined)?.method ?? 'GET'))
    .map(([url, init]) => [String(url), JSON.parse(String((init as RequestInit).body))] as const);

  // #11856: the editor saved step types that execution refused. Every step type
  // the selector offers must be saved in a spelling the shared normaliser (the
  // one dispatch uses) maps to itself.
  it.each(DR_STEP_TYPES)('saves step type %s in the canonical spelling dispatch accepts (#11856)', async (stepType) => {
    const other = stepType === 'hyperv_restore' ? 'mssql_restore' : 'hyperv_restore';
    const { select, save, onSaved } = await openStoredGroup({ commandType: other, payload: { snapshotId: 'snap-1' } });
    fireEvent.change(select, { target: { value: stepType } });
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());

    const groupWrite = writes().find(([url]) => url === '/dr/plans/plan-1/groups/group-1');
    const { commandType } = groupWrite![1].restoreConfig;
    expect(commandType).toBe(stepType);
    expect(normalizeDrStepType(commandType)).toBe(commandType);
  });

  // #11822: only the rebuild step finds its own source; the editor cannot set one for the others.
  it.each(DR_STEP_TYPES.filter((type) => type !== 'BARE_METAL_REBUILD'))(
    'a new %s group says that it has no recovery source, and Save writes nothing', async (stepType) => {
      fetchMock.mockResolvedValue(makeJsonResponse(deviceOptionsPayload));
      render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={vi.fn()} />);
      fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Plan A' } });
      fireEvent.change(screen.getByPlaceholderText('Core services'), { target: { value: 'Tier 1' } });
      const select = screen.getByTestId('dr-group-step-type');
      expect(screen.queryByTestId('dr-group-no-source')).toBeNull();
      fireEvent.change(select, { target: { value: stepType } });
      expect(select).toHaveAccessibleDescription(/needs a recovery source/);
      const deviceRow = await screen.findByText('zzz-dr-device');
      fireEvent.click(deviceRow.closest('label')!.querySelector('input')!);

      const save = screen.getByText('Save plan').closest('button')!;
      await waitFor(() => expect(save).not.toBeDisabled());
      fireEvent.click(save);
      expect(await screen.findByText(/^"Tier 1" cannot start: its step type needs a recovery source/)).toBeInTheDocument();
      expect(writes()).toEqual([]);

      fireEvent.change(select, { target: { value: 'BARE_METAL_REBUILD' } });
      expect(screen.queryByTestId('dr-group-no-source')).toBeNull();
    });

  it('a stored group with a source shows no note', async () => {
    await openStoredGroup({ commandType: 'hyperv_restore', payload: { snapshotId: 'snap-1' } });
    expect(screen.queryByTestId('dr-group-no-source')).toBeNull();
  });

  it('a stored group without a source shows the note, but does not stop a rename of the plan', async () => {
    const { select, save, onSaved } = await openStoredGroup({ commandType: 'hyperv_restore' });
    expect(screen.getByTestId('dr-group-no-source')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Plan B' } });
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(writes().map(([url]) => url)).toEqual(['/dr/plans/plan-1']);

    fetchMock.mockClear();
    fireEvent.change(select, { target: { value: 'mssql_restore' } });
    await save();
    expect(await screen.findByText(/^"Tier 1" cannot start/)).toBeInTheDocument();
    expect(writes()).toEqual([]);
  });
});

// #6382: a save is a plan write followed by one write per group and cannot be
// rolled back from the browser. A group value the server rejects therefore used
// to commit the plan rename while telling the operator the save had failed, and
// the list behind the dialog kept the stale name until a manual reload.
describe('DRPlanEditor save atomicity (#6382)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  const editablePlanPayload = {
    data: {
      id: 'plan-1',
      name: 'Plan A',
      description: null,
      status: 'draft',
      rpoTargetMinutes: 60,
      rtoTargetMinutes: 240,
      groups: [
        {
          id: 'group-1',
          name: 'Tier 1',
          sequence: 0,
          dependsOnGroupId: null,
          devices: ['d-99'],
          estimatedDurationMinutes: 30,
          restoreConfig: {
            commandType: 'BARE_METAL_REBUILD',
            snapshotSelection: 'latest_restorable',
            outputDir: '/srv/rebuild',
            waitTimeoutMinutes: 90,
          },
        },
      ],
    },
  };

  const renderEditor = async (onPartialSave = vi.fn()) => {
    render(
      <DRPlanEditor
        open
        planId="plan-1"
        onClose={vi.fn()}
        onSaved={vi.fn()}
        onPartialSave={onPartialSave}
      />
    );
    const save = (await screen.findByText('Save plan')).closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    // Dialog moves initial focus into the panel on the next animation frame.
    // Wait for it, or it can land after a later focus assertion and steal focus
    // (the #6494 banner-focus test failed intermittently on main this way).
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    return { save, onPartialSave };
  };

  it('refuses a relative rebuild output dir before issuing any write', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') return makeJsonResponse(editablePlanPayload);
      return makeJsonResponse({}, false, 404);
    });

    const { save } = await renderEditor();
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Renamed plan' } });
    fireEvent.change(screen.getByTestId('dr-group-rebuild-output-dir'), {
      target: { value: 'relative/out' },
    });
    fireEvent.click(save);

    expect(
      await screen.findByText(/output directory must be an absolute path/i)
    ).toBeInTheDocument();
    // The rename must NOT have been committed.
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url) === '/dr/plans/plan-1' && (init as RequestInit | undefined)?.method === 'PATCH'
      )
    ).toBe(false);
  });

  it('scrolls the error banner into view and focuses it on validation failure (#6494)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') return makeJsonResponse(editablePlanPayload);
      return makeJsonResponse({}, false, 404);
    });

    const { save } = await renderEditor();
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Renamed plan' } });
    fireEvent.change(screen.getByTestId('dr-group-rebuild-output-dir'), {
      target: { value: 'relative/out' },
    });
    fireEvent.click(save);

    const banner = await screen.findByText(/output directory must be an absolute path/i);
    await waitFor(() =>
      expect(scrollWithinNearest).toHaveBeenCalledWith(banner, { block: 'center', behavior: 'smooth' })
    );
    await waitFor(() => expect(banner).toHaveFocus());
  });

  it('refuses an over-long rebuild output dir before issuing any write', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') return makeJsonResponse(editablePlanPayload);
      return makeJsonResponse({}, false, 404);
    });

    const { save } = await renderEditor();
    fireEvent.change(screen.getByTestId('dr-group-rebuild-output-dir'), {
      target: { value: `/srv/${'a'.repeat(1024)}` },
    });
    fireEvent.click(save);

    expect(
      await screen.findByText(/output directory must be an absolute path/i)
    ).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url) === '/dr/plans/plan-1' && (init as RequestInit | undefined)?.method === 'PATCH'
      )
    ).toBe(false);
  });

  it('reports every failed group removal, not just the first', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') {
        return makeJsonResponse({
          data: {
            ...editablePlanPayload.data,
            groups: [
              editablePlanPayload.data.groups[0]!,
              { ...editablePlanPayload.data.groups[0]!, id: 'group-2', name: 'Tier 2', sequence: 1 },
              { ...editablePlanPayload.data.groups[0]!, id: 'group-3', name: 'Tier 3', sequence: 2 },
            ],
          },
        });
      }
      if (url === '/dr/plans/plan-1' && method === 'PATCH') return makeJsonResponse({ data: { id: 'plan-1' } });
      if (/\/groups\/group-\d$/.test(url) && method === 'PATCH') return makeJsonResponse({ data: {} });
      if (/\/groups\/group-[23]$/.test(url) && method === 'DELETE') {
        return makeJsonResponse({ error: `cannot remove ${url.split('/').pop()}` }, false, 409);
      }
      return makeJsonResponse({}, false, 404);
    });

    const onPartialSave = vi.fn();
    const { save } = await renderEditor(onPartialSave);
    // Drop the last two groups so both removals are issued concurrently.
    const removeButtons = screen.getAllByRole('button', { name: /remove (recovery )?group/i });
    fireEvent.click(removeButtons[2]!);
    fireEvent.click(screen.getAllByRole('button', { name: /remove (recovery )?group/i })[1]!);
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);

    const banner = await screen.findByText(/cannot remove group-2/i);
    expect(banner.textContent).toMatch(/cannot remove group-3/i);
    await waitFor(() => expect(onPartialSave).toHaveBeenCalled());
  });

  it('reports a partially applied save and asks the caller to refetch', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') return makeJsonResponse(editablePlanPayload);
      if (url === '/dr/plans/plan-1' && method === 'PATCH') return makeJsonResponse({ data: { id: 'plan-1' } });
      if (url === '/dr/plans/plan-1/groups/group-1' && method === 'PATCH') {
        return makeJsonResponse({ error: 'invalid group' }, false, 400);
      }
      return makeJsonResponse({}, false, 404);
    });

    const onPartialSave = vi.fn();
    const { save } = await renderEditor(onPartialSave);
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Renamed plan' } });
    fireEvent.change(screen.getByPlaceholderText('Core services'), { target: { value: 'Tier 1b' } });
    fireEvent.click(save);

    expect(await screen.findByText(/Part of this plan was saved/i)).toBeInTheDocument();
    await waitFor(() => expect(onPartialSave).toHaveBeenCalled());
  });
});

describe('DRPlanEditor writes only what changed', () => {
  type StoredGroup = { id: string; sequence: number } & Record<string, unknown>;
  const rebuildConfig = { commandType: 'BARE_METAL_REBUILD', snapshotSelection: 'latest_restorable', outputDir: '/srv/rebuild', waitTimeoutMinutes: 90 };
  const stored = (id: string, sequence: number, over: Record<string, unknown> = {}): StoredGroup => ({
    id, name: `Tier ${id}`, sequence, dependsOnGroupId: null, devices: ['d-99'], estimatedDurationMinutes: 30, restoreConfig: rebuildConfig, ...over,
  });
  /** Group writes answer `site_access_denied` for the ids in `denied`. */
  const denied = new Set<string>();

  beforeEach(() => {
    fetchMock.mockReset();
    denied.clear();
  });

  async function openPlan(groups: StoredGroup[]) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') {
        return makeJsonResponse({ data: { id: 'plan-1', name: 'Plan A', description: null, status: 'draft', rpoTargetMinutes: 60, rtoTargetMinutes: 240, groups } });
      }
      const id = url.split('/groups/')[1];
      if (id && denied.has(id)) return makeJsonResponse({ error: 'site_access_denied' }, false, 403);
      if (method === 'POST') return makeJsonResponse({ data: { id: 'new-1' } });
      return makeJsonResponse({ data: {} });
    });
    const onSaved = vi.fn();
    const onPartialSave = vi.fn();
    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} onPartialSave={onPartialSave} />);
    const button = (await screen.findByText('Save plan')).closest('button')!;
    const save = async () => {
      await waitFor(() => expect(button).not.toBeDisabled());
      fetchMock.mockClear();
      fireEvent.click(button);
    };
    return { save, onSaved, onPartialSave };
  }
  const groupNames = () => screen.getAllByPlaceholderText('Core services') as HTMLInputElement[];
  /** The group writes since the last save, as [method, group id, body]. */
  const groupWrites = () => fetchMock.mock.calls
    .filter(([url, init]) => String(url).includes('/groups') && (init as RequestInit | undefined)?.method)
    .map(([url, init]) => {
      const { method, body } = init as RequestInit;
      return [method, String(url).split('/groups/')[1] ?? null, body ? JSON.parse(String(body)) : null];
    });

  it('renames a plan without a write to its groups', async () => {
    denied.add('a').add('b');
    const { save, onSaved } = await openPlan([stored('a', 0, { rebuildHostWithheld: true }), stored('b', 1)]);
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Renamed plan' } });
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(groupWrites()).toEqual([]);
    const plan = fetchMock.mock.calls.find(([url, init]) => String(url) === '/dr/plans/plan-1' && (init as RequestInit).method === 'PATCH');
    expect(JSON.parse(String((plan![1] as RequestInit).body)).name).toBe('Renamed plan');
  });

  it('sends the changed fields of the changed group', async () => {
    const { save, onSaved } = await openPlan([stored('a', 0), stored('b', 1), stored('c', 2)]);
    fireEvent.change(groupNames()[1]!, { target: { value: 'Databases' } });
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(groupWrites()).toEqual([['PATCH', 'b', { name: 'Databases' }]]);
  });

  it('sends a removed dependency and a removed duration', async () => {
    const { save, onSaved } = await openPlan([stored('a', 0), stored('b', 1, { dependsOnGroupId: 'a' })]);
    const dependency = screen.getAllByRole('combobox').filter((select) => (select as HTMLSelectElement).value === 'a')[0]!;
    fireEvent.change(dependency, { target: { value: '' } });
    fireEvent.change(screen.getAllByPlaceholderText('45')[1]!, { target: { value: '' } });
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(groupWrites()).toEqual([['PATCH', 'b', { dependsOnGroupId: null, estimatedDurationMinutes: null }]]);
  });

  describe('the order', () => {
    it('keeps the stored numbers while it is untouched', async () => {
      const { save, onSaved } = await openPlan([stored('a', 0), stored('b', 5), stored('c', 5)]);
      fireEvent.change(groupNames()[0]!, { target: { value: 'First' } });
      await save();
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(groupWrites()).toEqual([['PATCH', 'a', { name: 'First' }]]);
    });

    it('sends the new numbers of the groups that moved', async () => {
      const { save, onSaved } = await openPlan([stored('a', 0), stored('b', 1), stored('c', 2)]);
      fireEvent.click(screen.getAllByRole('button', { name: 'Move group down' })[0]!);
      await save();
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(groupWrites()).toEqual([['PATCH', 'b', { sequence: 0 }], ['PATCH', 'a', { sequence: 1 }]]);
    });

    it('puts a new group after the last stored number', async () => {
      const { save, onSaved } = await openPlan([stored('a', 0), stored('b', 5)]);
      fireEvent.click(screen.getByRole('button', { name: 'Add group' }));
      fireEvent.change(groupNames()[2]!, { target: { value: 'New tier' } });
      fireEvent.change(screen.getAllByTestId('dr-group-step-type')[2]!, { target: { value: 'BARE_METAL_REBUILD' } });
      await waitFor(() => expect(screen.getAllByText('zzz-dr-device').length).toBeGreaterThanOrEqual(3));
      const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
      fireEvent.click(boxes.filter((box) => !box.checked && box.closest('label')?.textContent?.includes('zzz-dr-device')).at(-1)!);
      await save();
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(groupWrites()).toEqual([['POST', null, {
        name: 'New tier', sequence: 6, devices: ['d-99'], restoreConfig: expect.objectContaining({ commandType: 'BARE_METAL_REBUILD' }),
      }]]);
    });

    it('writes no group when one is removed, only the removal', async () => {
      const { save, onSaved } = await openPlan([stored('a', 0), stored('b', 1), stored('c', 2)]);
      fireEvent.click(screen.getAllByRole('button', { name: /remove (recovery )?group/i })[1]!);
      await save();
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(groupWrites()).toEqual([['DELETE', 'b', null]]);
    });
  });

  describe('after a save that stopped halfway', () => {
    it('compares with what was stored', async () => {
      denied.add('b');
      const { save, onSaved, onPartialSave } = await openPlan([stored('a', 0), stored('b', 1)]);
      fireEvent.change(groupNames()[0]!, { target: { value: 'First' } });
      fireEvent.change(groupNames()[1]!, { target: { value: 'Second' } });
      await save();
      await waitFor(() => expect(onPartialSave).toHaveBeenCalled());
      expect(groupWrites().map(([, id]) => id)).toEqual(['a', 'b']);

      denied.clear();
      fireEvent.change(groupNames()[0]!, { target: { value: 'Tier a' } });
      await save();
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(groupWrites()).toEqual([['PATCH', 'a', { name: 'Tier a' }], ['PATCH', 'b', { name: 'Second' }]]);
    });

    it('numbers the groups again when the order was being changed', async () => {
      denied.add('a');
      const { save, onSaved, onPartialSave } = await openPlan([stored('a', 0), stored('b', 1)]);
      fireEvent.click(screen.getAllByRole('button', { name: 'Move group down' })[0]!);
      await save();
      await waitFor(() => expect(onPartialSave).toHaveBeenCalled());

      denied.clear();
      fireEvent.click(screen.getAllByRole('button', { name: 'Move group down' })[0]!);
      await save();
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(groupWrites()).toEqual([['PATCH', 'a', { sequence: 0 }], ['PATCH', 'b', { sequence: 1 }]]);
    });
  });

  describe('a rebuild host that is not shown', () => {
    const hidden = () => [stored('a', 0, { rebuildHostWithheld: true })];

    it('stays as it is when another field of the group changes', async () => {
      const { save, onSaved } = await openPlan(hidden());
      expect(await screen.findByTestId('dr-group-rebuild-host-withheld')).toBeInTheDocument();
      fireEvent.change(groupNames()[0]!, { target: { value: 'First' } });
      await save();
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(groupWrites()).toEqual([['PATCH', 'a', { name: 'First' }]]);
    });

    it.each([
      ['dr-group-rebuild-output-dir', '/srv/other'],
      ['dr-group-rebuild-wait-timeout', '120'],
    ])('must be chosen before %s changes; nothing is written', async (field, value) => {
      const { save, onSaved } = await openPlan(hidden());
      fireEvent.change(await screen.findByTestId(field), { target: { value } });
      await save();
      expect(await screen.findByText(/The rebuild host of "Tier a" is not shown to you/)).toBeInTheDocument();
      expect(onSaved).not.toHaveBeenCalled();
      expect(fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method)).toEqual([]);
    });

    it('is replaced by the host that the user chooses', async () => {
      const { save, onSaved } = await openPlan(hidden());
      const rows = await screen.findAllByText('zzz-dr-device');
      fireEvent.click(rows[1]!.closest('label')!.querySelector('input')!);
      expect(screen.queryByTestId('dr-group-rebuild-host-withheld')).toBeNull();
      await save();
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(groupWrites()).toEqual([['PATCH', 'a', { restoreConfig: { ...rebuildConfig, rebuildHostDeviceId: 'd-99' } }]]);
    });
  });
});

// W06d (Task 22, ruling D7): the API accepts a POSIX `/…` or a Windows
// drive-absolute `X:\…` output dir (no UNC), so the editor's pre-write check
// mirrors that instead of requiring a leading "/".
describe('DRPlanEditor rebuild output dir platforms (W06d)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  const planWithOutputDir = (outputDir: string) => ({
    data: {
      id: 'plan-1',
      name: 'Plan A',
      description: null,
      status: 'draft',
      rpoTargetMinutes: 60,
      rtoTargetMinutes: 240,
      groups: [
        {
          id: 'group-1',
          name: 'Tier 1',
          sequence: 0,
          dependsOnGroupId: null,
          devices: ['d-99'],
          estimatedDurationMinutes: 30,
          restoreConfig: {
            commandType: 'BARE_METAL_REBUILD',
            snapshotSelection: 'latest_restorable',
            outputDir,
            waitTimeoutMinutes: 90,
          },
        },
      ],
    },
  });

  function mockPlan(outputDir: string) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') return makeJsonResponse(planWithOutputDir(outputDir));
      if (url === '/dr/plans/plan-1' && method === 'PATCH') return makeJsonResponse({ data: { id: 'plan-1' } });
      if (url === '/dr/plans/plan-1/groups/group-1' && method === 'PATCH') return makeJsonResponse({ data: { id: 'group-1' } });
      return makeJsonResponse({}, false, 404);
    });
  }

  async function openAndSave(onSaved = vi.fn()) {
    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} />);
    const save = (await screen.findByText('Save plan')).closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    return { save, onSaved };
  }

  const groupPatchBody = () => {
    const call = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/dr/plans/plan-1/groups/group-1' && (init as RequestInit | undefined)?.method === 'PATCH'
    );
    return call ? JSON.parse(String((call[1] as RequestInit).body)) : undefined;
  };

  it('saves a Windows drive-absolute output dir', async () => {
    mockPlan('/srv/rebuild');
    const { save, onSaved } = await openAndSave();
    fireEvent.change(screen.getByTestId('dr-group-rebuild-output-dir'), {
      target: { value: 'D:\\Rebuild\\out' },
    });
    fireEvent.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(groupPatchBody()?.restoreConfig.outputDir).toBe('D:\\Rebuild\\out');
  });

  it('refuses a UNC output dir before issuing any write', async () => {
    mockPlan('/srv/rebuild');
    const { save } = await openAndSave();
    fireEvent.change(screen.getByTestId('dr-group-rebuild-output-dir'), {
      target: { value: '\\\\fileserver\\rebuild' },
    });
    fireEvent.click(save);

    expect(await screen.findByText(/output directory must be an absolute path/i)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')).toBe(false);
  });

  it('shows the stored default as blank (the host default) and keeps it when another field changes', async () => {
    mockPlan('/var/lib/breeze/rebuild/out');
    const { save, onSaved } = await openAndSave();
    expect((screen.getByTestId('dr-group-rebuild-output-dir') as HTMLInputElement).value).toBe('');
    fireEvent.change(screen.getByTestId('dr-group-rebuild-wait-timeout'), { target: { value: '120' } });
    fireEvent.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(groupPatchBody()?.restoreConfig.outputDir).toBe('/var/lib/breeze/rebuild/out');
  });
});

// #12860: with many recovery groups the body grew past the panel and the
// footer (Cancel / Save plan) was clipped; the empty-name error scrolled
// before its banner existed and never pointed at the name field.
describe('DRPlanEditor layout and name validation (#12860)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(makeJsonResponse(deviceOptionsPayload));
  });

  const renderNewPlan = async () => {
    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    // Let the Dialog's initial focus land first so it cannot steal focus later.
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    return save;
  };

  it('scrolls the body between a fixed header and footer, with the save buttons outside the scroll region', async () => {
    const save = await renderNewPlan();
    const panel = screen.getByRole('dialog');
    const body = screen.getByLabelText('Plan name').closest('.overflow-y-auto') as HTMLElement;

    // jsdom has no layout, so assert the flex contract that bounds the body.
    expect(panel).toHaveClass('flex', 'flex-col', 'max-h-[92vh]', 'overflow-hidden');
    expect(body.parentElement).toBe(panel);
    expect(body).toHaveClass('min-h-0', 'flex-1');
    expect(body).not.toContainElement(save);
    expect(body).not.toContainElement(screen.getByText('Cancel').closest('button'));
    expect(save.closest('.border-t')).toHaveClass('shrink-0');
    expect(screen.getByText('Create Recovery Plan', { selector: 'h2' }).closest('.border-b')).toHaveClass('shrink-0');
  });

  it('marks the empty plan name invalid, focuses it, and scrolls to the banner without a null-ref warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const save = await renderNewPlan();
    const nameInput = screen.getByLabelText('Plan name');
    expect(nameInput).not.toHaveAttribute('aria-invalid');

    fireEvent.click(save);
    expect(await screen.findByText('Plan name is required.')).toBeInTheDocument();
    await waitFor(() => expect(scrollWithinNearest).toHaveBeenCalledTimes(1));
    expect(scrollWithinNearest).toHaveBeenCalledWith(screen.getByText('Plan name is required.'), { block: 'center', behavior: 'smooth' });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('[scrollErrorIntoView]'));
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => expect(document.activeElement).toBe(nameInput));

    // A repeat of the same failure still scrolls and refocuses the field (#6494).
    save.focus();
    fireEvent.click(save);
    await waitFor(() => expect(scrollWithinNearest).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.activeElement).toBe(nameInput));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('[scrollErrorIntoView]'));

    fireEvent.change(nameInput, { target: { value: 'Plan A' } });
    expect(nameInput).not.toHaveAttribute('aria-invalid');
  });
});

it('stays open on Escape while its request is under way', async () => {
  const user = userEvent.setup();
  fetchMock.mockReset();
  fetchMock.mockImplementation((_url, init) =>
    (init as RequestInit | undefined)?.method ? new Promise<Response>(() => {}) : Promise.resolve(makeJsonResponse(deviceOptionsPayload)));
  const onClose = vi.fn();
  render(<DRPlanEditor open planId={null} onClose={onClose} onSaved={vi.fn()} />);
  await user.type(screen.getByLabelText('Plan name'), 'Plan A');
  await user.type(screen.getByPlaceholderText('Core services'), 'Tier 1');
  await user.click(await screen.findByText('zzz-dr-device'));
  await user.selectOptions(screen.getByLabelText(/step type/i), 'BARE_METAL_REBUILD');
  await user.click(screen.getByText('Save plan'));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled());
  await user.keyboard('{Escape}');
  expect(onClose).not.toHaveBeenCalled();
});

describe('what was entered', () => {
  const question = () => screen.queryByTestId('settings-discard-dialog');
  const stored = {
    id: 'plan-1', name: 'Plan A', description: null, status: 'draft', rpoTargetMinutes: 60, rtoTargetMinutes: 240,
    groups: [{ id: 'g-1', name: 'Tier 1', sequence: 0, dependsOnGroupId: null, devices: ['d-99'], estimatedDurationMinutes: null, restoreConfig: { commandType: 'BARE_METAL_REBUILD' } }],
  };
  const open = async (planId: string | null, save: Response = makeJsonResponse({ data: stored })) => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url, init) => {
      if ((init as RequestInit | undefined)?.method) return save;
      return makeJsonResponse(String(url).startsWith('/dr/plans/') ? { data: stored } : deviceOptionsPayload);
    });
    const onClose = vi.fn();
    const onSaved = vi.fn();
    render(<DRPlanEditor open planId={planId} onClose={onClose} onSaved={onSaved} />);
    await screen.findByLabelText('Plan name');
    await screen.findAllByText('zzz-dr-device');
    return { user: userEvent.setup(), onClose, onSaved };
  };

  it.each([null, 'plan-1'])('plan %s closes without a question while nothing is changed', async (planId) => {
    const { user, onClose } = await open(planId);
    expect(confirmLeave()).toBe(true);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(question()).toBeNull();
  });

  it.each(['Escape', 'Cancel', 'Close'])('asks once before %s drops it, and holds the page', async (way) => {
    const { user, onClose } = await open('plan-1');
    const leave = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await user.type(screen.getByLabelText('Plan name'), ' 2');
    expect(confirmLeave()).toBe(false);
    expect(leave).toHaveBeenCalledTimes(1);
    leave.mockRestore();
    if (way === 'Escape') await user.keyboard('{Escape}');
    else await user.click(screen.getByRole('button', { name: way }));
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open when Back shows another tab behind it, without a question', async () => {
    const { user } = await open('plan-1');
    await user.type(screen.getByLabelText('Plan name'), ' 2');
    expect(await hashAsks('plans', 'overview')).toBe(false);
    expect(screen.getByLabelText('Plan name')).toHaveValue('Plan A 2');
  });

  it('a change of a group asks too, and the same text typed again does not', async () => {
    const { user, onClose } = await open('plan-1');
    const group = screen.getByPlaceholderText('Core services');
    await user.type(group, '!');
    await user.keyboard('{Escape}');
    const asked = screen.getByRole('dialog', { name: 'Discard unsaved changes?' });
    await user.click(within(asked).getByRole('button', { name: 'Cancel' }));
    expect(question()).toBeNull();
    await user.type(group, '{Backspace}');
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the text after a refusal, and asks', async () => {
    const { user, onClose } = await open('plan-1', makeJsonResponse({ error: 'No' }, false, 400));
    await user.type(screen.getByLabelText('Plan name'), ' 2');
    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    await waitFor(() => expect(save).toBeEnabled());
    await user.keyboard('{Escape}');
    expect(question()).toBeInTheDocument();
    expect(screen.getByLabelText('Plan name')).toHaveValue('Plan A 2');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('asks when the old name is typed again after the save went through in part', async () => {
    const { user, onClose } = await open('plan-1');
    fetchMock.mockImplementation(async (url, init) => {
      if ((init as RequestInit | undefined)?.method) return makeJsonResponse({ error: 'No' }, !String(url).includes('/groups/'), String(url).includes('/groups/') ? 400 : 200);
      return makeJsonResponse(deviceOptionsPayload);
    });
    const name = screen.getByLabelText('Plan name');
    const group = screen.getByPlaceholderText('Core services');
    await user.type(name, '!');
    await user.type(group, '!');
    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    expect(await screen.findByText(/Part of this plan was saved/i)).toBeInTheDocument();
    await user.type(name, '{Backspace}');
    await user.type(group, '{Backspace}');
    await user.keyboard('{Escape}');
    expect(question()).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});
